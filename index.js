'use strict';

const TAG = 'market-deals-seed';
const INTERVAL = 12 * 60 * 60 * 1000;
const registered = new WeakSet();

function setting(name, fallback) {
  const key = 'MARKET_SEED_' + name;
  const raw = process.env[key] === undefined ? process.env[name] : process.env[key];
  if (raw === undefined) return fallback;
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

function dealDate(day, now) {
  const end = Math.min(new Date(day).setHours(18), now.getTime());
  const ten = new Date(day).setHours(10);
  const start = end < ten ? day.getTime() : ten;
  return new Date(start + Math.floor(Math.random() * (end - start + 1)));
}

async function seed(config) {
  // Recommended maximum: 14 local days. Backend 3.3.3 reads only the last
  // 336 hours. Higher values retain extra sales without extending its history.
  const days = setting('DAYS', 14);
  const minimum = setting('MIN_DEALS_PER_DAY', 10);
  const amount = setting('AMOUNT_PER_DEAL', 1000);
  const scale = setting('PRICE_SCALE', 1000);
  const blacklist = new Set((process.env.MARKET_SEED_BLACKLIST || '').split(',').map(s => s.trim()));
  const db = config.common.storage.db;
  const money = db['users.money'];
  const job = config.cronjobs && config.cronjobs.calcMarketStats;
  if (!job || typeof job[1] !== 'function') throw new Error('calcMarketStats unavailable');

  const now = new Date();
  const oldest = midnight(now, 1 - days);
  if (!Number.isFinite(oldest.getTime())) throw new Error('Invalid retention window');
  const prices = medianPrices(await db['market.orders'].find({active: true}), blacklist);

  // Count whole local days, including morning seeds and real sales outside 10–18.
  // Read before writing anything. Some storage adapters resolve errors as undefined.
  const sales = await money.find({$and: [
    {type: 'market.sell'}, {date: {$gte: oldest, $lt: midnight(now, 1)}}
  ]});
  if (!Array.isArray(sales)) throw new Error('Invalid users.money result');
  const counts = new Map();
  for (const sale of sales) {
    if (!sale.market || !prices.has(sale.market.resourceType)) continue;
    const key = sale.market.resourceType + ':' + new Date(sale.date).setHours(0, 0, 0, 0);
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  await money.removeWhere({$and: [
    {__seededBy: TAG}, {type: 'market.sell'}, {date: {$lt: oldest}}
  ]});
  let inserted = 0;
  for (const [resourceType, median] of prices) {
    for (let d = 0; d < days; d++) {
      const day = midnight(now, -d);
      const have = counts.get(resourceType + ':' + day.getTime()) || 0;
      for (let i = have; i < minimum; i++) {
        const price = median / scale * (0.95 + Math.random() * 0.1);
        await money.insert({
          user: 'system', type: 'market.sell', date: dealDate(day, now),
          change: amount * price, market: {resourceType, amount, price}, __seededBy: TAG
        });
        inserted++;
      }
    }
  }
  await job[1]();
  console.log('[market-deals-seed] Done. resources=' + prices.size + ' inserted=' + inserted);
}

module.exports = function(config) {
  const backend = config && config.backend;
  if (!backend || typeof backend.once !== 'function' || registered.has(backend)) return;
  registered.add(backend);

  async function run() {
    try {
      await seed(config);
    } catch (error) {
      console.error('[market-deals-seed] ERROR', error);
    } finally {
      setTimeout(run, INTERVAL);
    }
  }

  // Storage is connected here. Give the backend its first cron tick before seeding.
  backend.once('expressPostConfig', () => setTimeout(run, 2000));
};
