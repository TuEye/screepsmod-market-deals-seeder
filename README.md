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

## First installation and runner cache

With @screeps/driver 5.3.0 each runner caches market history for three hours.
When all processes start together, a runner can cache an empty or partial
history before seeding finishes. The backend log line
`[market-deals-seed] Done.` does not invalidate that cache.

For a normal combined launch, wait for that line and **restart all runners**
after the first installation. If your launcher manages them together, restart
the server a second time with the same database. For an orchestrated launch
on an initialized world, start the backend with storage available, wait for
seeding and statistics to finish, then start the engine workers. Pausing an
already initialized world alone may leave work queued for runners.

Check `Game.market.getHistory("KHO2")` in the **game console**. With the
defaults and an eligible KHO2 order on a clean world, expect 14 daily rows.
A console result of `{}` can indicate a stale cache. Also check for a missing
order, a blacklist entry or backend errors. This mod does not patch the driver
or control process startup.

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
| MARKET_SEED_DAYS | 14 | Local calendar days including today (recommended maximum 14) |
| MARKET_SEED_MIN_DEALS_PER_DAY | 10 | Minimum sales per resource and day |
| MARKET_SEED_AMOUNT_PER_DEAL | 1000 | Units per synthetic sale |
| MARKET_SEED_PRICE_SCALE | 1000 | Order price units per credit (1 for full credits) |
| MARKET_SEED_BLACKLIST | empty | Comma-separated resources to skip |

The backend reads a rolling 336 hours (14 × 24 hours). Values above 14 are
allowed for raw retention and cannot extend that statistics window. The
seeder and backend group by backend-local date. Keep the server time zone
consistent across restarts. A UTC viewer can show the previous date for
early morning local sales.

Numeric values must be positive safe integers. The shorter names `DAYS`,
`MIN_DEALS_PER_DAY`, `AMOUNT_PER_DEAL` and `PRICE_SCALE` also work.
Prefixed names take precedence. Restart the backend after changes.

## Development

Run `npm test` for the standalone regression suite and `npm run lint` after
installing development dependencies.
