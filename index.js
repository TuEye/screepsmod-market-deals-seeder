'use strict';

const TAG = 'market-deals-seed';
const INTERVAL = 12 * 60 * 60 * 1000;
const registered = new WeakSet();

function setting(name, fallback) {
  const key = 'MARKET_SEED_' + name;
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  if (name === 'RETENTION_DAYS') {
    if (!/^\d+$/.test(raw)) throw new Error(key + ' must be a non-negative decimal integer');
    if (Number(raw) === 0) return 0;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(key + ' must be a positive integer');
  }
  return value;
}

function medianPrices(orders, blacklist) {
  const prices = new Map();
  for (const order of orders) {
    const { resourceType, price } = order;
    if (!resourceType || blacklist.has(resourceType) || !(order.remainingAmount > 0) ||
        !Number.isFinite(price) || price <= 0) continue;
    if (!prices.has(resourceType)) prices.set(resourceType, []);
    prices.get(resourceType).push(price);
  }
  for (const [resource, values] of prices) {
    values.sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    prices.set(resource, values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2);
  }
  return prices;
}

function midnight(now, offset) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
}

// Keep both the backend's local date and the ISO/UTC date on the same day.
function windowFor(day) {
  const utc = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
  // Use the later UTC equivalent of winter/summer 10:00. A stable opening
  // keeps the oldest day inside 336 hours even when clocks fall back.
  const year = day.getFullYear();
  const offset = Math.max(new Date(year, 0, 1, 10).getTimezoneOffset(),
    new Date(year, 6, 1, 10).getTimezoneOffset());
  const start = Math.max(new Date(day).setHours(10), utc, utc + (600 + offset) * 60000);
  const end = Math.min(new Date(day).setHours(18), utc + 86400000 - 1);
  if (!(start <= end)) throw new Error('Invalid market day');
  return {start, end};
}

function dealDate(range, now) {
  const end = Math.min(range.end, now.getTime());
  if (end < range.start) throw new Error('Market window has not opened');
  return new Date(range.start + Math.floor(Math.random() * (end - range.start + 1)));
}

function nextRollover(now) {
  const today = windowFor(now).start;
  return now < today ? today : windowFor(midnight(now, 1)).start;
}

// Some adapters return no deletion count. Check the same narrow predicate
// before and after removal to avoid reporting success on a swallowed error.
async function prune(money, cutoff) {
  const filter = {$and: [
    {__seededBy: TAG}, {type: 'market.sell'}, {date: {$lt: cutoff}}
  ]};
  const before = await money.count(filter);
  if (!Number.isSafeInteger(before) || before < 0) throw new Error('Invalid retention count');
  if (!before) return 0;
  await money.removeWhere(filter);
  const remaining = await money.count(filter);
  if (remaining !== 0) throw new Error('Seed cleanup incomplete or could not be verified');
  return before;
}

async function seed(config) {
  // Recommended maximum: 14 local days. Backend 3.3.3 reads only the last
  // 336 hours. Higher values retain extra sales without extending its history.
  const days = setting('DAYS', 14);
  const retention = setting('RETENTION_DAYS', 0);
  if (retention && retention < days) {
    throw new Error('MARKET_SEED_RETENTION_DAYS must be 0 or at least MARKET_SEED_DAYS');
  }
  const minimum = setting('MIN_DEALS_PER_DAY', 10);
  const amount = setting('AMOUNT_PER_DEAL', 1000);
  const scale = setting('PRICE_SCALE', 1000);
  const blacklist = new Set((process.env.MARKET_SEED_BLACKLIST || '').split(',').map(s => s.trim()));
  const db = config.common.storage.db;
  const money = db['users.money'];
  const job = config.cronjobs && config.cronjobs.calcMarketStats;
  if (!job || typeof job[1] !== 'function') throw new Error('calcMarketStats unavailable');

  const now = new Date();
  const latest = midnight(now, now < windowFor(now).start ? -1 : 0);
  const oldest = midnight(latest, 1 - days);
  const cutoff = retention ? midnight(latest, 1 - retention) : null;
  if (!Number.isFinite(oldest.getTime()) || (cutoff && !Number.isFinite(cutoff.getTime()))) {
    throw new Error('Invalid calendar window');
  }
  const prices = medianPrices(await db['market.orders'].find({active: true}), blacklist);

  // Count whole local days, including real sales outside 10–18.
  // Read before writing anything. Some storage adapters resolve errors as undefined.
  const sales = await money.find({$and: [
    {type: 'market.sell'}, {date: {$gte: oldest, $lt: midnight(now, 1)}}
  ]});
  if (!Array.isArray(sales)) throw new Error('Invalid users.money result');
  const totals = new Map();
  for (const sale of sales) {
    if (!sale.market || !prices.has(sale.market.resourceType)) continue;
    const key = sale.market.resourceType + ':' + new Date(sale.date).setHours(0, 0, 0, 0);
    const total = totals.get(key) || {count: 0, volume: 0};
    total.count++;
    const quantity = sale.market.amount;
    if (Number.isFinite(quantity) && quantity > 0) total.volume += quantity;
    totals.set(key, total);
  }

  const deleted = cutoff ? await prune(money, cutoff) : 0;
  let inserted = 0;
  for (const [resourceType, median] of prices) {
    for (let d = 0; d < days; d++) {
      const day = midnight(latest, -d);
      const key = resourceType + ':' + day.getTime();
      const {count, volume} = totals.get(key) || {count: 0, volume: 0};
      // One full seed contributes one transaction and 'amount' units.
      const needed = Math.max(minimum - count, minimum - Math.floor(volume / amount));
      if (needed <= 0) continue;
      const range = windowFor(day);
      for (let i = 0; i < needed; i++) {
        const price = median / scale * (0.95 + Math.random() * 0.1);
        await money.insert({
          user: 'system', type: 'market.sell', date: dealDate(range, now),
          change: amount * price, market: {resourceType, amount, price}, __seededBy: TAG
        });
        inserted++;
      }
    }
  }
  await job[1]();
  console.log('[market-deals-seed] Done. resources=' + prices.size + ' inserted=' + inserted + ' deleted=' + deleted);
}

