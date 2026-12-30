# Gamenote API V2

**30 December 2026** · [Release](https://github.com/MarioBarisa/Gamenote-API/pull/2) · [Previous production version](https://github.com/MarioBarisa/Gamenote-API/tree/a0a88e0c86b4cd0721a79d300264f3b458aaf9a2)

V2 keeps all six original routes and adds seven. Use **GET** under
`https://api.gamenote.eu/api` with `Authorization: Bearer <API_SECRET>`.
There is no `/v2` prefix. Replace `:id` with a numeric IGDB game ID.

## Endpoint quick reference

| GET path | JSON response | Version |
|---|---|---|
| `/health` | `{"status":"ok"}` checks the API process only. | Existing |
| `/games?search=Portal&page=1&page_size=20` | `{count,next,previous,results}` with title, cover, date, rating, genres and preview images. Count is the page size returned. | Existing |
| `/games/match?title=Portal&year=2007` | Best match as `{id,name,released,score}`. The year is optional. No match gives a null ID and score 0. | Existing |
| `/games/:id` | Game details including description, artwork, platforms, genres, companies and ratings. Add `?include=display` for extras. | Extended |
| `/games/:id/screenshots` | `{count,results}` with gallery images. | Existing |
| `/games/:id/game-series` | `{count,results}` with franchise and collection cards, newest first. | Existing |
| `/games/:id/overview` | `{game,screenshots}` in one response. Supports `?include=display`. | **New** |
| `/games/:id/time-to-beat` | `{id,main_seconds,main_extra_seconds,completionist_seconds,submissions}`. No record returns 404. | **New** |
| `/games/:id/similar` | `{count,results}` with up to 12 related games in IGDB order. | **New** |
| `/games/:id/insights?include=profile,media` | Game ID and [selected groups](#selected-metadata). Defaults to profile. Also supports multiplayer, releases, languages, editions and stores. | **New** |
| `/games/metadata?ids=1942,1020` | One `{id,game,screenshots}` per available game. | **New** |
| `/games/durations?ids=1942,1020` | Completion estimates and sample size per available game. | **New** |
| `/games/batch?ids=1942,1020&include=multiplayer,releases` | Game IDs and requested groups. Choose profile, multiplayer or releases, alone or together. | **New** |

All three `ids` routes accept 1–25 IDs and return `{count,results,missing}`.
Results preserve first occurrence order. Join by ID because missing records are listed separately.

**For a game screen**, start with [`/games/1942/overview?include=display`](#display-a-catalog-game-in-one-client-request).
One client request returns the game, gallery, profile, similar titles and IGDB completion estimates.
Keep `display` separate from saved game fields and personal hours. The current Web proxy needs to allow the new path and parameter.

**During imports**, V2 shares overlapping reads and prioritizes interactive requests over optional work.
Clients can mark bulk requests with `X-Gamenote-Work: import`. Existing calls need no changes.

<details>
<summary>Full reference, JSON examples, limits and failure handling</summary>

## Calling the API

Use the deployed base URL, a numeric IGDB game ID and the existing API secret.
Keep Twitch credentials on the server. A library row UUID or a Steam AppID
cannot substitute for a catalog ID.

```sh
curl -fsS -H "Authorization: Bearer $API_SECRET" \
  "$BASE_URL/api/games/1942/time-to-beat"
curl -fsS -H "Authorization: Bearer $API_SECRET" \
  "$BASE_URL/api/games/1942/similar"
curl -fsS -H "Authorization: Bearer $API_SECRET" \
  "$BASE_URL/api/games/1942/insights?include=profile,media,languages"
```

The existing `key` query parameter still works. Prefer the header to keep
credentials out of URLs. Set `API_SECRET` on Vercel. Without it, local development is open and Vercel requests fail closed.

- **Web** uses a Netlify proxy. Allow the new paths and the `ids` and `include`
  parameters there before enabling the features. See [rollout and measurements](OPERATIONS.md) for the 274-character exception.
- **Mobile** can call these paths directly in the hosted catalog mode. Local
  mode has its own IGDB adapter. It does not automatically inherit API features.
- **Both** can render the existing game page first. Load optional sections on
  demand and skip an unavailable section without discarding the base details.

The [Web](integration/web.patch) and [Mobile](integration/mobile.patch)
proposals are separate client changes. They preserve previous results during
a temporary search failure. The deployed apps do not acquire that behavior
by updating this API alone.

## Display a catalog game in one client request

Use `GET /api/games/1942?include=display` for the existing detail route.
The response has every original game field plus **one** property named
`display`. For a screen that needs the gallery, prefer
`GET /api/games/1942/overview?include=display`. This returns
`{game, screenshots, display}`. The object under `game` is unchanged.

```sh
curl -fsS -H "Authorization: Bearer $API_SECRET" \
  "$BASE_URL/api/games/1942/overview?include=display"
```

The following is just the extra property. Values are illustrative.

```json
{
  "display": {
    "profile": {
      "engines": [{"id":12,"name":"Example Engine"}],
      "modes": [], "perspectives": [], "themes": [], "platforms": [],
      "type": "Main Game",
      "ratings": {"critics":86,"critics_count":24,"players":90,"players_count":310}
    },
    "similar": {"count":0,"results":[]},
    "time_to_beat": {
      "id":1942,"main_seconds":10800,"main_extra_seconds":18000,
      "completionist_seconds":36000,"submissions":42
    },
    "unavailable": []
  }
}
```

- `display` selects `profile,similar,time-to-beat`. Choose a subset such as
  `include=profile,similar` or add any [metadata group](#selected-metadata)
  such as `include=display,media`. Unselected sections stay out of the response.
  Selection names are case-sensitive. Duplicate names inside a list cost nothing.
- A confirmed lack of time estimates returns `time_to_beat: null`. No
  recommendations returns `similar: {count:0,results:[]}`. If a section
  fails temporarily, its value is `null` and `unavailable` lists its selection
  name, for example `["time-to-beat"]`. Keep the game on screen. Once the
  base is available, supplemental queries get up to 1.5 s within the
  overall deadline. An explicit expanded request that cannot obtain the
  game returns an error. A missing game returns 404 without a duration read.
- Without `include`, the API issues no new queries for screen data. Loading
  the home page, searching, matching, importing, saving and reading the
  library need no changes. The server cannot infer the purpose of two
  identical requests. Only ask for display when showing a catalog game.
  Pass the original fields to existing save mappers. Keep `display` in
  screen state. Never copy completion estimates into personal `play_time`.
- Web's current Netlify proxy rejects `include`. A future Web release can
  allow it specifically for numeric game details, then render the new fields.
  For the combined version, allow the `overview` path too. The Mobile hosted
  client can send the query directly and should keep the selected sections
  distinct from its existing ID-only detail cache. Neither client displays
  these sections automatically after the API upgrade.

## Completion time

`GET /api/games/:id/time-to-beat` returns the following shape. Values here
and below are illustrative.

```json
{
  "id": 1942,
  "main_seconds": 10800,
  "main_extra_seconds": 18000,
  "completionist_seconds": 36000,
  "submissions": 42
}
```

[IGDB Game Time To Beat](https://api-docs.igdb.com/#game-time-to-beat)
provides the averages. These are independent of HowLongToBeat.com and the
player's logged hours. The fields correspond to IGDB's `hastily` (credits),
`normally` (some extras), `completely` (100%) and `count`. Divide seconds by
3,600 for hours. Absent or nonpositive times become `null`. Show the sample
size when known. A missing estimate does not mean a game takes zero hours.

`GET /api/games/durations?ids=1942,1020` returns a batch of the same records.
For a weekend picker, filter games with known positive `main_seconds` against
the available time. Do not subtract personal playtime to predict remaining time.

## Similar games

`GET /api/games/:id/similar` returns up to 12 cards from
[IGDB similar_games](https://api-docs.igdb.com/#game) in provider order.

```json
{
  "count": 1,
  "results": [
    { "id": 1020, "name": "Example", "released": "2022-05-10", "background_image": null }
  ]
}
```

Dates and images may be null. The response excludes the source ID, duplicate
IDs, unnamed cards and cards explicitly marked Erotic or Adults Only. Apply
client content settings too, since IGDB classifications can be incomplete.
Join by catalog ID on the client to show owned and wishlist badges. A known
game with no recommendations returns a successful empty list.

## Selected metadata

`GET /api/games/:id/insights?include=profile,multiplayer,releases`

The response contains the game `id` and one property for each selected group.
Omitting `include` selects only `profile`. Select additional groups explicitly.
The example shows one group, including an engine and distinct rating sources.

```json
{
  "id": 1942,
  "profile": {
    "engines": [{ "id": 12, "name": "Example Engine" }],
    "modes": [], "perspectives": [], "themes": [], "platforms": [],
    "type": "Main Game",
    "ratings": { "critics": 86, "critics_count": 24, "players": 90, "players_count": 310 }
  }
}
```

| Group | Data and client use |
|---|---|
| `profile` | Named lists contain IGDB IDs and names. Platforms retain original names. Critic aggregates and user averages use a 0–100 scale. Neither is guaranteed to be Metacritic. The old `metacritic` field retains its historical fallback. |
| `multiplayer` | Per-platform records with `platform`, `campaigncoop`, `offlinecoop`, `offlinecoopmax`, `onlinecoop`, `onlinecoopmax`, `offlinemax`, `onlinemax`, `splitscreen`, `splitscreenonline`, `lancoop` and `dropin`. Compare platforms before suggesting a game. Cross-play is not implied. |
| `releases` | Records with `platform`, `region`, `status`, `format`, `label`, `year`, `month`, `day`. Use the human label and format for tentative or partial dates. |
| `languages` | Records with `name`, `locale`, `support`. Distinguish subtitles, audio and interface support. |
| `media` | `cover_hd` URL, `artworks` and `screenshots` URL arrays and `videos` with `name` and `youtube_id`. Open a video on demand. Some videos are gameplay rather than trailers. |
| `editions` | `parent_id`, `version_parent_id` and card lists for `dlcs`, `expansions`, `standalone_expansions`, `remakes` and `remasters`. |
| `stores` | Available HTTPS links as `{store, url}` for Steam, PlayStation, Xbox, Nintendo, GOG and Epic. No regional pricing or ownership information. |

Unknown values are nullable. Missing relationships produce empty arrays. An
unreported feature is different from an explicit `false`.

## Batch reads

`GET /api/games/batch?ids=1942,1020&include=multiplayer,releases` supports
`profile`, `multiplayer` and `releases`. The duration batch uses its own route.
Both batch routes accept 1–25 comma-separated positive decimal IDs (up to 10
digits each). Split larger collections. Results follow first occurrence order.
Duplicate IDs count toward the input limit but appear once in the response.

```json
{
  "count": 1,
  "results": [{ "id": 1942, "multiplayer": [], "releases": [] }],
  "missing": [1020]
}
```

`count` counts returned records. `missing` contains IDs with no record for the
requested data. If every ID is missing, the batch still returns HTTP 200.

## Search, first display and import

All paths below start with `/api`. Use GET with an optional trailing slash.
Only the query names documented for the route and the legacy `key` are accepted.
Send each once. Both client and catalog IDs must be distinguished from account
identifiers. New paths, expanded reads and batch IDs use `[1-9][0-9]{0,9}`.
Original detail, gallery and series links also accept leading zeros in
positive safe integers up to 80 decimal digits. Match titles accept up to
250 UTF-16 code units. Direct searches accept up to 2,048 and Web's proxy
allows 250. Tabs and line breaks in pasted search text and titles become
spaces. Other ASCII control characters are rejected. The batch limit is 25 input
IDs including duplicates, at most 274 characters excluding URL encoding.
Group selections are case-sensitive, comma-separated and at most 100 characters.

```sh
get_catalog() {
  curl -sS -H "Authorization: Bearer $API_SECRET" "$BASE_URL/api/$1"
}
get_catalog health
get_catalog 'games?search=Example&page=1&page_size=20'
get_catalog 'games?dates=2025-01-01,2025-12-31&ordering=-metacritic&metacritic=75,100'
get_catalog 'games/match?title=Example&year=2025'
get_catalog games/1942
get_catalog 'games/1942?include=display'
get_catalog 'games/1942/overview?include=profile,similar'
get_catalog games/1942/screenshots
get_catalog games/1942/game-series
get_catalog games/1942/overview
get_catalog 'games/metadata?ids=1942,1020'
get_catalog 'games/durations?ids=1942,1020'
get_catalog 'games/batch?ids=1942,1020&include=releases,multiplayer'
```

- `/health` returns `{"status":"ok"}`. It checks only the process.
- `/games` takes optional nonblank `search`, positive `page` (default 1, seven digits max),
  `page_size` (default 20, one to three positive decimal digits, capped at 40),
  `dates` (two comma-separated ISO calendar dates, inclusive UTC midnights),
  `metacritic` (minimum and optional comma-separated maximum, integers 0–100),
  and `ordering` (`released`, `added` or `metacritic`, prefix `-` for descending).
  Added uses IGDB hypes. The score filter uses critic aggregates. Prefer search
  relevance without a sort when searching by title. Count is the page length.
  Both navigation fields remain null even when more results exist.

```json
{"count":1,"next":null,"previous":null,"results":[{"id":1942,"name":"Example","background_image":null,"released":"2025-01-01","metacritic":79,"genres":[],"short_screenshots":[]}]}
```

- `/games/match` takes a required nonblank `title` and optional four-digit `year`.
  A Web migration may supply a release prefix like `TBD`. A prefix of up
  to four characters is ignored unless all four characters are digits.
  Example result `{"id":1942,"name":"Example","released":"2025-01-01","score":4.79}`.
  A failed match has null ID, name and release and score 0. Review ambiguous
  editions manually. Scores are heuristic and can exceed 1.
- `/games/:id/overview` combines the unchanged `/games/:id` body under
  `game` with the unchanged `/games/:id/screenshots` body under `screenshots`.
  Use it for preview, details and save. Without `include` no optional group
  is loaded. Series always uses its own path.
  The example includes all legacy game fields.

```json
{
  "game": {
    "id": 1942, "name": "Example", "released": "2025-01-01", "metacritic": 79,
    "background_image": null,
    "background_image_additional": "https://images.igdb.com/igdb/image/upload/t_1080p/pic.jpg",
    "description_raw": "Summary", "description": "Summary", "website": "",
    "esrb_rating": null, "genres": [], "publishers": [], "developers": [],
    "platforms": [{"platform":{"id":6,"name":"PC"}}],
    "achievements_count": 0, "parent_achievements": []
  },
  "screenshots": {
    "count": 1,
    "results": [{"id":9,"image":"https://images.igdb.com/igdb/image/upload/t_1080p/pic.jpg"}]
  }
}
```

Dates use UTC YYYY-MM-DD or null. Covers, secondary images, ESRB and scores
can be null. ESRB, when present, has id, slug and name. Companies and genres
have id and name. Legacy platforms use client names including PC, Xbox Series
X/S and Other. The legacy score rounds critic rating or falls back to player
rating. Missing descriptions and website use empty strings. An empty gallery
returns count 0 and an empty array. An omitted expansion can reuse a fresh
gallery or display as empty without establishing a cached absence.
Legacy details can still cache the game alone for six hours. A malformed
image fails the combined read with 502. A legacy reader of the same valid
game still gets its normal 200 body. No incomplete gallery is cached.
The original screenshots route can return usable URLs even when the
provider has omitted some screenshot IDs. An invalid ID is left out.
If any expansion in a batch is malformed, the batch fails without publishing
partial results or missing IDs. Preserve saved images on empty or failed
refresh until verified.

- `/games/:id/game-series` returns the same card shape as similar games,
  sorted newest first with unknown dates last. The expanded list can include
  the current game. Empty series and galleries return `{"count":0,"results":[]}`.
- `/games/metadata?ids=1942,1020` wraps each overview with its ID.
  The first occurrence determines order in each array. Only uncached IDs
  without an active read enter one sorted query with an explicit limit.
  A concurrent lookup can join an existing query. No search cards are promoted
  to details. A complete empty result returns all requested IDs in `missing`.

```json
{
  "count": 1,
  "results": [{
    "id": 1942,
    "game": {
      "id":1942,"name":"Example","released":null,"metacritic":null,
      "background_image":null,"background_image_additional":null,
      "description_raw":"","description":"","website":"","esrb_rating":null,
      "genres":[],"publishers":[],"developers":[],"platforms":[],
      "achievements_count":0,"parent_achievements":[]
    },
    "screenshots":{"count":0,"results":[]}
  }],
  "missing":[1020]
}
```

Only a successful full HTTP 200 array with unique in-scope IDs establishes
missing records. Partial HTTP responses, invalid JSON and invalid rows fail
the request. A syntactically valid 200 silently omitting rows has no independent
completeness marker. Never delete library data on the strength of `missing`.

## Requests, freshness and errors

A fresh hit costs zero IGDB calls. Counts exclude OAuth. Each data attempt
is a POST under `https://api.igdb.com/v4/`. A cold, expiring or rejected
token requires a separate POST to `https://id.twitch.tv/oauth2/token`.
Concurrent refreshes share work. Each rejected data query can retry once
after 401, subject to the same deadline and a new permit.

| GET under /api | Resource | Cold / fresh POSTs | Fresh / maximum age | Failure without usable data |
|---|---|---|---|---|
| /health | none | 0 / 0 | none | process only |
| /games | games | 1 / 0 | 10 / 30 min | empty page 200 |
| /games/match | games | 1 / 0 | 1 / 6 h for positive match | unmatched 200 |
| /games/:id | games | 1 / 0 | 6 / 24 h | 404 |
| /games/:id/screenshots | games | 1 / 0 | 6 / 24 h | empty 200 |
| /games/:id/game-series | games | 1–3 / 0 | 12 / 24 h | empty 200 |
| /games/:id/overview | games | 1 / 0 | 6 / 24 h | explicit error |
| /games/:id or /overview with `include=display` | games + game_time_to_beats | 2 / 0 by default | per section | explicit base error or partial display |
| /games/metadata | games | 1 / 0 | 6 / 24 h per ID | explicit error |
| /games/:id/time-to-beat | game_time_to_beats | 1 / 0 | 12 / 24 h | explicit error |
| /games/durations | game_time_to_beats | 1 / 0 | 12 / 24 h | explicit error |
| /games/:id/similar | games | 1 / 0 | 12 / 24 h | explicit error |
| /games/:id/insights | games | 1 / 0 | 2 / 6 h | explicit error |
| /games/batch | games | 1 / 0 | 2 / 6 h | explicit error |

For a cold display the default path selects all game fields in one POST
and looks up completion time separately. Omitting `time-to-beat` removes
the second POST. A base refresh, an in-flight base read or an enabled
regional cache can separate the base and optional game queries (up to
three data POSTs including duration). A fully warm display costs zero.
An expanded response never becomes a stored game. The API caches only
its regular base projection and individual sections.

Series can read relationship IDs and then games if expansion is empty.
A standalone gallery can reuse a complete detail expansion, including an
active one. An older regional expansion cannot replace a newer complete
local gallery. Details with omitted galleries may require another read. Missing
detail and optional records are cached locally for two minutes. Failed reads
never supply negative entries. A successful empty search or series is a page.
Freshness expires before the hard limit to allow stale data during failures.

## Priority and recovery

| Class | Default calls | Scheduling |
|---|---|---|
| Search | List and search | Foreground, up to 8 s queued |
| Interactive | Details, overview | Foreground, up to 6 s queued |
| Secondary | Match, screenshots, series, optional game fields, single duration | Shared turns, up to 8 s queued |
| Background | Metadata, batch, durations, explicitly tagged imports | Up to 2 s queued and at most one start per second in the coordination scope |

An importer can send `X-Gamenote-Work: import` on shared routes for the
entire lookup, including title search and details. It only lowers priority.
Other values do nothing. Old untagged imports on the same route as a person
searching are indistinguishable. A reader joining a running request shares
its result and original priority. No extra call is made to raise priority.

OPTIONS returns 204 without credentials. Send an optional `X-Gamenote-Client`
such as `web/1.2.3` or `mobile/2.0`. JSON responses are private, no-store.
Legacy synthetic responses carry `X-Gamenote-Fallback: 1`. Never save or proxy-cache
them, including a synthetic detail 404. Errors with explicit statuses carry
a detail string such as `{"detail":"Catalog temporarily unavailable"}`.

| Status | Meaning |
|---|---|
| 400 | Invalid ID, filter, repeated parameter or unsupported selection |
| 401 | API secret missing or rejected, independent of upstream OAuth |
| 404 | Unknown route or confirmed single-record absence, subject to the legacy fallback header |
| 405 | Unsupported method |
| 429 | Provider limit or pause |
| 502 | Invalid or oversized response, repeated upstream 401 or other provider failure |
| 503 | Admission rejected, coordinator or provider unavailable, or missing server configuration |
| 504 | Deadline expired |

Check the exposed `X-Gamenote-Fallback` header before checking status or
saving a response. On a marked response, keep the previous results and
offer a retry. Honor `Retry-After` in seconds when provided. An unmarked
successful empty page is valid. In a library import, pause only unfinished
work and add small client jitter after the requested delay. Do not write
absences, replace saved galleries or clear user data on transport failure.
The Web proposal converts a legacy fallback to a temporary error at the
Netlify boundary and forwards the retry delay. Direct API callers retain
the documented status and JSON.
See [operations](OPERATIONS.md) for configuration, verification and rollout.

</details>
