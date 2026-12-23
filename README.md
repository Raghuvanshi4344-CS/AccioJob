# Krikbuzz Live

A mobile-first live cricket centre built with React, Express, PostgreSQL, Socket.IO, and optional Redis pub/sub.

## Live demo

Try Krikbuzz Live: https://accio-job-seven.vercel.app

## Run locally

1. Copy `.env.example` to `.env`. Set a unique `JWT_SECRET` and a private admin password.
2. Start the database and Redis: `docker compose up -d`.
3. Install dependencies: `npm install`.
4. Start the API and web app: `npm run dev`.
5. Open `http://localhost:5173`. The API listens on `http://localhost:4000`.

The API initializes its schema and the `demo` match on startup. A server-side simulator stores a ball every 2.5 seconds. Set `REDIS_URL=` to run without Redis; with Redis enabled, persisted events are published to every API instance. Create an admin account using `ADMIN_EMAIL` and `ADMIN_PASSWORD` before starting the API.

## API contract

- `GET /api/health`
- `POST /api/auth/signup` (`email`, `password`, `name`) and `POST /api/auth/login` (`email`, `password`)
- `GET /api/matches`, `GET /api/matches/:id/balls?since=<seq>`
- Socket.IO WebSocket path `/ws?matchId=demo&since=<seq>`; ball events are ordered by persisted `seq`. The server queues live events while replaying history to avoid a replay/live race.
- `POST /api/matches/:id/predictions` (`innings`, `over`, `bucket`)
- `GET /api/matches/:id/leaderboard`
- `GET|POST /api/matches/:id/chat`
- `POST /api/matches/:id/ask` (`question`)
- Admin-only `POST /api/matches/:id/simulate`

Set `GEMINI_API_KEY` to enable Gemini-generated ball commentary and chat moderation. The live feed never waits for commentary generation: a grounded deterministic line is persisted and broadcast with the ball, then replaced asynchronously when Gemini responds. Without a key, short factual commentary and a local abuse filter keep the demo usable. Ask answers are generated directly from queried match data; unsupported questions are declined rather than passed to a model.

## Scaling notes

With `REDIS_URL` configured, Socket.IO event fan-out is backed by Redis pub/sub, and every instance also replays from PostgreSQL. At very high fan counts, use a managed Socket.IO-compatible gateway or shard match rooms, add Redis-backed rate limiting, and tune PostgreSQL connection pooling/read replicas. Ball rows are the durable sequence of record; Redis is transport, not storage.

## Checks

- `npm test` — domain tests for legal-ball scorecards, prediction scoring, and grounded answers.
- `npm run build` — production React build.
