'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const vm = require('vm');

function insertSale(rows, row) {
  row._id = 'sale-' + rows.length;
  rows.push(row);
  return row;
}

function statsRows(sales) {
  const rows = new Map();
  for (const sale of sales) {
    if (!sale.market) continue;
    const resourceType = sale.market.resourceType;
    const date = new Date(sale.date).toDateString();
    const key = JSON.stringify([resourceType, date]);
    rows.set(key, {_id: key, resourceType, date});
  }
  return [...rows.values()];
}

async function testStartup() {
  const events = new EventEmitter();
  const timers = new Map();
  const intervals = new Set();
  const sandbox = {
    module: {}, process: {pid: 1, env: {}}, console: {log() {}, error() {}},
    setTimeout(fn, ms) { timers.set(ms, fn); return ms; },
    clearTimeout(ms) { timers.delete(ms); },
    setInterval(fn) { intervals.add(fn); return fn; },
    clearInterval(fn) { intervals.delete(fn); }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./index'), 'utf8'), sandbox);
  const mod = sandbox.module.exports;
  const pubsub = {
    publish: (channel, payload) => events.emit(channel, payload),
    subscribe: (channel, fn) => events.on(channel, fn)
  };
  const sales = [];
  let history = [];
  const db = {'market.orders': {find: () => [{resourceType: 'O', price: 1, remainingAmount: 1}]},
    'users.money': {find: () => sales, insert: row => insertSale(sales, row)},
    'market.stats': {find: () => history}};
  const common = {storage: {db, pubsub}};
  const backend = new EventEmitter();
  let complete;
  const pending = new Promise(resolve => { complete = resolve; });
  mod({common, backend, cronjobs: {calcMarketStats: [3600, async () => {
    await pending;
    history = statsRows(sales);
    return history;
  }]}});
  backend.emit('expressPostConfig');
  function makeQueue(role) {
    const engine = new EventEmitter();
    engine.driver = {queue: {create: name => name}};
    mod({engine, common});
    engine.emit('init', role);
    return engine.driver.queue;
  }
  assert.strictEqual(makeQueue('processor').create('rooms'), 'rooms');
  const main = makeQueue('main');
  assert.strictEqual(main.create('rooms'), 'rooms');
  const waits = [main.create('users'), makeQueue('runner').create('users')];
  const started = timers.get(2000)();
  await new Promise(resolve => setImmediate(resolve));
  events.emit('market-deals-seed:ready', 'stale');
  assert.strictEqual(intervals.size, 2);
  complete();
  await started;
  for (const poll of [...intervals]) await poll();
  assert.strictEqual(intervals.size, 0);
  assert.deepStrictEqual(await Promise.all(waits), ['users', 'users']);
  assert.strictEqual(main.create('users'), 'users');
  const delayed = makeQueue('runner').create('users');
  timers.get(90000)();
  assert.strictEqual(await delayed, 'users');
}

function testCalendar() {
  const sandbox = {module: {}};
  vm.runInNewContext(fs.readFileSync(require.resolve('./index'), 'utf8'), sandbox);
  const beforeOpening = new Date(2026, 0, 4, 0, 47, 31, 500);
  const opening = sandbox.windowFor(sandbox.midnight(beforeOpening, 0));
  assert.strictEqual(sandbox.nextRollover(beforeOpening), opening.start);
  assert.strictEqual(sandbox.windowFor(beforeOpening).end, opening.end);
  for (const month of [0, 2, 3, 9, 10, 11]) {
    for (const day of [1, 15, 25, 30]) {
      for (const hour of [0, 3, 8, 9, 10, 11, 14, 18, 23]) {
        const now = new Date(2026, month, day, hour, 59, 59);
        const latest = sandbox.midnight(now, now < sandbox.windowFor(now).start ? -1 : 0);
        const dates = new Set();
        for (let d = 0; d < 14; d++) {
          const local = sandbox.midnight(latest, -d);
          const range = sandbox.windowFor(local);
          assert(range.start > now.getTime() - 336 * 3600000);
          for (const date of [new Date(range.start), sandbox.dealDate(range, now)]) {
            assert(date <= now);
            assert.strictEqual(date.getUTCFullYear(), local.getFullYear());
            assert.strictEqual(date.getUTCMonth(), local.getMonth());
            assert.strictEqual(date.getUTCDate(), local.getDate());
            assert.strictEqual(date.toDateString(), local.toDateString());
            dates.add(date.toISOString().slice(0, 10));
          }
        }
        assert.strictEqual(dates.size, 14);
      }
    }
  }
}

async function testMarketRebuilds() {
  const timers = [];
  const sandbox = {
    module: {}, console: {log() {}, error() {}},
    process: {env: {DAYS: '1', MIN_DEALS_PER_DAY: '2', AMOUNT_PER_DEAL: '3', PRICE_SCALE: '4'}},
    setTimeout: fn => timers.push(fn)
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./index'), 'utf8'), sandbox);
  const backend = new EventEmitter();
  const sales = [];
  const date = new Date();
  date.setDate(date.getDate() - 1);
  date.setHours(12, 0, 0, 0);
  for (let i = 0; i < 10; i++) {
    sales.push({type: 'market.sell', date, market: {resourceType: 'O', amount: 1}});
  }
  const rows = [];
  const db = {
    'market.orders': {find: () => [{resourceType: 'O', price: 3000, remainingAmount: 1}]},
    'users.money': {find: () => sales, removeWhere() {}, insert: row => insertSale(sales, row)},
    'market.stats': {find: () => rows}
  };
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const job = [3600, async function(options) {
    calls++;
    rows.length = 0;
    if (options && options.scheduled) await blocked;
    rows.push(...statsRows(sales));
    return rows.slice();
  }];
  sandbox.module.exports({backend, common: {storage: {db}}, cronjobs: {calcMarketStats: job}});
  backend.emit('expressPostConfig');
  const scheduled = job[1]({scheduled: true});
  const seed = timers.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(calls, 1);
  release();
  await Promise.all([scheduled, seed]);
  assert.strictEqual(calls, 2);
  assert.strictEqual(rows.length, 14);
  assert(rows.every(row => row.resourceType === 'O'));
  const seeded = sales.filter(s => s.__seededBy === 'market-deals-seed');
  assert.strictEqual(seeded.length, 140);
  assert.strictEqual(new Set(seeded.map(s => s.date.toDateString())).size, 14);
  assert(seeded.every(s => s.market.amount === 1000 && Math.abs(s.market.price - 3) < 0.151));
  const yesterday = sales.filter(s => s.date.toDateString() === date.toDateString());
  assert.strictEqual(yesterday.reduce((sum, s) => sum + s.market.amount, 0), 10010);
  await timers.shift()();
  assert.strictEqual(sales.length, 150);
}

async function testRetention() {
  const timers = [];
  const env = {};
  const errors = [];
  const logs = [];
  const sandbox = {
    module: {}, process: {env},
    console: {log: line => logs.push(line), error: (msg, err) => errors.push(err)},
    setTimeout: fn => timers.push(fn),
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [2026, 2, 30, 8])); }
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./index'), 'utf8'), sandbox);
  const cutoff = new Date(2026, 1, 28); // March 29 is the latest eligible day.
  const old = {type: 'market.sell', __seededBy: 'market-deals-seed', date: new Date(+cutoff - 1)};
  const kept = [{...old, date: cutoff}, {...old, type: 'market.buy'},
    {...old, __seededBy: 'another-mod'}, {type: old.type, date: old.date}];
  let rows = [old, ...kept];
  let deletes = 0;
  let counts = 0;
  function matches(query) {
    const [marker, type, range] = query.$and;
    return row => row.__seededBy === marker.__seededBy &&
      row.type === type.type && row.date < range.date.$lt;
  }
  const money = {
    find: () => [],
    count(query) { counts++; return rows.filter(matches(query)).length; },
    removeWhere(query) { deletes++; rows = rows.filter(row => !matches(query)(row)); }
  };
  const db = {'market.orders': {find: () => []}, 'users.money': money, 'market.stats': {find: () => []}};
  const config = {common: {storage: {db}}, cronjobs: {calcMarketStats: [3600, () => []]}};
  async function run() {
    try {
      await sandbox.seed(config, sandbox.settings(), new Map(), false, {dirty: false});
    } catch (error) {
      errors.push(error);
    }
  }
  await run();
  env.MARKET_SEED_RETENTION_DAYS = '0';
  await run();
  assert.strictEqual(errors.length, 0);
  assert.strictEqual(logs.length, 2);
  for (const bad of ['13', '-1', '1.5', 'abc', '9999999999999999999', '1000000000']) {
    env.MARKET_SEED_RETENTION_DAYS = bad;
    const previous = errors.length;
    await run();
    assert.strictEqual(errors.length, previous + 1);
  }
  assert.strictEqual(counts, 0);
  assert.strictEqual(deletes, 0);
  env.MARKET_SEED_RETENTION_DAYS = '30';
  await run();
  assert.deepStrictEqual(rows, kept);
  assert(logs[2].endsWith('deleted=1'));
  await run();
  assert(logs[3].endsWith('deleted=0'));
  assert.strictEqual(deletes, 1);
  money.count = () => undefined;
  await run();
  assert.strictEqual(deletes, 1);
  assert.strictEqual(logs.length, 4);
}

