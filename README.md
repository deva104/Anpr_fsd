# Gate Console

A web app for a housing-society or campus gate: number-plate reads come in from cameras or a
simulator, the app decides allow / block / review, shows it live to guards, keeps history and
drives a simulated barrier. Plain HTML, CSS and JavaScript on the frontend; Node.js, Express and
the built-in `node:sqlite` on the backend.

Full setup, architecture and demo steps are written in Phase 10. See `CLAUDE.md` for the design.

## Quick start

Requires Node.js 22.13 or newer (24 LTS recommended).

```
npm install
cp .env.example .env        # then set JWT_SECRET
npm run seed                # creates data/gate.db and prints the camera token once
npm start                   # http://localhost:3000
```

`npm run seed` is safe to run again. `npm run seed -- --rotate-token` gives the seeded camera a new
token and prints it.

The seeded logins `admin` / `admin123` and `guard` / `guard123` are for development only.
