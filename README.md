# Gate Console

A web app for a housing-society or campus gate. Vehicles arrive, their number plate is read
(by a camera over HTTP, or typed / clicked in the built-in simulator), and the app decides
**allow**, **block** or **send to a guard for review**. It shows every read live to the
guards, opens a simulated barrier, keeps the history, and records who changed what.

- **Frontend:** hand-written HTML, CSS and JavaScript (ES modules). No framework, no UI or
  chart library, no build step.
- **Backend:** Node.js with Express, the built-in `node:sqlite` database and WebSockets (`ws`).
- **Cameras are pluggable:** any camera that can send an HTTP POST works today, and a new
  camera type is one file (see [How to add a camera adapter](#how-to-add-a-camera-adapter)).

## Contents
- [Setup](#setup)
- [Demo steps](#demo-steps)
- [Architecture](#architecture)
- [How to add a camera adapter](#how-to-add-a-camera-adapter)
- [HTTP API](#http-api)
- [Security](#security)
- [Tests](#tests)
- [Frontend: what is built by hand](#frontend-what-is-built-by-hand)

---

## Setup

Requires **Node.js 22.13 or newer** (24 LTS recommended), for the built-in `node:sqlite`.

```powershell
npm install
Copy-Item .env.example .env      # then put a long random JWT_SECRET in .env (command below)
npm run seed                     # creates data/gate.db and prints the camera token once
npm start                        # http://localhost:3000
```

A good `JWT_SECRET`:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

On macOS or Linux use `cp .env.example .env` instead of `Copy-Item`.

**Logins created by the seed (development only, never deploy these):**

| Role | Username | Password | Can do |
|---|---|---|---|
| Admin | `admin` | `admin123` | everything: vehicles, devices, tokens, CSV export, audit log |
| Guard | `guard` | `guard123` | Live Gate, simulator, approve / deny, read vehicles, devices and history |

`npm run seed` only adds what is missing, so it is safe to run again.
`npm run seed -- --rotate-token` gives the seeded camera a new token and prints it.

**Port already in use?** Set another port in `.env`, for example `PORT=3001`.

### Scripts

| Command | What it does |
|---|---|
| `npm start` | run the server |
| `npm run dev` | run it and restart on file changes (`node --watch`) |
| `npm run seed` | create the database, users, three devices (entry, exit lane, camera) and sample vehicles |
| `npm test` | unit and API tests (`node --test`) |
| `npm run e2e` | end-to-end run against a real server and a temporary database |

### Settings (`.env`)

Fixed at start-up:

| Name | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `JWT_SECRET` | (random) | signs login cookies; if empty in development, logins reset on restart |
| `DB_PATH` | `data/gate.db` | SQLite database file |
| `SNAPSHOT_DIR` | `data/snapshots` | camera images |
| `INGEST_MAX_BYTES` | 5242880 | largest camera request (5 MB) |
| `INGEST_RATE_PER_SECOND` | 20 | per-device rate limit |

Live settings: the `.env` value is only the default. An admin changes each one on the
**Settings** page; it applies to the next read with no restart, and the audit log records
the old and new value. A value outside its range stops the server at start-up.

| Name | Default | Range | Meaning |
|---|---|---|---|
| `SITE_NAME` | Gate Console | 60 characters | shown in the header of every page |
| `CONF_AUTO` | 85 | 50-99 | a registered plate read below this confidence goes to review |
| `DEBOUNCE_SECONDS` | 30 | 0-120 | same device + same plate within this time is one vehicle |
| `GATE_OPEN_SECONDS` | 5 | 2-30 | the simulated barrier closes after this |
| `EXIT_POLICY` | `open_all` | or `same_as_entry` | exit lanes: `open_all` never traps a car inside; `same_as_entry` uses the entry rules |
| `VISITOR_SLOTS` | 10 | 0-10000 | visitor parking slots shown on the Live Gate (0 hides the count) |
| `VISITOR_MAX_MINUTES` | 240 | 1-10080 | a visitor (or unregistered car let in) inside longer raises an overstay alert; 1 for a demo |
| `DELIVERY_MAX_MINUTES` | 30 | 1-10080 | the same for deliveries |
| `EVENT_RETENTION_DAYS` | 90 | 1-3650 | how long reads and visits are kept (used by the purge, Phase 17) |
| `SNAPSHOT_RETENTION_DAYS` | 30 | 1-3650 | how long camera images are kept (the same purge) |

---

## Demo steps

About ten minutes, after `npm run seed` and `npm start`. Use two browser windows side by
side to show that everything is live.

1. **Log in** at `http://localhost:3000` as `guard` / `guard123` in one window and
   `admin` / `admin123` in the other.
2. **Live Gate: the simulator.** Click the presets in this order and watch the banner, the
   feed, the stat cards and the hourly chart change in both windows. *Low-confidence read*
   comes first because it uses the same plate as *Resident car*: within 30 s of each other on
   one lane they count as one vehicle (that is the *Repeat read* rule, shown last).
   - *Low-confidence read* (KA05MG1909, 60): **Review**, "Low confidence (60)".
   - Wait 30 s, then *Resident car* (KA05MG1909, 98): **Allowed**. The lane shows
     "Gate open", then it closes.
   - *Blocked vehicle* (MH12AB1234): **Blocked**, and an alarm beeps (click the page once
     first; browsers only play sound after a click). *Mute alarm* is remembered.
   - *Expired visitor pass* (MH14XY7777): **Expired**.
   - *Unknown visitor* (GJ01ZZ0001): **Unknown**, added to *Awaiting review*.
   - *Misread plate* (KA05MG19G9, 70): **Review**, "Possible misread of KA05MG1909".
   - *Repeat read* (KA05MG1909 twice, 1 s apart): no new event; the reads merge into the
     existing one (debounced), as the simulator's message says.
3. **Guard decision.** In the guard window, *Approve* the unknown visitor. The gate opens,
   and the item leaves the queue in **both** windows.
4. **A real camera input.** In the simulator, tick *Send as camera* and paste the token the
   seed printed. The read now goes through the camera route (`/ingest/http/<token>`).
   The seed prints the token only when it creates the camera; if you no longer have it, run
   `npm run seed -- --rotate-token` for a new one (or use *Rotate token* on the Devices page).
5. **Plug in a new camera (admin).** *Devices*, then *Add device*: name "Back gate camera",
   input type *Generic HTTP (JSON)*, direction OUT. Copy the camera URL from the dialog
   (it is shown only once). In a terminal:

   ```powershell
   node tools/fake-camera.js "<the camera URL>" KA05MG1909 97
   ```

   The read appears on the Live Gate at once, with a new "Back gate camera" lane.
   `node tools/fake-camera.js "<url>" --burst 10` sends ten random plates.
6. **Vehicles (admin).** Add a vehicle, or *Block* KA05MG1909, then send it from the
   simulator again: the next read uses the change. (Wait 30 s after that plate's last read
   on the same lane, or pick another device in the simulator; otherwise the read merges into
   the earlier event as a repeat.) Wrong plates are caught in the form, and a plate that is
   already registered is refused however it is typed.
7. **History.** Click a stat card to open the History page with that filter. Change the
   filters: the address bar keeps them, so the view can be bookmarked. *Export CSV* (admin)
   downloads the same rows as a file that opens in Excel.
8. **Audit log (admin).** Every login, change, guard decision and export, with who and when.
9. **Guard limits.** In the guard window, *Vehicles* and *Devices* are read-only and the
   *Audit log* link is not there; the server refuses those actions with 403 anyway.

---

## Architecture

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

**The key rule:** after step 2 nothing knows where a read came from. The simulator goes
through exactly the same pipeline as a camera; there is no shortcut path.

- **Adapters** (`src/adapters/`) turn one kind of request into the single internal format,
  a `PlateEvent` (device, plate as read, confidence, camera time, direction, images).
- **Normalise** (`src/pipeline/normalize.js`): uppercase, keep only A-Z and 0-9, 4 to 12
  characters. The same plate rules file (`public/js/plates.js`) is used by the browser forms.
- **Dedupe**: a camera that resends the same event id gets `{"status":"duplicate"}`.
- **Debounce**: the same plate on the same device within 30 s is one vehicle; a clearer
  read updates the existing event instead of adding another.
- **Decide** (`src/pipeline/decide.js`, a pure function), first match wins:

  | # | Condition | Decision | Gate |
  |---|---|---|---|
  | 1 | registered and blocked | blocked | stays down, alarm |
  | 2 | registered, pass expired or not yet valid | expired | stays down |
  | 3 | registered, confidence below 85 | review | waits for a guard |
  | 4 | registered | allowed | opens |
  | 5 | one registered plate one character away (plates of 6+) | review ("possible misread") | waits |
  | 6 | several registered plates one character away | review ("ambiguous") | waits |
  | 7 | anything else | unknown | waits |

- **Gate** (`src/pipeline/gate.js`): records every command (auto or guard) and simulates the
  barrier opening for `GATE_OPEN_SECONDS`. A real relay would be driven from `command()`.
- **Time:** the server's clock (`received_at`) is the truth for ordering, stats and debounce.
  The camera's clock is stored but never trusted. Everything is shown in India time.

### Live updates

The browser opens one WebSocket (`/ws`, logged-in users only) and receives
`event:new`, `event:updated`, `event:resolved`, `gate:command`, `gate:state` and
`device:status`. It reconnects by itself (1 s, 2 s, 4 s ... up to 10 s) and reloads its data
after a reconnect, since messages sent while offline are not replayed.

### Data

One SQLite file (`data/gate.db`, created on startup, foreign keys on, WAL mode):
`users`, `devices`, `vehicles`, `events`, `gate_commands`, `audit_log`. Every query is
parameterised. Camera images are saved as `data/snapshots/<eventId>_<full|plate>.jpg`, with
names chosen by the server.

### Folders

```
src/
  server.js  app.js  config.js  db.js  auth.js  ws.js  audit.js  ratelimit.js  csv.js
  pipeline/  ingest.js  normalize.js  decide.js  gate.js  event-view.js  errors.js
  adapters/  index.js  manual.js  generic-http.js  shared.js  _template.js
  routes/    auth.js  events.js  vehicles.js  devices.js  stats.js  audit.js  fields.js  query.js
public/
  login.html  index.html  vehicles.html  devices.html  history.html  audit.html
  css/style.css
  js/  api.js  ws.js  ui.js  nav.js  plates.js  chart.js  alarm.js  scenarios.js
  js/pages/  one module per page, plus its dialogs and panels
tools/  seed.js  fake-camera.js  e2e.js
test/   node --test suites, one per area
```

---

## How to add a camera adapter

A camera type is **one file plus one import line**. Nothing else in the app changes:
decisions, the live screen, history and the gate only ever see `PlateEvent`s.

1. **Copy the template.** `src/adapters/_template.js` is a documented starting point (it is
   not registered). Copy it to `src/adapters/<camera-type>.js`.
2. **Name it.** Set `type` (stored on each device; never change it later), `label` (shown in
   *Input type* on the Devices page) and `usesToken` (`true` for cameras: the Devices page
   then creates a token and shows the camera URL).
3. **Choose its URL.** In `routes`, for example
   `{ method: 'post', path: '/ingest/acme/:token', upload: true }`. The `:token` part is
   filled in for the URL shown on the Devices page. `upload: true` also accepts form fields
   and multipart image files.
4. **Fill in four functions:**

   ```js
   authenticate(req, ctx) {
     // Which device sent this? Return its row, or null for 401.
     return ctx.deviceByToken(req.params.token, TYPE);
   },
   parse(req, device) {
     // Turn the camera's own format into PlateEvents. [] = heartbeat. Bad body: throw ParseError (400).
     const body = req.body ?? {};
     return [{
       deviceId: device.id,
       externalId: body.EventId ?? null,                       // for dropping resends
       plateRaw: body.Plate,                                   // exactly as read
       confidence: Math.round(Number(body.Score ?? 1) * 100),  // 0-100
       capturedAt: toEpochSeconds(body.Time),                  // camera clock, stored only
       direction: null,                                        // null = the device's direction
       images: [],                                             // [{ kind: 'full'|'plate', buffer, mime }]
       meta: body,                                             // raw payload, for debugging
       sourceUserId: null,
     }];
   },
   respond: jsonReply,           // or reply in the format the camera's vendor expects
   setupInstructions(device, baseUrl, token = '<device token>') {
     return `Set the camera's notification URL to:\n  POST ${baseUrl}/ingest/acme/${token}`;
   },
   ```

5. **Register it.** In `src/adapters/index.js`, import the file and add it to `ADAPTERS`.
   It is checked at startup, so a missing function fails loudly at once rather than on
   the first request. It gets the shared protections for free: disabled devices are refused,
   requests are rate-limited per device, and bodies are size-limited.
6. **Test it.** Restart, add a device of the new type on the Devices page, point the camera
   (or `curl`) at the URL shown, and watch the Live Gate. Add a test next to
   `test/generic-http.test.js`.

The built-in **Generic HTTP** adapter (`src/adapters/generic-http.js`) already accepts most
cameras that can send an HTTP POST:

```
POST /ingest/http/<token>            (or POST /ingest/http with header X-Device-Key: <token>)
{ "plate": "KA05MG1909", "confidence": 97, "eventId": "abc-123",
  "capturedAt": "2026-11-29T12:00:00+05:30", "direction": "IN",
  "imageBase64": "...optional...", "plateImageBase64": "...optional..." }
```

It also accepts form fields, or multipart files `image` and `plateImage`. Replies:
`{"status":"ok","decision":"allowed","eventId":12}`, `{"status":"duplicate"}`,
`{"status":"debounced","eventId":12}`, `400` bad data, `401` bad token, `429` too many requests.
`{"heartbeat": true}` reports the camera is alive without a read.

---

## HTTP API

Errors are always JSON `{ "error": "message" }` (form errors add `"field"`).

| Method | Path | Access |
|---|---|---|
| POST | `/api/auth/login`, `/api/auth/logout` | public / logged in |
| GET | `/api/auth/me` | logged in |
| POST | `/api/ingest/manual` | logged in (the simulator) |
| POST | `/ingest/http/:token`, `/ingest/http` (X-Device-Key) | device token |
| GET | `/api/events?plate=&decision=&device=&from=&to=&pending=&page=&size=` | logged in |
| GET | `/api/events/:id` | logged in |
| PATCH | `/api/events/:id/resolve` `{action: approve \| deny}` | logged in |
| GET | `/api/events/export.csv` (same filters) | admin |
| GET | `/api/vehicles?q=` | logged in |
| POST, PUT `/:id`, DELETE `/:id` | `/api/vehicles` | admin |
| GET | `/api/devices` | logged in |
| POST | `/api/devices` (the reply holds the token, once) | admin |
| PUT | `/api/devices/:id` (name, direction, enabled) | admin |
| POST | `/api/devices/:id/rotate-token` | admin |
| GET | `/api/devices/:id/setup` | admin |
| GET | `/api/adapters` | admin |
| GET | `/api/stats/today` | logged in |
| GET | `/api/gate/state` | logged in |
| GET | `/api/audit?page=&size=` | admin |
| GET | `/snapshots/:file` | logged in |
| GET | `/api/health` | public |

---

## Security

- **SQL:** every query is parameterised; there is no ORM.
- **XSS:**
  - Plates, names and every other piece of data are inserted with `textContent` / text
    nodes, never `innerHTML` (a test checks the source).
  - A Content-Security-Policy forbids inline scripts and styles.
- **Logins:**
  - Passwords are bcrypt-hashed.
  - The session is a 12-hour JWT in an `httpOnly`, `SameSite=Strict` cookie.
  - The login rate limit is 5 failed attempts per username per 10 minutes.
- **Roles:** checked on every admin route by the server; hiding buttons is only for a tidy
  page.
- **Device tokens:**
  - 32 random bytes.
  - Only their SHA-256 hash and last 4 characters are stored, and the full token is shown
    once.
  - Rotating a token stops the old one at once.
- **Camera input:**
  - 5 MB body limit and 20 requests per second per device (a hand-written token bucket).
  - Image files get server-chosen names, typed by their bytes.
- **WebSocket:** login cookie required, and connections from other sites' pages are refused.
- **CSV export:**
  - Cells that would run as spreadsheet formulas are defused.
  - The file is not cached.
  - Every export is audited.
- **Errors:** JSON only, never a stack trace.
- **Secrets:** no secrets in git; `.env` and `data/` are gitignored.

---

## Tests

```powershell
npm test       # unit + API tests: decide rules, normalising, adapters, pipeline, auth,
               # WebSocket, vehicles, devices, stats, CSV export, resolve, frontend rules
npm run e2e    # starts the real server on a free port with a temporary database and walks
               # the demo: scenarios, live updates, the vehicle registry, a new camera via
               # fake-camera.js (then disabled and its token rotated), a guard approving and
               # denying, stats, history, CSV export, audit log, logout
```

The API tests run the real app against an in-memory database with a fake clock. The e2e
run never touches `data/gate.db`.

---

## Frontend: what is built by hand

Each page is its own HTML file with its own module in `public/js/pages/`. Shared modules:

- `api.js`: fetch wrapper.
- `ws.js`: WebSocket with reconnect and an event emitter.
- `ui.js`: DOM builder, badges, plate drawing, dates, toasts, the confirm dialog, debounce.
- `nav.js`, `plates.js`, `chart.js`, `alarm.js`.

Browser features used, and where to find them:

| Concept | Where |
|---|---|
| ES modules, async/await + fetch | every page; `js/api.js` |
| DOM built with `createElement` (no HTML strings) | `el()` in `js/ui.js` |
| Event delegation (one listener for many rows) | live feed and review queue, vehicle and device tables, pagers |
| Native `<dialog>` | confirm dialog, vehicle and device forms, camera setup |
| Form validation API (`setCustomValidity`) | `js/pages/vehicle-form.js`, `device-dialogs.js`, History dates |
| Debounce (a closure) | vehicle search, History plate filter, stats refresh |
| WebSocket with reconnect + a custom event emitter | `js/ws.js` |
| Canvas 2D chart | `js/chart.js` (hourly chart on Live Gate) |
| Web Audio API (OscillatorNode) | `js/alarm.js` (blocked vehicle beep) |
| Clipboard API | `js/pages/device-dialogs.js` (copy camera URL / token) |
| localStorage / sessionStorage | alarm mute; simulator camera token |
| URLSearchParams + history.pushState / replaceState | History filters and pages, Vehicles search, Audit page |
| Intl.DateTimeFormat (`en-IN`, `Asia/Kolkata`) | `js/ui.js` |
| Map / Set, destructuring, template literals | throughout |
| Blob + object URL download | History CSV export |
| ResizeObserver | redraws the chart at its new width |

The look is deliberately plain: a light theme with one accent colour, bordered panels,
plain tables, no animations, and layouts that work at 1366 px and on a phone.
