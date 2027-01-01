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

## Behavior

Only the backend schedules a run, after `expressPostConfig` and every 12 hours
after the last run finishes. Use one backend per database. There is no distributed
lock between independent backend instances.

- For each eligible resource, take the median price across active buy and sell
  orders with a positive price and positive `remainingAmount`. Divide by the
  price scale to convert to credits and apply up to ±5% random variation.
- Count all sales, including real sales, by local calendar day. Fill only the
  shortfall. A failed or invalid sales query aborts the run before any writes.
- Spread seeds from 10:00 to 18:00 server time, capped at the run's start.
  Before 10:00, use midnight through the run's start. The next run counts
  these earlier entries too.
- Remove only sales tagged `__seededBy: "market-deals-seed"` before midnight on
  the oldest retained day. Existing excess or future rows inside the retention
  window are not rewritten. New rows use the same marker and user `system`.
- After a successful pass, invoke the backend's `calcMarketStats` cron function.
  Its own lookback (14 days in @screeps/backend 3.3.3) is independent of DAYS.

## Environment

| Variable | Default | Meaning |
| --- | ---: | --- |
| MARKET_SEED_DAYS | 14 | Local calendar days including today |
| MARKET_SEED_MIN_DEALS_PER_DAY | 10 | Minimum sales per resource and day |
| MARKET_SEED_AMOUNT_PER_DEAL | 1000 | Units per synthetic sale |
| MARKET_SEED_PRICE_SCALE | 1000 | Order price units per credit (1 for full credits) |
| MARKET_SEED_BLACKLIST | empty | Comma-separated resources to skip |

Numeric values must be positive safe integers. The shorter names `DAYS`,
`MIN_DEALS_PER_DAY`, `AMOUNT_PER_DEAL` and `PRICE_SCALE` also work.
Prefixed names take precedence. Restart the backend after changes.

## Development

Run `npm test` for the standalone regression suite and `npm run lint` after
installing development dependencies.
