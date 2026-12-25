import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

process.env.DATA_DIR = 'memory://';
process.env.ADMIN_EMAIL = 'boss@example.com';
process.env.ADMIN_PASSWORD = 'test-only-password';
const { createApp } = await import('../src/app.js');
const { Db } = await import('../src/db.js');

let base = '';
let app: Awaited<ReturnType<typeof createApp>>;
let db: InstanceType<typeof Db>;
let admin = '';
let phoneCounter = 9100000000;
let key = 0;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const response = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}
const get = async (path: string) => (await call('GET', `/admin/${path}`, admin)).data;
const act = async (method: string, path: string, body?: unknown) => (await call(method, `/admin/${path}`, admin, body ?? {})).status;
const stock = async (id: string) => (await db.query('SELECT qty FROM stock WHERE product_id = $1', [id]))[0].qty as number;
async function customer() {
  const phone = String(phoneCounter++);
  const { data } = await call('POST', '/auth/otp', undefined, { phone });
  const { token } = (await call('POST', '/auth/verify', undefined, { phone, code: data.demoCode })).data;
  const address = await call('POST', '/addresses', token, { label: 'Home', line: 'B-204', area: 'Green Park, Sector 12', lat: 28.569, lng: 77.211 });
  return { token, addressId: address.data.id as number };
}
type Customer = Awaited<ReturnType<typeof customer>>;
async function order(c: Customer, items: { productId: string; qty: number }[], paymentMethod = 'cod', coupon?: string) {
  const quote = (await call('POST', '/cart/quote', c.token, { items, coupon, addressId: c.addressId })).data;
  const made = await call('POST', '/orders', c.token, { items, coupon, addressId: c.addressId, paymentMethod, requestKey: `request-${key++}`, expectedTotal: quote.bill.total });
  if (paymentMethod !== 'cod') await call('POST', `/orders/${made.data.id}/demo-pay`, c.token, { outcome: 'success' });
  return made.data;
}

before(async () => {
  app = await createApp();
  await app.listen(0);
  base = (await app.getUrl()).replace('[::1]', 'localhost');
  db = app.get(Db);
  admin = (await call('POST', '/admin/login', undefined, { email: 'Boss@example.com', password: 'test-only-password' })).data.token;
  await act('PUT', 'autopilot', { on: false });
});
after(() => app.close());

test('only an admin gets in, and guessing is limited', async () => {
  const c = await customer();
  for (const token of [undefined, c.token, 'nonsense']) {
    for (const path of ['dashboard', 'orders/live', 'products', 'customers', 'refunds', 'offers', 'stock', 'riders']) assert.equal((await call('GET', `/admin/${path}`, token)).status, 401, path);
  }
  assert.equal((await call('GET', '/orders', admin)).status, 401);
  assert.equal((await call('POST', '/admin/login', undefined, { email: 'nobody@example.com', password: 'x' })).status, 401);
  await db.query(`INSERT INTO admins (email, name, role, password_hash) SELECT 'second@example.com', 'Second', role, password_hash FROM admins LIMIT 1`);
  const tries = await Promise.all(Array.from({ length: 12 }, () => call('POST', '/admin/login', undefined, { email: 'second@example.com', password: 'wrong' })));
  assert.deepEqual([tries.filter((t) => t.status === 401).length, tries.filter((t) => t.status === 429).length], [8, 4]);
  assert.equal((await call('POST', '/admin/login', undefined, { email: 'second@example.com', password: 'test-only-password' })).status, 429);
});

test('an order goes through the store by hand, and cash lands with the rider', async () => {
  const c = await customer();
  const o = await order(c, [{ productId: 'cola', qty: 2 }]);
  assert.equal(await act('POST', `orders/${o.id}/packed`), 409);
  assert.equal(await act('POST', `orders/${o.id}/pack`), 204);
  assert.equal(await act('POST', `orders/${o.id}/pack`), 409);
  assert.equal(await act('POST', `orders/${o.id}/packed`), 204);
  const rider = (await get('riders')).riders.find((r: any) => r.status === 'free');
  assert.equal(await act('POST', `orders/${o.id}/assign`, { riderId: rider.id }), 204);
  assert.equal(await act('PUT', `riders/${rider.id}/shift`, { on: false }), 409);

  const second = await order(c, [{ productId: 'cola', qty: 1 }]);
  await act('POST', `orders/${second.id}/pack`);
  await act('POST', `orders/${second.id}/packed`);
  assert.equal(await act('POST', `orders/${second.id}/assign`, { riderId: rider.id }), 409);
  assert.equal(await act('POST', `orders/${o.id}/cancel`), 409);

  const code = (await call('GET', `/orders/${o.id}`, c.token)).data.deliveryCode;
  assert.equal(await act('POST', `orders/${o.id}/deliver`, { code: code === '1111' ? '2222' : '1111' }), 409);
  assert.equal(JSON.stringify(await get(`orders/${o.id}`)).includes(code) && !String(o.id).includes(code), false);
  assert.equal(await act('POST', `orders/${o.id}/deliver`, { code }), 204);
  assert.equal(await act('POST', `orders/${o.id}/deliver`, { code }), 409);
  const cash = async () => (await get('riders')).riders.find((r: any) => r.id === rider.id).cash;
  assert.equal(await cash(), rider.cash + o.bill.total);
  assert.equal(await act('POST', `riders/${rider.id}/cash`, { amount: rider.cash + o.bill.total }), 204);
  assert.equal(await cash(), 0);
  assert.equal(await act('POST', `riders/${rider.id}/cash`, { amount: 100 }), 409);
});

