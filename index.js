'use strict';

const TAG = 'market-deals-seed';
const INTERVAL = 12 * 60 * 60 * 1000;
const registered = new WeakSet();

const ORDER_CHECK = 5 * 60 * 1000;
const STARTUP_WAIT = 30000;
const RETRY = 2000;

function setting(name, fallback, maximum = Infinity) {
  const key = 'MARKET_SEED_' + name;
  const raw = process.env[key];
  if (raw === undefined || !raw.trim()) return fallback;
  const value = Number(raw);
  if (raw !== raw.trim() || !/^\d+$/.test(raw) || !Number.isSafeInteger(value) || (!value && fallback !== 0)) {
    throw new Error(key + ' must be a ' + (fallback ? 'positive' : 'non-negative') + ' decimal integer');
  }
  if (value > maximum) {
    console.warn('[market-deals-seed] ' + key + ' capped at ' + maximum);
    return maximum;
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

// Keep local and UTC calendar dates aligned.
function windowFor(day) {
  const utc = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
  // Use the later seasonal opening to keep the oldest day within 336 h across DST.
  const year = day.getFullYear();
  const offset = Math.max(new Date(year, 0, 1, 10).getTimezoneOffset(),
    new Date(year, 6, 1, 10).getTimezoneOffset());
  const start = Math.max(new Date(day).setHours(10, 0, 0, 0), utc, utc + (600 + offset) * 60000);
  const end = Math.min(new Date(day).setHours(18, 0, 0, 0), utc + 86400000 - 1);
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

// Verify deletion; some adapters swallow errors or return no count.
async function prune(money, cutoff, statsState) {
  const filter = {$and: [
    {__seededBy: TAG}, {type: 'market.sell'}, {date: {$lt: cutoff}}
  ]};
  const before = await money.count(filter);
  if (!Number.isSafeInteger(before) || before < 0) throw new Error('Invalid retention count');
  if (!before) return 0;
  statsState.dirty = true;
  await money.removeWhere(filter);
  const remaining = await money.count(filter);
  if (remaining !== 0) throw new Error('Seed cleanup incomplete or could not be verified');
  return before;
}

function settings() {
  const days = setting('DAYS', 14, 14);
  const retention = setting('RETENTION_DAYS', 0);
  if (retention && retention < days) {
    throw new Error('MARKET_SEED_RETENTION_DAYS must be 0 or at least MARKET_SEED_DAYS');
  }
  const minimum = setting('MIN_DEALS_PER_DAY', 10, 1000);
  const amount = setting('AMOUNT_PER_DEAL', 1000);
  const scale = setting('PRICE_SCALE', 1000);
  const blacklist = new Set((process.env.MARKET_SEED_BLACKLIST || '').split(',').map(s => s.trim()).filter(Boolean));
  return {days, retention, minimum, amount, scale, blacklist};
}

async function seed(config, options, prices, startup, statsState) {
  if (startup) statsState.dirty = true;
  const {days, retention, minimum, amount, scale} = options;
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

  // Count whole local days; reject failed reads before writing.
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

  const deleted = cutoff ? await prune(money, cutoff, statsState) : 0;
  let inserted = 0;
  for (const [resourceType, median] of prices) {
    for (let d = 0; d < days; d++) {
      const day = midnight(latest, -d);
      const key = resourceType + ':' + day.getTime();
      const {count, volume} = totals.get(key) || {count: 0, volume: 0};
      const needed = Math.max(minimum - count, minimum - Math.floor(volume / amount));
      if (needed <= 0) continue;
      const range = windowFor(day);
      for (let i = 0; i < needed; i++) {
        const price = median / scale * (0.95 + Math.random() * 0.1);
        statsState.dirty = true;
        const result = await money.insert({
          user: 'system', type: 'market.sell', date: dealDate(range, now),
          change: amount * price, market: {resourceType, amount, price}, __seededBy: TAG
        });
        if (!result || !result._id) throw new Error('Unconfirmed users.money insert');
        inserted++;
      }
    }
  }
  if (statsState.dirty) {
    await job[1]({seedResources: [...prices.keys()]});
    statsState.dirty = false;
  }
  console.log('[market-deals-seed] Done. resources=' + prices.size + ' inserted=' + inserted + ' deleted=' + deleted);
}

// Unique requests prevent stale readiness replies across restarts.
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
    // Gate both loops at users queue creation to avoid main's watchdog reset.
    const create = queue.create;
    queue.create = function gated(name, ...args) {
      if (name !== 'users') return create.call(this, name, ...args);
      if (queue.create === gated) queue.create = create;
      return waitForBackend(bus).then(() => create.call(this, name, ...args));
    };
  });
}

