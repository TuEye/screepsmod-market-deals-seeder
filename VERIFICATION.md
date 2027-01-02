# Verification

## Local server fixture

Screeps 4.3.4, Node 24.24.0, @screeps/launcher 4.2.1, @screeps/backend 3.3.3,
@screeps/driver 5.3.0, screepsmod-mongo 2.13.3, MongoDB 7.0.14, Redis 7.2.5;
one backend, one main, one runner, six processors.

A completely empty DB failed before seeding (main skipped import; expandStrongholds
lacked terrain data). Main imported and upgraded the world alone, then stopped.
Fixture: one active sell order per RESOURCES_ALL (price 3000, remainingAmount
100000), no seeded sales. Steam API readiness stubbed; engine, storage and
calcMarketStats unmodified.

### Initial fix (34d4bea)

Official launcher, defaults; log polled each second, then queried MongoDB.
Restart reused MongoDB/Redis. Times exclude import. All nine processes
reported DB readiness; only the backend completed a seed.

| Measurement | First | Restart |
| --- | ---: | ---: |
| Seconds | 13 | 6 |
| Inserted | 11760 | 0 |
| Tagged sales | 11760 | 11760 |
| Resource/local day groups | 1176 | 1176 |
| Min/max sales per group | 10/10 | 10/10 |
| Future timestamps | 0 | 0 |
| Active resources missing from stats | 0 of 84 | 0 of 84 |
| Unique/total stats rows | 1176/1176 | 1176/1176 |

The check asserted 10 tagged rows for every resource and local date
(today through 13 days ago). Reproduce in mongosh in the server's time zone:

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

Early mornings, 12 h timer and error cases simulated; no duplicate-data repair,
multi-backend deployment or Steam login tested.

### Runner cache before startup gate

Sent `JSON.stringify(Game.market.getHistory("KHO2"))` through the real
`users.console` queue (MichaelBot) after seeding; read Redis console response
without Steam login.

| Startup | Stats rows | Game result |
| --- | ---: | --- |
| Simultaneous | 1176 | {} |
| Restart, same DB | 1176 | 14 dates × 10 sales |
| Fresh, mainLoopPaused then CLI resume | 1176 | {} |
| Fresh, backend first, engine delayed | 1176 | 14 dates × 10 sales |

The staged fixture used a launcher wrapper to wait for the seed log before
starting main, runner and processors. The original simultaneous launch could
require a second start. The 3 h cache duration was verified in
driver/lib/runtime/data.js, not by waiting 3 h.

### Startup gate (0.2.0 branch)

Simultaneous official launcher, separate initialized worlds, same fixture.
No wrapper, pause or driver patch. Game console: 14 dates × 10 sales each.

| Server zone/local time | Run | Inserts | KHO2 dates |
| --- | --- | ---: | --- |
| Berlin Jan 1 17:16 | First | 11760 | Dec 19–Jan 1 |
| Berlin Jan 1 17:16 | Restart | 0 | Dec 19–Jan 1 |
| Honolulu Jan 1 06:15 | First | 11760 | Dec 18–Dec 31 |
| Singapore Jan 2 00:16 | First | 11760 | Dec 19–Jan 1 |

All: 1176 unique stats rows, 84 resources, 11760 tagged sales, 10 per
resource/day, zero future timestamps. Both early starts checked local and
UTC calendar dates for every sale (Singapore was Jan 2 locally, Jan 1 UTC).
No startup timeout or main loop reset.

## RC regression tests

Baseline 2aecdfd: 100000 unmarked sales across 84 resources/14 dates;
one resource/day had ten 1-unit sales. For deterministic overlap, delay
the backend 3.3.3 stats read by 6 s after the initial delete.

| Build/run | Stats | Unique pairs | Duplicates | Min volume |
| --- | ---: | ---: | ---: | ---: |
| Before, normal | 1176 | 1176 | 0 | 10 |
| Before, delayed restart | 2352 | 1176 | 1176 | 10 |
| RC, normal | 1176 | 1176 | 0 | 10010 |
| RC, delayed restart | 1176 | 1176 | 0 | 10010 |

All 100000 unmarked sales retained. RC added 10 marked sales, then 0 on restart.
Unprefixed variables DAYS, MIN_DEALS_PER_DAY, AMOUNT_PER_DEAL, PRICE_SCALE
set to 1, 2, 3, 4 read those values before; RC used 14, 10, 1000, 1000.
Standalone tests cover all three regressions.

### RC.2 retention

Same 4.3.4 fixture (six processors, 14 seed days); fixtures: marked sale
1 ms before 30-day cutoff, marked sale at midnight, other mod's sale,
marked buy, unmarked sale.

| Retention | Inserted | Deleted | Fixture rows left |
| --- | ---: | ---: | ---: |
| Unset | 11760 | 0 | 5 |
| 0 | 0 | 0 | 5 |
| 30 | 0 | 1 | 4 |
| 30 again | 0 | 0 | 4 |

