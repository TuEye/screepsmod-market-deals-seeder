# screepsmod-market-deals-seeder

Bootstraps market price history on private Screeps servers with synthetic
`market.sell` records in `users.money`. No runtime dependencies.

## Install

```sh
npm install screepsmod-market-deals-seeder
```

Append to the shared mod list after the storage adapter (or use a local checkout path):

```json
{
  "mods": ["screepsmod-market-deals-seeder"]
}
```

Restart backend, main and all runners together. Use one backend per database;
independent backends have no distributed lock.

Active buy/sell orders must have positive prices and remaining amounts.
The mod does not create orders. [screepsmod-dynamicmarket](https://github.com/ScreepsMods/screepsmod-dynamicmarket/blob/master/lib/backend.js)
requires NPC terminals, which are absent from the standard map.

### screeps-launcher

An existing `yarn.lock` may retain 0.1.0; `pinnedPackages` alone may not
upgrade it. Keep the mod in `mods` and pin the direct dependency:

```yaml
mods:
  - screepsmod-market-deals-seeder
extraPackages:
  screepsmod-market-deals-seeder: "0.2.0-rc.3"
```

Merge with your existing configuration; remove any conflicting seeder
entry from `pinnedPackages`. Stop the server, then run in its working directory:

```sh
./screeps-launcher apply
node -p "require('./node_modules/screepsmod-market-deals-seeder/package.json').version"
```

Expect `0.2.0-rc.3`; use `0.2.0` once stable is published. Restart after
apply. No lockfile editing or deletion needed.
[`extraPackages` sets dependencies; `pinnedPackages` sets Yarn resolutions.](https://github.com/screepers/screeps-launcher/blob/v1.17.0/launcher/packages.go)

Verified with launcher v1.17.0/Yarn 1.22.22: upgrades from 0.1.0 to RC.2
and RC.3 on npm, and to 0.2.0 in a local registry.
[Verification report](VERIFICATION.md).

## Configuration

| Environment variable | Default | Description |
| --- | ---: | --- |
| MARKET_SEED_DAYS | 14 | Calendar days to seed (max 14) |
| MARKET_SEED_MIN_DEALS_PER_DAY | 10 | Minimum sales per resource/day (max 1000) |
| MARKET_SEED_AMOUNT_PER_DEAL | 1000 | Units per synthetic sale |
| MARKET_SEED_PRICE_SCALE | 1000 | Order price units per credit (1 for full credits) |
| MARKET_SEED_RETENTION_DAYS | 0 | Days of marked sales to retain; 0 disables cleanup |
| MARKET_SEED_BLACKLIST | empty | Comma-separated resources to skip |

- Unset/blank values use defaults. Nonblank numeric values must be safe
  decimal integers (no signs, surrounding spaces, fractions or exponents).
  Only retention accepts zero.
- Above the caps, DAYS and MIN_DEALS_PER_DAY are reduced with a warning.
  Invalid settings abort before writes.
- Unprefixed variables are ignored; restart the backend to apply changes.
- The backend stats window is 336 hours (14 days in @screeps/backend 3.3.3).
  Longer raw retention does not extend it.

## Seeding

- Backend-only, after `expressPostConfig`, every 12 h after a regular pass
  or at the next daily opening (whichever is earlier). Every 5 min, check
  eligible non-blacklisted orders; seed only if a resource was not covered
  by the previous successful pass. Discovery does not postpone regular runs.
- Price: median of active buy/sell orders, divided by PRICE_SCALE, ±5%.
- Count real and seeded sales across whole local days. Fill until both
  count and volume targets are met: MIN_DEALS_PER_DAY × AMOUNT_PER_DEAL.
  Fixed-size seeds may exceed either target; ten real 1-unit sales receive
  ten 1000-unit seeds by default (20 sales, 10010 units).
- Before today's opening, fill the previous 14 days; at opening, include
  today. Real sales today may appear earlier. Timestamps fall within
  10–18 local time and the same UTC date, never after the run starts.
  Opening uses the later UTC equivalent of January/July 10:00 to avoid
  DST gaps (Berlin: 10:00 CET / 11:00 CEST). Extreme offsets narrow the window.
  Keep the backend time zone consistent.
- Synthetic records use `__seededBy: "market-deals-seed"` and user
  `system`. Existing timestamps and real sales remain unchanged.
  Invalid/failed reads abort before writes; inserts must return a record ID.
- Rebuild stats via `calcMarketStats` after the initial pass with orders
  (even if no inserts), after inserts/deletes, or after a failed rebuild.
  Verify the returned and stored rows, including duplicates and missing
  resources, inside the serial queue. Errors retry on the next 5 min check,
  even without new sales.

### Startup and history cache

Screeps 4.3.4 / @screeps/driver 5.3.0: main and runner wait at users queue
creation until seeding and stats finish. No driver patch or extra service.

| Event | Behavior |
| --- | --- |
| No eligible orders at startup | Poll every 2 s for up to 30 s; log `no orders yet, retrying` once; release gate |
| First successful seed with orders | Log `history ready after N s` once per backend start, including late orders |
| Seed or messaging failure / 90 s timeout | Log error; release gate |
| Gate requests | Unique IDs via storage pub/sub every 500 ms |

Other driver versions must also await users queue creation. Existing
runner caches are not invalidated: late-seeded resources may remain absent
for up to 3 h. Stats rebuilds temporarily empty the collection even when
serialized. Restart affected runners after stats are ready if needed.

With defaults and an eligible KHO2 order, check for 14 daily rows:

```js
Game.market.getHistory("KHO2")
```

## Retention and old data

Retention is off by default. To seed 14 days and retain 30:

```yaml
environment:
  MARKET_SEED_DAYS: "14"
  MARKET_SEED_RETENTION_DAYS: "30"
```

Retention must be 0 or at least the effective seed window. Both windows
end on the same eligible day. Delete only own marked `market.sell` rows
strictly before midnight on the oldest retained local date, even without
orders. The log reports `deleted=N`. Disabling cleanup cannot restore rows.

Duplicate seeds from 0.1.0 age out of stats after 14 days but remain in
`users.money` until removed. For an immediate reset, stop the game and seeder,
back up the database, then execute in its administration interface (not the game console):

```js
db['users.money'].removeWhere({__seededBy:'market-deals-seed', type:'market.sell'})
```

Omit `type` only if you intend to delete **all** rows with the exact marker,
regardless of type or age. Restart on 0.2.0-rc.3 or later to regenerate
history from active orders. Keep retention off to preserve raw sales.

## Releases

Stable: `npm install screepsmod-market-deals-seeder` (latest).
Candidate: `npm install screepsmod-market-deals-seeder@rc`.

Maintainers: update the version in package.json and package-lock.json.
Run [Actions → publish](https://github.com/TuEye/screepsmod-market-deals-seeder/actions/workflows/publish.yml)
on the release branch with `publish_release` checked (unchecked = test/pack only).

- `X.Y.Z-rc.N` → pre-release / npm `rc`; `X.Y.Z` → stable / `latest`.
- Notes: `release_notes` input, then `.github/release-notes/vX.Y.Z.md`,
  then GitHub-generated notes.
- Test/pack → tag and GitHub release on tested commit → publish tarball.
  Existing conflicting tags are never moved. On failure, retry the failed job;
  the artifact is retained 14 days. The launcher check runs separately for
  RC.3 and 0.2.0.
- The manual GitHub release form still works but creates the tag before tests.

CLI alternative:

```sh
gh workflow run publish.yml --ref fix/backend-market-history -f publish_release=true
```

## Development

```sh
npm ci
npm test
npm run lint
```

MIT. Parts of the code, tests and documentation were developed with ChatGPT assistance.
