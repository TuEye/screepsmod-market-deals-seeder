'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const vm = require('vm');

async function test() {
  let now = new Date(2026, 2, 30, 8);
  const timers = [];
  const errors = [];
  const env = {
    MARKET_SEED_DAYS: '2', MARKET_SEED_MIN_DEALS_PER_DAY: '3',
    MARKET_SEED_AMOUNT_PER_DEAL: '7', MARKET_SEED_PRICE_SCALE: '100',
    MARKET_SEED_BLACKLIST: ' X, G '
  };
  const sandbox = {
    module: {}, process: {env},
    console: {log() {}, error: (msg, error) => errors.push(error)},
    setTimeout: (fn, delay) => timers.push({fn, delay}),
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now.getTime()])); }
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./index'), 'utf8'), sandbox);
  const mod = sandbox.module.exports;
  const tag = 'market-deals-seed';
  const old = new Date(2026, 2, 28, 17);
  const real = {type: 'market.sell', market: {resourceType: 'O'}, date: old};
  let rows = [real, {...real, __seededBy: tag}, {...real, __seededBy: 'other'},
    {...real, date: new Date(2026, 2, 29, 22)}];
  const orders = [100, 300, 500, 90000, 80000].map((price, i) => ({
    price, resourceType: 'O', remainingAmount: i === 4 ? 0 : 1
  }));
  orders.push({...orders[0], resourceType: 'X'});
  let stats = 0;
  const money = {
    find(query) {
      const range = query.$and[1].date;
      return rows.filter(r => r.date >= range.$gte && r.date < range.$lt);
    },
    removeWhere(query) {
      const [marker, type, range] = query.$and;
      assert.strictEqual(marker.__seededBy, tag);
      assert.strictEqual(type.type, 'market.sell');
      rows = rows.filter(r => r.__seededBy !== tag || r.type !== type.type || r.date >= range.date.$lt);
    },
    insert(row) { rows.push(row); return row; }
  };
  const db = {'users.money': money, 'market.orders': {find(query) {
    assert.strictEqual(query.active, true);
    return orders;
  }}};
  const common = {storage: {db}};
  for (let i = 0; i < 8; i++) mod({common, engine: new EventEmitter()});
  const backend = new EventEmitter();
  const config = {common, backend};
  mod(config);
  mod(config);
  assert.strictEqual(timers.length, 0);
  config.cronjobs = {calcMarketStats: [3600, () => {
    assert.strictEqual(rows.length, 8);
    stats++;
  }]};
  backend.emit('expressPostConfig');
  async function run() {
    assert.strictEqual(timers.length, 1);
    await timers.shift().fn();
    assert.strictEqual(timers[0].delay, 43200000);
  }
  await run();
  assert.strictEqual(errors.length, 0);
  assert(rows.includes(real));
  assert(rows.some(r => r.__seededBy === 'other'));
  const seeded = rows.filter(r => r.__seededBy === tag);
  assert.strictEqual(seeded.length, 5);
  for (const r of seeded) {
    assert(r.date <= now && r.date >= new Date(2026, 2, 29));
    assert.strictEqual(r.market.resourceType, 'O');
    assert(r.market.price >= 3.8 && r.market.price <= 4.2);
    assert.strictEqual(r.change, 7 * r.market.price);
  }
  now = new Date(2026, 2, 30, 15);
  await run();
  assert.strictEqual(stats, 2);
  assert.strictEqual(rows.length, 8);
  const failure = new Error('read failed');
  money.find = () => Promise.reject(failure);
  await run();
  assert.strictEqual(errors[0], failure);
  money.find = () => undefined;
  await run();
  assert.strictEqual(errors.length, 2);
  env.MARKET_SEED_DAYS = '0';
  await run();
  assert.strictEqual(errors.length, 3);
  assert.strictEqual(stats, 2);
  assert.strictEqual(rows.length, 8);
  console.log('Market seeder tests passed');
}

test().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
