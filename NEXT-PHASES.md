# NEXT-PHASES.md: Gate Console v2 (Phases 11-18)

Read this together with CLAUDE.md. Every hard rule in CLAUDE.md still applies:
- Vanilla HTML/CSS/JS ES modules only, no frameworks or new dependencies.
- Light theme, no animations, `textContent` only, parameterised SQL.
- One phase per prompt: test, summarise, commit, push, stop.

Phases 1-10 are done. This file adds phases 11-18. The deadline is tonight, so the
order below is the priority order. Never start a phase before the previous one is committed.

---

## A. Rules for every phase from now on

1. **Schema changes go through migrations.** In `src/db.js`, keep a numbered list of migrations
   and track the version with `PRAGMA user_version`. Each migration runs inside a transaction.
   The existing `data/gate.db` must keep its data. Add a test that migrates an empty database and
   a Phase-10 database.
2. **Use the shared page shell on every page** (built in Phase 11):
   - skip link;
   - `<header>`, `<nav>`, `<main id="main">` and `<footer>`;
   - `aria-current="page"` on the active nav link;
   - a unique `<title>` such as "Live Gate · Gate Console";
   - one `<h1>`.
3. **Forms** use the error-summary pattern from Phase 11:
   - a "There is a problem" summary at the top that links to each field;
   - an inline message under each field;
   - `aria-invalid` and `aria-describedby` on invalid fields;
   - focus moves to the summary.
4. **Every list or table needs:**
   - a `<caption>` (it may be visually hidden) and `<th scope="col">`;
   - an empty state that says what to do next;
   - `aria-busy` while loading.
5. **Every chart** needs `role="img"`, an `aria-label` that states the main finding, and a
   "Show as table" `<details>` with the same numbers.
6. **Targets:** at least 24×24 CSS px everywhere. The main guard actions are at least 44 px high.
7. **Colour is never the only signal.** Decisions, status and alerts always carry text.
8. **New WebSocket message types** go into the CLAUDE.md WebSocket list and use `{type, data}`.
9. **New admin actions** write an audit row. Audit action names use dots (`gate.manual_open`).
10. **Browser checks** use a throwaway database and port (3058 or similar), as before.
    - Do not touch `data/gate.db`.
    - Do not touch the other program on port 3000.
11. **Extend `test/frontend-rules.test.js`** whenever a rule above can be checked from the files.

---

## B. Phases

| # | Phase | Priority | Time box |
|---|---|---|---|
| 11 | Accessibility + UX foundation (all pages) | Must | 60 min |
| 12 | Guard speed: queue, keyboard, manual open, notes, lookup | Must | 60 min |
| 13 | Inside now, exit rules, overstay alerts, vehicle profile, global search | Must | 75 min |
| 14 | Users, account, live settings, session revoke | Should | 60 min |
| 15 | Visitor passes + CSV bulk import | Should | 60 min |
| 16 | Reports page + shift summary + print styles | Should | 60 min |
| 17 | Demo mode, privacy and retention, backup, LAN access | Should (demo mode is Must) | 45 min |
| 18 | Final QA, performance, docs, viva kit, tag v2.0 | Must | 60 min |

If time runs short:
- Do the demo-mode part of Phase 17 straight after Phase 13.
- Then skip Phase 16 and the CSV half of Phase 15.
- Never skip Phase 18.

---

### Phase 11: Accessibility + UX foundation (all pages)
Target: WCAG 2.2 level AA.

**Page shell (`nav.js` + every HTML page)**
- `<html lang="en-IN">`, a skip link "Skip to main content", landmarks, `aria-current="page"`
  and a unique title.
- Footer: the app name and links to the privacy notice and the shortcuts help. Both pages arrive
  in later phases; hide the links until they exist.

**Focus**
- Give every interactive element a visible focus style: `:focus-visible { outline: 2px solid
  var(--accent); outline-offset: 2px }`.
