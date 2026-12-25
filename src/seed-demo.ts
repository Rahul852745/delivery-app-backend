import type { Query } from './db.js';
import { liveOffers } from './offers.js';
import { bill } from './pricing.js';
import { areas } from './seed.js';
import { dayStart, deliverySeconds, metresBetween } from './util.js';

const HOUR = 3600000;
const DAYS = 14;
/** Orders in a usual day, for each hour from 7 am to 10 pm. */
const byHour = [2, 4, 5, 4, 3, 4, 5, 3, 2, 3, 4, 5, 6, 5, 3, 2];
const riders = ['Farhan S.', 'Vijay P.', 'Suresh K.', 'Deepak M.', 'Anita R.', 'Rohit M.', 'Sana Q.', 'Manoj T.', 'Kiran B.', 'Nadeem A.', 'Lata D.', 'Arjun V.'];
// name, phone, flat, area, how often they order, joined days ago
const customers: [string, string, string, number, number, number][] = [
  ['Aarav Mehta', '9876543210', 'B-204', 0, 9, 90], ['Priya Nair', '9811120456', 'A-11', 1, 7, 80], ['Karan Singh', '9930211874', 'C-502', 3, 6, 75],
  ['Fatima Sheikh', '9765488120', '14', 2, 5, 60], ['Rakesh Gupta', '9822067341', 'D-8', 0, 4, 60], ['Divya Pillai', '9004051276', 'F-16', 0, 3, 45],
  ['Joseph Dsouza', '9819934508', '9', 2, 3, 40], ['Meera Joshi', '9324570619', 'C-7', 1, 2, 6], ['Tanvi Shah', '9867729043', 'E-3', 3, 1, 3],
];
const favourites: Record<string, number> = { 'toned-milk': 9, 'wheat-bread': 6, 'farm-eggs': 5, bananas: 5, 'potato-chips': 4, 'fresh-curd': 4, onions: 4, 'full-cream-milk': 3, tomatoes: 3, cola: 3 };

/** The same "random" numbers on every run. */
function dice(seed: number) {
  let s = seed;
  return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
}

