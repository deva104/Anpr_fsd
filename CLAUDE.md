# Gate Console: project guide for Claude Code

A web app for a housing-society or campus gate. Vehicles arrive, their number plate is read
(for now: typed or clicked in a simulator; later: real ANPR cameras over HTTP), the app decides
allow / block / review, shows it live to guards, keeps history, and "opens" a simulated barrier.

This is a Full Stack Development course project. **The subject's core is HTML, CSS and
JavaScript**, so the frontend must showcase hand-written HTML/CSS/JS. It will also become the
base of a real product (Eagled), so the camera-input design must be genuinely pluggable.

Work **one phase at a time** (see "Build phases"). After each phase: run the tests, show what
changed, commit, and stop. Do not start the next phase until asked.

---

## 1. Hard rules

### Frontend
- **Vanilla only.** Plain HTML, CSS, JavaScript (ES modules). NO React/Vue/Svelte, NO Bootstrap/
  Tailwind, NO jQuery, NO chart or UI libraries, NO icon fonts, NO build step, NO bundler.
- **Look hand-built, not AI-made.** Light theme, one accent colour, system font stack, simple
  bordered panels, plain tables. No gradients, no shadows beyond a 1px border, no glassmorphism,
  no emoji, no decorative images, no hero sections. Pages stay compact (no oversized headings or
  huge padding).
- **No animations or transitions** of any kind (no CSS transitions/keyframes, no JS animation).
- Semantic HTML (`header`, `nav`, `main`, `section`, `table`, `form`, `label`, `button`),
  accessible labels, keyboard usable.
- CSS: one shared `public/css/style.css` using custom properties (variables), Flexbox and Grid,
  a few media queries so it works at 1366 px wide and on a phone. Page-specific rules at the end
  of the same file, grouped by page.
- **Untrusted text (plate strings, names) is inserted with `textContent` only. Never `innerHTML`
  with data.** Build DOM with `document.createElement`.
- Dates shown with `Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', ... })`.

### Backend
- Node.js **>= 22.13 (24 LTS recommended)**, ES modules (`"type": "module"`).
- Database: built-in **`node:sqlite`** (`DatabaseSync`). No ORM. Every query parameterised.
- Allowed npm dependencies ONLY: `express`, `ws`, `multer`, `bcryptjs`, `jsonwebtoken`,
  `cookie-parser`. Ask before adding anything else.
- Tests with the built-in runner: `node --test`.
- Server time (`received_at`) is the truth for display, ordering, stats and debounce.
  Camera time (`captured_at`) is stored but never trusted for logic.

### General
- Keep files small and readable; comment the *why*, not the obvious.
- No secrets in git. `.env` (gitignored) holds `JWT_SECRET`; `.env.example` is committed.
- `data/` (database + snapshots) is gitignored.

---

## 2. Architecture

```
SOURCES (adapters)            INGEST PIPELINE (src/pipeline/ingest.js)          OUTPUTS
manual (simulator) ─┐   1 authenticate device (adapter)                     SQLite (events)
generic-http ───────┼─▶ 2 adapter.parse(req) -> PlateEvent[]            ─▶  WebSocket -> browsers
future adapters ────┘   3 validate + normalise plate                        gate command (simulated)
                        4 dedupe (idempotency key)
                        5 debounce (same device+plate within window)
                        6 decide (rules)
                        7 persist event + images
                        8 broadcast  9 gate action  10 adapter.respond(res)
```

**Key rule:** after step 2, nothing knows where the event came from. The simulator uses the full
pipeline exactly like a camera would. No shortcut paths.

### 2.1 PlateEvent (the single internal format)
| Field | Type | Notes |
|---|---|---|
| deviceId | integer | registered device that produced it |
| externalId | string or null | camera's own event id, for dedupe |
| plateRaw | string | exactly as received |
| confidence | number 0-100 | manual input defaults to 100 |
| capturedAt | epoch seconds or null | camera clock, stored only |
| direction | 'IN' / 'OUT' / null | null -> use the device's direction |
| images | array of `{ kind: 'full' or 'plate', buffer, mime }` | optional |
| meta | object | raw payload for debugging, max 8 KB stored |
| sourceUserId | integer or null | set by the manual adapter |