- Never use `outline: none` without a replacement.
- Set `scroll-padding-top` to the sticky header's height, so a focused element is never hidden
  under it (WCAG 2.4.11).

**Contrast**
- Check every colour token. Text needs at least 4.5:1; input borders, badge borders and focus
  rings need at least 3:1.
- Write the measured ratio as a comment next to each token in `style.css`.
- Fix any token that fails without changing the overall light look.

**Forms**
- Build `showErrors(form, errors)` in `ui.js` to the error-summary pattern (section A.3). Use it
  in login, vehicle, device and every later form.
- Set `autocomplete` (`username`, `current-password`, `new-password`, `name`, `tel`) and
  `inputmode` where they help. Never block paste.

**Announcements**
- `ui.js` gets one shared `role="status"` region for toasts. Errors use `role="alert"`.
- Live Gate announces only actionable reads (blocked, review, unknown), at most one every 2 s.
  Example: "Review needed: KA 05 MG 19G9, possible misread of KA 05 MG 1909".
- There is a toggle "Screen-reader announcements", saved in localStorage.

**Time display**
- Show times as `<time datetime="ISO">2 min ago</time>` using `Intl.RelativeTimeFormat`, with
  the full date and time in `title`.
- One shared 30-second timer refreshes all of them.
- Times and counts use `font-variant-numeric: tabular-nums`.

**Charts**
- The hourly chart gets `role="img"` and an `aria-label` such as "Busiest hour 08:00-09:00, 5
  entries".
- Add a `<details><summary>Show as table</summary>` with the 24 hourly values.

**Tables**
- `<caption>`, `scope="col"` and sticky headers inside their scroll wrapper.
- Plates in tables use the small plate box everywhere.

**States**
- Empty states with a next step. For example, an empty feed says "No reads yet. Use the
  simulator to send one." and its button moves focus to the simulator.
- Loading shows "Loading…" text plus `aria-busy`. No spinners.

**Errors**
- A global `unhandledrejection` handler shows a toast and logs to the console. A promise must
  never fail silently.
- Show an offline banner on the browser's `offline`/`online` events, and when the WebSocket
  gives up.

**Display modes and sizes**
- `@media (prefers-contrast: more)`: stronger borders.
- `@media (forced-colors: active)`: badges and plate boxes keep visible borders and use system
  colours.
- No horizontal scroll at 320 px. Layout holds at 200% zoom.

**Other**
- A 404 page for unknown non-API GETs, using the same shell.

**Tests (`frontend-rules`)**
- Each page has `lang`, a title, a skip link, exactly one `<h1>` and a `<main>`.
- Every input, select and textarea has a `<label for>` or an `aria-label`.
- Every button has text or an `aria-label`.
- No positive `tabindex`. No `outline: none` or `outline: 0` without a `:focus-visible` rule.

**Done when:**
- A keyboard-only run (Tab, Shift+Tab, Enter, Space, Esc) completes every task on every page.
- 320 px and 200% zoom checks pass.
- The summary includes the contrast table.

### Phase 12: Guard speed (Live Gate)

**Review queue**
- Order oldest first.
- Each item shows a live "Waiting 0:45" counter. After 60 s it also shows the text label
  "Waiting long".
- After Approve or Deny, focus moves to the next item, or to the queue's empty state.

**Keyboard shortcuts** (Live Gate only)
- Shortcuts work only when focus is not in a text field.
- `?` opens a help `<dialog>` listing them. The dialog holds the switch "Keyboard shortcuts:
  on/off", saved in localStorage (WCAG 2.1.4).

| Key | Action |
|---|---|
| `J` / `K` | Next / previous queue item |
| `A` | Approve the selected item |
| `D` | Deny the selected item |
| `/` | Focus vehicle lookup |
| `O` | Open the manual-open dialog |
| `M` | Mute the alarm |

