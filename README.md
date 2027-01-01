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

## Upgrading with screeps-launcher

When using [screeps-launcher](https://github.com/screepers/screeps-launcher)
with an existing `yarn.lock`, a wildcard dependency in `mods` may retain
the installed 0.1.0 release. A `pinnedPackages` entry alone is not a
reliable upgrade procedure. In the launcher configuration, keep the mod
in `mods` and add an exact version to `extraPackages` (merge this into
your existing configuration, preserving other entries):

```yaml
mods:
  - screepsmod-market-deals-seeder
extraPackages:
  screepsmod-market-deals-seeder: "0.2.0-rc.3"
```

Remove any conflicting seeder entry from `pinnedPackages`, and stop the
server before applying the configuration. From the launcher working directory:

```sh
./screeps-launcher apply
node -p "require('./node_modules/screepsmod-market-deals-seeder/package.json').version"
```

The version check should print `0.2.0-rc.3`. Use `0.2.0` instead once the stable release is published. Restart normally after a successful
apply. No manual edit to `yarn.lock` or removal of the entire lockfile is
needed. The launcher writes `extraPackages` into direct dependencies,
whereas `pinnedPackages` becomes Yarn resolutions
([source, v1.17.0](https://github.com/screepers/screeps-launcher/blob/v1.17.0/launcher/packages.go)).

This upgrade path was tested using launcher v1.17.0, Yarn 1.22.22 and a
local test registry containing 0.1.0 and the prepared 0.2.0 package. The
same procedure was also verified from 0.1.0 to 0.2.0-rc.2 using the public
npm registry. The release workflow repeats the test against npm after
RC.3 and the stable 0.2.0 become available. See the [verification report](https://github.com/TuEye/screepsmod-market-deals-seeder/blob/v0.2.0-rc.3/VERIFICATION.md)
for the test scope.

## Prerequisites: active orders

The seeder needs active buy or sell orders with a valid positive price and
remaining amount. These may come from players or a market mod. It never
creates orders itself. [screepsmod-dynamicmarket](https://github.com/ScreepsMods/screepsmod-dynamicmarket/blob/master/lib/backend.js)
creates NPC orders at ownerless terminals; on the standard map without
NPC terminals, it needs such terminals to be added first.

## Startup and the runner cache

Install the mod in the shared mod list on the backend, main and all runners.
Restart the processes together after installation. On Screeps 4.3.4 with
@screeps/driver 5.3.0, main and runners await creation of the users queue.
The mod defers that one call until the backend has finished seeding and
awaited calcMarketStats. If eligible orders are absent, it checks every
two seconds for up to 30 seconds from the backend hook, logs
`no orders yet, retrying` once and releases the game if none appear.
A successful initial seed logs `history ready after N s`.
The gate prevents an empty initial cache when orders are available in time.
There is no driver file change or extra service.

Each process requests confirmation over Screeps storage pub/sub every 500 ms
with a unique request ID. Use one backend per storage namespace. If seeding
fails, messaging fails or the 90-second wait expires, the engine proceeds
and logs an error. Check backend errors and restart affected runners after
the statistics are present. An already populated runner cache is not cleared
by the mod. Resources seeded after the initial gate opens can remain absent
from already loaded runner caches for up to three hours. Restart affected
runners if immediate visibility is needed. A stats rebuild also temporarily
clears the collection; serializing rebuilds does not make them atomic for
readers. Other driver versions must also await users queue creation for
this startup coordination to work.

Check `Game.market.getHistory("KHO2")` in the game console. On a clean
world with an eligible KHO2 order and defaults, expect 14 daily rows.

## Behavior

Only the backend schedules a run, after `expressPostConfig` and 12 hours after
completion of a regular pass or at the next daily opening, whichever comes
first. Between regular passes, it checks active orders every five minutes.
It starts another seed pass only if it finds an eligible non-blacklisted
resource not covered by its previous successful pass. Discovery does not
postpone regular runs. All passes run sequentially. Use one backend per
database. There is no distributed lock between independent backend instances.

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
- Invoke the backend's `calcMarketStats` cron function after an initial pass
  with eligible orders (even when no sales need adding), or after any pass
  that inserted or deleted sales. A later unchanged pass does not trigger a
  rebuild. Scheduled and on-demand rebuilds use the same serial queue inside a single
  backend so the delete and insert phases cannot overlap.
  Its own lookback (14 days in @screeps/backend 3.3.3) is independent of DAYS.

## Environment

| Variable | Default | Meaning |
| --- | ---: | --- |
| MARKET_SEED_DAYS | 14 | Number of eligible calendar days to fill (maximum 14) |
| MARKET_SEED_RETENTION_DAYS | 0 | Days of synthetic sales to keep. Zero disables cleanup |
| MARKET_SEED_MIN_DEALS_PER_DAY | 10 | Minimum sales per resource and day (maximum 1000) |
| MARKET_SEED_AMOUNT_PER_DEAL | 1000 | Units per synthetic sale |
| MARKET_SEED_PRICE_SCALE | 1000 | Order price units per credit (1 for full credits) |
| MARKET_SEED_BLACKLIST | empty | Comma-separated resources to skip |

The backend reads a rolling 336 hours (14 × 24 hours). Values above 14 are
allowed for raw retention and cannot extend that statistics window.
DAYS above 14 and MIN_DEALS_PER_DAY above 1000 are capped with a warning. The
seeder and backend group by backend-local date. Keep the server time zone
consistent across restarts. New seeds use matching local and UTC dates.
Existing timestamps and real sales are left intact.

Unset, empty and whitespace-only values use their defaults. Nonblank
numeric values must contain decimal digits only, without signs, spaces,
exponents or decimal points, and fit in a safe integer. Zero is accepted
only for RETENTION_DAYS. Only variables prefixed with
`MARKET_SEED_` are read. Rename any unprefixed settings from earlier test
builds and restart the backend after changes.

## Optional cleanup

Cleanup is off when `MARKET_SEED_RETENTION_DAYS` is omitted or set to `0`.
To enable age-based cleanup, set retention to at least the effective
seed window. To fill 14 days while keeping 30:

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

## Existing data from 0.1.0

Version 0.1.0 could insert duplicated synthetic sales when several server
processes initialized the mod. Upgrading does not rewrite these sales or
deduplicate historical prices immediately. They age out of the backend's
rolling 14-day statistics window. The raw rows remain until explicitly
removed or they expire under enabled retention.

If you prefer an immediate reset of the synthetic history, stop the running
game and seeder processes, back up your database, then use the following
through the server's database administration interface (not the game console):

```js
db['users.money'].removeWhere({__seededBy:'market-deals-seed'})
```

This removes **all** rows with the exact marker, regardless of age or type.
Only use it if you intend to delete the entire marked history. To restrict
the reset to marked sales, add `type: 'market.sell'` to the predicate.
Restart with 0.2.0-rc.3 or later to regenerate history from available active orders.
Keep retention disabled if you want to preserve existing raw sales.

## Release candidates

Install the published candidate with `npm install screepsmod-market-deals-seeder@rc`.
The default install follows `latest`.

For maintainers, set the package version and matching lockfile to
`X.Y.Z-rc.N` for a release candidate or `X.Y.Z` for a stable release.
Use **Actions → publish → Run workflow**, select the release branch,
and enable `publish_release`. With that option disabled, the workflow
only tests and packs the package without creating a tag or publishing.
You can supply release notes, or add a version-specific file at
`.github/release-notes/vX.Y.Z.md`.

The automated branch release runs these jobs in order:

1. Validate the package version, run a clean install, build, lint and tests,
   then pack the npm tarball.
2. Create the matching Git tag and GitHub release on the exact tested
   commit (pre-release for RCs).
3. Publish the tested tarball to npm using `rc` for candidates or `latest`
   for stable versions.

If preflight fails, no tag or release is created. If npm publishing fails
after the GitHub release has been created, rerun the failed publish job;
there is no need to delete the release or tag. The packed artifact is
retained for 14 days. The separate post-publish launcher verification for
0.2.0 and RC.3 can also be rerun independently. An existing tag pointing
to a different commit is never moved by the automated workflow.

The previous manual GitHub release form remains supported for compatibility,
but it creates the tag before preflight runs. Prefer the Actions workflow
for new releases. If the branch workflow exists but the web interface does
not show its inputs, use the GitHub CLI with that branch, for example:

```sh
gh workflow run publish.yml --ref fix/backend-market-history -f publish_release=true
```

## Development

Run `npm test` for the standalone regression suite and `npm run lint` after
installing development dependencies.