async function testDiscovery() {
  let clock = new Date(2026, 0, 4, 16).getTime();
  const timers = [];
  const warnings = [];
  const logs = [];
  const readyLogs = () => logs.filter(m => m.includes('history ready after'));
  const errors = [];
  const env = {MARKET_SEED_BLACKLIST: 'X', MARKET_SEED_DAYS: '1', MARKET_SEED_MIN_DEALS_PER_DAY: '1'};
  const sandbox = {
    module: {}, process: {env},
    console: {log: m => logs.push(m), warn: m => warnings.push(m), error: (m, e) => errors.push(e)},
    Date: class extends Date {
      static now() { return clock; }
      constructor(...args) { super(...(args.length ? args : [clock])); }
    },
    setTimeout: (fn, delay) => timers.push({fn, delay})
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./index'), 'utf8'), sandbox);
  const order = {resourceType: 'O', price: 2000, remainingAmount: 1};
  const orders = [{...order, resourceType: 'X'}, {...order, remainingAmount: 0}];
  let reads = 0, stats = 0, checks = 0;
  let rows = [];
  let history = [];
  const money = {
    find() { reads++; return rows; },
    insert: row => insertSale(rows, row)
  };
  const db = {'market.orders': {find() { checks++; return orders; }}, 'users.money': money,
    'market.stats': {find: () => history}};
  const bus = new EventEmitter();
  const replies = [];
  const pubsub = {subscribe: (channel, fn) => bus.on(channel, fn),
    publish: (channel, payload) => bus.emit(channel, payload)};
  bus.on('market-deals-seed:ready', id => replies.push(id));
  function boot() {
    timers.length = 0;
    bus.removeAllListeners('market-deals-seed:waiting');
    const backend = new EventEmitter();
    sandbox.module.exports({backend, common: {storage: {db, pubsub}}, cronjobs: {calcMarketStats: [3600, () => {
      stats++;
      history = statsRows(rows);
      return history;
    }]}});
    backend.emit('expressPostConfig');
  }
  async function tick(delay) {
    assert.strictEqual(timers.length, 1);
    const timer = timers.shift();
    if (delay !== undefined) assert.strictEqual(timer.delay, delay);
    clock += timer.delay;
    await timer.fn();
    assert.deepStrictEqual(errors, []);
  }
  boot();
  for (let i = 0; i < 14; i++) await tick(2000);
  assert.strictEqual(reads, 0);
  assert.strictEqual(logs.length, 0);
  bus.emit('market-deals-seed:waiting', 'before');
  await tick(2000);
  bus.emit('market-deals-seed:waiting', 'after');
  await Promise.resolve();
  assert.deepStrictEqual(replies, ['after']);
  assert.strictEqual(checks, 15);
  assert.strictEqual(warnings.length, 1);
  assert(logs.some(m => m.includes('no orders after 30 s; releasing startup gate')));
  assert.strictEqual(stats, 0);
  assert.strictEqual(reads, 0);
  const initialReads = reads;
  await tick(300000);
  assert.strictEqual(warnings.length, 1);
  assert.strictEqual(reads, initialReads);
  orders.push(order);
  await tick(300000);
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(readyLogs(), ['[market-deals-seed] history ready after 630 s (startup gate already released)']);
  const afterFirst = stats;
  await tick(300000);
  assert.strictEqual(reads, initialReads + 1);
  assert.strictEqual(stats, afterFirst);
  orders.push({...order, resourceType: 'K'});
  await tick(300000);
  assert.deepStrictEqual(rows.map(r => r.market.resourceType), ['O', 'K']);
  assert.strictEqual(stats, afterFirst + 1);
  const before = reads;
  for (let i = 4; i < 144; i++) await tick(300000);
  assert.strictEqual(reads, before + 1);
  assert.strictEqual(stats, afterFirst + 1);
  const rollover = sandbox.nextRollover(new Date(clock));
  while (clock < rollover) await tick();
  assert.strictEqual(clock, rollover);
  assert.strictEqual(rows.length, 4);
  assert.strictEqual(stats, afterFirst + 2);
  assert.strictEqual(readyLogs().length, 1);

  // The initial rebuild is required even if all sales already exist.
  orders.splice(2);
  boot();
  await tick(2000);
  await tick(2000);
  orders.push(order);
  await tick(2000);
  assert.strictEqual(readyLogs().length, 2);
  assert.strictEqual(readyLogs()[1], '[market-deals-seed] history ready after 6 s');
  assert.strictEqual(stats, afterFirst + 3);
  assert.strictEqual(rows.length, 4);
  orders.push({...order, resourceType: 'K'});
  await tick(300000);
  assert.strictEqual(stats, afterFirst + 3);
  await tick(300000);
  assert.strictEqual(stats, afterFirst + 3);
  assert.strictEqual(readyLogs().length, 2);

  boot();
  await tick(2000);
  assert.strictEqual(readyLogs().length, 3);
  assert.strictEqual(readyLogs()[2], '[market-deals-seed] history ready after 2 s');
  await tick(300000);
  assert.strictEqual(readyLogs().length, 3);

  // Late orders with existing sales still report history readiness once.
  orders.splice(2);
  boot();
  for (let i = 0; i < 15; i++) await tick(2000);
  assert.strictEqual(readyLogs().length, 3);
  const existingStats = stats;
  const existingRows = rows.length;
  orders.push(order);
  await tick(300000);
  assert.strictEqual(readyLogs().length, 4);
  assert.strictEqual(readyLogs()[3], '[market-deals-seed] history ready after 330 s (startup gate already released)');
  assert.strictEqual(rows.length, existingRows);
  assert.strictEqual(stats, existingStats);
  await tick(300000);
  assert.strictEqual(readyLogs().length, 4);
}

async function testDatabaseRecovery() {
  let clock = new Date(2026, 0, 4, 16).getTime();
  const timers = [];
  const logs = [];
  const errors = [];
  const sales = [];
  let history = [];
  let inserts = 0;
  let rebuilds = 0;
  let mode = 'swallowed';
  const sandbox = {
    module: {}, process: {env: {MARKET_SEED_DAYS: '1', MARKET_SEED_MIN_DEALS_PER_DAY: '2'}},
    Date: class extends Date {
      static now() { return clock; }
      constructor(...args) { super(...(args.length ? args : [clock])); }
    },
    console: {log: m => logs.push(m), warn() {}, error: (m, e) => errors.push(e)},
    setTimeout: (fn, delay) => timers.push({fn, delay})
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./index'), 'utf8'), sandbox);
  const bus = new EventEmitter();
  const replies = [];
  const pubsub = {subscribe: (channel, fn) => bus.on(channel, fn),
    publish: (channel, payload) => bus.emit(channel, payload)};
  bus.on('market-deals-seed:ready', id => replies.push(id));
  const db = {
    'market.orders': {find: () => [{resourceType: 'O', remainingAmount: 1, price: 2000}]},
    'users.money': {find: () => sales, insert(row) {
      if (++inserts === 2) return undefined;
      return insertSale(sales, row);
    }},
    'market.stats': {find: () => history}
  };
  const job = [3600, () => {
    rebuilds++;
    history = [];
    const result = statsRows(sales);
    if (mode === 'swallowed') return undefined;
    if (mode === 'partial') return [undefined];
    if (mode === 'missing') return result;
    if (mode === 'empty') return [];
    if (mode === 'duplicate') {
      history = [...result, {...result[0], _id: 'duplicate'}];
      return history;
    }
    if (mode === 'rejected') throw new Error('stats unavailable');
    history = result;
    return result;
  }];
  const backend = new EventEmitter();
  sandbox.module.exports({backend, common: {storage: {db, pubsub}}, cronjobs: {calcMarketStats: job}});
  backend.emit('expressPostConfig');
  async function tick(delay) {
    assert.strictEqual(timers.length, 1);
    const timer = timers.shift();
    assert.strictEqual(timer.delay, delay);
    clock += delay;
    await timer.fn();
  }
  async function checkStatus(expected) {
    const id = 'request-' + replies.length;
    bus.emit('market-deals-seed:waiting', id);
    await Promise.resolve();
    assert.strictEqual(replies[replies.length - 1], id + (expected === 'failed' ? ':failed' : ''));
  }
  await tick(2000);
  assert.strictEqual(sales.length, 1);
  assert.strictEqual(inserts, 2);
  assert.strictEqual(rebuilds, 0);
  assert.strictEqual(logs.length, 0);
  assert(/Unconfirmed users.money insert/.test(String(errors[0])));
  await checkStatus('failed');

  for (const failure of ['swallowed', 'partial', 'missing', 'empty', 'duplicate']) {
    mode = failure;
    await tick(300000);
    assert.strictEqual(sales.length, 2);
    assert.strictEqual(inserts, 3);
    assert.strictEqual(logs.length, 0);
    await checkStatus('failed');
  }
  assert.strictEqual(rebuilds, 5);
  mode = 'ok';
  await tick(300000);
  assert.strictEqual(rebuilds, 6);
  assert.strictEqual(history.length, 1);
  assert.strictEqual(inserts, 3);
  assert(logs.some(m => m.endsWith('inserted=0 deleted=0')));
  assert.strictEqual(logs.filter(m => m.includes('history ready after')).length, 1);
  await checkStatus('ready');
  await tick(300000);
  assert.strictEqual(rebuilds, 6);

  // A failed hourly rebuild must also retry when all resources are covered.
  mode = 'rejected';
  await assert.rejects(job[1](), /stats unavailable/);
  await checkStatus('failed');
  mode = 'ok';
  await tick(300000);
  assert.strictEqual(rebuilds, 8);
  assert.strictEqual(inserts, 3);
  assert.strictEqual(logs.filter(m => m.includes('history ready after')).length, 1);
  await checkStatus('ready');
  await tick(300000);
  assert.strictEqual(rebuilds, 8);
}

function testSettings() {
  const env = {};
  const warnings = [];
  const sandbox = {module: {}, process: {env}, console: {warn: m => warnings.push(m)}};
  vm.runInNewContext(fs.readFileSync(require.resolve('./index'), 'utf8'), sandbox);
  for (const [key, field, fallback] of [
    ['DAYS', 'days', 14], ['RETENTION_DAYS', 'retention', 0],
    ['AMOUNT_PER_DEAL', 'amount', 1000], ['PRICE_SCALE', 'scale', 1000],
    ['MIN_DEALS_PER_DAY', 'minimum', 10]
  ]) {
    for (const input of ['', '  ', '\t', ' 30', '30 ', '30\n', '1e1', '0x10', '1.2', '-1']) {
      env['MARKET_SEED_' + key] = input;
      if (input.trim()) assert.throws(() => sandbox.settings(), /decimal integer/);
      else assert.strictEqual(sandbox.settings()[field], fallback);
    }
    delete env['MARKET_SEED_' + key];
  }
  env.MARKET_SEED_DAYS = '100000';
  env.MARKET_SEED_MIN_DEALS_PER_DAY = '1001';
  env.MARKET_SEED_BLACKLIST = '   ';
  const options = sandbox.settings();
  assert.strictEqual(options.days, 14);
  assert.strictEqual(options.minimum, 1000);
  assert.strictEqual(options.blacklist.size, 0);
  assert.strictEqual(warnings.length, 2);
}

async function test() {
  testSettings();
  await testDiscovery();
  await testDatabaseRecovery();
  await testRetention();
  await testMarketRebuilds();
  testCalendar();
  await testStartup();
  let now = new Date(2026, 2, 30, 8);
  const timers = [];
  const errors = [];
  const env = {
    MARKET_SEED_DAYS: '2', MARKET_SEED_RETENTION_DAYS: '2', MARKET_SEED_MIN_DEALS_PER_DAY: '3',
    MARKET_SEED_AMOUNT_PER_DEAL: '7', MARKET_SEED_PRICE_SCALE: '100',
    MARKET_SEED_BLACKLIST: ' X, G '
  };
  const sandbox = {
    module: {}, process: {env},
    console: {log() {}, error: (msg, error) => errors.push(error)},
    setTimeout: (fn, delay) => timers.push({fn, delay}),
    Date: class extends Date {
      static now() { return now.getTime(); }
      constructor(...args) { super(...(args.length ? args : [now.getTime()])); }
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./index'), 'utf8'), sandbox);
  const mod = sandbox.module.exports;
  const tag = 'market-deals-seed';
  const old = new Date(2026, 2, 27, 17);
  const real = {type: 'market.sell', market: {resourceType: 'O', amount: 7}, date: old};
  let rows = [real, {...real, __seededBy: tag}, {...real, __seededBy: 'other'},
    {...real, date: new Date(2026, 2, 29, 22)}];
  const orders = [100, 300, 500, 90000, 80000].map((price, i) => ({
    price, resourceType: 'O', remainingAmount: i === 4 ? 0 : 1
  }));
  orders.push({...orders[0], resourceType: 'X'});
  let stats = 0;
  let history = [];
  const money = {
    find(query) {
      const range = query.$and[1].date;
      return rows.filter(r => r.date >= range.$gte && r.date < range.$lt);
    },
    count(query) {
      return rows.filter(r => r.__seededBy === tag && r.type === 'market.sell' &&
        r.date < query.$and[2].date.$lt).length;
    },
    removeWhere(query) {
      const [marker, type, range] = query.$and;
      assert.strictEqual(marker.__seededBy, tag);
      assert.strictEqual(type.type, 'market.sell');
      rows = rows.filter(r => r.__seededBy !== tag || r.type !== type.type || r.date >= range.date.$lt);
    },
    insert: row => insertSale(rows, row)
  };
  const db = {'users.money': money, 'market.orders': {find(query) {
    assert.strictEqual(query.active, true);
    return orders;
  }}, 'market.stats': {find: () => history}};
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
    history = statsRows(rows);
    return history;
  }]};
  backend.emit('expressPostConfig');
  async function run() {
    assert.strictEqual(timers.length, 1);
    await timers.shift().fn();
    assert(timers[0].delay > 0 && timers[0].delay <= 43200000);
  }
  await run();
  assert.strictEqual(errors.length, 0);
  assert(rows.includes(real));
  assert(rows.some(r => r.__seededBy === 'other'));
  const seeded = rows.filter(r => r.__seededBy === tag);
  assert.strictEqual(seeded.length, 5);
  for (const r of seeded) {
    assert(r.date <= now && r.date >= new Date(2026, 2, 28) && r.date < new Date(2026, 2, 30));
    assert.strictEqual(r.date.getDate(), r.date.getUTCDate());
    assert.strictEqual(r.market.resourceType, 'O');
    assert(r.market.price >= 3.8 && r.market.price <= 4.2);
    assert.strictEqual(r.change, 7 * r.market.price);
  }
  now = new Date(2026, 2, 30, 15);
  await run();
  assert.strictEqual(stats, 2);
  assert.strictEqual(rows.length, 8);
  assert(rows.filter(r => r.__seededBy === tag).every(r => r.date >= new Date(2026, 2, 29)));
  const failure = new Error('read failed');
  now.setDate(now.getDate() + 1);
  money.find = () => Promise.reject(failure);
  await run();
  assert.strictEqual(errors[0], failure);
  now.setDate(now.getDate() + 1);
  money.find = () => undefined;
  await run();
  assert.strictEqual(errors.length, 2);
  env.MARKET_SEED_DAYS = '0';
  assert.throws(() => sandbox.settings(), /MARKET_SEED_DAYS/);
  assert.strictEqual(stats, 2);
  assert.strictEqual(rows.length, 8);
  console.log('Market seeder tests passed');
}

test().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