**Vehicle lookup panel**
- Accepts the last 4 digits or a full plate.
- Shows owner, flat, a phone shown as a `tel:` link, category, status, pass and last seen.
- Matches by suffix (last 4 digits), exact plate, and distance 1 ("Did you mean …").
- New endpoint `GET /api/lookup?q=` (any logged-in user).

**Manual gate open**
- Each lane gets an "Open gate" button. It opens a `<dialog>` that requires a reason:
  Emergency vehicle / Resident without registered vehicle / Delivery confirmed by phone /
  Other (text needed).
- `POST /api/gate/:deviceId/open {reason, note}`, for guard and admin.
- It writes a `gate_commands` row with trigger `manual` and the `user_id`, then broadcasts
  `gate:command`.
- Audit action `gate.manual_open`.
- Store the reason: migration adds `gate_commands.reason`.

**Event notes**
- New table `event_notes(id, event_id FK, user_id FK, text ≤ 200, created_at)`.
- `POST /api/events/:id/notes`; notes are included in the event view.
- Broadcast `event:note`. Notes show in the latest-vehicle panel and in History (an expandable
  row or detail dialog).

**From an unknown or review event**
- An admin sees an "Add vehicle" button that opens the vehicle dialog prefilled with the plate.
- Phase 15 adds "Create pass" next to it.

**Background awareness**
- `document.title` starts with "(N)" for the pending review count.
- The favicon is redrawn with a red dot on a `<canvas>` when N > 0. If needed, extend the CSP
  with `img-src 'self' data: blob:`.
- An "Enable desktop alerts" button calls `Notification.requestPermission()`.
- After that, blocked and review reads raise a Notification only while `document.hidden`.

**Optional, only if time remains**
- Kiosk view `index.html?kiosk=1`: hides the nav, enlarges the latest-vehicle panel and offers a
  Fullscreen API button.
- `navigator.wakeLock` keeps the screen on where it is supported (secure contexts only).

**Done when:**
- Five queued reviews can be cleared with the keyboard only.
- A manual open without a reason is refused. With a reason, it appears in the gate log and the
  audit log.
- The title count and favicon dot update.
- The notification appears for a background tab, or the summary says the pane blocks it.

### Phase 13: Inside now, exit rules, overstay, vehicle profile, search

**Seed and migration**
- Add a dev device "Exit lane (manual)" (manual adapter, direction OUT).
- The simulator's direction control defaults to the chosen device's direction.

**Presence**
- New table `presence(plate PK, vehicle_id, entered_event_id, entered_at, device_id)`.
- New table `visits(id, plate, vehicle_id, entry_event_id, exit_event_id, entered_at,
  exited_at, duration_s)`.
- Update both inside the same ingest transaction (step 7 of the pipeline). Also update them when
  a guard approves a review. "Accepted" means decision allowed, or resolved as approve.

| Read | Effect |
|---|---|
| Accepted IN | Upsert presence. If the plate was already inside, close the old visit with `exit_event_id` null and note "re-entry without exit" in the event's meta. |
| Accepted OUT | Delete presence and write a visit row. An OUT without presence writes a visit with `entered_at` null. |

**Exit rules** (a real-world fix: never trap a car inside)
- New setting `exit_policy`, default `open_all`. Phase 14 makes it editable; until then it is a
  constant.
- On an OUT lane, blocked and expired reads keep their decision and reason, but the gate opens.
  An alert is raised: "Blocked vehicle MH12AB1234 left".
- An expired visitor pass must never stop a visitor from leaving.
- An unknown plate exiting with no presence becomes review: "Exit without recorded entry".
- `same_as_entry` keeps the old behaviour.

**Overstay**
- Settings, constants until Phase 14:
  - `visitor_max_minutes = 240`;
  - `delivery_max_minutes = 30`;
  - a visitor's pass end (`valid_until`) also counts.
- A 60-second server timer checks presence against these limits.
- New table `alerts(id, type, plate, event_id, message, created_at, ack_by, ack_at)`.
- New overstays insert an alert and broadcast `alert:new`.
- The timer must use the injectable clock, so tests can use a fake clock.