async function verifyStats(stats, result, resources = []) {
  if (!Array.isArray(result) || result.some(row => !row || !row._id)) {
    throw new Error('Unconfirmed calcMarketStats rebuild');
  }
  const rows = await stats.find({});
  if (!Array.isArray(rows) || rows.length !== result.length) {
    throw new Error('Incomplete market.stats rebuild');
  }
  const ids = new Set(result.map(row => String(row._id)));
  const pairs = new Set();
  const present = new Set();
  for (const row of rows) {
    if (!row || !row._id) throw new Error('Invalid market.stats row');
    const key = JSON.stringify([row.resourceType, row.date]);
    if (!ids.delete(String(row._id)) || pairs.has(key)) {
      throw new Error('Unconfirmed or duplicate market.stats row');
    }
    pairs.add(key);
    present.add(row.resourceType);
  }
  if (ids.size || resources.some(resource => !present.has(resource))) {
    throw new Error('Missing market.stats rows');
  }
}

// Verify inside the serial queue, before the next rebuild can clear the collection.
function serializeStats(job, stats, onFailure) {
  if (!job || typeof job[1] !== 'function') return;
  const calculate = job[1];
  let tail = Promise.resolve();
  job[1] = function(...args) {
    const result = tail.then(async () => {
      const rows = await calculate.apply(this, args);
      await verifyStats(stats, rows, (args[0] && args[0].seedResources) || []);
      return rows;
    });
    // Cron ignores the promise; keep the queue alive but propagate caller errors.
    tail = result.catch(error => {
      onFailure();
      console.error('[market-deals-seed] Statistics failed', error);
    });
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
  let started;
  let startup = true;
  let historyReady = false;
  let warned = false;
  let options;
  let fullDue = 0;
  let covered = new Set();
  const statsState = {dirty: false};

  // Serialize passes; discovery never postpones regular runs or rollover.
  async function run() {
    try {
      if (!options) options = settings();
      const orders = await config.common.storage.db['market.orders'].find({active: true});
      const prices = medianPrices(orders, options.blacklist);
      const now = new Date();
      if (!prices.size && !warned) {
        console.warn('[market-deals-seed] no orders yet, retrying');
        warned = true;
      }
      if (prices.size) warned = false;
      if (startup && !prices.size && now - started < STARTUP_WAIT) {
        setTimeout(run, Math.min(RETRY, STARTUP_WAIT - (now - started)));
        return;
      }

      const regular = startup || now >= fullDue;
      if (regular || statsState.dirty || [...prices.keys()].some(resource => !covered.has(resource))) {
        // Release at the deadline without an unnecessary stats rebuild.
        if (startup && !prices.size) {
          status = 'ready';
          console.log('[market-deals-seed] no orders after ' + Math.round((now - started) / 1000) +
            ' s; releasing startup gate');
        } else {
          status = 'pending';
        }
        if (prices.size || options.retention || statsState.dirty) {
          await seed(config, options, prices, startup && prices.size > 0, statsState);
        }
        covered = new Set(prices.keys());
        if (regular) fullDue = Math.min(Date.now() + INTERVAL, nextRollover(now));
        status = 'ready';
        if (!historyReady && prices.size) {
          historyReady = true;
          const seconds = Math.round((Date.now() - started) / 1000);
          console.log('[market-deals-seed] history ready after ' + seconds + ' s' +
            (startup ? '' : ' (startup gate already released)'));
        }
      }
    } catch (error) {
      status = 'failed';
      console.error('[market-deals-seed] ERROR', error);
      if (fullDue <= Date.now()) fullDue = Date.now() + ORDER_CHECK;
    }
    startup = false;
    setTimeout(run, Math.max(1, Math.min(ORDER_CHECK, fullDue - Date.now())));
  }

  backend.once('expressPostConfig', () => {
    serializeStats(config.cronjobs && config.cronjobs.calcMarketStats,
      config.common.storage.db['market.stats'], () => {
        statsState.dirty = true;
        if (status === 'ready') status = 'failed';
      });
    const bus = config.common.storage.pubsub;
    if (bus) {
      Promise.resolve().then(() => bus.subscribe(REQUEST, id => {
        if (status === 'pending') return;
        Promise.resolve().then(() => bus.publish(REPLY, status === 'ready' ? id : id + ':failed'))
          .catch(error => console.error('[market-deals-seed] Reply failed', error));
      })).catch(error => console.error('[market-deals-seed] Subscribe failed', error));
    }
    started = Date.now();
    setTimeout(run, RETRY);
  });
};
