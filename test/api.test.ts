import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

process.env.DATA_DIR = 'memory://';
const { createApp } = await import('../src/app.js');
const { Db } = await import('../src/db.js');
const { Orders } = await import('../src/orders.js');

let base = '';
let app: Awaited<ReturnType<typeof createApp>>;
let db: InstanceType<typeof Db>;
let phoneCounter = 9000000000;

before(async () => {
  app = await createApp();
  await app.listen(0);
  base = (await app.getUrl()).replace('[::1]', 'localhost');
  db = app.get(Db);
});
after(() => app.close());

async function call(method: string, path: string, token?: string, body?: unknown) {
  const response = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}
const home = { label: 'Home', line: 'B-204', area: 'Green Park, Sector 12', landmark: '', lat: 28.569, lng: 77.211 };
async function customer() {
  const phone = String(phoneCounter++);
  const { data } = await call('POST', '/auth/otp', undefined, { phone });
  const { token } = (await call('POST', '/auth/verify', undefined, { phone, code: data.demoCode })).data;
  const address = (await call('POST', '/addresses', token, home)).data;
  return { token, addressId: address.id as number };
}
const stock = async (id: string) => (await call('GET', `/products/${id}`)).data.stock as number;
let key = 0;
async function order(c: { token: string; addressId: number }, items: { productId: string; qty: number }[], extra: object = {}) {
  const quote = (await call('POST', '/cart/quote', c.token, { items, addressId: c.addressId })).data;
  return call('POST', '/orders', c.token, { items, addressId: c.addressId, paymentMethod: 'upi', requestKey: `request-${key++}`, expectedTotal: quote.bill.total, ...extra });
}

test('login: wrong codes are refused and limited, a code works once', async () => {
  const phone = String(phoneCounter++);
  assert.equal((await call('POST', '/auth/otp', undefined, { phone: '123' })).status, 400);
  const { data } = await call('POST', '/auth/otp', undefined, { phone });
  assert.equal((await call('POST', '/auth/otp', undefined, { phone })).status, 429);
  const wrong = data.demoCode === '111111' ? '222222' : '111111';
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/auth/verify', undefined, { phone, code: wrong })).status, 401);
  assert.equal((await call('POST', '/auth/verify', undefined, { phone, code: data.demoCode })).status, 401);
  assert.equal((await call('GET', '/orders')).status, 401);
});

test('delivery area: 9 minutes to Green Park, nothing outside', async () => {
  assert.equal((await call('POST', '/serviceable', undefined, home)).data.minutes, 9);
  const far = { ...home, area: 'Lake View, Sector 45', lat: 28.585, lng: 77.235 };
  assert.equal((await call('POST', '/serviceable', undefined, far)).data.minutes, null);
  const c = await customer();
  assert.equal((await call('POST', '/addresses', c.token, far)).status, 422);
});

test('bill: matches the design, free delivery and coupon', async () => {
  const c = await customer();
  const quote = async (items: object[], coupon?: string) => (await call('POST', '/cart/quote', c.token, { items, coupon, addressId: c.addressId })).data;
  const design = await quote([{ productId: 'toned-milk', qty: 2 }, { productId: 'wheat-bread', qty: 1 }, { productId: 'bananas', qty: 1 }]);
  assert.deepEqual([design.bill.itemTotal, design.bill.total, design.bill.moreForFreeDelivery, design.minutes], [14300, 16200, 5600, 9]);
  assert.equal((await quote([{ productId: 'cheese-block', qty: 2 }])).bill.deliveryFee, 0);
  assert.equal((await quote([{ productId: 'potato-chips', qty: 1 }], 'snack20')).bill.discount, 400);
  assert.equal((await quote([{ productId: 'masala-chips', qty: 5 }], 'SNACK20')).bill.discount, 2500);
  assert.equal((await quote([{ productId: 'cola', qty: 1 }], 'NOPE')).bill.couponError, 'This code is not valid');
});

test('products: search and categories', async () => {
  assert.deepEqual((await call('GET', '/products?q=bread')).data.map((p: any) => p.id), ['wheat-bread', 'white-bread', 'garlic-bread']);
  assert.equal((await call('GET', '/products?q=%25')).data.length, 0);
  assert.equal((await call('GET', '/products?category=dairy')).data.length, 8);
  assert.equal((await call('GET', '/products/nope')).status, 404);
});

