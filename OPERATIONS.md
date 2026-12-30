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
The last compatibility pass also compared the pre-pass API at `bc69a17`
against Web `2637d8a` and the hosted Mobile catalog at `b04aa3c`. The
client repositories and user database require no changes to keep working.

| Review finding | Change | Regression evidence |
|---|---|---|
| A partial screenshot caused a false legacy 404 | `details.js` validates the game separately. A broken expansion fails strict readers without hiding a valid base game. A missing row from a broken batch stays unconfirmed. | `detail-compat.test.js` covers both arrival orders, joins, invalid images, follow-up gallery and missing IDs. |
| Imports consumed foreground slots | `queue.js` separates searches, game opens, secondary reads and background imports. `igdb.js` reserves capacity for existing apps even while optional requests are running. | `priority.test.js`, `burst.test.js` and `pressure.test.js` cover search at +55 ms, reversed starts, independent retries, details and fairness. |
| Web poster and Mobile save bursts lost valid games or series | `gameRead.js` groups overlapping cold reads. Match calls from visible posters get secondary turns. Explicit imports stay in the background. | `client-traffic.test.js` and `detail-group.test.js` exercise title fallbacks, reordering, cancellation, ongoing arrivals and partial responses. |
| Strict validation rejected valid client input | `params.js` accepts Web release prefixes, padded links, pasted text and longer Mobile searches. `index.js` keeps valid neighbors without caching damaged pages. | `client-compat.test.js` and `npm run test:clients`. |
| New display data could add calls to every save or leak into the library | `display.js` combines opt-in game sections and limits additional waiting after a game is available. The default paths do no extra work. | `display.test.js` covers calls, timing, errors, regional writes, stale races and shared cancellation. The client check compares save records. |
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

To check the original client calls, use trusted checkouts with their usual
dependencies installed, including Vue on Web and TypeScript on Mobile. The
second argument points to Mobile's inner application directory. No patches
are required. The check runs the client services, Web proxy, share preview,
importer and Mobile save functions with fixture credentials. It stubs native
UI modules and captures catalog calls in memory. It never writes a user row.

```sh
npm run test:clients -- "$WEB_ROOT" "$MOBILE_APP_ROOT"
```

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
   aborts upstream work. Joining a batch never promotes all 25 games.
   If a batch or overview is locally rejected before sending, a joined
   legacy caller may make one independent read for its own game. Provider
   failures, a pause and throttling never trigger this recovery.
