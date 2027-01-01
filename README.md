# screepsmod-market-deals-seeder

Bootstrap price history on a private Screeps server by adding synthetic
`market.sell` transactions to `users.money`. The mod has no runtime dependencies.

## Install

```sh
npm install screepsmod-market-deals-seeder
```

Add the mod to your server's mod list after the storage adapter. For a local
checkout you can use the path to the checkout instead of the package name.

```json
{
  "mods": [
    "screepsmod-market-deals-seeder"
  ]
}
```

## Startup and the runner cache

Install the mod in the shared mod list on the backend, main and all runners.
Restart the processes together after installation. On Screeps 4.3.4 with
@screeps/driver 5.3.0, main and runners await creation of the users queue.
The mod defers that one call until the backend has finished seeding and
awaited calcMarketStats. This keeps runners from caching empty history for
three hours. There is no driver file change or extra service.

Each process requests confirmation over Screeps storage pub/sub every 500 ms
with a unique request ID. Use one backend per storage namespace. If seeding
fails, messaging fails or the 90-second wait expires, the engine proceeds
and logs an error. Check backend errors and restart affected runners after
the statistics are present. An already populated runner cache is not cleared
by the mod. Other driver versions must also await users queue creation for
this startup coordination to work.

Check `Game.market.getHistory("KHO2")` in the game console. On a clean
world with an eligible KHO2 order and defaults, expect 14 daily rows.

## Behavior

Only the backend schedules a run, after `expressPostConfig` and 12 hours after
completion or at the next daily opening, whichever comes first. Use one backend per database. There is no distributed
lock between independent backend instances.

- For each eligible resource, take the median price across active buy and sell
  orders with a positive price and positive `remainingAmount`. Divide by the
  price scale to convert to credits and apply up to ±5% random variation.
- Count real and seeded sales by resource and local date. Add full-size
  synthetic sales until both the count and total volume reach their minimums.
  Minimum volume equals `MARKET_SEED_MIN_DEALS_PER_DAY` times
  `MARKET_SEED_AMOUNT_PER_DEAL`. By default, ten real sales of one unit each
  receive ten additional sales of 1000 units each (20 sales, 10010 units).
  Overshoot is possible because each synthetic sale has the configured size.
  A failed or invalid sales query aborts the run before any writes.
- Use the most recent 14 eligible dates by default. Before today's opening
  these end yesterday. At opening, the window advances to include today.
  Real sales today may also appear before opening.
- Choose timestamps within 10:00–18:00 server time and the same UTC date.
  Use the later UTC equivalent of January and July 10:00, clipped to the
  shared date. This keeps the opening stable across ordinary DST changes
  (Berlin 10:00 CET / 11:00 CEST). Never go past the start of the run.
  For extreme offsets the intersection can be narrower.
- Keep existing sales by default. Synthetic sales use the marker
  `__seededBy: "market-deals-seed"` and user `system`.
- After a successful pass, invoke the backend's `calcMarketStats` cron function.
  Scheduled and on-demand rebuilds use the same serial queue inside a single
  backend so the delete and insert phases cannot overlap.
  Its own lookback (14 days in @screeps/backend 3.3.3) is independent of DAYS.

## Environment

| Variable | Default | Meaning |
| --- | ---: | --- |
| MARKET_SEED_DAYS | 14 | Number of eligible calendar days to fill |
| MARKET_SEED_RETENTION_DAYS | 0 | Days of synthetic sales to keep. Zero disables cleanup |
| MARKET_SEED_MIN_DEALS_PER_DAY | 10 | Minimum sales per resource and day |
| MARKET_SEED_AMOUNT_PER_DEAL | 1000 | Units per synthetic sale |
| MARKET_SEED_PRICE_SCALE | 1000 | Order price units per credit (1 for full credits) |
| MARKET_SEED_BLACKLIST | empty | Comma-separated resources to skip |

The backend reads a rolling 336 hours (14 × 24 hours). Values above 14 are
allowed for raw retention and cannot extend that statistics window. The
seeder and backend group by backend-local date. Keep the server time zone
consistent across restarts. New seeds use matching local and UTC dates.
Existing timestamps and real sales are left intact.

Other numeric settings require positive safe integers. Only variables prefixed with
`MARKET_SEED_` are read. Rename any unprefixed settings from earlier test
builds and restart the backend after changes.

## Optional cleanup (RC.2)

Cleanup is off when `MARKET_SEED_RETENTION_DAYS` is omitted or set to `0`.
RC.1 automatically removed older sales. To keep that behavior, set retention
to the same value as `MARKET_SEED_DAYS`. To fill 14 days while keeping 30:

```yaml
environment:
  MARKET_SEED_DAYS: "14"
  MARKET_SEED_RETENTION_DAYS: "30"
```

A positive retention value must be a decimal integer at least as large as
the seed window. Invalid settings abort the pass before any writes. Both
windows end on the same eligible day, which is yesterday before opening.
Only `market.sell` rows with this mod's exact marker and timestamps strictly
before local midnight on the oldest retained day are removed. Cleanup also
runs when there are no eligible orders. The completion log reports
`deleted=N`. Disabling cleanup cannot restore previously removed sales.

## Release candidates

Install the published candidate with `npm install screepsmod-market-deals-seeder@rc`.
The default install follows `latest`.

For maintainers, use version `X.Y.Z-rc.N` and mark the corresponding GitHub
release as a pre-release. For stable releases use `X.Y.Z` and clear that flag.
The tag must match the package version, optionally with a leading `v`.
The publish workflow checks the tag and flag and rejects other suffixes.
Manual workflow runs publish according to the checked-out package version,
validating the Git tag if triggered on a tag.

## Development

Run `npm test` for the standalone regression suite and `npm run lint` after
installing development dependencies.
