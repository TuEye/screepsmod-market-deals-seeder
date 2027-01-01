# Market seeder verification

See the final section for results with startup coordination.

## Baseline before startup coordination

Tested index.js at 34d4bea on a fresh local Screeps 4.3.4 world with Node
24.24.0, @screeps/launcher 4.2.1, @screeps/backend 3.3.3, screepsmod-mongo
2.13.3, MongoDB 7.0.14 and Redis 7.2.5. The launcher started one backend,
one main process, one runner and six processors. All nine reported database
readiness on each launch. Only the backend logged a completed seed.

## Setup and scope

The initial simultaneous launch against a completely empty database failed
before seeding. Main skipped the world import and the backend failed reading
missing terrain data in expandStrongholds. For the measured runs, main first
imported the fresh world and completed its database upgrades alone, then stopped.
The import fixture contained one active sell order per RESOURCES_ALL entry
(price 3000, remainingAmount 100000), with no seeded sales. Steam API readiness
was stubbed locally. Storage, the engine and calcMarketStats ran unmodified.

Started all processes via the official launcher with default seed settings.
Polled the backend log once per second, then queried MongoDB. Stopped the
launcher and started it again on the same MongoDB and Redis instances.
Times below are from launcher start to observing completion, excluding import.

| Measurement | First launch | Restart |
| --- | ---: | ---: |
| Seconds | 13 | 6 |
| Backend reported inserts | 11760 | 0 |
| Tagged users.money rows | 11760 | 11760 |
| Resource/local day groups | 1176 | 1176 |
| Minimum / maximum sales per group | 10 / 10 | 10 / 10 |
| Future timestamps | 0 | 0 |
| Active resources missing from market.stats | 0 of 84 | 0 of 84 |
| Distinct resource/date pairs in market.stats | 1176 | 1176 |
| Total market.stats rows | 1176 | 1176 |

The check iterated every active resource and each local date from today back
13 days and asserted exactly ten tagged rows for each pair. The checks below
can also be run in mongosh on the same fixture in the server time zone.

```js
const sales = db.getCollection('users.money')
const tag = {__seededBy: 'market-deals-seed'}
const stats = db.getCollection('market.stats')
const active = db.getCollection('market.orders').distinct('resourceType',
  {active: true, remainingAmount: {$gt: 0}})
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
printjson({
  total: sales.countDocuments(tag),
  future: sales.countDocuments({...tag, date: {$gt: new Date()}}),
  missing: active.filter(r => !stats.distinct('resourceType').includes(r)),
  stats: stats.countDocuments({})
})
printjson(sales.aggregate([
  {$match: tag},
  {$group: {_id: {resource: '$market.resourceType', day: {$dateToString:
    {date: '$date', format: '%Y-%m-%d', timezone: zone}}}, count: {$sum: 1}}},
  {$group: {_id: null, groups: {$sum: 1}, min: {$min: '$count'}, max: {$max: '$count'}}}
]).toArray())
```

The 12-hour timer, early morning and error cases were exercised with simulated
time/storage in npm test. No multi-backend deployment, live Steam login or
repair of historical duplicates was tested.

## Reproduction before startup coordination

With @screeps/driver 5.3.0, submitted
`JSON.stringify(Game.market.getHistory("KHO2"))` through the real
`users.console` queue for MichaelBot and read the Redis console response.
This exercises the game runtime without a Steam login. Queries were sent
after the backend completion log and database checks.

| Launch on initialized test world | Database stats rows | Console result |
| --- | ---: | --- |
| First simultaneous launch | 1176 | {} |
| Restart with the same database | 1176 | 14 distinct dates, 10 sales each |
| Separate first launch with mainLoopPaused set, then CLI resume | 1176 | {} |
| Separate first launch with backend first and engine delayed | 1176 | 14 distinct dates, 10 sales each |

The staged test used a launcher executable wrapper to wait for the backend
completion log before executing main, runner and processors. The wrapper was
part of the local test fixture. The earlier revision did not coordinate startup.
The unmodified combined launcher can still require a second start. The
three-hour cache lifetime was verified in driver/lib/runtime/data.js, not
by waiting three hours.