Only the expired own marked sale was deleted. MongoDB adapter warned that
collection.count is deprecated. Tests also cover invalid retention, failed
count, equal seed/retention windows and morning cutoff across DST.

### RC.2 maintainer's live test

Screeps 4.3.4, Node 24, MongoDB 4.4, Redis, screepsmod-auth, -mongo,
-admin-utils, -dynamicmarket, -history and custom mods. RC.2 loaded from
the npm package as a local index.js.

| Check | Result |
| --- | --- |
| First tick, empty stats | 1176 rows (84 × 14); gate ~24 s |
| Backend-only writes | 11486 inserts; restart 0 inserts/deletes |
| Retention=30 | Only expired own sale removed; boundary, foreign, unmarked and buys retained |
| Six env settings | Simulated; only retention live |
| Invalid settings | Error, no writes |
| Fresh world, no orders | No crash |

## RC.3 regression suite

Node 24.24.0: npm ci, npm test and lint passed. Simulated tests:

- Blank defaults; reject padded numbers, fractions, negatives, exponents
  and hex. Cap 14 days/1000 deals and warn.
- No orders: 15 polls at 2 s, acknowledgement at 30 s, one warning,
  no sales scan or stats rebuild with retention off. Orders at 6 s:
  release after rebuild.
- 5 min discovery ignores blacklisted/empty orders and detects new resources.
  Unchanged check skips sales/stats; 12 h and daily opening remain scheduled.
- Initial pass with orders rebuilds even with sufficient sales; later
  unchanged passes (including late resources with sufficient sales) do not.
- Calendar/DST, stale replies and timeout: UTC, Europe/Berlin,
  America/New_York, Pacific/Kiritimati, Pacific/Honolulu, Australia/Adelaide.

## Post-RC.3 readiness log

Maintainer reported ~8 h of RC.3 runtime without errors or duplicate sales.
Orders arriving after the 30 s gate were seeded on the next 5 min check,
but the readiness log was missing. Regression tests now assert one log per
backend start for orders present immediately (2 s), within the gate (6 s),
and after it (330/630 s), including existing sales, new resources and rollover.
No change to inserts, cleanup, gate, or scheduling.

## Post-RC.3 database and rollover fixes

- Reproduced silent insert/statistics failures and delayed opening
  (UTC 00:47:31.500 → 10:47:31.500). Corrected opening to 10:00:00.000.
- Regression tests: unconfirmed insert, partial recovery without duplicates,
  swallowed/failed stats rebuild, absent/duplicate stats rows, retry without
  new inserts/deletes, and failed hourly rebuild with covered resources.
- Native calcMarketStats from @screeps/backend 3.3.3 exercised against a
  simulated adapter: swallowed delete, insert and read errors rejected;
  each retry restored one unique row. Not a live MongoDB failure test.
- npm ci, npm test, lint and six-zone suite passed.

## screeps-launcher upgrades

Launcher v1.17.0 Linux amd64 (SHA-256 verified), Yarn 1.22.22.
Stubbed engine/dependencies; tests cover resolution and mods.json, not game startup.
Each starts with the seeder wildcard locked to 0.1.0, sets extraPackages to
the target version, and removes conflicting pinnedPackages.

| Registry | Target | First apply | Second apply |
| --- | --- | --- | --- |
| Local (published 0.1.0 + local tarball) | 0.2.0 | Pass | Pass |
| Public npm | 0.2.0-rc.2 | Pass | Pass |
| Public npm | 0.2.0-rc.3 | Pass | Pass |

Manifest, yarn.lock and mods.json checked. In the RC.2 upgrade, the optional
nodejs.org version lookup timed out; preinstalled Node 24.24.0 worked.
RC.3 passed in [GitHub Actions](https://github.com/TuEye/screepsmod-market-deals-seeder/actions/runs/53210538312).
Stable npm upgrade pending. Retry the separate launcher job if registry
validation exceeds its wait window.

## Release pipeline

- Prior workflow: actionlint and nine local npm channel cases; npm publish
  dry-run only.
- New workflow: preflight packs the tested artifact before any tag/release;
  npm OIDC permissions limited to publishing. Verified actionlint, npm ci,
  lint, unit tests, pack and tarball publish dry-run.
- Local bare Git repo with mock GitHub CLI: RC tag, retry without duplication,
  conflicting tag rejected, retry after simulated stable release failure.
- [RC.3 production run](https://github.com/TuEye/screepsmod-market-deals-seeder/actions/runs/53210538312):
  preflight, tag/release, npm publication and launcher verification all passed.

## Open checks

Final-version game startup, 12 h live run, live rollover, full production npm
upgrade, alternate drivers/market mods (including screepsmod-market), other
mod combinations and multi-backend deployments remain unverified. Long-running
cache expiry was not tested. Late history may remain absent from runner caches
for up to 3 h; native stats rebuilds are not atomic for readers.
