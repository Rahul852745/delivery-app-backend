import type { Query } from './db.js';
import { dayStart } from './util.js';

/** Demo areas around the demo store. The last one is outside the delivery radius. */
export const areas = [
  { name: 'Green Park, Sector 12', lat: 28.569, lng: 77.211 },
  { name: 'Rose Villa', lat: 28.556, lng: 77.213 },
  { name: 'Market Road', lat: 28.552, lng: 77.199 },
  { name: 'Lake Towers', lat: 28.565, lng: 77.196 },
  { name: 'Lake View, Sector 45', lat: 28.585, lng: 77.235 },
];

const categories: [string, string, string][] = [
  ['fruit-veg', 'Fruit & veg', 'veg'], ['dairy', 'Dairy', 'milk'], ['snacks', 'Snacks', 'chips'], ['drinks', 'Drinks', 'cola'],
  ['atta-rice', 'Atta & rice', 'rice'], ['bakery', 'Bakery', 'bread'], ['cleaning', 'Cleaning', 'soap'], ['baby', 'Baby care', 'baby'],
];

const cold = { Storage: 'Keep in the fridge below 5°C' };
const dry = { Storage: 'Keep in a cool, dry place' };
// id, category, type, name, unit, rupees, art, stock, details
const products: [string, string, string, string, string, number, string, number, object][] = [
  ['toned-milk', 'dairy', 'Milk', 'Toned milk', '500 ml', 28, 'milk', 86, { Type: 'Pasteurised toned milk', ...cold, 'Shelf life': 'Use within 2 days', Fat: '3%' }],
  ['full-cream-milk', 'dairy', 'Milk', 'Full cream milk', '500 ml', 34, 'cream', 52, { Type: 'Pasteurised full cream milk', ...cold, 'Shelf life': 'Use within 2 days', Fat: '6%' }],
  ['fresh-curd', 'dairy', 'Curd', 'Fresh curd', '400 g', 35, 'curd', 0, { ...cold, 'Shelf life': 'Use within 7 days' }],
  ['low-fat-curd', 'dairy', 'Curd', 'Low fat curd', '400 g', 38, 'curd', 24, { ...cold, 'Shelf life': 'Use within 7 days' }],
  ['paneer', 'dairy', 'Paneer', 'Paneer', '200 g', 90, 'paneer', 7, { ...cold, 'Shelf life': 'Use within 5 days' }],
  ['salted-butter', 'dairy', 'Butter', 'Salted butter', '100 g', 60, 'butter', 34, cold],
  ['cheese-block', 'dairy', 'Cheese', 'Cheese block', '200 g', 135, 'cheese', 30, cold],
  ['farm-eggs', 'dairy', 'Eggs', 'Farm eggs', 'Pack of 6', 54, 'eggs', 48, cold],
  ['wheat-bread', 'bakery', 'Bread', 'Wheat bread', '400 g', 45, 'bread', 12, { ...dry, 'Shelf life': 'Use within 4 days' }],
  ['white-bread', 'bakery', 'Bread', 'White bread', '400 g', 40, 'white', 20, { ...dry, 'Shelf life': 'Use within 4 days' }],
  ['garlic-bread', 'bakery', 'Bread', 'Garlic bread', '200 g', 75, 'white', 0, dry],
  ['burger-buns', 'bakery', 'Buns', 'Burger buns', 'Pack of 4', 38, 'buns', 25, dry],
  ['bananas', 'fruit-veg', 'Fruit', 'Bananas', '6 pieces', 42, 'banana', 9, { Storage: 'Keep at room temperature' }],
  ['tomatoes', 'fruit-veg', 'Vegetables', 'Tomatoes', '500 g', 24, 'veg', 40, dry],
  ['onions', 'fruit-veg', 'Vegetables', 'Onions', '1 kg', 39, 'onion', 0, dry],
  ['potato-chips', 'snacks', 'Chips', 'Potato chips', '52 g', 20, 'chips', 60, dry],
  ['masala-chips', 'snacks', 'Chips', 'Masala chips', '150 g', 59, 'chips', 35, dry],
  ['cola', 'drinks', 'Soft drinks', 'Cola', '750 ml', 40, 'cola', 30, { Storage: 'Best served cold' }],
  ['basmati-rice', 'atta-rice', 'Rice', 'Basmati rice', '1 kg', 145, 'rice', 18, dry],
  ['wheat-atta', 'atta-rice', 'Atta', 'Whole wheat atta', '5 kg', 249, 'rice', 15, dry],
  ['hand-wash', 'cleaning', 'Hand wash', 'Hand wash', '250 ml', 85, 'soap', 4, { Use: 'For external use only' }],
  ['dish-liquid', 'cleaning', 'Dish wash', 'Dish wash liquid', '500 ml', 110, 'soap', 22, { Use: 'For external use only' }],
  ['baby-lotion', 'baby', 'Lotion', 'Baby lotion', '200 ml', 180, 'soap', 10, { Use: 'For external use only' }],
];