**Alerts strip on Live Gate**
- Lists open alerts (overstay, blocked exit) with an "Acknowledge" button.
- `PATCH /api/alerts/:id/ack` broadcasts `alert:ack` and writes an audit row.

**"Inside now" panel and card on Live Gate**
- Table columns: plate, owner/flat or "Visitor", category, entered, time inside (live), pass ends.
- Longest stay first. Overstayers are labelled in text.
- The card reads "Inside now: 14 (3 visitors)".
- If the setting `visitor_slots` (constant 10 until Phase 14) is set, also show "3 / 10 visitor
  slots".

**Vehicle profile `vehicle.html?plate=KA05MG1909`**
- Header: plate box, owner, flat, category, status and pass. Breadcrumb "Vehicles ›
  KA 05 MG 1909".
- Figures: first seen, last seen, visits in the last 30 days, average time inside, and
  "currently inside" yes/no.
- Timeline of events (both directions, decision, device, snapshot link, notes), paginated.
- Visits table with durations.
- Works for unregistered plates too. It then says "Not registered", and an admin sees an
  "Add vehicle" button.
- Every plate in the feed, queue, History, Vehicles and Inside now links here.

**Global search in the header** (every page)
- A plate box with Enter.
- `GET /api/search?q=` returns `{exact, suffix[], near[]}` over vehicles plus plates seen in the
  last 30 days.
- An exact match goes straight to the profile. Otherwise a results panel lists matches in a live
  region. There is no autocomplete widget; keep it accessible and simple.

**Tests**
- Every presence transition.
- An approve that later creates presence.
- Exit policy: a blocked exit opens and raises an alert; an expired visitor can leave.
- Overstay with a fake clock.
- Search ranking.

**Done when:**
- A resident IN appears in Inside now with a running timer.
- The same plate OUT on the exit lane removes it, and the visit with its duration shows on the
  profile.
- With `visitor_max_minutes` set to 1, a visitor's overstay alert appears in two tabs.
  Acknowledging it clears it in both.

### Phase 14: Users, account, live settings, session revoke

**Users page `users.html`** (admin)
- Columns: username, role, active, last login.
- Add user: username, role and a temporary password of at least 10 characters, with a
  show-password toggle.
- Deactivate and reactivate.
- Reset password: generates a temporary password, shown once with a Copy button, and sets
  `must_change_password`.
- You cannot deactivate yourself or the last active admin.
- Every action writes an audit row.

**Account page `account.html`** (everyone)
- Change password: current, new and confirm, with a live checklist of the rules.
- A forced redirect here when `must_change_password` is set.
- Your last 10 logins, from the audit log.
- Per-browser preferences: alarm sound, shortcuts, announcements and desktop alerts. These are
  the same localStorage keys as before, now in one place.

**Session revoke** (fixes the gap noted in Phase 4)
- Migration adds `users.token_version INTEGER NOT NULL DEFAULT 0`. JWTs carry `tv`.
- `requireLogin` and the 30-second socket recheck compare `tv` with the database.
- The version goes up on: a password change, a reset, deactivation, a role change, and the new
  "Sign out everywhere" button.
- A normal logout still clears only this browser.

**Settings page `settings.html`** (admin)
- New table `settings(key PK, value, updated_by, updated_at)`. Values from `.env` are the
  defaults.
- A small `settings.js` module keeps the values cached in memory. The pipeline, gate and
  overstay timer read from it.
- Editable settings, each validated with a range:

| Setting | Range |
|---|---|
| Site name (shown in the header) | text |
| Auto-approve confidence | 50-99 |
| Debounce seconds | 0-120 |
| Gate open seconds | 2-30 |
| Exit policy | `open_all` / `same_as_entry` |
| Visitor slots | number |
| Visitor max minutes | number |
| Delivery max minutes | number |
| Event retention days | number, used in Phase 17 |
| Snapshot retention days | number, used in Phase 17 |