test('two orders cannot get the same rider at once', async () => {
  const c = await customer();
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const o = await order(c, [{ productId: 'cola', qty: 1 }]);
    await act('POST', `orders/${o.id}/pack`);
    await act('POST', `orders/${o.id}/packed`);
    ids.push(o.id);
  }
  const rider = (await get('riders')).riders.find((r: any) => r.status === 'free');
  assert.deepEqual((await Promise.all(ids.map((id) => act('POST', `orders/${id}/assign`, { riderId: rider.id })))).sort(), [204, 409]);
});

test('cancelling a paid order asks for one refund, which is approved once and cannot be rejected', async () => {
  const c = await customer();
  const before = await stock('basmati-rice');
  const o = await order(c, [{ productId: 'basmati-rice', qty: 1 }], 'upi');
  assert.equal(await act('POST', `orders/${o.id}/cancel`), 204);
  assert.equal(await act('POST', `orders/${o.id}/cancel`), 409);
  assert.equal(await stock('basmati-rice'), before);
  const refund = (await get('refunds')).waiting.filter((r: any) => r.orderId === o.id);
  assert.deepEqual(refund.map((r: any) => r.amount), [o.bill.total]);
  assert.equal(await act('POST', `refunds/${refund[0].id}/reject`), 409);
  const tries = await Promise.all([1, 2].map(() => act('POST', `refunds/${refund[0].id}/approve`)));
  assert.deepEqual(tries.sort(), [204, 409]);
  assert.equal((await call('GET', `/orders/${o.id}`, c.token)).data.paymentStatus, 'refunded');
});

test('products: add, edit, hide and import', async () => {
  const milk = { name: 'Test milk', unit: '1 litre', categoryId: 'dairy', type: 'Milk', price: 5400, art: 'milk', barcode: '890100', lowAt: 5 };
  const { data } = await call('POST', '/admin/products', admin, { ...milk, stock: 8 });
  assert.equal(await act('POST', 'products', { ...milk, stock: 8 }), 409);
  assert.equal((await call('GET', `/products/${data.id}`)).data.stock, 8);
  assert.equal(await act('PUT', `products/${data.id}`, { ...milk, price: 5600 }), 204);
  assert.equal((await call('GET', `/products/${data.id}`)).data.price, 5600);
  assert.equal(await act('PUT', `products/${data.id}`, { ...milk, price: 0 }), 400);

  assert.equal(await act('PUT', `products/${data.id}/active`, { on: false }), 204);
  assert.equal((await call('GET', `/products/${data.id}`)).status, 404);
  const c = await customer();
  assert.equal((await call('POST', '/cart/quote', c.token, { items: [{ productId: data.id, qty: 1 }] })).data.lines.length, 0);
  assert.equal((await get('products?show=hidden')).total, 1);

  const row = { name: 'Import tea', unit: '250 g', category: 'Drinks', price: 9900, stock: 10 };
  const { all } = (await get('products')).counts;
  assert.equal(await act('POST', 'products/import', { products: [row, { ...row, name: 'Bad', category: 'Nowhere' }] }), 400);
  assert.equal((await get('products')).counts.all, all);
  assert.equal(await act('POST', 'products/import', { products: [row, row] }), 201);
  assert.equal((await get('products')).counts.all, all + 2);
});