test('the last items are never sold twice', async () => {
  const people = await Promise.all(Array.from({ length: 6 }, customer));
  assert.equal(await stock('hand-wash'), 4);
  const results = await Promise.all(people.map((c) => order(c, [{ productId: 'hand-wash', qty: 1 }])));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 201, 201, 201, 409, 409]);
  assert.equal(await stock('hand-wash'), 0);
});

test('a failed order takes no stock at all', async () => {
  const c = await customer();
  const before = await stock('cola');
  assert.equal((await order(c, [{ productId: 'cola', qty: 2 }, { productId: 'fresh-curd', qty: 1 }])).status, 409);
  assert.equal(await stock('cola'), before);
});

test('sending the same order twice makes one order', async () => {
  const c = await customer();
  const before = await stock('paneer');
  const same = { requestKey: 'same-request' };
  const [a, b] = await Promise.all([order(c, [{ productId: 'paneer', qty: 1 }], same), order(c, [{ productId: 'paneer', qty: 1 }], same)]);
  assert.equal(a.data.id, b.data.id);
  assert.equal(await stock('paneer'), before - 1);
});

test('a changed price is refused', async () => {
  const c = await customer();
  assert.equal((await order(c, [{ productId: 'cola', qty: 1 }], { expectedTotal: 1 })).status, 409);
});

test('failed payment and expired payment give the stock back once', async () => {
  const c = await customer();
  const before = await stock('salted-butter');
  const failed = (await order(c, [{ productId: 'salted-butter', qty: 2 }])).data;
  assert.equal(await stock('salted-butter'), before - 2);
  for (let i = 0; i < 2; i++) await call('POST', `/orders/${failed.id}/demo-pay`, c.token, { outcome: 'fail' });
  assert.equal(await stock('salted-butter'), before);
  assert.equal((await call('POST', `/orders/${failed.id}/demo-pay`, c.token, { outcome: 'success' })).status, 409);

  const left = (await order(c, [{ productId: 'salted-butter', qty: 3 }])).data;
  await db.query(`UPDATE orders SET created_at = now() - interval '11 minutes' WHERE id = $1`, [left.id]);
  await app.get(Orders).tick();
  assert.equal(await stock('salted-butter'), before);
  assert.equal((await call('GET', '/orders', c.token)).data.length, 0);
});

test('an order goes from paid to delivered, and only its owner sees it', async () => {
  const c = await customer();
  const o = (await order(c, [{ productId: 'toned-milk', qty: 1 }])).data;
  assert.equal(o.status, 'awaiting_payment');
  const paid = (await call('POST', `/orders/${o.id}/demo-pay`, c.token, { outcome: 'success' })).data;
  assert.equal(paid.status, 'confirmed');
  assert.match(paid.deliveryCode, /^\d{4}$/);
  assert.equal((await call('GET', `/orders/${o.id}`, (await customer()).token)).status, 404);

  const wait = async (column: string, seconds: number) => {
    await db.query(`UPDATE orders SET ${column} = ${column} - make_interval(secs => ${seconds}) WHERE id = $1`, [o.id]);
    await app.get(Orders).tick();
  };
  await wait('confirmed_at', 20);
  assert.equal((await call('POST', `/orders/${o.id}/cancel`, c.token)).status, 409);
  await wait('packing_at', 20);
  await wait('packed_at', 20);
  await wait('picked_at', 30);
  const riding = (await call('GET', `/orders/${o.id}`, c.token)).data;
  assert.equal(riding.status, 'on_the_way');
  assert.ok(riding.rider.metresAway > 0 && riding.rider.name);

  await wait('picked_at', 40);
  const done = (await call('GET', `/orders/${o.id}`, c.token)).data;
  assert.deepEqual([done.status, done.deliveryCode, done.rider], ['delivered', null, null]);
});

test('cancelling a paid order marks a refund and returns the stock', async () => {
  const c = await customer();
  const before = await stock('basmati-rice');
  const o = (await order(c, [{ productId: 'basmati-rice', qty: 2 }])).data;
  await call('POST', `/orders/${o.id}/demo-pay`, c.token, { outcome: 'success' });
  const cancelled = (await call('POST', `/orders/${o.id}/cancel`, c.token)).data;
  assert.deepEqual([cancelled.status, cancelled.paymentStatus], ['cancelled', 'refund_due']);
  assert.equal(await stock('basmati-rice'), before);
});