// A fresh request/reply avoids trusting a persisted flag from an earlier boot.
const REQUEST = TAG + ':waiting';
const REPLY = TAG + ':ready';

function waitForBackend(bus) {
  return new Promise(resolve => {
    const id = process.pid + '-' + Date.now() + '-' + Math.random();
    let done = false;
    function finish(reason) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      clearInterval(poll);
      if (reason) console.error('[market-deals-seed] Starting without history:', reason);
      resolve();
    }
    const timeout = setTimeout(() => finish('backend timeout'), 90000);
    const poll = setInterval(request, 500);
    async function request() {
      try {
        await bus.publish(REQUEST, id);
      } catch (error) {
        finish(error);
      }
    }
    Promise.resolve().then(() => bus.subscribe(REPLY, message => {
      if (message === id) finish();
      if (message === id + ':failed') finish('seed failed');
    })).then(request, finish);
  });
}

function installStartupGate(config) {
  const engine = config.engine;
  if (!engine || !engine.once || registered.has(engine)) return;
  registered.add(engine);
  engine.once('init', role => {
    if (role !== 'main' && role !== 'runner') return;
    const queue = engine.driver && engine.driver.queue;
    const bus = config.common.storage.pubsub;
    if (!queue || !queue.create || !bus) return;
    // Screeps 4.3.4 awaits creation of the users queue in both loops.
    // Hold main too so its tick watchdog cannot reset the queue while waiting.
    const create = queue.create;
    queue.create = function gated(name, ...args) {
      if (name !== 'users') return create.call(this, name, ...args);
      if (queue.create === gated) queue.create = create;
      return waitForBackend(bus).then(() => create.call(this, name, ...args));
    };
  });
}

// Both the hourly scheduler and the seeder call this same entry. Each rebuild
// deletes all statistics first, so keep the entire async operation exclusive.
function serializeStats(job) {
  if (!job || typeof job[1] !== 'function') return;
  const calculate = job[1];
  let tail = Promise.resolve();
  job[1] = function(...args) {
    const result = tail.then(() => calculate.apply(this, args));
    // The scheduler ignores the return value. Log failures and let the next
    // rebuild run, while preserving rejection for callers that await it.
    tail = result.catch(error => console.error('[market-deals-seed] Statistics failed', error));
    return result;
  };
}

module.exports = function(config) {
  if (!config) return;
  installStartupGate(config);
  const backend = config.backend;
  if (!backend || typeof backend.once !== 'function' || registered.has(backend)) return;
  registered.add(backend);

  let status = 'pending';
  async function run() {
    status = 'pending';
    const next = nextRollover(new Date());
    try {
      await seed(config);
      status = 'ready';
    } catch (error) {
      status = 'failed';
      console.error('[market-deals-seed] ERROR', error);
    } finally {
      // Also run at the daily rollover, even when the previous pass crossed it.
      const delay = Math.min(INTERVAL, next - Date.now());
      setTimeout(run, Math.max(1000, delay));
    }
  }

  backend.once('expressPostConfig', () => {
    serializeStats(config.cronjobs && config.cronjobs.calcMarketStats);
    const bus = config.common.storage.pubsub;
    if (bus) {
      Promise.resolve().then(() => bus.subscribe(REQUEST, id => {
        if (status === 'pending') return;
        Promise.resolve().then(() => bus.publish(REPLY, status === 'ready' ? id : id + ':failed'))
          .catch(error => console.error('[market-deals-seed] Reply failed', error));
      })).catch(error => console.error('[market-deals-seed] Subscribe failed', error));
    }
    setTimeout(run, 2000);
  });
};
