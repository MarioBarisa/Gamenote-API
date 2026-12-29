# Catalog deployment and verification

The API stays on one CommonJS Node function with one Twitch application.
Existing clients can keep their routes and credentials. No library migration
is needed. Both managed services default to off. A successful response under
the old contract may be a temporary substitute. See the [13 route contracts,
provider calls, TTLs and statuses](API.md).

## Scope and evidence

The reference points for [PR 1](https://github.com/MarioBarisa/Gamenote-API/pull/1)
are main `a0a88e0c86b4cd0721a79d300264f3b458aaf9a2`, the original PR
`48b807591bc028df3a588b2ec15e69246b6fad67` and the reviewed candidate
`6e4a3c2654294ca82a0602b5bcc6d7576eaa7030`. The original PR added time
estimates, similar games, profile fields, opt-in batches and the matching
license. The candidate added overview, import metadata, validation, caching
and scheduling. It kept the original relation namespaces distinct, rejected
unrelated IDs and fixed Unicode match keys. The corrections below build on
that work. They preserve the pre-existing documentation assets of each branch.

| Review finding | Change | Regression evidence |
|---|---|---|
| A partial screenshot caused a false legacy 404 | `details.js` validates the game separately. A broken expansion fails strict readers without hiding a valid base game. A missing row from a broken batch stays unconfirmed. | `detail-compat.test.js` covers both arrival orders, joins, invalid images, follow-up gallery and missing IDs. |
| Imports consumed foreground slots | `index.js`, `insights.js`, `details.js`, `request.js` and `queue.js` separate three kinds of work and accept a downgrade-only import header. | `priority.test.js`, `burst.test.js` and `pressure.test.js` cover search at +55 ms, reversed starts, independent retries, details and fairness. |
| Web cached temporary empties for five minutes and Mobile displayed them | The legacy signal remains stable. Separate [Web](integration/web.patch) and [Mobile](integration/mobile.patch) proposals keep results and offer retry. | Both patches contain tests. They require separate client releases. |
| Three instances lost all searches after one competing reservation | `permit.js` returns a millisecond hint. A foreground request may recheck once within its remaining budget. | `redis-cost.test.js` and `scripts/redis-load.js` check a second denial, pauses, cancellation and six four-process collisions. |
| Slow Redis could consume quota with no useful traffic | Reject late grants, release the owned lease, back off locally for two seconds and account for uncertain commands. | `admission.test.js`, `limits.test.js`, `redis-cost.test.js` and server command statistics. |
| An old regional game reappeared after negative expiry | `catalogCache.js` records a separate absence timestamp. The reader rejects older regional results and discards older stale data before fallback. | `detail-compat.test.js`, `cache.test.js` and `cache-races.test.js` cover races, expiry and malformed entries. |
| Smoke could pass on simulated data | The manual command requires a local opt-in, checks all schemas, counts physical attempts and stops on the first failure. | `smoke.test.js` and `resilience.test.js` use synthetic data only. |

## Run locally

Use Node 22. The only direct production dependency is `@vercel/functions`
4.0.8 for the CommonJS Runtime Cache entry point. The Redis client uses
native fetch. Keep all product credentials out of CI and previews.

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run test:redis
npm run compare
```

Tests replace external fetches and clear provider settings. The Redis check
requires `redis-server` and `redis-cli`. It starts a disposable process on
a private Unix socket without persistence and an HTTP receiver on loopback.
It does not use another Redis instance. The worker receives fixture settings
only. CI runs syntax, offline tests and the local Redis check. No real smoke
or timing comparison runs automatically.

The default comparison works without Git history and reports omitted
references. To reproduce the historical comparison, supply the two **trusted**
local commits below. It runs their API code with mocked providers. Git
receives only the executable path and a no-lazy-fetch setting. Missing
explicit references fail visibly.

```sh
npm run compare -- \
  --pr=48b807591bc028df3a588b2ec15e69246b6fad67 \
  --reviewed=6e4a3c2654294ca82a0602b5bcc6d7576eaa7030
```

| Setting | Default and behavior |
|---|---|
| `IGDB_CLIENT_ID` and `IGDB_CLIENT_SECRET` | Existing server credentials, required for live reads. |
| `API_SECRET` | Same shared secret for both clients. Unset is open in local development and fails closed on Vercel. |
| `VERCEL_ENV`, `CI` | Preview always simulates. Production on Vercel always uses the real transport. Elsewhere `CI=true` simulates by default. |
| `CATALOG_METRICS` | Off. Set to `1` for sanitized event summaries. |
| `CATALOG_L2` | Off. Set to `1` only after measuring regional cache behavior. |
| `IGDB_COORDINATION` | `local` by default. `redis` requires a regional primary. Other nonempty values fail closed. |
| `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` | Only for Redis mode. Use the HTTPS primary endpoint on upstash.io and a write-capable token. |
| `CATALOG_LIVE` | Off. Local smoke opt-in only. Cannot bypass preview simulation. |

## From request to release

1. OPTIONS and authentication run before catalog access. The router validates
   fixed paths, filter grammar, ID lists and field selections. Existing
   `?key=` and Bearer credentials work. CORS exposes both retry headers.
2. Serve eligible L1 data, join an identical job or read the optional regional
   detail entry. Each reader has one nine-second deadline including OAuth,
   all admissions, any retry and the complete response body. The Web proxy
   waits twelve seconds. Each job has its own cap. The final departing reader
   aborts upstream work. Joining a batch never promotes all 25 games or
   allocates another provider call.
3. On a miss, share one OAuth refresh per process with a ten-second expiry
   margin. A late 401 cannot discard a newer token. Every data retry after
   401 needs fresh admission and a new lease. Normal operation permits one
   such retry. OAuth has its own endpoint. Monitor refreshes and the
   [provider's token limits](https://api-docs.igdb.com/#technical-related-faq).
4. The queue checks pause, available capacity and earliest start. Each lane
   allows up to 2,000 ms of waiting. Admission sheds work that cannot fit.
   A queued search can pass an import. After three interactive starts the
   oldest eligible lower-priority job gets a turn. Already running work
   finishes. Background starts are at least one second apart.
5. Local mode spaces starts by 310 ms with eight open slots **per process**.
   Multiple processes have no shared guarantee. In Redis mode every attempt
   first checks local spacing and then requests permission from the same
   Twitch-application key. Keep all live deployments in one coordination
   domain. The [IGDB limits](https://api-docs.igdb.com/#rate-limits) are
   four requests per second and eight open requests for the application.
6. Redis TIME drives 280 ms spacing, seven active leases and 11 s expiry.
   Four gaps give 120 ms of drift margin. Discard grants taking over 90 ms.
   Enforce a 400 ms limit per Redis REST call. A short occupied slot can
   yield a staggered hint for an interactive reader with time left. Hints
   are spaced by 320 ms plus 2–11 ms of local jitter. They reserve no lease.
   Recheck capacity and shared backoff in a second atomic EVAL. A hint
   never authorizes a send. No polling on capacity, 429, outages, secondary
   reads or imports. Cancellation drops the local hold.
7. Recheck local backoff, send the data POST, read or cancel the body and
   release only the owned UUID. A 429 pauses new starts using seconds, an HTTP
   date or exponential backoff from two seconds plus jitter. Release extends
   a shared pause. Failed release leaves a lease to expire and trips a local
   circuit. A lost release cannot guarantee global pause propagation.
   No uncoordinated fallback bypasses a configured coordinator.

| Lane | Defaults | Waiting jobs | Jobs including OAuth and active reads |
|---|---|---:|---:|
| Interactive | List, search, details, overview | 6 | 14 |
| Secondary | Gallery, series, similar, insight, single duration | 3 | 5 |
| Background | Match and all batches, or `X-Gamenote-Work: import` | 2 | 3 |

The downgrade signal is optional. Old clients can issue ordinary searches
during import. The server cannot distinguish those from a manual search.
There is no per-user queue on the server. An API key bundled in a client
is not an account identity.

## Cache correctness and costs

Two L1 caches have independent budgets of 512 and 1,024 entries, each capped
at 12 MiB of serialized keys and values. JS heap overhead varies. The hard
expiry travels with each L2 value. Copying it does not extend its life.
Only full detail rows with an array of screenshots enter L2, including an
explicitly empty array. An omitted expansion can still serve the base game.
A corrupted image never seeds a gallery. A validated absence is cached
locally for two minutes. Transport failures, partial bodies, 206, invalid
JSON and unrelated IDs cannot establish absence.

A separate regional timestamp excludes older data for up to 24 h. It can
force revalidation but cannot independently establish a 404. A positive
older than a marker is ignored even if it finishes writing later. A newer
positive survives an older marker. A small regional miss takes one read.
A hit or stale local candidate also checks the marker, typically two reads
total. Imports with all IDs present skip L2 completely. A 25-game test measured zero
regional operations for all hits and 25 marker writes for all confirmed
misses, limited to four concurrent SDK calls. Large missing sets can cost
more than expected. No per-ID L2 fill runs for every import.

The SDK has no abort hook. Stop waiting after 150 ms, bypass L2 for 30 s
on failure and expect late operations to be possible. Cache values are
capped at 1,900,000 bytes. Regional storage offers no atomic cross-key
ordering. Eviction, independent regions, clock skew and a hot L1 in another
process can delay invalidation. An L1 hit never consults Redis or L2. Never
use a catalog miss to remove a saved game or overwrite notes or playtime.

## Measurements and trade-offs

Local fixtures on Node 22.24.0, Redis 8.0.2 and a simulated IGDB. The
reviewed branch passed its original 48 tests. The corrected suite adds
regressions for the above findings. Existing burst assertions now reflect
a longer foreground window and one fair turn for the first import.
The duration assertion also verifies the internal background classification.

A separate comparison of router status and JSON used successful, missing
and failing data with key, Bearer, unauthenticated and OPTIONS requests.
All 72 combinations on the six original routes matched main. All 156 on
13 routes matched the reviewed candidate. Four additional malformed-image
cases matched main, including a valid legacy game where the reviewed
candidate returned 404. These samples cover representative requests.
Parameter validation and additive CORS and fallback headers are intentional.

### One process and a 20 ms mock provider

Six cold screens and six repeats per client, two seconds apart. No OAuth
delay. Web requests detail before gallery and series. Mobile starts all
three together. Overview defers series. Each pass covers a direct expansion,
an empty series and both fallback queries twice. Each p95 and p99 is the
slowest of six samples. Times are milliseconds. These are local samples,
without mobile radio, Netlify, Vercel cold starts or production load.

| Screen | Cold data POSTs per scenario | Cold p50 / p95 / p99 | Warm p50 / p95 / p99 | Response bytes per pass |
|---|---|---|---|---:|
| Original PR Web | 2 / 3 / 4 | 721 / 1074 / 1074 | 0 / 1 / 1 | 3,084 |
| Reviewed Web | 2 / 3 / 4 | 643 / 953 / 953 | 1 / 2 / 2 | 3,084 |
| Fixed Web | 2 / 3 / 4 | 644 / 993 / 993 | 2 / 3 / 3 | 3,084 |
| Original PR Mobile | 3 / 4 / 5 | 1072 / 1423 / 1423 | 0 / 1 / 1 | 3,084 |
| Reviewed Mobile | 2 / 3 / 4 | 643 / 953 / 953 | 1 / 1 / 1 | 3,084 |
| Fixed Mobile | 2 / 3 / 4 | 642 / 954 / 954 | 0 / 1 / 1 | 3,084 |
| Reviewed overview | 1 | 21 / 23 / 23 | 1 / 3 / 3 | 2,832 |
| Fixed overview | 1 | 21 / 22 / 22 | 0 / 1 / 1 | 2,832 |

All repeat passes made zero data POSTs. No screen requests were rejected.
The six cold Mobile screens used 18 data POSTs versus 24 on the original PR.
This saving already existed in the reviewed candidate. The new work targets
overload and correctness. A hundred known IDs in four serial metadata batches
used four data POSTs and 48,848 response bytes. Their p50/p95/p99 were
1,001/1,002/1,002 ms. Additional matching, series and unknown titles cost extra.

### Search during imports

With twenty cold searches, one immediately available slot and 310 ms between
starts, the no-import model gives the following. The real queue test also
confirms the chosen setting. Longer waiting increases successful latency.

| Admission window | Useful / 20 | Fallbacks | Useful p50 / p95 / p99 in ms |
|---|---:|---:|---|
| 800 ms | 3 | 17 | 330 / 640 / 640 |
| 1,500 ms | 5 | 15 | 640 / 1260 / 1260 |
| 2,000 ms | 7 | 13 | 950 / 1880 / 1880 |

For a single search arriving 55 ms after three cold background calls, the
reviewed candidate succeeded after metadata and failed after match, batch
or durations. The correction succeeded in all four cases and after
explicitly downgraded import searches.

The synchronized comparison sends searches first and runs four rounds
for ten accounts. A synthetic HTTP 200 counts as a rejection. Each useful
batch has 25 distinct IDs. The slower tail is the cost of allowing later
foreground work through. The initial burst favors searches over one batch.

| 60 requests | Search successes / fallbacks | Batches / 503 | Data POSTs | Rejected | Search p95 | Batch p95 | Remaining IDs |
|---|---|---|---:|---:|---:|---:|---:|
| Reviewed | 3 / 17 | 8 / 32 | 11 | 49 | 656 ms | 1,962 ms | 800 |
| Fixed | 6 / 14 | 7 / 33 | 13 | 47 | 1,893 ms | 1,026 ms | 825 |

Two accounts started in each burst. Two finished on the reviewed candidate,
one on the correction. With centrally paced resumption all ten accounts
finished in both runs. The reviewed run needed 49 further requests in 31.37 s.
The corrected run needed 47 in 32.37 s. No further rejections or duplicates.
This experiment assumes a central scheduler and explicit retry of searches.

`test/pressure.test.js` separately models ten **independent** accounts with
one active batch each, their own Retry-After plus deterministic jitter,
and no replay of rejected searches. The second group starts 60 ms later.
A cold overview three seconds into the run took 20 ms. Times below are
virtual. The 1/5/10 second columns show useful searches / batches.

| Start order | 1 s | 5 s | 10 s | Search p50 / p95 / p99 ms | Fallbacks / batch denials | Last account's first batch | All 1,000 IDs |
|---|---|---|---|---|---|---:|---:|
| Search only | 4 / 0 | 7 / 0 | 7 / 0 | 950 / 1880 / 1880 | 13 / 0 | — | — |
| Search first | 3 / 1 | 6 / 4 | 6 / 9 | 640 / 1880 / 1880 | 14 / 64 | 36.39 s | 40.39 s |
| Import first | 3 / 1 | 5 / 5 | 5 / 10 | 890 / 1820 / 1820 | 15 / 63 | 35.39 s | 39.39 s |

At ten seconds, 3 and 4 accounts had started respectively, one had finished
and 775 or 750 IDs remained. Both completed all 40 batches with zero missing
or duplicate IDs. Foreground protection cannot ensure equal progress per
account. Retry traffic and the last account's wait still matter.

### Four processes and real Lua

The local receiver tracked arrival and response completion with short and
2.9 s bodies. The fast phase used 15 arrivals, about 3.16/s before and
3.17/s after. Both runs saw a peak of four starts per sliding second and
seven open bodies. Each mixed run produced 32 arrivals and nine denials
including a late grant. Command cost rose from 292 to 336 in this run,
including an abandoned lease. Contention can consume extra commands
without improving every workload. The test also checks shared 429,
recovery, ownership, a crashed worker and lease expiry.

In six synchronized rounds, process A began cold metadata and three other
processes searched 60 ms later. The same loopback test against the reviewed
source had zero useful searches. Server `INFO commandstats` independently
verified the worker's EVAL, TIME, GET and SET totals.

| Version | Batches | Useful searches | Search fallbacks | Commands | Commands per useful result |
|---|---:|---:|---:|---:|---:|
| Reviewed | 6/6 | 0/18 | 18 | 102 | 17 |
| Fixed | 6/6 | 18/18 | 0 | 264 | 11 |

Each round must produce at least one useful search with no limit breach.
This is a synchronized local test, without real REST or Internet variance.
The deterministic delay tests accept grants at 60 and 90 ms, reject and
release at 110 ms, and stop waiting at 400 ms. They do not measure Vercel
to Upstash p95 or p99.

## Free-plan planning

Verify current [Upstash Free allowances](https://upstash.com/pricing/redis)
and [script billing](https://upstash.com/docs/redis/overall/billing) before
enabling Redis. Planning values are 500,000 commands, 250 MB and 10 GB of
bandwidth. Reserve 20%, leaving 400,000 commands for all consumers.
A grant or release costs four commands. A plain denial costs three.
A hint costs four, followed by at most one more acquisition. A timed-out
command is counted conservatively as four with an uncertainty flag.

| Situation | Commands | At 45,000 such events | Capacity at 400,000 |
|---|---:|---:|---:|
| Cache hit or local rejection before Redis | 0 | 0 | Other limits apply |
| Successful grant and release | 8 | 360,000 | 50,000 |
| One plain denial per success | 11 | 495,000 | 36,363 |
| Three plain denials per success | 17 | 765,000 | 23,529 |
| One hint then success | 12 | 540,000 | 33,333 |
| Hint then denial | 7 | 315,000 | No useful response |
| Late grant and release | 8 | 360,000 | No useful response |
| 401 followed by success, no denials | 16 | 720,000 | 25,000 |

The denial rows for successful traffic assume 45,000 granted data attempts
plus the stated denials. One overview costs 8 commands when cold and
uncontended, a three-request screen with 2–4 data reads costs 16–32, and
four metadata batches for 100 known games cost 32. One denial per success
already exceeds the reserve. Count all other applications, retries, failed
releases, outbound bytes and the Lua script payload. On overload pause
background work. Keep Redis fail-closed. Never rotate keys to evade quotas.

For [Vercel Hobby](https://vercel.com/docs/plans/hobby), the following
monthly illustration assumes 300,000 requests including failures and
preflights, one invocation each, a 15% data-attempt ratio, 5 ms active CPU,
2 GB for 0.4 s per invocation, 20 KB combined origin traffic per request
and 18 KB outbound. It is an estimate, **not** measured usage.

| Meter | Example | Planning allowance |
|---|---:|---:|
| Function invocations and CDN requests | 300,000 each | 1 million each |
| Active CPU | 0.42 h | 4 h |
| Memory | 66.7 GB-hours before sharing | 360 GB-hours |
| Origin / transfer | 6 GB / 5.4 GB | 10 GB / 100 GB |
| L2, 60,000 hits of 10 KiB, 10,000 misses, 10,000 fills and 1,000 markers | 190,000 read units / 21,000 write units | 1 million / 200,000 |

[Runtime Cache](https://vercel.com/docs/runtime-cache) bills 8 KB units.
For the example each hit reads two units plus a marker lookup. Each fill
writes two units. Header size, deployment geography, shared memory and
[Fluid Compute](https://vercel.com/docs/functions/usage-and-pricing) can
change actual bills. Only upstream client or proxy hits avoid invocations.
A 4,000,000-byte JSON guard stays below the normal
[4.5 MB function response limit](https://vercel.com/docs/functions/limitations).
Review projected usage at 70% and reduce background work when utilization reaches 80%.
Check [Hobby terms](https://vercel.com/legal/terms),
[Twitch terms](https://legal.twitch.com/en/legal/developer-agreement/) and
[IGDB attribution](https://api-docs.igdb.com/#partnership) separately.
The 24 h ceiling is an engineering choice.

## Client work still to ship

Neither patch changes a deployed client. Both were applied to isolated
copies and checked against the named revisions. Use each patch only in its
corresponding client repository. No API dependency is added by the tests.

| Patch | Base | What it does | Tests on isolated sources |
|---|---|---|---|
| [Web](integration/web.patch) | `2637d8a` | Netlify skips legacy fallbacks, returns a temporary error with Retry-After, retains genuine empty pages and tags shared import calls. AddGame retains results and offers manual retry. | 41 importer tests and the added proxy test passed. |
| [Mobile](integration/mobile.patch) | `b04aa3c` | Hosted search distinguishes a temporary page, keeps the previous labelled list within the current scope and gates the existing retry button. | 18 cloud game tests and the added search test passed. |

After applying a patch to the corresponding client, run the focused tests
from the Web root or the Mobile `Gamenote` directory respectively.

```sh
node --test tests/app/catalog-fallback.test.cjs tests/importers/importers.test.js
node --test tests/catalogFallback.test.cjs tests/cloudGames.test.cjs
```

An additional isolated check ran the Vue component setup and the React
search component with mocked platform bindings. Both lost previous results
on the old source. Patched versions retained the list on fallback, waited
for the retry delay, displayed the next success and then accepted a real
empty result. This does not establish a deployed Netlify or device result.

New endpoint adoption is separate. Web must allowlist the new paths and the
`ids` and `include` parameters in Netlify. Accept up to 274 characters for
IDs and 250 for other values. Mobile local IGDB credentials and caches stay
separate. Load overview for the first screen and series lazily. Preserve
content filtering, local saves, notes, ratings, hours, groups and manual
matches. Never turn a temporary gallery response into a destructive update.

The import simulation uses known IGDB IDs. Existing title-based imports
still need matching and sometimes full or base-title searches. Deduplicate
IDs, start at ten and grow to 25 after checking size. Limit concurrency to
one batch per account. Resume unfinished IDs with bounded retries and
jitter. Leave ambiguous editions for user selection. A Steam AppID is a
different identifier. Client patches do not implement a new import system.

## Manual credential check

**No real Twitch or IGDB request was made for this review.** Never use this
flow to measure throughput, spare quota or retry behavior. Skip the entire
live check when the shared application's headroom is unknown, during an
import, after throttling or during an incident. Never run from a deployment
or CI. Run only with explicit authorization and known spare capacity.

The optional local command is `CATALOG_LIVE=1 npm run smoke -- --live`.
It checks both opt-ins before reading local credentials. Shell values take
precedence over the three supported keys in the local environment file.
No Redis, regional cache, user database, production application route or
other host is contacted. Only HTTPS POSTs to Twitch OAuth and IGDB games
and game_time_to_beats are permitted. Redirects are rejected.

One local process exercises up to 13 routes. A dated local receipt in the
temporary directory blocks accidental restarts on the same UTC day. It
does not coordinate different machines or days. **Never restart a run to
reset the budget.** Across the task allow at most one OAuth and 12 physical
data attempts, one at a time, waiting at least five seconds after reading
the previous body. The transport stops before a call that cannot fit the
route deadline. It stops on a three-second network timeout, the first
unexpected status, malformed data or fallback. No automatic 401 recovery.
The final series lookup can require more work than the deadline permits.
A missing duration is valid when the batch agrees. A local cache hit
does not independently verify provider fields.

## Rollout, measurement and recovery

1. Check the actual PR head, CI, preview rewrite, auth, CORS and all routes.
   Exercise existing Web and Mobile saves on test data. Preview data is
   simulated. Validate the deployed proxy and device behavior separately.
   Confirm the API secret is set. This change requires no new production
   variables for the default mode.
2. Keep L2 off until preview SDK expiry, marker reads, regional consistency
   and actual 8 KB units are understood. Measure its avoided data reads
   against costs over comparable periods. Disable it if unproductive.
3. Before enabling Redis, verify primary [EVAL](https://upstash.com/docs/redis/commands/scripting/eval),
   [TIME](https://upstash.com/docs/redis/commands/server/time), eviction,
   failover and [consistency](https://upstash.com/docs/redis/features/consistency).
   Measure cold and warm REST p95 and p99 separately from the intended
   Vercel region using a dedicated test keyspace and no live IGDB traffic.
   Investigate tail latency near 90 ms. Do not weaken the cutoff or enable
   coordination when quota or latency lacks margin.
4. Aggregate `CATALOG_METRICS` per route, client version and status during
   normal traffic and an import. Compare cache hits, attempts, refreshes,
   queue and provider latency, fallback, rejection, throttling, bytes,
   `readUnits`, `writeUnits`, `redisCommands`, `redisHints`, `redisDenied`,
   `lateGrants` and `redisCostEstimated` against platform usage. Shared work
   belongs to the initiating request. Logs are estimates. Keep titles,
   tokens, account content and full URLs out of telemetry.
5. Stop on any legacy contract or save regression. Pause imports and restore
   the last known-good deployment and its matching settings. Roll clients
   back to their previous paths if needed. Avoid mixing local and Redis
   deployments using the same key. No database or library rollback is needed.