## Results with startup coordination (0.2.0 branch)

Used the simultaneous official launcher on separately initialized worlds
with the same fixture, six processors, one runner, MongoDB and Redis. No
staging wrapper, simulation pause or driver patch. Submitted the same KHO2
console expression as above. Each game response contained 14 distinct
dates with 10 transactions each.

| Server zone and local check time | Startup | New sales | First and last KHO2 dates |
| --- | --- | ---: | --- |
| Berlin, Jan 1 at 17:16 | First | 11760 | Dec 19 – Jan 1 |
| Berlin, Jan 1 at 17:16 | Restart | 0 | Dec 19 – Jan 1 |
| Honolulu, Jan 1 at 06:15 | First | 11760 | Dec 18 – Dec 31 |
| Singapore, Jan 2 at 00:16 | First | 11760 | Dec 19 – Jan 1 |

All four checks found 1176 unique statistics rows for 84 resources, 11760
tagged sales, 10 per resource/day and no future timestamps. Both early-start
checks also compared the local and UTC year, month and day of every sale.
Singapore was already on January 2 while UTC was still January 1.
No startup timeout or main loop reset was logged.

Ran the standalone tests in UTC, Europe/Berlin, America/New_York,
Pacific/Kiritimati, Pacific/Honolulu and Australia/Adelaide. These include
simulated clock changes, stale acknowledgements and a timeout. Long-running
cache expiry, multi-backend installations and other drivers remain untested.

## RC regression checks

Reproduced against branch commit 2aecdfd before modifying the mod. On an
initialized test world, loaded 100000 unmarked market sales across 84
resources and 14 dates. One resource/date had ten sales of one unit each.
To reproduce an overlap deterministically, the test fixture held the first
backend statistics read for six seconds after the initial delete. The
calculation itself used @screeps/backend 3.3.3. Checked after both passes.

| Build and run | Stats rows | Unique pairs | Duplicates | Smallest volume |
| --- | ---: | ---: | ---: | ---: |
| Before, normal | 1176 | 1176 | 0 | 10 |
| Before, delayed restart | 2352 | 1176 | 1176 | 10 |
| RC, normal | 1176 | 1176 | 0 | 10010 |
| RC, delayed restart | 1176 | 1176 | 0 | 10010 |

The normal run alone did not reproduce duplicates. All 100000 unmarked rows
remained. The RC added ten marked sales on the first run and zero on restart.
With only the four unprefixed numeric variables set to 1, 2, 3 and 4, the old
settings reader returned those values. The new reader returned 14, 10, 1000
and 1000. Standalone tests cover all three regressions.

Validated the publishing workflow with actionlint and nine local channel
selection cases. npm publish was exercised only in dry-run mode. Live
GitHub Actions credentials and npm publication were not tested.

## RC.2 optional cleanup

Four launches on one local Screeps 4.3.4 world with screepsmod-mongo,
Redis, six processors and a 14-day seed window. Five extra fixtures covered a
tagged sale one millisecond before the 30-day cutoff, a tagged sale exactly
at midnight, another mod's sale, a tagged buy and a sale without our marker.

| Retention | Inserted | Deleted | Fixture rows remaining |
| --- | ---: | ---: | ---: |
| Unset | 11760 | 0 | 5 |
| 0 | 0 | 0 | 5 |
| 30 | 0 | 1 | 4 |
| 30 again | 0 | 0 | 4 |

Only the expired sale with our marker disappeared. The test adapter emitted
a deprecation notice for its MongoDB collection.count implementation.
Standalone tests also cover invalid retention, a failed count, equal seed
and retention windows, and the morning cutoff across a DST transition.

## 0.2.0 final preparation

### RC.2 external test (reported by the maintainer)

Screeps 4.3.4, Node 24, MongoDB 4.4, Redis, screepsmod-auth, -mongo,
-admin-utils, -dynamicmarket, -history and additional custom mods. RC.2
was loaded as a local copy of the published index.js.

- With empty statistics, 1176 rows (84 resources × 14 dates) were visible
  on the first tick. The startup gate held main and runner for about 24 s.