The pipeline adds `receivedAt` (server epoch seconds).

### 2.2 Adapter interface (`src/adapters/<type>.js`, default export)
```js
export default {
  type: 'generic-http',                 // unique id stored in devices.adapter_type
  label: 'Generic HTTP (JSON)',         // shown on the Devices page
  routes: [{ method: 'post', path: '/ingest/http/:token', upload: true }],
  authenticate(req, ctx) {},            // -> device row or null
  parse(req, device) {},                // -> PlateEvent[] (may be empty, e.g. heartbeat); throw ParseError on bad input
  respond(res, outcome) {},             // reply format this source expects
  setupInstructions(device, baseUrl) {} // -> plain text shown after creating a device
};
```
`src/adapters/index.js` imports every adapter, registers it in a Map by `type`, and mounts its
routes. Each route handler: authenticate -> parse -> `ingest()` for each event -> respond.
Adding a camera type = adding one file + one import line. `_template.js` is a documented
starting point for future cameras (not registered). Optional: a route's `upload` may be
`{ fileFields: [{ name, maxCount }] }` for other multipart file fields, and `cameraUrl(baseUrl,
token)` sets the URL the Devices page shows. `tsinglink.js` reads the Tsinglink TSC620's iCVS
UploadByHttp push (header `accesstoken`, URL-encoded `ievent` XML, `image` parts; only
`E_IVS_PLR` events become reads) and replies `{"code":0,"result":0,"status":"ok"}`.

### 2.3 generic-http adapter (the universal input)
- `POST /ingest/http/:token` (token in the URL because many cameras only have a URL field).
  Also accepts header `X-Device-Key: <token>` with `POST /ingest/http`.
- Body JSON **or** multipart (fields + files `image`, `plateImage`):
  ```json
  { "plate": "KA05MG1909", "confidence": 97, "eventId": "abc-123",
    "capturedAt": "2026-11-29T12:00:00+05:30", "direction": "IN",
    "imageBase64": "...optional...", "plateImageBase64": "...optional..." }
  ```
  `capturedAt` may be ISO text or epoch seconds/milliseconds.
- Replies: `200 {"status":"ok","decision":"allowed","eventId":12}`,
  `200 {"status":"duplicate"}`, `200 {"status":"debounced","eventId":12}`,
  `400 {"status":"error","reason":"..."}`, `401 {"status":"error","reason":"bad token"}`.
- Limits: body <= 5 MB; per-device rate limit 20 requests/second (hand-written token bucket).

### 2.4 manual adapter (the simulator)
- `POST /api/ingest/manual`, requires a logged-in user (cookie). Body
  `{ "deviceId": 1, "plate": "...", "confidence": 98, "direction": "IN" }`.
- Sets `sourceUserId`. Replies JSON like generic-http.

### 2.5 Pipeline details
1. Disabled or unknown device -> 401 (and log it).
2. Normalise: uppercase, strip everything except A-Z 0-9. Reject if length < 4 or > 12.
   Clamp confidence to 0-100.
3. Dedupe: `UNIQUE(device_id, external_id)`. If no externalId, use
   `sha1(deviceId + plate + capturedAt)` when capturedAt exists, else skip dedupe.
4. Debounce: same device + same plate with `received_at` within `DEBOUNCE_SECONDS` (default 30)
   -> do not create a new event. If the new confidence is higher, update the existing event
   (plate_raw, confidence, decision re-evaluated) and broadcast `event:updated`. Return 'debounced'.
5. Decide (pure function, `src/pipeline/decide.js`), first match wins:

