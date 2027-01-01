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
- Count all sales, including real sales, by local calendar day. Fill only the
  shortfall. A failed or invalid sales query aborts the run before any writes.
- Use the most recent 14 eligible dates by default. Before today's opening
  these end yesterday. At opening, the window advances to include today.
  Real sales today may also appear before opening.
- Choose timestamps within 10:00–18:00 server time and the same UTC date.
  Use the later UTC equivalent of January and July 10:00, clipped to the
  shared date. This keeps the opening stable across ordinary DST changes
  (Berlin 10:00 CET / 11:00 CEST). Never go past the start of the run.
  For extreme offsets the intersection can be narrower.
- Remove only sales tagged `__seededBy: "market-deals-seed"` before midnight on
  the oldest retained day. Existing excess or future rows inside the retention
  window are not rewritten. New rows use the same marker and user `system`.
- After a successful pass, invoke the backend's `calcMarketStats` cron function.
  Its own lookback (14 days in @screeps/backend 3.3.3) is independent of DAYS.

## Environment

| Variable | Default | Meaning |
| --- | ---: | --- |
| MARKET_SEED_DAYS | 14 | Number of eligible calendar days |
| MARKET_SEED_MIN_DEALS_PER_DAY | 10 | Minimum sales per resource and day |
| MARKET_SEED_AMOUNT_PER_DEAL | 1000 | Units per synthetic sale |
| MARKET_SEED_PRICE_SCALE | 1000 | Order price units per credit (1 for full credits) |
| MARKET_SEED_BLACKLIST | empty | Comma-separated resources to skip |

The backend reads a rolling 336 hours (14 × 24 hours). Values above 14 are
allowed for raw retention and cannot extend that statistics window. The
seeder and backend group by backend-local date. Keep the server time zone
consistent across restarts. New seeds use matching local and UTC dates.
Existing timestamps and real sales are left intact.

Numeric values must be positive safe integers. The shorter names `DAYS`,
`MIN_DEALS_PER_DAY`, `AMOUNT_PER_DEAL` and `PRICE_SCALE` also work.
Prefixed names take precedence. Restart the backend after changes.

## Development

Run `npm test` for the standalone regression suite and `npm run lint` after
installing development dependencies.