- Only the backend wrote seed sales (11486 inserts); restarting added and
  deleted nothing.
- Retention of 30 days removed only the expired own marked sale, keeping
  the boundary day, unmarked and differently marked sales, and buys.
- All six environment settings were checked in simulation, only retention
  live. Invalid settings produced errors without writes.
- A fresh world without orders did not crash.

### Final regression suite

On Node 24.24.0, the standalone tests and ESLint pass. The tests use fake
timers and storage adapters for these new features:

- Empty and whitespace-only settings use defaults, and padded numbers,
  exponent notation, fractions, negatives and hexadecimal notation fail
  validation. Both caps (14 days and 1000 deals) emit a warning.
- Startup polls 15 times at 2 s intervals with no usable orders; it
  acknowledges the gate at 30 s, does not scan sales or rebuild statistics
  if retention is disabled, and warns once. Orders becoming eligible at
  6 s release the gate after the initial rebuild.
- Subsequent 5-minute checks detect newly eligible resources and ignore
  blacklisted or empty orders. An unchanged scan does not read sales or
  rebuild stats. Regular runs must still occur at 12 h and at the next
  daily opening; no-op passes leave statistics alone.
- The initial pass with orders rebuilds statistics even if the existing
  sales already meet the targets. Late resource discovery with sufficient
  sales does not rebuild unnecessarily.

The complete test suite passes in UTC, Europe/Berlin, America/New_York,
Pacific/Kiritimati, Pacific/Honolulu and Australia/Adelaide. These are
simulated calendar and timing checks, not a 12-hour live server test.

### screeps-launcher upgrade

Tested launcher v1.17.0 (official Linux amd64 release binary, verified
SHA-256), Yarn 1.22.22, a local test registry with the published 0.1.0 and
the local 0.2.0 tarball, and stub packages for the Screeps engine and
ancillary dependencies. Starting from a lockfile with the seeder locked
at 0.1.0, keeping it in mods and setting the direct dependency through
extraPackages to 0.2.0 (without a conflicting pinnedPackages entry)
installed 0.2.0 on apply and retained it on a second apply. Checked the
installed manifest, yarn.lock, and mods.json. This covers actual launcher
dependency resolution, not engine startup.

Repeated the release verification script against the real public npm
registry, substituting 0.2.0-rc.2 for the not-yet-published stable release.
Confirmed the old wildcard lock resolved to 0.1.0 before applying the
configuration. Both apply calls installed or retained 0.2.0-rc.2, and the
lockfile and mods.json checks passed. The launcher's optional nodejs.org
version lookup timed out; the test used the preinstalled Node 24.24.0
and completed successfully.

The publish workflow has a separate post-publish verification job for
0.2.0-rc.3 and 0.2.0. It waits for the public npm registry to expose the new version and
tests the upgrade with the official launcher and Yarn. It can be rerun
independently if registry validation takes longer than the wait window.
The public-registry tests for the new candidate and the stable release are pending until each is published.

### Remaining limitations

No live server run of the final 0.2.0 changes, 12-hour run, daily rollover,
alternate market mod (including screepsmod-market), other mod combinations,
multi-backend deployment, or full production npm upgrade has been verified.
The RC.2 results above are the maintainer's reported results, not a new
live test. Late orders are handled even on already running servers, but
an already loaded runner cache can retain old history for up to three hours.
The native backend statistics rebuild is not atomic for readers.

## Release workflow preflight

The manual Actions workflow separates preflight, GitHub release creation,
and npm publication. Preflight packs the tested package into a retained
artifact. Release creation is blocked until preflight succeeds. npm
publication is blocked until the GitHub release job succeeds (or the
legacy/manual-tag path already has a tag). Only the publish job receives
npm OIDC permissions.

Validated the workflow with actionlint, a clean npm ci, lint, unit tests,
npm pack and npm publish --dry-run of the resulting tarball. Exercised
the tag/release helper using a temporary local bare Git repository and a
mock GitHub CLI: an RC tag, retry without duplicate creation, rejection of
a tag pointing to a different commit, and retry after a simulated stable
release-creation failure. No GitHub release or npm publication was
performed during these tests; the live workflow still needs a first run.