- Saving broadcasts `settings:updated`, so open pages refresh the site name and limits.
- The audit row shows each change as old → new.

**Done when:**
- Create `guard2` and sign in as guard2 in a second browser profile or tab. Resetting guard2's
  password logs that session out within 30 s.
- Raising the threshold to 99 makes the next 97-confidence resident read go to review, with no
  restart.

### Phase 15: Visitor passes + CSV bulk import

**Passes**
- New table:
  ```
  passes(id, plate, visitor_name, host_flat, type guest|cab|delivery|service,
         valid_from, valid_until, uses_allowed NULL=unlimited, uses_count, note,
         created_by, created_at, cancelled_at, cancelled_by)
  ```
- Guards and admins can create passes; the longest allowed window is 7 days.

**Decision rule** (insert between current rules 4 and 5, and update the CLAUDE.md rule list)
- A blocked or expired registered vehicle still wins.
- Otherwise, an active pass (inside its window, not cancelled, uses left) gives allowed, with
  the reason "Visitor pass: guest of A-503".
- An accepted IN uses up one use of the pass.
- A pass with no uses left gives expired: "Pass already used".
- A pass that hasn't started yet gives expired: "Pass not yet valid".
- The misread rule also considers active passes.

**`passes.html` page**
- "New pass" dialog:
  - quick presets: Next 2 hours, Rest of today, Tomorrow 09:00-21:00, Custom;
  - type as radio buttons;
  - plate with live validation;
  - "Allow once" checkbox.
- Lists: Active, Upcoming and Ended, with Cancel and Copy actions.
- "Copy message" puts ready-to-send text on the clipboard: "Gate pass: GJ 01 ZZ 0001, guest of
  A-503, valid 1 Dec 18:00-21:00. Your number plate is read at the gate; no need to stop."
- From an unknown or review event, a "Create pass" button opens the dialog prefilled.

**Bulk import on the Vehicles page** (admin)
- An "Import CSV" button and a drop zone. The drop zone is optional; the button always works
  (WCAG 2.5.7).
- A "Download template" link.
- A hand-written CSV parser in `public/js/csv.js` handles quotes, escaped quotes, commas inside
  quotes, CRLF and the BOM. Unit-test it.
- Preview table with each row marked valid or invalid with a reason, reusing `plates.js`.
  It catches duplicates within the file and against existing plates.
- Only the valid rows go to `POST /api/vehicles/import` (at most 2000 rows). The server checks
  every row again and inserts them in one transaction.
- It returns a result per row and shows "48 added, 2 skipped (see below)".
- One audit row `vehicle.import` with the counts.

**Done when:**
- A "Next 2 hours" pass for GJ01ZZ0001 makes "Unknown visitor" give allowed with the pass
  reason. With "Allow once", a second IN gives "Pass already used".
- Importing a 20-row CSV with 3 bad rows flags exactly those 3.

### Phase 16: Reports + shift summary + print

**`reports.html`** (guard and admin, read only)
- Range presets: Today, Last 7 days, This month, Custom.
- **Cards:**
  - total reads and unique vehicles;
  - automation rate (the share decided with no guard);
  - median time for a guard to resolve a review;
  - median visitor stay;
  - overstays and manual opens.
- **Heatmap:** day of week × hour, hand-drawn on canvas with a single-hue scale, a legend and a
  table alternative.
- **Daily reads:** a bar chart reusing `chart.js`.
- **Frequent unregistered plates:** 3 or more reads in the range. Each row has Register (admin),
  Create pass, and Block (admin) buttons.
- **Per-device health:** reads, average confidence, % low-confidence, last seen. Text such as
  "Main gate camera: 22% low-confidence reads, check angle or lens" when it is above 15%.
- **Shift summary:** pick a date and a shift (06-14, 14-22, 22-06). Shows counts, manual opens
  with reasons, notes, alerts and who acknowledged them. Used for guard handover.
