# Gamenote API

Gamenote API serves the [web](https://github.com/MarioBarisa/Gamenote) and
[mobile](https://github.com/MarioBarisa/GamenoteMobile) clients from the
[IGDB catalog](https://api-docs.igdb.com/). It runs as a single Node.js function
on Vercel with no npm dependencies.

## Optional game insights

See the [client guide](API.md) for request examples, units, cache behavior,
missing data and the Twitch and IGDB calls behind each route.

| GET | Use |
|---|---|
| `/api/games/:id/time-to-beat` | Average main, main with extras and completionist times in seconds |
| `/api/games/durations?ids=1942,1020` | Compare completion times for up to 25 games |
| `/api/games/:id/similar` | Related game cards in IGDB order |
| `/api/games/:id/insights?include=profile,media` | Engines, ratings and selected game metadata |
| `/api/games/batch?ids=1942,1020&include=releases,multiplayer` | Platform release and co-op data for up to 25 games |

## Existing client routes

All routes share the same authentication. Use `Authorization: Bearer <API_SECRET>`
or the existing `key` query parameter. Configure the secret on every deployment.

| Method & path | What it returns |
|---|---|
| `GET /api/health` | `{ "status": "ok" }` |
| `GET /api/games` | list/search with `search`, `page`, `page_size`, `dates`, `metacritic`, `ordering` |
| `GET /api/games/:id` | full game details |
| `GET /api/games/:id/screenshots` | `{ count, results: [{ id, image }] }` |
| `GET /api/games/:id/game-series` | `{ count, results: [{ id, name, released, background_image }] }` |
| `GET /api/games/match?title=…&year=2015` | migration helper → best IGDB id (optional) |

Filters and sorting on `/api/games`:

- `ordering=-metacritic \| -released \| -added \| metacritic \| released \| added`
- `dates=YYYY-MM-DD,YYYY-MM-DD`
- `metacritic=min,max` (min and/or max)

---

## Setup

### 1. Get IGDB credentials
1. Create a Twitch app at <https://dev.twitch.tv/console/apps> (set a localhost redirect).
2. The app gives you a **Client ID** and **Client Secret**; grant it the **IGDB API** access.

### 2. Environment variables
```
IGDB_CLIENT_ID=<your-igdb-client-id>
IGDB_CLIENT_SECRET=<your-igdb-client-secret>
API_SECRET=<your-api-secret>
```

`API_SECRET` is the shared secret your clients will send as their API key.

---

## Testing

Run `npm run check` and `npm test` with Node.js 22 or later. These offline checks
also run on pull requests and pushes to main. They need no credentials.

For a separate live smoke test, configure the three variables above in the
environment or an ignored local `.env` file. Then run the command below.

```bash
npm run smoke -- "The Witcher 3"
```

This invokes the router locally against Twitch OAuth and IGDB. The smoke test
uses real quota and does not deploy the service.

---

## Deploy to Vercel

```bash
vercel                       # link to a Vercel project
vercel env add API_SECRET production
vercel env add API_SECRET preview
vercel env add IGDB_CLIENT_ID production
vercel env add IGDB_CLIENT_SECRET production
vercel env add IGDB_CLIENT_ID preview
vercel env add IGDB_CLIENT_SECRET preview
vercel --prod
```

`vercel.json` routes every `/api/*` request to the single `api/index.js` function,
so the API lives at:

```
https://<your-project>.vercel.app/api
```

---

## Project layout

```
api/
  index.js                      single catch-all router (all endpoints)
  lib/
    igdb.js                     IGDB token manager + POST helper
    insights.js                 optional per-game and batch queries
    map.js                      IGDB object -> RAWG shape
    cache.js                    bounded LRU + TTL
    images.js                   IGDB CDN URL builders
    cors.js                     CORS + response helpers
    auth.js                     shared-secret auth
scripts/
  smoke.js                      live endpoint test harness
```

Routing is done inside `api/index.js` from the URL path (no reliance on Vercel's
dynamic-route param injection). `vercel.json` points one explicit route at it:
`^/api(/.*)?$` -> `api/index.js`.

## License

[PolyForm Noncommercial 1.0.0](LICENSE) covers the code. You may fork, modify, and self-host it for noncommercial use. Include the license or its URL and the required copyright notice when sharing copies.

## Copyright

**Brand and artwork** are excluded from the [code license](LICENSE). Mario Bariša reserves all rights to the Gamenote name, logo, Lea mascot, and original graphics. Derivative projects must use a different name and their own artwork. Third-party licenses still apply.

Copyright © 2026–2027 Mario Bariša

<p align="center">
  <img src="references/lea-wishlist.webp" width="138" alt="Lea holding a pixel heart">
</p>
