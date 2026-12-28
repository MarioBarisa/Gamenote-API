# Gamenote catalog guide

The web and mobile clients can keep calling all six existing routes. New data
is opt-in. No database changes, data backfill or new credentials are required.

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
credentials out of URLs. Set `API_SECRET` on Vercel. Leaving it unset disables
the shared-secret check for local development.

- **Web** uses a Netlify proxy. Allow the new paths and the `ids` and `include`
  parameters there before enabling the features. Preserve the existing
  parameter length limit when splitting long ID lists.
- **Mobile** can call these paths directly in the hosted catalog mode. Local
  mode has its own IGDB adapter. It does not automatically inherit API features.
- **Both** can render the existing game page first. Load optional sections on
  demand and skip an unavailable section without discarding the base details.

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

## Network and cache behavior

All client routes use GET. On a cache miss the server sends a POST to the
listed [IGDB v4](https://api-docs.igdb.com/) resource. A cold or expiring
application token requires a separate POST to `https://id.twitch.tv/oauth2/token`.
Concurrent refreshes share one promise. An IGDB 401 triggers one renewal and
retry. Neither client calls Twitch OAuth through these endpoints directly.

| Client route under /api | IGDB resource | Maximum local TTL |
|---|---|---|
| `/health` | None, including OAuth | None |
| `/games` | `/v4/games` | 2 hours |
| `/games/match` | `/v4/games` | In-flight only |
| `/games/:id` | `/v4/games` | 48 hours |
| `/games/:id/screenshots` | `/v4/games` or cached detail screenshots | 7 days |
| `/games/:id/game-series` | `/v4/games`, including existing fallback lookups | 7 days |
| `/games/:id/time-to-beat`, `/games/durations` | `/v4/game_time_to_beats` | 24 hours |
| `/games/:id/similar` | `/v4/games` | 24 hours |
| `/games/:id/insights`, `/games/batch` | `/v4/games` | 6 hours |

Each warm instance limits the legacy cache to 512 entries and the optional
cache to 1,024 entries. Eviction removes the least recently used entry.
Cold starts and other instances can miss. IGDB starts are spaced by 350 ms,
with at most eight active data reads per instance. Multiple instances still
share the provider quota, so clients should back off after HTTP 429.

Offline tests verify request counts with fixtures, not production latency.

- 25 duration records take one cold data POST. Subsequent individual reads
  of those records need zero data POSTs while cached.
- Ten simultaneous identical similarity requests share one data POST.
- A successful detail lookup containing screenshots followed by a gallery
  lookup on the same instance needs one data POST instead of two. Parallel
  requests may still need both calls.
- Batches fetch only uncached IDs for the same set of groups. Order does
  not affect a group's cache key. Failed requests are never cached.

## Errors on the five new routes

| Status | Meaning |
|---|---|
| 400 | Invalid ID list or unsupported selection |
| 401 | Existing API secret check failed |
| 404 | Unknown route or no row for a single lookup. A time estimate can be absent even if the game exists. |
| 429 | Provider rate limit |
| 502 | Upstream failure or malformed response |
| 504 | Upstream request timed out |

Errors contain a `detail` string. Existing routes retain their established
status codes and empty-result fallbacks for compatibility.
