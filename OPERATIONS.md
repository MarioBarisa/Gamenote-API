# Catalog deployment and verification

## Local review of PR 1

On December 29, 2026 [PR 1](https://github.com/MarioBarisa/Gamenote-API/pull/1)
by MarioBarisa was open, mergeable into main, with no review threads or
outstanding human comments. Vercel, Vercel Preview Comments and contracts
reported success on the single commit. Those results apply only to that SHA.

| Reference | Commit |
|---|---|
| main, origin/main, merge base and refs/review/pr1-base | a0a88e0c86b4cd0721a79d300264f3b458aaf9a2 |
| feat/igdb-game-insights and refs/review/pr1-head | 48b807591bc028df3a588b2ec15e69246b6fad67 |
| Filtered snapshot on catalog-candidate | ad93d964443d5b71b65eb706ed9dcfe54d6308ca |
| First corrected candidate | 79580a4661ac6b7da8fb3774d0e8d7a977365102 |

The binary full-index patch contained 14 of 15 paths. Its only tree difference
from the PR is README.md. Both ends of copies and renames were considered.
The source commit is outside the ancestry. The separate project overview in
114ceb7 restores the PR footer and uses the same banners as both apps. The WebP matches the mobile resource
and the PolyForm Noncommercial 1.0.0 license including its required notice
matches both clients byte-for-byte. The PR added no npm dependencies.
The local target has no merge commit. The original remains open because
the following failures persist on its branch.

| Severity | Evidence and consequence | Local change |
|---|---|---|
| Blocking | api/lib/insights.js ignored unrelated rows. Requesting 12 and receiving 15 produced a false missing 12 with status 200. | Validate membership and uniqueness before publishing. |
| Blocking | api/index.js seeded the gallery from an image with image_id but no ID. The next request returned an invalid card without another read. | Require valid images and protect the gallery from incomplete expansions. |
| High under load | api/lib/igdb.js chained unlimited waiters, had separate OAuth timeouts and no shared 429 pause. | Bound admission, share cancellation and account for every attempt. |
| Medium | api/index.js accepted unknown ID suffixes, combined separate relation ID spaces and discarded Unicode in match scoring. | Explicit routes, independent predicates, Unicode and versioned match keys. |
| Medium | Legacy empty fallback pages could be cached by a proxy. | No-store plus an explicit signal. Update the proxy before relying on it. |

Base syntax passed. Four legacy tests passed against an isolated copy of main.
All 16 PR tests passed on the allowed snapshot. Both integrity tests failed
there and all 18 passed after correction. The transport recovery test retains
its original success assertions after the new pause and checks zero extra
attempts during that pause. See [API contracts](API.md).

## Second review of the ten commits through 9a1411d

| Commits | Recheck and outcome |
|---|---|
| ad93d96, 79580a4 | Verified filtered content and integrity tests. Standalone galleries also reject wrong game IDs. The legacy fixture now supplies the requested 920 instead of 23. Its response assertion is unchanged. |
| b95df8e, 3cc244c | Backoff now covers token acquisition even when a rejected body cannot be cancelled. Queue admission accounts for earlier starts and rechecks expiry at dispatch. |
| 7b504c1, 4d6a28a, e2b6383 | Details, galleries and imports prefer newer images. Missing games invalidate earlier gallery entries. Slow duration batches cannot replace newer hits with missing records. Malformed L2 entries affect just their own key. |
| e843d1f | Reader cancellation no longer opens the outage circuit. Successful grants now move the next local reservation forward to account for varying Redis delays. |
| 1a6320b, 9a1411d | Split search and import success latency, check each imported ID and exercise recovery separately. Updated results below. |

## Run locally

Use Node 22 or later. CI uses Node 22. The only direct production dependency,
@vercel/functions 4.0.8, provides the supported CommonJS Runtime Cache entry
point. The lockfile fixes its dependency tree. Upstash uses native fetch.
Keep the existing single CommonJS handler and vercel.json rewrite.

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run compare
npm run test:redis
```

Install dependencies in a clean disposable copy for a pristine verification.
The standard GitHub checks run installation, syntax and offline contracts.
The tests substitute external calls and block unexpected fetches. The last
two commands are separate timing experiments. Comparison needs the full Git
history with the filtered snapshot. Redis verification needs redis-server and
redis-cli (tested with 7.2.7), a local Unix socket and loopback HTTP. It
spawns a disposable server without persistence. No provider account is used.

For local HTTP development use the existing Vercel CLI workflow
(`vercel dev` with local settings). For a real credentialed router check,
use `npm run smoke -- "Example"` with a known title and available quota.
Smoke loads local .env, calls real Twitch and IGDB outside simulation and
bypasses Vercel routing and Netlify. Never load-test those services.

| Variable | Type and default | Action |
|---|---|---|
| IGDB_CLIENT_ID, IGDB_CLIENT_SECRET | Server strings, unset | Required for live reads. Use a single application. |
| API_SECRET | Shared string, unset | Set on the server. With VERCEL present an unset secret rejects access. Local development without it is open. |
| VERCEL, VERCEL_ENV, CI | Platform flags | Preview and CI=true simulate data by default. Keep preview separate. |
| CATALOG_LIVE | String 1, off by default | Override simulation only for an authorized live check with the same coordination domain. Normal production uses live data. |
| CATALOG_METRICS | String 1, off | Emit sanitized per-request JSON to aggregate. Remove to disable. |
| CATALOG_L2 | String 1, off | Enable regional detail reads and writes. Remove to fall back to L1. |
| IGDB_COORDINATION | local by default, or redis | Use redis on every live deployment sharing the credential. Other nonempty values fail closed. |
| UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN | Server strings, unset | Required only in redis mode. Use the regional primary HTTPS endpoint on upstash.io and a write-capable token. |

## Read path and recovery

1. Only a client or proxy hit avoids a Vercel invocation. Auth and OPTIONS
   precede L1. api/lib/request.js shares jobs with independent subscribers.
   The final departure aborts the upstream signal. A nine-second reader
   deadline covers all series lookups, OAuth, admission, retries and bodies.
   Jobs also have their own nine-second caps. One new reader cannot renew them.
2. api/lib/cache.js uses two LRU budgets of 512 and 1,024 entries, 12 MiB of
   serialized keys and values each. Measure heap separately. api/lib/details.js
   joins overlapping requests per game. api/lib/catalogCache.js stores only
   successful full detail rows with images or an explicit empty gallery.
   The same schema, fetchedAt, freshUntil and hardUntil travel with the data.
   Age starts conservatively before the fetch. L2 revalidates the row.
   The 1,900,000-byte cap leaves headroom. Errors or a 150 ms SDK wait trigger
   a 30 s bypass. The SDK has no per-operation cancellation hook. An outstanding
   operation can finish later. Different processes may miss concurrently.
   No distributed read lock or L2 for search and bulk imports. A 25-item
   read and refill would take at least 25 reads and 25 writes for small records.
3. Before any data permit, api/lib/igdb.js prepares OAuth once per process,
   using expires_in with a 10 s margin. No OAuth token enters a catalog record.
   A late 401 cannot discard a newer token. Track refresh frequency, since the
   [IGDB FAQ](https://api-docs.igdb.com/#technical-related-faq) documents 25
   active tokens and up to 60 days. Consider a private shared token and
   refresh lock only if cold starts cause churn.
4. api/lib/queue.js allows six interactive and two metadata waiters for
   800 and 2,000 ms respectively. These are upper bounds. If even the
   earliest projected slot misses the deadline, return backpressure early.
   The transport also bounds work waiting
   for tokens. The local scheduler allows up to eight active reads with
   310 ms spacing. Metadata starts at most once per second and gets a turn
   after three interactive starts when eligible. Interactive work can preempt
   waiting imports. Retry rejected imports later. Local limits do not
   guarantee the [shared 4/s and eight open limits](https://api-docs.igdb.com/#rate-limits).
5. In redis mode, api/lib/permit.js makes one atomic acquisition attempt.
   A single application-derived key holds at most seven 11 s leases,
   the next start, import eligibility and pause. Server TIME determines
   expiry. A 280 ms gap leaves 120 ms over four intervals. A grant taking
   over 90 ms is discarded. Network arrival times can still differ.
   Release only the owned UUID after reading or cancelling the body, even
   after a 401. On a lost response the lease expires. A Redis call has a
   400 ms cap. Check [EVAL](https://upstash.com/docs/redis/commands/scripting/eval),
   [TIME](https://upstash.com/docs/redis/commands/server/time) and
   [consistency](https://upstash.com/docs/redis/features/consistency) on the
   actual regional service before enabling it. A primary failover or key
   eviction can lose state. Avoid read replicas and eviction.
6. On 429 honor Retry-After or start at two seconds with exponential backoff
   and jitter. Release extends the global pause without shortening it.
   No automatic replay. On Redis outage or unknown permission, serve eligible
   cache data, pause imports and return explicit unavailability or the legacy
   fallback. A failed release cannot guarantee propagation of the pause.
   Keep the coordinator enabled during outages. Switch all deployments to
   local mode only as a deliberate rollback with reduced traffic and monitoring.

## Quota planning

Check team usage before rollout. [Hobby](https://vercel.com/docs/plans/hobby)
and [pricing](https://vercel.com/docs/pricing) list separate monthly million
invocation and CDN request allowances, 4 active CPU hours, 360 GB-hours,
10 GB origin and 100 GB data transfer. Count preflights and failures.
Verify region and [Fluid Compute](https://vercel.com/docs/functions/usage-and-pricing)
with measured latency. Shared memory can still be billed during I/O.
[Runtime Cache](https://vercel.com/docs/runtime-cache) has 1M read and
200K write units of 8 KB and a 2 MB item limit. The API guards at 4 MB
below the [4.5 MB response limit](https://vercel.com/docs/functions/limitations).
Use smaller batches on large galleries.

[Upstash Free](https://upstash.com/pricing/redis) lists 500K commands,
250 MB and 10 GB bandwidth. Under [script billing](https://upstash.com/docs/redis/overall/billing),
an accepted attempt costs four commands on acquisition and four on release
(EVAL, TIME, GET, SET each time). A denial costs three. Late releases and
retries count too. A single SET with expiry costs one but cannot cap slow
bodies. Two denied attempts alone would cost six, so return Retry-After
after the first. At 300K monthly invocations and 0.15 attempts per call,
45K attempts cost 360K commands before denials. This already exceeds 70%.
These are projections without a daily-user guarantee.

At projected 70% of any allowance, break down expensive routes, successful
screens and import share. At 80%, cut background refresh and import frequency.
If L2 pauses, expect more misses. If Redis runs out, keep the fail-closed
path. For sustained IGDB pressure ask about an official increase or
[data dumps](https://api-docs.igdb.com/#data-dumps). Multi-query allows
[ten subqueries](https://api-docs.igdb.com/#multi-query) without implying
a quota multiplier.

The [IGDB FAQ](https://api-docs.igdb.com/#business-related-faq) encourages
local caching. Treat 24 hours as an engineering ceiling. Confirm applicable
[Twitch terms](https://legal.twitch.com/en/legal/developer-agreement/),
permanent library rights and exceptions separately. Preserve user records.
Before monetization review the repository license, [Vercel Hobby terms](https://vercel.com/legal/terms)
and [IGDB partnership and attribution](https://api-docs.igdb.com/#partnership).

## Local results

Node 22.24.0, local-mode comparison after 612fbc5 with the script committed
in ed7cf34. Redis and clean-install tests include the grant timing change in
ed7cf34. All 48 offline tests passed. The two-process L2 test transfers a shared fixture
snapshot to a child through the real CommonJS SDK context. The child made
no network calls. It does not measure Vercel hit rates. A small successful
second-process hit models one read unit for one avoided POST plus one
initial write. Reconcile estimates with Usage including actual serialized size.

The comparison uses one process, one warm-up detail per version, 20 ms mock
data responses, no OAuth delay, six distinct games per client with one
screenshot, then six repeats. Screens start two seconds apart. Each run
covers expansion, empty series and both fallback queries twice. Web waits
for detail then starts gallery and series. Mobile starts all three together.
Overview defers series. Each sample measures the whole simulated sequence.
Times are milliseconds rounded to integers. With six samples p95 and p99
both reflect the slowest screen.

| Version and client | HTTP successes per pass | Cold POSTs per scenario | Cold p50 / p95 / p99 | Warm p50 / p95 / p99 | Cold pre-send p95 | JSON bytes per pass |
|---|---:|---|---|---|---:|---:|
| PR web | 18 | 2 / 3 / 4 | 723 / 1076 / 1076 | 0 / 0 / 0 | 331 | 3084 |
| PR mobile | 18 | 3 / 4 / 5 | 1074 / 1426 / 1426 | 0 / 0 / 0 | 702 | 3084 |
| Candidate web | 18 | 2 / 3 / 4 | 644 / 955 / 955 | 1 / 1 / 1 | 290 | 3084 |
| Candidate mobile | 18 | 2 / 3 / 4 | 643 / 955 / 955 | 1 / 1 / 1 | 602 | 3084 |
| Overview | 6 | 1 / 1 / 1 | 22 / 22 / 22 | 0 / 0 / 0 | 1 | 2832 |

Every warm pass made zero POSTs. Cold peak concurrency was one with these
short responses. No screen requests were rejected. Pre-send time includes
routing and admission since request start or the last provider response.
Actual cumulative queue p95 from the new API was 868 ms web, 891 ms mobile
and 0 ms overview. A series can wait in multiple queues. No provider 429
was injected in the screen comparison.

- Four serial batches of 25 known games yielded four successes, four POSTs,
  48,848 bytes, p50/95/99 of 1000/1002/1002 ms and queue p95 of 978 ms.
  This excludes series. Refreshing each series can add 100 client requests
  and up to 300 provider reads. Unknown titles cost extra.

### Twenty searches and ten simultaneous imports

Each account starts with four batches of 25 distinct games. The first
experiment keeps the four synchronized rounds and fixed account order.
There is one outstanding batch per account. Failed batches stay at the
front of each list. A second experiment resumes only remaining IDs, rotating
through the lists one batch at a time. It also simulates explicit confirmation
of the remaining searches. No automatic retries or account scheduler were
added to the API. Real clients must implement pacing and respect Retry-After.

| Local phase | HTTP | Successful searches / batches | Fallbacks / 503 | POSTs | p50 / p95 / p99 ms | Queue p95 ms |
|---|---:|---|---|---:|---|---:|
| Synchronized | 60 | 3 / 8 | 17 / 32 | 11 | 18 / 1025 / 1976 | 1001 |
| Paced resume | 49 | 17 / 32 | 0 / 0 | 49 | 690 / 1002 / 1003 | 979 |

The first 800 ms can fit starts at 0, 310 and 620 ms. Search fallback
responses still carry HTTP 200. Only two accounts got through in the
synchronized burst. The same 49 of 60 requests were shed as before the
review. Queue p95 fell from 1939 to 1001 ms. This includes fast rejections.
Successful search and batch p95 were 664 and 1976 ms respectively. The
burst returned 100,720 bytes and left 800 games. Do not equate admission
control with adequate capacity for synchronized imports.

The paced phase took 31.364 s and returned 394,932 bytes. Its successful
search and batch p95 were 311 and 1002 ms. Both phases peaked at one open
provider request. All ten accounts finished across the two phases. The
harness checks that all 1,000 IDs were returned exactly once, in requested
order within each batch. Independent users may still collide. This models
an orderly resumption and does not guarantee fairness between accounts.

The deterministic comparison schedules 400 arrivals 275 ms apart, an 800 ms
queue and 0–89 ms receiver jitter. Command projections assume one successful
acquisition and release per start. Local queue rejections cost zero commands.

| Policy | Starts/s | Wait p95 ms | Rejected | Peak in 1 s | Modeled commands |
|---|---:|---:|---:|---:|---:|
| 350 ms | 2.86 | 800 | 84 | 3 | 2528 |
| 310 ms | 3.23 | 790 | 43 | 4 | 2856 |
| 280 ms | 3.57 | 785 | 5 | 4 | 3160 |
| Four starts per rolling 1120 ms | 3.57 | 785 | 5 | 4 | 3160 |

Choose even 280 ms global spacing for the same modeled throughput with one
timestamp. Keep 310 ms locally for the original minimum spacing test and
additional margin when no shared enforcement exists. Four independent Node
workers ran the actual Lua through redis-cli with mocked REST delivery and a
real loopback receiver. A fifth worker exited holding a lease. Its ID expired.
The test exercised a delayed grant, unrelated releases, import eligibility,
pause extension, starts across second boundaries and bodies held 2.9 seconds.
The Node 22 run received 32 sends with nine rejected or late requests, peak
four per sliding second and seven open. Script accounting including the
lost lease was 292 commands excluding setup and diagnostic probes. The fast
phase delivered 15 of 16 at 3.15 starts/s. The 295 ms generator interval,
CLI overhead and a missed slot left this below 3.5/s. Keep the safety margin
until regional round-trip and arrival jitter are known. Neither simulation
establishes production latency or capacity. A separate 429 probe after
the measured load confirmed that a second process made no HTTP attempt
during the pause, then succeeded after expiry. No active leases remained.

## Adoption after the owner's push

Existing clients immediately benefit from shared reads, match reuse,
bounded work and reduced redundant gallery loads on one instance.
Their number of HTTP requests does not change until client adoption.

- Web: in netlify/functions/lib/_appApi.js allow explicit paths and per-route
  parameters. The current allowlist omits ids and include. Validate ids with
  the API grammar through 274 characters or split batches. Keep other values
  within 250. Normalize parameter order without secrets. Keep result order.
  Skip fallback responses in the existing 200-entry five-minute cache.
  Forward status, fallback and Retry-After through netlify/functions/app-api.js
  and src/services/appApi.js. Its 12 s timeout must exceed the API deadline.
  Add getOverview in src/services/gamesApi.js for ApiGameDetails.vue,
  SharedGameView.vue and PublicLibrary.vue. Load series near its section.
  Keep explicit confirmation in AddGame.vue. Page count may stop at 20.
  A future optional hasMore contract could fetch an extra row.
- Mobile: extend Gamenote/services/gamesApi.ts shared reads and the current
  roughly 12-entry, 15 s detail cache to CatalogPreview.tsx,
  app/(tabs)/search/rawg-details.tsx and CatalogAdd.tsx. Cancel only on last
  departure. Preserve ID validation, gallery persistence and content settings.
  Retain 400 ms debounce, cancel superseded searches and offer manual short
  searches. Keep services/igdbApi.ts credentials and caches separate.
  Distinguish unloaded series from confirmed empty and finish required data
  for offline saves. Never replace valid data after failure.
- Both: avoid automatic three-route fallback on congestion. Library search,
  status, statistics, backlog choice, hours and trophies need no catalog calls.
  A bundled key is not a user identity. Enforce large imports on a verified
  proxy session. Check shared Netlify egress before considering IP rules.
- In importerMetadata.js and Importers.vue deduplicate known IDs, start at
  ten per batch and increase to 25 after checking time and size. Run one
  active batch per user with progress, pause and account-local remaining IDs.
  After 429 or 503 wait for Retry-After plus jitter, limit retries and resume
  when reopened. Skip saved games and preserve notes, ratings, groups and
  manual matches. Keep title matching, full and base search and user selection
  for PSN and ambiguous editions. SteamImporter.vue has AppIDs. IGDB
  [external games](https://api-docs.igdb.com/#external-game) uses string uid.
  No Steam route until source and mapping accuracy are verified for base
  games, DLC, remasters, bundles and duplicate mappings.

## Owner rollout and rollback

1. After push check fresh CI, public rewrite, authentication including old
   key and Bearer, OPTIONS, health, old web, Netlify, mobile and saving.
   Validate CommonJS getCache on preview. The local CLI lacked downloaded
   project settings. No remote build, real smoke, managed cache, live Redis,
   provider quota, device or deployed client test was performed here.
2. With known spare quota run a small authorized live smoke and compare
   actual JSON, rating fields, platform names, gallery and series. Verify
   regional SDK expiry and primary Lua TIME before enabling options.
   Start on one measured region. Coordinate all live instances before scale.
   Enable L2 for details separately. Roll out overview then metadata by client.
3. Aggregate CATALOG_METRICS for at least seven days including peak hour
   and a real import. Group by route template, client/version and status.
   Unknown clients stay separate. Use the random request ID only for short
   correlation. Do not retain URL, title, tokens or library contents.
   Measure bytes, queueMs, igdbMs, attempts, refreshes, cache, fallback,
   rejected, throttled, failures, readUnits, writeUnits and redisCommands.
   Shared work is attributed to the initiating request. Counters estimate
   cost, especially during errors. Compare Usage and Upstash counters per
   successful display, search and 100 imported games. Compare L2 hits and
   units per avoided POST against a comparable disabled interval.
4. Track device tap-to-usable time and save failures independently for web
   and mobile. Targets are one overview HTTP and at most one cold data POST
   before retries, hit p95 under 150 ms, uncongested cold interactive p95
   under 1.5 s and provider 429 below 0.1% of attempts. Report rejected
   traffic and synthetic empties separately from successful latency.
5. Stop immediately for contract regressions. For comparable p95 growth over
   20%, investigate cache, queue and permit times and roll back if sustained.
   Disable unproductive L2, pause imports or return clients to prior paths
   through a controlled release. For a failed deployment restore the last
   known-good deployment and environment, or revert dependent commits newest
   first on a review branch. Do not roll back to the uncorrected snapshot.
   No database or library rollback is required. No UI, account service,
   migration, background refresh, framework change or schema generator ships.