test('stock: a delivery is added once, counting keeps sales made meanwhile, old batches come off', async () => {
  const before = await stock('fresh-curd');
  const { data } = await call('POST', '/admin/purchase-orders', admin, { supplier: 'Dairy', expectedAt: new Date().toISOString(), items: [{ productId: 'fresh-curd', qty: 20 }] });
  assert.ok((await get('stock')).restock.find((p: any) => p.id === 'fresh-curd').onOrder >= 20);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const items = [{ productId: 'fresh-curd', qty: 18, expiresOn: tomorrow }];
  assert.equal(await act('POST', `purchase-orders/${data.id}/receive`, { items: [{ productId: 'cola', qty: 5 }] }), 400);
  assert.deepEqual((await Promise.all([1, 2].map(() => act('POST', `purchase-orders/${data.id}/receive`, { items })))).sort(), [204, 409]);
  assert.equal(await stock('fresh-curd'), before + 18);

  await order(await customer(), [{ productId: 'fresh-curd', qty: 3 }]);
  assert.equal(await act('POST', 'stock/count', { items: [{ productId: 'fresh-curd', was: 18, now: 16 }] }), 204);
  assert.equal(await stock('fresh-curd'), 13);
  const batch = (await get('stock')).expiring.find((b: any) => b.productId === 'fresh-curd');
  assert.equal(batch.qty, 13);
  assert.equal((await call('POST', `/admin/batches/${batch.id}/remove`, admin, {})).data.removed, 13);
  assert.equal(await stock('fresh-curd'), 0);
});

test('offers: switches, limits and the banner reach the customer app', async () => {
  const c = await customer();
  const quote = async (items: object[], coupon?: string) => (await call('POST', '/cart/quote', c.token, { items, coupon, addressId: c.addressId })).data.bill;
  const milk = [{ productId: 'toned-milk', qty: 2 }];
  assert.equal((await quote(milk, 'FIRST50')).discount, 5000);
  assert.equal((await quote(milk, 'NEWYEAR')).couponError, 'This code is not valid');
  const { offers } = await get('offers');
  const find = (text: string) => offers.find((o: any) => o.title.includes(text));
  await act('PUT', `offers/${find('toned milk').id}/active`, { on: true });
  assert.equal((await quote(milk)).discount, 1000);
  assert.equal((await quote(milk, 'FIRST50')).total, 0 + 1500 + 400);
  await order(c, milk, 'cod', 'FIRST50');
  assert.equal((await quote(milk, 'FIRST50')).couponError, 'This code is for your first order only');
  await act('PUT', `offers/${find('Free delivery').id}/active`, { on: false });
  const big = await quote([{ productId: 'cheese-block', qty: 2 }]);
  assert.deepEqual([big.deliveryFee, big.freeDeliveryFrom], [1500, null]);

  const base = { title: '₹20 off', code: 'TWENTY', kind: 'flat', value: 2000, maxDiscount: null, minOrder: 10000, categoryId: null, productId: null, firstOrder: false, startsAt: new Date().toISOString(), endsAt: null };
  const { data } = await call('POST', '/admin/offers', admin, base);
  assert.equal(await act('POST', 'offers', base), 409);
  assert.equal(await act('POST', 'offers', { ...base, code: 'BIG', kind: 'percent', value: 101 }), 400);
  assert.equal((await quote([{ productId: 'cola', qty: 1 }], 'TWENTY')).couponError, 'Add ₹60 more to use this code');
  const banner = { headline: '₹20 off', line: 'Code TWENTY', offerId: data.id, from: new Date(0).toISOString(), until: new Date(Date.now() + 1e7).toISOString() };
  assert.equal(await act('PUT', 'banner', banner), 204);
  assert.equal((await call('GET', '/home', c.token)).data.banner.title, '₹20 off');
  await act('PUT', `offers/${data.id}/active`, { on: false });
  assert.equal((await call('GET', '/home', c.token)).data.banner, null);
});

test('a first-order code works once even when two orders are sent together', async () => {
  const c = await customer();
  const items = [{ productId: 'masala-chips', qty: 1 }];
  const { bill } = (await call('POST', '/cart/quote', c.token, { items, coupon: 'FIRST50', addressId: c.addressId })).data;
  const send = (n: number) => call('POST', '/orders', c.token, { items, coupon: 'FIRST50', addressId: c.addressId, paymentMethod: 'cod', requestKey: `together-${n}`, expectedTotal: bill.total });
  assert.deepEqual((await Promise.all([send(1), send(2)])).map((r) => r.status).sort(), [201, 409]);
});

test('dashboard and lists add up', async () => {
  for (const path of ['dashboard', 'dashboard?ago=1']) {
    const d = await get(path);
    assert.ok(d.orders > 0);
    assert.equal(d.hours.reduce((n: number, h: any) => n + h.orders, 0), d.orders);
  }
  const { total, customers } = await get('customers?q=98765%2043210'.replace('%20', ''));
  assert.deepEqual([total, customers[0].name], [1, 'Aarav Mehta']);
  assert.equal((await get('customers?q=%231186')).total, 1);
  assert.equal(await act('POST', 'demo-order'), 201);
  assert.ok((await get('orders/live')).orders.length > 0);
});