3. On a miss, share one OAuth refresh per process with a ten-second expiry
   margin. A late 401 cannot discard a newer token. Every data retry after
   401 needs fresh admission and a new lease. Normal operation permits one
   such retry. OAuth has its own endpoint. Monitor refreshes and the
   [provider's token limits](https://api-docs.igdb.com/#technical-related-faq).
4. The queue checks pause, capacity and earliest start. It alternates
   searches and opens when both are waiting. After five foreground starts
   it offers the next slot to an eligible lower lane. With no batch waiting,
   it can protect a search nearing expiry, or an expiring group of poster
   matches if there is no queued search. Both exceptions stop once the first
   waiting detail reaches four seconds. This leaves some time for Web's
   five-second link preview. Background starts are at least one second apart.
5. Local mode spaces starts by 310 ms with eight open slots **per process**.
   Multiple processes have no shared guarantee. In Redis mode every attempt
   first checks local spacing and then requests permission from the same
   Twitch-application key. Keep all live deployments in one coordination
   domain. The [IGDB limits](https://api-docs.igdb.com/#rate-limits) are
   four requests per second and eight open requests for the application.
6. Redis TIME drives 280 ms spacing, seven active leases and 11 s expiry.
   Four gaps give 120 ms of drift margin. Discard grants taking over 90 ms.
   Enforce a 400 ms limit per Redis REST call. A short occupied slot can
   yield a staggered hint for a non-batch reader with time left. Hints
   are spaced by 320 ms plus 2–11 ms of local jitter. They reserve no lease.
   Recheck capacity and shared backoff in a second atomic EVAL. A hint
   never authorizes a send. Allow a maximum hint of 1,910 ms and reserve
   space for the grant. No polling on capacity, 429, outages or background
   imports. Cancellation drops the local hold.
7. Recheck local backoff, send the data POST, read or cancel the body and
   release only the owned UUID. A 429 pauses new starts using seconds, an HTTP
   date or exponential backoff from two seconds plus jitter. Release extends
   a shared pause. Failed release leaves a lease to expire and trips a local
   circuit. A lost release cannot guarantee global pause propagation.
   No uncoordinated fallback bypasses a configured coordinator.

| Lane | Defaults | Max wait | Waiting jobs | Slots including OAuth and active reads |
|---|---|---:|---:|---|
| Search | List, search | 8 s | 22 | 22 |
| Interactive | Details, overview | 6 s | 18 | 20 detail + 6 overview |
| Secondary | Match, gallery, series and optional data | 8 s | 20 | 22 legacy + 5 optional |
| Background | All three batches or `X-Gamenote-Work: import` | 2 s | 2 | 3 |

These limits cap admission. Actual throughput depends on IGDB and load.
The nine-second deadline still applies across all stages. Display only asks
for time after confirming the base game. Subsequent optional reads run
concurrently when needed, with a 1.5 s cap. A slow section returns a
partial display. This does not change the default game response.

The downgrade signal is optional. Old clients can issue ordinary searches
during import. The server cannot distinguish those from a manual search.
There is no per-user queue on the server. An API key bundled in a client
is not an account identity.

## Cache correctness and costs

A single legacy detail or series read starts without a collection delay.
Overlapping requests of the same kind on one instance can share a query.
Collect for 12 ms plus at most two already queued start intervals. Bound
each group to ten games for details, four for nested series or ten for
relation IDs. Map by ID, never by position. Discard duplicate or unrelated
provider rows. An omitted ID in a malformed detail group cannot confirm
absence or evict an older gallery. The final per-game series filter stays
separate because franchises and collections have independent ID spaces.
Background calls and overview keep independent admission limits.

Expanded views reuse the regular game and per-section caches. A cold
`include=display` normally uses one expanded games POST and one time POST.
When the base needs independent revalidation, is in flight or uses the
regional cache, up to three can be needed. Combined data never enters the
regional cache. See the [request table](API.md#requests-freshness-and-errors).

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
originally reviewed branch had 48 tests and the prior candidate had 74.
All 110 tests in the expanded suite passed independently on Node 22, 24
and 26 using the API lockfile. No credentials were used for these tests.

The local Vercel Node builder and HTTP helpers ran with fixtures on all
three versions. Each run compared status and JSON for successful, missing
and failing data using key, Bearer, unauthenticated and OPTIONS requests.
All 72 combinations on the six original routes matched main. All 156 on
13 routes matched the prior candidate. Another 52 checks ran in preview
mode with zero external requests. Separate checks exercised display,
validation and cache isolation. These are representative comparisons.
Parameter validation and additive CORS and fallback headers are intentional.

### Existing clients without patches

The in-memory `test:clients` check is repeatable with both source trees.
A separate run on isolated copies with their original dependency locks
passed 135 Web tests (app, local SQL fixtures, library, MFA, i18n and
importers) and 246 Mobile tests (account, cloud games, dates, cache,
library, local mode and recap). These are Node tests. They do not operate
a physical device or a deployed Netlify service.

A separate local HTTP replay used the original Netlify handler, importer,
share helper, Web save projection, hosted Mobile service and Mobile row
mapper. Each version handled 48 ordinary requests including two expected
missing details. The normalized results and save payloads matched main.
The original API made 38 data POSTs, the candidate and this version made
33. The following burst replay used a 120 ms simulated provider, a cold
process per workload and untagged calls from the two client revisions.

| Concurrent actions | Pre-pass `bc69a17` | Updated API |
|---|---|---|
| 10 visible Web posters and one Mobile search | 5 posters, empty search | 10 posters, useful search |
| 10 Mobile saves, Web search and share preview | 1 complete, 5 without series, 4 failed, no search result, generic preview | 10 complete, useful search and correct preview |
| Same saves with three provider steps per series | 1 complete | 10 complete |
| 20 Web posters plus 20 manual searches split across both apps | 5 posters, 1 useful search | 20 posters, 20 useful searches |

In the last workload 15 match requests returned a marked fallback on the
updated API. The Web importer recovered by searching for those titles.
The last manual result arrived in 6.91 s. The poster workload took about
16 s in total across successive HTTP calls. Together the clients used 51
data POSTs. A client starting with unknown titles can cost far
more than an import of known IDs. The replay does not establish a general
capacity limit. A real outage can still reach the existing client caches.

### One process and a 20 ms mock provider

Six cold screens and six repeats per client, two seconds apart. No OAuth
delay. Web requests detail before gallery and series. Mobile starts all
three together. Overview defers series. Each pass covers a direct expansion,
an empty series and both fallback queries twice. Each p95 and p99 is the
slowest of six samples. Times are milliseconds. These are local samples,
without mobile radio, Netlify, Vercel cold starts or production load.

| Screen | Cold data POSTs per scenario | Cold p50 / p95 / p99 | Warm p50 / p95 / p99 | Response bytes per pass |
|---|---|---|---|---:|
| Original PR Web | 2 / 3 / 4 | 722 / 1074 / 1074 | 0 / 2 / 2 | 3,084 |
| Reviewed Web | 2 / 3 / 4 | 643 / 954 / 954 | 1 / 1 / 1 | 3,084 |
| Updated Web | 2 / 3 / 4 | 643 / 957 / 957 | 1 / 2 / 2 | 3,084 |
| Original PR Mobile | 3 / 4 / 5 | 1073 / 1427 / 1427 | 0 / 1 / 1 | 3,084 |
| Reviewed Mobile | 2 / 3 / 4 | 644 / 960 / 960 | 1 / 1 / 1 | 3,084 |
| Updated Mobile | 2 / 3 / 4 | 647 / 964 / 964 | 1 / 10 / 10 | 3,084 |
| Reviewed overview | 1 | 22 / 26 / 26 | 0 / 0 / 0 | 2,832 |
| Updated overview | 1 | 21 / 35 / 35 | 1 / 4 / 4 | 2,832 |

All repeat passes made zero data POSTs. No screen requests were rejected.
The six cold Mobile screens used 18 data POSTs versus 24 on the original PR.
This saving already existed in the reviewed candidate. The new work targets
overload and correctness. A hundred known IDs in four serial metadata batches
used four data POSTs and 48,848 response bytes. Their p50/p95/p99 were
986/1,027/1,027 ms. Additional matching, series and unknown titles cost extra.

### Search during imports

With twenty cold searches, one immediately available slot and 310 ms between
starts, the no-import model gives the following. The real queue test also
confirms the chosen setting. Longer waiting increases successful latency.

| Admission window | Useful / 20 | Fallbacks | Useful p50 / p95 / p99 in ms |
|---|---:|---:|---|
| 800 ms | 3 | 17 | 330 / 640 / 640 |
| 1,500 ms | 5 | 15 | 640 / 1260 / 1260 |
| 2,000 ms | 7 | 13 | 950 / 1880 / 1880 |
| 8,000 ms | 20 | 0 | 2810 / 5600 / 5910 |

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
| Reviewed | 3 / 17 | 8 / 32 | 11 | 49 | 665 ms | 1,968 ms | 800 |
| Prior candidate | 6 / 14 | 7 / 33 | 13 | 47 | 1,893 ms | 1,026 ms | 825 |
| Updated | 20 / 0 | 7 / 33 | 27 | 33 | 5,927 ms | 1,583 ms | 825 |

Two accounts started in each burst. Two finished on the reviewed candidate,
one on the updated API. With centrally paced resumption all ten accounts
finished. The reviewed run needed 49 further requests in about 31 s.
The updated run needed 33 in about 32 s. No further rejections or duplicates.
This experiment assumes a central scheduler and explicit retry of searches
if needed. Each 503 must be honored. A successful search rate alone does
not describe how long an import takes.

`test/pressure.test.js` separately models ten **independent** accounts with
one active batch each, their own Retry-After plus deterministic jitter,
and no replay of rejected searches. The second group starts 60 ms later.
A cold overview three seconds into the run took 60 ms. Times below are
virtual. The 1/5/10 second columns show useful searches / batches.

| Start order | 1 s | 5 s | 10 s | Search p50 / p95 / p99 ms | Fallbacks / batch denials | Last account's first batch | All 1,000 IDs |
|---|---|---|---|---|---|---:|---:|
| Search only | 4 / 0 | 17 / 0 | 20 / 0 | 2810 / 5600 / 5910 | 0 / 0 | — | — |
| Search first | 4 / 0 | 14 / 2 | 20 / 6 | 3740 / 6840 / 7460 | 0 / 72 | 36.15 s | 43.15 s |
| Import first | 3 / 1 | 13 / 3 | 20 / 7 | 3990 / 7090 / 7710 | 0 / 78 | 34.46 s | 42.46 s |

At ten seconds, 3 and 4 accounts had started respectively, one had finished
and 850 or 825 IDs remained. Both completed all 40 batches with zero missing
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
| Updated | 6/6 | 18/18 | 0 | 264 | 11 |

In a separate collision each of Mobile's three reads went to a different
process and a fourth processed a manual search. All four were useful for
44 commands in total. The local harness keeps one CLI connection per
worker to avoid measuring process creation as Redis grant latency.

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
uncontended, a default cold display costs 16 with coordination enabled,
a three-request screen with 2–4 data reads costs 16–32, and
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

## Optional client releases

Current requests keep working after the API upgrade. To show duration,
similar games and engines on a future catalog screen, use the existing
`/games/:id?include=display` or `/games/:id/overview?include=display`.
Leave all save and import calls unchanged. See [display contract](API.md#display-a-catalog-game-in-one-client-request).
Existing fallback proposals below do not enable these new fields.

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