| # | Condition | decision | reason example | gate |
|---|---|---|---|---|
| 1 | exact match, status 'blocked' | blocked | Blocked vehicle | deny + alarm |
| 2 | exact match, valid_until passed (or valid_from in future) | expired | Pass expired | deny |
| 3 | exact match, confidence < `CONF_AUTO` (85) | review | Low confidence (60) | wait for guard |
| 4 | exact match | allowed | Registered resident | open (auto) |
| 4b | no registered match; a visitor pass for the plate (Phase 15, see below) | allowed / review / expired | Visitor pass: guest of A-503; Pass already used; Pass not yet valid | open / wait / deny |
| 5 | exactly one registered plate, or plate of an active pass, at Levenshtein distance 1 (plate length >= 6) | review | Possible misread of KA05MG1909 | wait |
| 6 | more than one at distance 1 | review | Ambiguous: matches 2 vehicles | wait |
| 7 | otherwise | unknown | Not registered | wait |

   Rule 4b (visitor passes): a blocked or expired registered vehicle always wins (rules 1-4
   come first). Otherwise a pass for the plate that is inside its window, not cancelled and
   with a use left gives allowed ("Visitor pass: guest of A-503"; cab/delivery/service say
   "Cab pass: for A-503" etc.), or review when the confidence is below `CONF_AUTO`. A pass
   inside its window with no uses left gives expired "Pass already used"; one that has not
   started gives expired "Pass not yet valid". Ended or cancelled passes are ignored (the car
   is unknown). An entry the gate opens for (automatically or a guard's approve) uses one
   use; leaving never does, so an "allow once" guest can drive out.
6. Persist event; save images to `data/snapshots/<eventId>_<kind>.jpg` (server-generated names).
7. Broadcast `event:new` over WebSocket.
8. Gate (`src/pipeline/gate.js`): allowed -> `open` (trigger 'auto'); blocked/expired -> `deny`.
   Insert into `gate_commands`, broadcast `gate:command`. Simulated barrier closes after
   `GATE_OPEN_SECONDS` (default 5) -> broadcast `gate:state`.
9. Guard resolve: `PATCH /api/events/:id/resolve {action:'approve'|'deny'}` on review/unknown/
   expired events -> stores resolved_*, issues gate command (trigger 'guard'), broadcasts
   `event:resolved`, writes audit log.

---

## 3. Data model (`src/db.js`, created on startup, `PRAGMA foreign_keys=ON`, WAL)
```sql
users(id INTEGER PK, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','guard')), active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      token_version INTEGER NOT NULL DEFAULT 0,                  -- migration 4: JWT tv must match
      must_change_password INTEGER NOT NULL DEFAULT 0)           -- migration 4: temporary password
devices(id INTEGER PK, name TEXT NOT NULL, adapter_type TEXT NOT NULL,
        direction TEXT NOT NULL CHECK(direction IN ('IN','OUT')),
        token_hash TEXT UNIQUE, token_hint TEXT, enabled INTEGER NOT NULL DEFAULT 1,
        last_seen_at INTEGER, created_at INTEGER NOT NULL)
vehicles(id INTEGER PK, plate TEXT UNIQUE NOT NULL, owner_name TEXT NOT NULL, flat TEXT, phone TEXT,
         category TEXT NOT NULL CHECK(category IN ('resident','staff','visitor','delivery')),
         status TEXT NOT NULL CHECK(status IN ('allowed','blocked')),
         valid_from INTEGER, valid_until INTEGER, notes TEXT, created_at INTEGER NOT NULL)
events(id INTEGER PK, device_id INTEGER NOT NULL REFERENCES devices(id),
       external_id TEXT, plate_raw TEXT NOT NULL, plate TEXT NOT NULL, confidence INTEGER NOT NULL,
       captured_at INTEGER, received_at INTEGER NOT NULL, direction TEXT NOT NULL,
       decision TEXT NOT NULL CHECK(decision IN ('allowed','blocked','expired','review','unknown')),
       reason TEXT, vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
       image_full TEXT, image_plate TEXT, source_user_id INTEGER REFERENCES users(id),
       resolved_action TEXT CHECK(resolved_action IN ('approve','deny')),
       resolved_by INTEGER REFERENCES users(id), resolved_at INTEGER, meta TEXT,
       UNIQUE(device_id, external_id))
  -- indexes: events(received_at DESC), events(plate), events(device_id, plate, received_at)
gate_commands(id INTEGER PK, event_id INTEGER REFERENCES events(id), device_id INTEGER NOT NULL,
              action TEXT NOT NULL CHECK(action IN ('open','deny')),
              trigger TEXT NOT NULL CHECK(trigger IN ('auto','guard','manual')),
              user_id INTEGER, created_at INTEGER NOT NULL,
              reason TEXT)                                   -- migration 2: why a manual open
audit_log(id INTEGER PK, user_id INTEGER, action TEXT NOT NULL, entity TEXT, entity_id INTEGER,
          details TEXT, created_at INTEGER NOT NULL)
event_notes(id INTEGER PK, event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id),
            text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 200), created_at INTEGER NOT NULL)
            -- migration 2
presence(plate TEXT PK, vehicle_id, entered_event_id, entered_at INTEGER NOT NULL, device_id,  -- migration 3
         pass_id)                                                                            -- migration 5
visits(id PK, plate, vehicle_id, entry_event_id, exit_event_id, entered_at, exited_at, duration_s)
alerts(id PK, type CHECK(type IN ('overstay','blocked_exit')), plate, event_id, message,
       created_at, ack_by, ack_at)
settings(key TEXT PK, value TEXT NOT NULL, updated_by, updated_at INTEGER NOT NULL)   -- migration 4
  -- index (migration 4): audit_log(user_id, action, created_at) for last login / recent sign-ins
passes(id PK, plate NOT NULL, visitor_name, host_flat NOT NULL,                       -- migration 5
       type CHECK(type IN ('guest','cab','delivery','service')), valid_from NOT NULL, valid_until NOT NULL,
       uses_allowed (NULL = unlimited), uses_count DEFAULT 0, note, created_by, created_at,
       cancelled_at, cancelled_by, CHECK(valid_until > valid_from))
  -- events.pass_id (migration 5): the pass a read used, or for "possible misread" the suggested one
```
- Visitor passes (`src/passes.js`, Phase 15): guards and admins make them; registry-style
  plate, at most 7 days long, start at most 30 days ahead, not for a plate in the registry
  (the registry decides for it). A car inside on a pass counts as a visitor (a delivery pass
  as a delivery) and the pass end works like a registered visitor's valid_until for overstay.
- Live settings (`src/settings.js`, Phase 14): the `.env` values are the defaults, a value an
  admin saves on the Settings page wins. One in-memory object is shared by the pipeline
  (confAuto, debounceSeconds, exitPolicy), the gate (gateOpenSeconds), the overstay timer, the
  stats and presence routes (visitorSlots), so a change applies to the next read without a
  restart. Keys and ranges: siteName (text, 60), confAuto 50-99, debounceSeconds 0-120,
  gateOpenSeconds 2-30, exitPolicy open_all/same_as_entry, visitorSlots 0-10000,
  visitorMaxMinutes and deliveryMaxMinutes 1-10080, event/snapshotRetentionDays 1-3650.
- Presence changes when the gate opens for a read (automatically, or a guard's approve):
  IN = inside (re-entry closes the old stay with no exit), OUT = a visit with its duration.
- Exit rules (`src/pipeline/exit-policy.js`, policy `open_all` by default): on an OUT lane a
  blocked car or an expired pass still gets the gate opened (blocked raises an alert), a car
  with a recorded entry is let out, and an unknown plate with no entry goes to review.
- Schema changes go through the numbered `MIGRATIONS` list in `src/db.js`, tracked with
  `PRAGMA user_version`, each in its own transaction (NEXT-PHASES.md A.1).
- Device tokens: 32 random bytes, base64url. Store `sha256(token)` + last 4 chars as hint.
  Show the full token **once** (on create / rotate).
- Plate validation for the vehicle registry only (never reject camera reads with it):
  `^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}$` or BH series `^\d{2}BH\d{4}[A-Z]{1,2}$`.

---

## 4. HTTP API
| Method | Path | Access |
|---|---|---|
| POST | /api/auth/login, /api/auth/logout | public / logged in |
| GET | /api/auth/me (user incl. `mustChangePassword`, `site: { name }`) | logged in |
| POST | /api/auth/password `{currentPassword, newPassword}` (new cookie; other sessions end) | logged in |
| POST | /api/auth/sign-out-everywhere | logged in |
| GET | /api/auth/logins (your last 10 sign-ins, failures included) | logged in |
| GET, POST | /api/users (list with last login; add with a temporary password) | admin |
| PATCH | /api/users/:id `{active}` or `{role}` (not yourself; ends their sessions) | admin |
| POST | /api/users/:id/reset-password (temporary password, returned once) | admin |
| GET, PUT | /api/settings (PUT `{values: {key: value}}`, audited old -> new) | admin |
| POST | /api/ingest/manual | logged in |
| POST | /ingest/http/:token, /ingest/http (X-Device-Key) | device token |
| GET | /api/events?plate=&decision=&device=&from=&to=&page=&size= | logged in |
| GET | /api/events/:id | logged in |
| PATCH | /api/events/:id/resolve | logged in |
| POST | /api/events/:id/notes `{text}` (1-200 characters) | logged in |
| GET | /api/lookup?q= (last digits or whole plate: exact, suffix, near) | logged in |
| GET | /api/search?q= (registry + plates read in 30 days: exact, suffix, near) | logged in |
| GET | /api/profile/:plate?page= (vehicle, figures, inside, visits, timeline) | logged in |
| GET | /api/presence (inside now, longest stay first) | logged in |
| GET | /api/alerts (open; `all=1` for the latest 50) | logged in |
| PATCH | /api/alerts/:id/ack | logged in |
| GET | /api/events/export.csv (same filters) | admin |
| GET | /api/vehicles?q= | logged in |
| POST, PUT /:id, DELETE /:id | /api/vehicles | admin |
| GET | /api/vehicles/plates (every registered plate, for the import's duplicate check) | admin |
| POST | /api/vehicles/import `{rows: [...], file_rows}` (at most 2000; each row checked again, one transaction; result per row) | admin |
| GET | /api/passes (active, upcoming, latest 50 ended) | logged in |
| POST | /api/passes `{plate, type, host_flat, visitor_name, valid_from, valid_until, allow_once, note}` | logged in |
| POST | /api/passes/:id/cancel | logged in |
| GET | /api/devices | logged in |
| POST | /api/devices (returns token once) | admin |
| PUT | /api/devices/:id (name, direction, enabled) | admin |
| POST | /api/devices/:id/rotate-token | admin |
| GET | /api/devices/:id/setup | admin |
| GET | /api/adapters (type + label of registered adapters) | admin |
| GET | /api/stats/today | logged in |
| GET | /api/reports?from=&to= (India-time days, both included, at most 366; cards, heatmap, daily, frequent unregistered, device health) | logged in |
| GET | /api/reports/shift?date=&shift=06-14\|14-22\|22-06 (current shift by default) | logged in |
| GET | /api/gate/state | logged in |
| POST | /api/gate/:deviceId/open `{reason, note}` (reason required; note for "other") | logged in |
| GET | /api/gate/log?limit= | logged in |
| GET | /api/audit?page= | admin |
| GET | /snapshots/:file | logged in |

Errors are always JSON `{ "error": "message" }` with a proper status code (400/401/403/404/409).

### WebSocket (`ws`, path `/ws`)
- Auth on upgrade from the JWT cookie; reject without a valid cookie.
- Server -> client messages `{ "type": ..., "data": ... }`:
  `event:new`, `event:updated`, `event:resolved`, `gate:command`, `gate:state`, `device:status`,
  `event:note` (`{ eventId, note }`, Phase 12), `alert:new` and `alert:ack` (the alert row,
  Phase 13), `settings:updated` (`{ values, changed }`, Phase 14), `pass:changed` (the pass, on
  create, cancel and each use, Phase 15). Event data includes `notes: [...]` and the pass fields
  (`pass_id`, `pass_plate`, `pass_flat`, `pass_visitor`, `pass_type`);
  `gate:command` data includes `reason` (set for manual opens).
- Client reconnects with backoff (1s, 2s, 4s, max 10s) and refetches the latest events after
  reconnecting so nothing is missed.
- Close code 4001 = this user's session ended. The client asks `/api/auth/me` first: the browser
  that changed its own password has a new cookie and reconnects; any other goes to login.

### Auth
- bcryptjs password hashes; JWT (12 h) in an httpOnly, SameSite=Strict cookie named `token`.
- Middleware `requireLogin`, `requireRole('admin')`, and `requireSession` (the Account page's
  routes only: it also lets in a user who must still change a temporary password; everything
  else answers 403 `{ code: 'password_change_required' }` and the browser goes to account.html).
- Session revoke (Phase 14): JWTs carry `tv`; `verifySession` (every request and the 30 s
  socket recheck) refuses a token whose `tv` differs from `users.token_version`. The version goes
  up on a password change or reset, deactivation, a role change and "Sign out everywhere", and
  the hub closes that user's sockets at once (`disconnectUser`). Logout still ends one browser.
- Passwords (`src/passwords.js`): 10-128 characters, not containing the username, different
  from the current one. Temporary passwords: 12 characters without look-alikes (0 O 1 l I).
  New users and reset users get `must_change_password`.
- Users page guards: nobody deactivates or changes the role of their own account, the last
  active admin stays one, and your own password is changed on the Account page.
- Hand-written login rate limit: 5 failed attempts per username per 10 minutes (wrong current
  passwords on the Account page count too).
- Audit log: login, logout, vehicle create/update/delete, device create/update/rotate,
  event resolve, `auth.password_change`, `auth.sign_out_everywhere`, `user.create`,
  `user.deactivate`, `user.reactivate`, `user.role_change`, `user.reset_password` (never the
  password), `settings.update` (each change as [old, new]), `vehicle.import` (counts),
  `pass.create`, `pass.cancel`.

---

## 5. Frontend
Multi-page app, each page its own HTML file + its own module in `public/js/pages/`.
Shared modules: `api.js` (fetch wrapper, JSON, redirects to /login.html on 401),
`ws.js` (WebSocket client with reconnect + simple event emitter), `ui.js` (el(), badge(),
plateBox(), formatTime(), toast(), confirmDialog() using the native `<dialog>`),
`nav.js` (header + nav + logged-in user linking to account.html, site name, hides admin
links for guards, sends a temporary-password user to account.html), `prefs.js` (the four
per-browser Live Gate preferences in localStorage: `gate.alarmMuted`, `gate.shortcuts`,
`gate.announce`, `gate.desktopAlerts`; only this module touches localStorage),
`passwords.js` (password rules as a live checklist, Show buttons).

### Pages
1. **login.html**: form, inline error, redirects to index.
2. **index.html - Live Gate** (main demo screen)
   - Top: gate state ("Gate closed" / "Gate open" with seconds since), device status dots.
   - Stat cards: entries today, allowed, unknown, blocked, awaiting review.
   - Latest vehicle panel: plate drawn like an Indian plate (white box, black border,
     monospace, "IND" strip), decision banner coloured by decision, owner + flat, confidence,
     device, time, snapshot or "No image (manual entry)".
   - Live feed table: last 25 events, newest first; clicking a row shows it in the latest panel.
   - Review queue: events with decision review/unknown/expired and no resolution, Approve / Deny.
   - **Gate simulator panel** (see below).
   - Hourly chart for today drawn on `<canvas>` with the Canvas 2D API (no library, no animation).
   - Blocked vehicle -> short alarm beep via Web Audio API (OscillatorNode), mute toggle
     saved in localStorage.
3. **vehicles.html**: search box (debounced input), table, add/edit form in a `<dialog>`,
   client-side validation with the same regex + server errors shown inline, status toggle,
   delete with confirm. Admins: "Import CSV" (Phase 15) with a file chooser (always works) and
   a drop zone, a "Download template" link (`/templates/vehicles.csv`), a preview marking each
   row valid or invalid with the reason (`csv.js` parser, `vehicle-rules.js` checks shared with
   the form, duplicates in the file and against the registry), then "48 added, 2 skipped".
4. **devices.html** (plug-and-play): device list (type, direction, last seen, enabled), "Add
   device" form (name, input type from /api/adapters, direction) -> shows URL + token once with
   a Copy button (Clipboard API) and the adapter's setup instructions; rotate token; enable/disable.
5. **history.html**: filters (plate, decision, device, date range) kept in the URL query string
   (URLSearchParams) so a filtered view can be bookmarked, paginated table, CSV export (admin).
6. **audit.html** (admin): paginated audit log.
7. **users.html** (admin, Phase 14): username, role, status, last login; add a user with a
   temporary password (Show toggle); reset password (shown once, Copy); deactivate/reactivate;
   make admin/guard. Every action is confirmed and audited.
8. **account.html** (everyone, Phase 14): change password with a live checklist; recent
   sign-ins; Sign out everywhere; this browser's Live Gate preferences.
9. **settings.html** (admin, Phase 14): the live settings, built from GET /api/settings,
   grouped, each with its range, default and last change; only changed values are sent.
10. **passes.html** (everyone, Phase 15): New pass dialog (presets Next 2 hours / Rest of today /
    Tomorrow 09:00-21:00 / Custom in India time, type radios, plate checked as typed, Allow
    once); Active, Upcoming and Ended lists with Cancel and "Copy message". Live Gate (latest
    panel) and an unregistered plate's profile link to `passes.html?new=1&plate=...`.
11. **reports.html** (everyone, read only, Phase 16): range presets (Today, Last 7 days, This
    month, Custom; in the URL); cards (reads and unique plates, share decided by the gate with
    no guard, median guard wait, median visitor stay, overstays, manual opens); day x hour
    heatmap (`heatmap.js`, canvas, one hue in four steps, legend, table alternative); reads per
    day (`chart.js`); frequent unregistered plates (3+ reads: Register and Block (admin) open the
    vehicle form filled in, Create pass); device health (low-confidence share, a "check angle or
    lens" note over 15% with 5+ reads, cameras only); shift summary for the handover.
12. **Print** (`@media print` in style.css, every page): A4 portrait, no nav/forms/buttons,
    black on white, bordered tables in full, rows and cards unbroken, and a print header from
    `nav.js` (site, page, range or filters, time printed). Reports' "Print shift summary"
    prints that section alone.

### Gate simulator (on index.html)
- Preset buttons generated from `public/js/scenarios.js`:

| Button | Plate | Confidence | Expected |
|---|---|---|---|
| Resident car | KA05MG1909 | 98 | allowed, gate opens |
| Blocked vehicle | MH12AB1234 | 97 | blocked + alarm |
| Expired visitor pass | MH14XY7777 | 95 | expired |
| Unknown visitor | GJ01ZZ0001 | 96 | unknown |
| Misread plate | KA05MG19G9 | 70 | review: possible misread |
| Low-confidence read | KA05MG1909 | 60 | review |
| Repeat read | KA05MG1909 sent twice 1 s apart | 98 | one event (debounced) |

- Custom entry: plate input, confidence range slider with live value, device select, direction.
- "Random vehicle" button (mix of registered and unregistered plates).
- "Send as camera" checkbox: when ticked, the simulator posts to `/ingest/http/<token>` of a
  chosen generic-http device (token typed/pasted once, kept in sessionStorage) instead of the
  manual route, proving the camera input path live.

### JavaScript concepts to showcase (keep these visible and well-named for the viva)
ES modules, async/await + fetch, DOM creation, event delegation (one listener on the feed
table), `<dialog>`, form validation API (`setCustomValidity`), debounce function, closures,
WebSocket API with reconnect, custom event emitter, Canvas 2D chart, Web Audio API, Clipboard
API, localStorage / sessionStorage, URLSearchParams, Intl.DateTimeFormat, `Map`/`Set`,
destructuring, template literals (for text only, never for HTML with data).

---

## 6. Security checklist
Parameterised SQL everywhere; `textContent` for data; bcrypt; httpOnly cookie; role checks on
every admin route; device tokens hashed; upload limits; server-generated file names; rate
limits on login and ingest; WebSocket auth; JSON error messages never leak stack traces.

---

## 7. Folder structure
```
gate-console/
  CLAUDE.md  README.md  package.json  .env.example  .gitignore
  src/
    server.js  config.js  db.js  auth.js  ws.js  audit.js  ratelimit.js  settings.js  passwords.js  passes.js  reports.js
    pipeline/  ingest.js  normalize.js  decide.js  gate.js  errors.js
    adapters/  index.js  manual.js  generic-http.js  tsinglink.js  _template.js
    routes/    auth.js  events.js  vehicles.js  devices.js  stats.js  audit.js  users.js  settings.js  passes.js  reports.js
  public/
    login.html  index.html  vehicles.html  devices.html  history.html  audit.html
    users.html  account.html  settings.html  passes.html  reports.html  templates/vehicles.csv
    css/style.css
    js/ api.js  ws.js  ui.js  nav.js  scenarios.js  prefs.js  passwords.js  csv.js  vehicle-rules.js  chart.js  heatmap.js
    js/pages/ login.js  live.js  vehicles.js  devices.js  history.js  audit.js
              users.js  account.js  settings.js  passes.js  vehicle-import.js  reports.js
  tools/  seed.js  fake-camera.js  e2e.js
  test/   normalize.test.js  decide.test.js  generic-http.test.js  pipeline.test.js
  data/   (gitignored) gate.db  snapshots/
```

### Seed (`npm run seed`, idempotent)
- Users: `admin` / `admin123` (admin), `guard` / `guard123` (guard). Dev only; README says so.
- Devices: "Manual gate" (manual, IN); "Main gate camera" (generic-http, IN; print its token).
- Vehicles: KA05MG1909 D. Harale A-503 resident allowed; MH12AB1234 Ex-tenant B-101 resident
  blocked; MH14XY7777 Plumber visitor allowed valid_until yesterday; MH12CD5678 Security staff
  allowed; plus ~6 more realistic Maharashtra/Karnataka plates.

### npm scripts
`start` (node src/server.js), `dev` (node --watch src/server.js), `seed`, `test` (node --test),
`e2e` (node tools/e2e.js).

### tools/fake-camera.js
`node tools/fake-camera.js <url-with-token> <PLATE> [confidence] [--image path.jpg]` posts like a
camera; `--burst N` sends N random plates 300 ms apart.

---

## 8. Build phases (do ONE per session prompt, then stop)
| # | Phase | Done when |
|---|---|---|
| 1 | Setup: package.json, folders, config/.env, db.js schema, seed.js, server.js serving /public, health route | `npm run seed` + `npm start` work, tables exist, http://localhost:3000 serves a placeholder |
| 2 | Pipeline core: normalize, decide, ingest (dedupe, debounce, persist), gate, errors + unit tests | `npm test` passes: all 7 rules, normalise cases, debounce keeps best confidence, dedupe |
| 3 | Adapters: registry, manual, generic-http (JSON + multipart + base64 images), _template, token bucket, tools/fake-camera.js | fake-camera creates events; bad token 401; duplicate/debounced replies correct; adapter tests pass |
| 4 | Auth + WebSocket: login/logout/me, roles, login rate limit, audit helper, ws server with cookie auth + broadcasts | guard gets 403 on admin routes; ws without cookie rejected; broadcasts arrive |
| 5 | Frontend base + Live Gate page + simulator: style.css, shared modules, login.html, index.html | every simulator button gives the expected banner within 1 s; two tabs stay in sync; alarm beeps on blocked |
| 6 | Vehicles page + API | CRUD with inline validation; 409 on duplicate plate; guard read-only |
| 7 | Devices page + API (plug-and-play) | create device -> copy URL -> fake-camera event appears live on Live Gate |
| 8 | History + CSV + stats + canvas chart | filters in URL, pagination, export opens in Excel, chart correct |
| 9 | Review resolve + audit page | approve/deny issues gate command, syncs across tabs, audit rows written |
| 10 | Polish + README + tools/e2e.js | e2e passes; README has setup, architecture, "How to add a camera adapter", demo steps |

After each phase: run `npm test` (and the app if relevant), summarise what was built and any
deviations from this guide, then `git add -A && git commit -m "Phase N: ..."`.