- `GET /api/reports?from&to` returns everything in one reply.
  `GET /api/reports/shift?date&shift` returns the shift summary.

**Print styles** (`@media print`, all pages; tune Reports and History)
- Hide the nav and buttons. Black on white, real table borders.
- Header with the site name, the range and the time printed.
- `break-inside: avoid` on rows and cards. Tables print in full, not as scroll areas.

**Tests:** aggregates against fake-clock data. The numbers must match direct SQL.

**Done when:**
- The cards match SQL.
- Print preview of Reports and of the shift summary is a clean A4 portrait.

### Phase 17: Demo mode, privacy and retention, backup, LAN

**Demo mode** (admin; hidden when `NODE_ENV=production`)
- A "Play rush hour" button on Live Gate runs `public/js/demo-script.js`. It is a timed list of
  about 30 reads over 90 s, sent through the real manual adapter: residents in and out, a
  delivery, a misread, a blocked car, a visitor with a pass, and a blocked car leaving.
- Pause, Resume and Stop buttons, with "12 of 30" progress in a status region.
- A "Reset demo data" button clears events, visits, presence, alerts, notes, passes and snapshots,
  then re-seeds. The confirm dialog requires typing RESET.

**Privacy and retention** (India's DPDP Act 2023 and DPDP Rules 2025)
- A daily purge, plus a "Run purge now" button that first shows a dry run: "Will delete 1,204
  events and 310 snapshots older than …".
- Events and visits are deleted after "Event retention days" (default 90). Snapshot files and
  their columns are deleted after "Snapshot retention days" (default 30).
- Audit and alert rows are kept.
- Audit action `data.purge` with the counts.
- New page `privacy.html`:
  - what is collected (plate, time, gate, snapshots, owner contact) and why;
  - how long it is kept (the live values from settings);
  - who can see it (roles), that exports are admin-only and audited;
  - a grievance contact (the site's admin, as text).
- Link it in the footer.

**Backup** (admin)
- "Download backup" streams a consistent copy of the database. Use `node:sqlite`'s
  `backup()` if this Node version has it; otherwise use `VACUUM INTO` a temporary file.
- The file is named `gate-backup_YYYY-MM-DD_HHmm.db` and the action is audited.

**LAN access**
- The server listens on `0.0.0.0` and prints the LAN URLs at start-up: "Open on your phone:
  http://192.168.x.x:3001".
- The README explains the port-3000 clash with the GA1400 receiver; use `PORT=3001`.
- `manifest.webmanifest`: name, theme colour, and a plain SVG icon (a simple barrier shape, no
  picture). No service worker.

**Done when:**
- Rush hour plays to the end with every banner correct and the Inside now panel moving.
- The purge dry-run count matches the actual purge.
- The backup opens with `node:sqlite` and has the right row counts.
- A phone on the same hotspot opens Live Gate and receives live reads.

### Phase 18: Final QA, performance, docs, viva kit

**Tests**
- Full `npm test`. Extend `tools/e2e.js` to cover passes, presence, manual open, settings and
  the purge dry-run.

**Load**
- A scratch script fills a throwaway database with 20,000 events over 30 days, using the fake
  clock and the real pipeline.
- History, Reports and Profile must each respond in under 300 ms.
- Check slow queries with `EXPLAIN QUERY PLAN` and add indexes through a migration.

**Manual checks**
- Keyboard only on every page.
- 320 px and 200% zoom.
- Chrome, Edge and Firefox.
- Windows contrast themes, a quick look.

**README update**
- Feature list.
- Screenshots: Deva adds these; leave placeholders.
- Architecture diagram as a Mermaid block.
- Accessibility statement: the target is WCAG 2.2 AA; say what was tested and the known gaps.
- Privacy statement.
- "Add a camera type in one file".
- An updated API table.

**`docs/DEMO.md`**
- A 6-minute viva script: what to click, and what to say at each step.

**Finish:** tag `v2.0` and push it.