/** Riders, two weeks of past orders, refunds, supplier deliveries and expiry dates, so the admin panel has something to show. Runs once. */
export async function seedDemo(query: Query) {
  const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM riders');
  if (n > 0) return;
  const random = dice(20);
  const between = (a: number, b: number) => a + random() * (b - a);
  const pick = <T>(list: T[], weight: (item: T) => number) => {
    let left = random() * list.reduce((sum, i) => sum + weight(i), 0);
    return list.find((i) => (left -= weight(i)) < 0) ?? list[0];
  };

  const riderIds: number[] = [];
  for (const [i, name] of riders.entries()) riderIds.push((await query('INSERT INTO riders (name, phone) VALUES ($1, $2) RETURNING id', [name, String(9700000001 + i)]))[0].id);

  const [store] = await query('SELECT id, lat, lng FROM stores ORDER BY id LIMIT 1');
  const products = await query('SELECT id, category_id AS "categoryId", name, unit, art, price FROM products ORDER BY sort');
  const offers = await liveOffers(query);
  const people = [];
  for (const [name, phone, line, area, often, joined] of customers) {
    const [user] = await query(
      `INSERT INTO users (phone, name, created_at) VALUES ($1, $2, $3) ON CONFLICT (phone) DO UPDATE SET name = CASE WHEN users.name = '' THEN $2 ELSE users.name END RETURNING id`,
      [phone, name, dayStart(joined)],
    );
    const a = areas[area];
    const address = { label: 'Home', line, area: a.name, landmark: '', lat: a.lat, lng: a.lng };
    const [had] = await query('SELECT 1 FROM addresses WHERE user_id = $1', [user.id]);
    if (!had) await query('INSERT INTO addresses (user_id, label, line, area, lat, lng) VALUES ($1, $2, $3, $4, $5, $6)', [user.id, 'Home', line, a.name, a.lat, a.lng]);
    people.push({ id: user.id as number, address, often, joined, metres: metresBetween(store, a) });
  }

  const now = Date.now();
  const past: any[] = [];
  const items: any[] = [];
  const cash = new Map<number, number>();
  for (let day = DAYS; day >= 0; day--) {
    for (const [h, usual] of byHour.entries()) {
      const count = Math.max(0, Math.round(usual * between(0.6, 1.4)));
      const minutes = Array.from({ length: count }, () => between(0, 60)).sort((a, b) => a - b);
      for (const minute of minutes) {
        const confirmed = dayStart(day).getTime() + (7 + h) * HOUR + minute * 60000;
        if (confirmed > now - 15 * 60000) continue;
        const person = pick(people.filter((p) => p.joined >= day), (p) => p.often);
        const chosen = new Set<any>();
        for (let i = Math.ceil(between(0, 5)); i > 0; i--) chosen.add(pick(products, (p) => favourites[p.id] ?? 1));
        const lines = [...chosen].map((p) => ({ ...p, productId: p.id, qty: random() < 0.25 ? 2 : 1 }));
        const total = bill(lines, offers, { code: random() < 0.3 ? 'SNACK20' : null, firstOrder: false });
        const promised = deliverySeconds(person.metres);
        const packing = confirmed + between(5, 28) * 1000;
        const packed = packing + between(60, 200) * 1000;
        const picked = packed + between(15, 75) * 1000;
        const delivered = picked + (promised - 220) * between(0.75, 1.2) * 1000;
        const rider = riderIds[Math.floor(random() * riderIds.length)];
        const method = random() < 0.35 ? 'cod' : random() < 0.8 ? 'upi' : 'card';
        if (method === 'cod' && day === 0) cash.set(rider, (cash.get(rider) ?? 0) + total.total);
        const iso = (t: number) => new Date(t).toISOString();
        past.push({
          user_id: person.id, store_id: store.id, status: 'delivered', address: person.address, item_total: total.itemTotal, delivery_fee: total.deliveryFee,
          handling_fee: total.handlingFee, discount: total.discount, total: total.total, coupon: total.coupon, payment_method: method, payment_status: 'paid',
          delivery_code: '0000', distance_m: person.metres, promised_seconds: promised, offers: total.used, rider_id: rider, created_at: iso(confirmed),
          confirmed_at: iso(confirmed), packing_at: iso(packing), packed_at: iso(packed), picked_at: iso(picked), delivered_at: iso(delivered), lines,
        });
      }
    }
  }
  // Numbered to end just before the first real order, 1187.
  past.forEach((o, i) => {
    o.id = 1186 - past.length + 1 + i;
    o.request_key = `demo-${o.id}`;
    for (const l of o.lines) items.push({ order_id: o.id, product_id: l.id, name: l.name, unit: l.unit, art: l.art, price: l.price, qty: l.qty });
  });
  await query(`INSERT INTO orders (id, user_id, store_id, request_key, status, address, item_total, delivery_fee, handling_fee, discount, total, coupon, payment_method, payment_status,
      delivery_code, distance_m, promised_seconds, offers, rider_id, created_at, confirmed_at, packing_at, packed_at, picked_at, delivered_at)
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id INT, user_id INT, store_id INT, request_key TEXT, status TEXT, address JSONB, item_total INT, delivery_fee INT,
      handling_fee INT, discount INT, total INT, coupon TEXT, payment_method TEXT, payment_status TEXT, delivery_code TEXT, distance_m INT, promised_seconds INT, offers JSONB,
      rider_id INT, created_at TIMESTAMPTZ, confirmed_at TIMESTAMPTZ, packing_at TIMESTAMPTZ, packed_at TIMESTAMPTZ, picked_at TIMESTAMPTZ, delivered_at TIMESTAMPTZ)`,
  [JSON.stringify(past.map(({ lines, ...o }) => o))]);
  await query(`INSERT INTO order_items (order_id, product_id, name, unit, art, price, qty) SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(order_id INT, product_id TEXT, name TEXT, unit TEXT, art TEXT, price INT, qty INT)`, [JSON.stringify(items)]);
  for (const [rider, amount] of cash) await query('UPDATE riders SET cash = $1 WHERE id = $2', [amount, rider]);

  const reasons = ['item_missing', 'item_damaged', 'item_missing', 'wrong_item', 'item_damaged', 'item_missing', 'item_missing'];
  const paid = past.filter((o) => o.payment_method !== 'cod');
  for (const [i, reason] of reasons.entries()) {
    const o = paid[paid.length - 6 - i * 5];
    if (!o) break;
    const waiting = i < 2;
    const line = o.lines[0];
    const made = new Date(o.delivered_at).getTime() + 10 * 60000;
    const note = reason === 'item_missing' ? 'This was missing from the bag.' : reason === 'item_damaged' ? 'The pack was leaking when it arrived.' : 'I got a different product.';
    await query('INSERT INTO refunds (order_id, amount, reason, items, note, art, status, created_at, decided_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
      o.id, line.price * line.qty, reason, `${line.name}, ${line.unit}`, note, line.art, waiting ? 'waiting' : 'refunded', new Date(made), waiting ? null : new Date(made + HOUR),
    ]);
  }
  // Orders cancelled before refunds were tracked.
  await query(`INSERT INTO refunds (order_id, amount, reason, items) SELECT id, total, 'order_cancelled', 'Whole order' FROM orders WHERE payment_status = 'refund_due' ON CONFLICT DO NOTHING`);

  const supplies: [string, number, [string, number][]][] = [
    ['Dairy supplier', 16, [['fresh-curd', 60], ['paneer', 20]]], ['Vegetable market', 18, [['onions', 50]]], ['Bakery supplier', 30, [['garlic-bread', 24], ['burger-buns', 20]]],
  ];
  for (const [supplier, hour, list] of supplies) {
    const at = Math.max(dayStart().getTime() + hour * HOUR, now + 2 * HOUR);
    const [order] = await query('INSERT INTO purchase_orders (supplier, expected_at) VALUES ($1, $2) RETURNING id', [supplier, new Date(at)]);
    for (const [product, qty] of list) await query('INSERT INTO purchase_items (purchase_id, product_id, qty) VALUES ($1, $2, $3)', [order.id, product, qty]);
  }
  // Part of the stock expires soon, the rest later. Dates are plain days in India.
  const day = (days: number) => new Date(dayStart(-days).getTime() + 12 * HOUR).toISOString().slice(0, 10);
  for (const [product, soon, days] of [['toned-milk', 14, 1], ['paneer', 3, 1], ['burger-buns', 8, 2], ['farm-eggs', 6, 3]] as const) {
    const [{ qty }] = await query('SELECT sum(qty)::int AS qty FROM stock WHERE product_id = $1', [product]);
    if (qty <= soon) continue;
    await query('INSERT INTO batches (product_id, qty, expires_on) VALUES ($1, $2, $3), ($1, $4, $5)', [product, soon, day(days), qty - soon, day(days + 6)]);
  }
}