/** Adds the demo store, products and offers once. Later starts leave the data as it is. */
export async function seed(query: Query) {
  await seedStore(query);
  const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM offers');
  if (n > 0) return;
  const inDays = (days: number) => new Date(dayStart().getTime() + (days + 1) * 86400000 - 3600000);
  // code, title, kind, value, max, min order, category, product, first order, starts in days, ends in days, on
  const offers: [string | null, string, string, number, number | null, number, string | null, string | null, boolean, number | null, number | null, boolean][] = [
    [null, 'Free delivery above ₹199', 'free_delivery', 0, null, 19900, null, null, false, null, null, true],
    ['FIRST50', '₹50 off the first order', 'flat', 5000, null, 0, null, null, true, null, 6, true],
    ['SNACK20', '20% off snacks, up to ₹25', 'percent', 20, 2500, 0, 'snacks', null, false, null, 30, true],
    [null, '₹5 off toned milk', 'flat_each', 500, null, 0, null, 'toned-milk', false, null, 30, false],
    ['FRUIT15', '15% off fruit and vegetables', 'percent', 15, 5000, 0, 'fruit-veg', null, false, 1, 2, true],
    ['NEWYEAR', '₹75 off orders above ₹499', 'flat', 7500, null, 49900, null, null, false, 6, 7, true],
  ];
  let snack = 0;
  for (const [code, title, kind, value, max, min, category, product, first, from, until, on] of offers) {
    const [row] = await query<{ id: number }>(
      `INSERT INTO offers (code, title, kind, value, max_discount, min_order, category_id, product_id, first_order, starts_at, ends_at, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [code, title, kind, value, max, min, category, product, first, from === null ? dayStart() : dayStart(-from), until === null ? null : inDays(until), on],
    );
    if (code === 'SNACK20') snack = row.id;
  }
  const banner = { headline: '20% off snacks', line: 'Up to ₹25, with code SNACK20', offerId: snack, from: dayStart(), until: inDays(30) };
  await query(`INSERT INTO settings VALUES ('banner', $1), ('autopilot', 'true') ON CONFLICT DO NOTHING`, [JSON.stringify(banner)]);
}

async function seedStore(query: Query) {
  const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM stores');
  if (n > 0) return;
  const [store] = await query<{ id: number }>(
    `INSERT INTO stores (name, lat, lng, radius_m) VALUES ('Green Park store', 28.559, 77.206, 1500) RETURNING id`,
  );
  for (const [i, c] of categories.entries()) await query('INSERT INTO categories (id, name, art, sort) VALUES ($1, $2, $3, $4)', [...c, i]);
  for (const [i, [id, category, type, name, unit, rupees, art, qty, details]] of products.entries()) {
    await query('INSERT INTO products (id, category_id, type, name, unit, price, art, details, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [id, category, type, name, unit, rupees * 100, art, details, i]);
    await query('INSERT INTO stock VALUES ($1, $2, $3)', [store.id, id, qty]);
  }
  await query('ALTER SEQUENCE orders_id_seq RESTART WITH 1187');
}

const shelves: Record<string, string> = { dairy: 'A', snacks: 'B', bakery: 'C', drinks: 'D', 'atta-rice': 'E', 'fruit-veg': 'F', cleaning: 'G', baby: 'H' };
/** Numbers starting with 2 are for use inside a store, so these can never be the barcode of a real product. */
function demoBarcode(n: number) {
  const digits = `2${String(n).padStart(11, '0')}`;
  const sum = [...digits].reduce((total, d, i) => total + Number(d) * (i % 2 ? 3 : 1), 0);
  return digits + ((10 - (sum % 10)) % 10);
}

/** Demo packers, and racks and barcodes for the demo products. Runs once, and keeps what is already filled in. */
export async function seedPacking(query: Query) {
  if ((await query(`SELECT 1 FROM settings WHERE key = 'packing_demo'`)).length) return;
  for (const [name, number] of [['Imran S.', '9600000001'], ['Neelam K.', '9600000002']]) await query('INSERT INTO pickers (name, phone) VALUES ($1, $2) ON CONFLICT DO NOTHING', [name, number]);
  const next: Record<string, number> = {};
  for (const [i, [id, category]] of products.entries()) {
    next[category] = (next[category] ?? 0) + 1;
    await query('UPDATE products SET rack = COALESCE(rack, $2), barcode = COALESCE(barcode, $3) WHERE id = $1', [id, `${shelves[category]}${next[category]}`, demoBarcode(i + 1)]);
  }
  await query(`INSERT INTO settings VALUES ('packing_demo', 'true')`);
}
