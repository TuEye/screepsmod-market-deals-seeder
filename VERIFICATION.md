# Market seeder verification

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

## Runner cache follow-up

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
part of the local test fixture. The mod itself does not change launch order.
The unmodified combined launcher can still require a second start. The
three-hour cache lifetime was verified in driver/lib/runtime/data.js, not
by waiting three hours.
