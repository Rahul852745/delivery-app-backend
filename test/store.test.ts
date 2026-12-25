import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

process.env.DATA_DIR = 'memory://';
process.env.ADMIN_EMAIL = 'boss@example.com';
process.env.ADMIN_PASSWORD = 'test-only-password';
const { createApp } = await import('../src/app.js');
const { Db } = await import('../src/db.js');
const { Orders } = await import('../src/orders.js');
const { dateOf } = await import('../src/stock.js');

let base = '';
let app: Awaited<ReturnType<typeof createApp>>;
let db: InstanceType<typeof Db>;
let admin = '';
let phoneCounter = 9300000000;
let key = 0;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const response = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}
const boss = (method: string, path: string, body?: unknown) => call(method, `/admin/${path}`, admin, body);
async function customer() {
  const phone = String(phoneCounter++);
  const { token } = (await call('POST', '/auth/verify', undefined, { phone, code: (await call('POST', '/auth/otp', undefined, { phone })).data.demoCode })).data;
  const address = await call('POST', '/addresses', token, { label: 'Home', line: 'B-204', area: 'Green Park, Sector 12', lat: 28.569, lng: 77.211 });
  return { token, addressId: address.data.id as number };
}
type Customer = Awaited<ReturnType<typeof customer>>;
async function order(c: Customer, wanted: Record<string, number>, paymentMethod = 'upi', coupon?: string) {
  const items = Object.entries(wanted).map(([productId, qty]) => ({ productId, qty }));
  const quote = (await call('POST', '/cart/quote', c.token, { items, coupon, addressId: c.addressId })).data;
  const made = await call('POST', '/orders', c.token, { items, coupon, addressId: c.addressId, paymentMethod, requestKey: `request-${key++}`, expectedTotal: quote.bill.total });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  if (paymentMethod !== 'cod') await call('POST', `/orders/${made.data.id}/demo-pay`, c.token, { outcome: 'success' });
  return made.data as { id: number; bill: { total: number; itemTotal: number; discount: number } };
}
const view = async (c: Customer, id: number) => (await call('GET', `/orders/${id}`, c.token)).data;
const answer = async (c: Customer, id: number, product: string, accept: boolean) => (await call('POST', `/orders/${id}/changes/${product}`, c.token, { accept })).status;
const phones = ['9822200001', '9822200002', '9822200003', '9822200004', '9822200005'];
let next = 0;
const login = async (phone: string) => call('POST', '/store/verify', undefined, { phone, code: (await call('POST', '/store/otp', undefined, { phone })).data.demoCode });
async function newPicker() {
  const phone = phones[next++];
  const { id } = (await boss('POST', 'pickers', { name: `Packer ${next}`, phone })).data;
  const token = (await login(phone)).data.token as string;
  const act = async (path: string, body?: unknown, method = 'POST') => (await call(method, `/store/${path}`, token, body)).status;
  const get = async (path: string) => (await call('GET', `/store/${path}`, token)).data;
  const pick = async (order: number, product: string, qty: number) => act(`orders/${order}/items/${product}/pick`, { barcode: await barcode(product), qty });
  return { id, token, act, get, pick, missing: (order: number, product: string, replacementId: string | null) => call('POST', `/store/orders/${order}/items/${product}/missing`, token, { replacementId }) };
}
const barcode = async (id: string) => (await db.query('SELECT barcode FROM products WHERE id = $1', [id]))[0].barcode as string;
const stock = async (id: string) => (await db.query('SELECT qty FROM stock WHERE product_id = $1', [id]))[0].qty as number;
const setStock = (id: string, qty: number) => db.query('UPDATE stock SET qty = $2 WHERE product_id = $1', [id, qty]);
const refunds = (id: number) => db.query('SELECT amount, reason FROM refunds WHERE order_id = $1 ORDER BY id', [id]);
const tick = () => app.get(Orders).tick();

before(async () => {
  app = await createApp();
  await app.listen(0);
  base = (await app.getUrl()).replace('[::1]', 'localhost');
  db = app.get(Db);
  clearInterval((app.get(Orders) as any).timer); // The tests move time themselves.
  admin = (await call('POST', '/admin/login', undefined, { email: 'boss@example.com', password: 'test-only-password' })).data.token;
  await boss('PUT', 'autopilot', { on: false });
});
after(() => app.close());

test('only registered packers get in, and switching one off logs them out', async () => {
  assert.equal((await login('9822299999')).status, 403);
  const c = await customer();
  for (const token of [undefined, c.token, admin]) assert.equal((await call('GET', '/store/home', token)).status, 401);
  const p = await newPicker();
  for (const path of ['/orders', '/admin/pickers', '/rider/home']) assert.equal((await call('GET', path, p.token)).status, 401);
  assert.equal((await boss('POST', 'pickers', { name: 'Again', phone: phones[0] })).status, 409);
  assert.equal((await boss('GET', 'pickers')).data.find((x: any) => x.id === p.id).online, true);
  assert.equal((await boss('PUT', `pickers/${p.id}/active`, { on: false })).status, 204);
  assert.equal((await call('GET', '/store/home', p.token)).status, 401);
  assert.equal((await login(phones[0])).status, 403);
});

test('packing: racks in order, right barcode, one packer, a slot at the end', async () => {
  const [p, q] = [await newPicker(), await newPicker()];
  const c = await customer();
  const o = await order(c, { bananas: 1, 'toned-milk': 2, 'wheat-bread': 1 });
  const seen = (await p.get('home')).orders.find((x: any) => x.id === o.id);
  assert.deepEqual([seen.status, seen.items, seen.racks], ['confirmed', 4, ['A', 'C', 'F']]);
  assert.deepEqual((await Promise.all([p.act(`orders/${o.id}/start`), q.act(`orders/${o.id}/start`)])).sort(), [204, 409]);
  await p.act(`orders/${o.id}/take`);
  assert.equal(await q.pick(o.id, 'bananas', 1), 409);
  assert.equal((await q.get(`orders/${o.id}`)).customer, null);
  const mine = await p.get(`orders/${o.id}`);
  assert.deepEqual(mine.items.map((i: any) => i.rack), ['A1', 'C1', 'F1']);
  assert.ok(mine.customer.phone && mine.items[0].bestBefore);

  assert.equal(await p.act(`orders/${o.id}/items/toned-milk/pick`, { barcode: await barcode('bananas'), qty: 1 }), 409);
  assert.equal(await p.act(`orders/${o.id}/items/toned-milk/pick`, { qty: 1 }), 409);
  assert.equal(await p.act(`orders/${o.id}/items/cola/pick`, { qty: 1 }), 404);
  // Two taps at once must not put three packs in the bag.
  assert.deepEqual((await Promise.all([p.pick(o.id, 'toned-milk', 2), p.pick(o.id, 'toned-milk', 1)])).sort(), [204, 409]);
  assert.equal(await p.act(`orders/${o.id}/packed`), 409);
  assert.equal(await p.act('logout'), 409);
  await q.act(`orders/${o.id}/take`);
  assert.equal(await p.pick(o.id, 'bananas', 1), 409);
  const [{ picked }] = await db.query(`SELECT picked FROM order_items WHERE order_id = $1 AND product_id = 'toned-milk'`, [o.id]);
  if (picked === 1) assert.equal(await q.pick(o.id, 'toned-milk', 1), 204);
  await q.pick(o.id, 'bananas', 1);
  await q.pick(o.id, 'wheat-bread', 1);
  assert.equal(await q.act(`orders/${o.id}/packed`), 204);
  const done = await q.get(`orders/${o.id}`);
  assert.deepEqual([done.status, done.slot, done.customer], ['packed', 1, null]);
  assert.equal((await q.get('home')).today.orders, 1);
  assert.equal(await p.act('logout'), 204);
  await q.act('logout');
});

test('missing items: the customer decides, and pays only for what is in the bag', async () => {
  const p = await newPicker();
  const c = await customer();
  await Promise.all([setStock('wheat-bread', 10), setStock('white-bread', 10), setStock('toned-milk', 20), setStock('cola', 20), setStock('masala-chips', 9), setStock('potato-chips', 9)]);

  // Accepted: the cheaper bread goes in and the difference comes back.
  const a = await order(c, { 'wheat-bread': 2, 'toned-milk': 1 });
  await p.act(`orders/${a.id}/start`);
  await p.pick(a.id, 'wheat-bread', 1);
  const options = await p.get(`orders/${a.id}/items/wheat-bread/replacements`);
  assert.equal(options[0].id, 'white-bread');
  assert.equal((await p.missing(a.id, 'wheat-bread', 'cola')).status, 200, 'a packer may choose any product');
  assert.equal(await answer(c, a.id, 'wheat-bread', false), 200);
  let o = await view(c, a.id);
  assert.deepEqual([o.items.find((i: any) => i.productId === 'wheat-bread').qty, o.bill.total, await stock('cola'), await stock('wheat-bread')], [1, a.bill.total - 4500, 20, 0]);
  assert.deepEqual(await refunds(a.id), [{ amount: 4500, reason: 'not_in_store' }]);
  const waiting = (await boss('GET', 'refunds')).data.waiting.find((r: any) => r.orderId === a.id);
  assert.equal((await boss('POST', `refunds/${waiting.id}/reject`)).status, 409);

  await setStock('wheat-bread', 10);
  const b = await order(c, { 'wheat-bread': 2, 'toned-milk': 1 });
  await p.act(`orders/${b.id}/start`);
  assert.equal((await p.missing(b.id, 'wheat-bread', 'white-bread')).status, 200);
  assert.equal(await stock('white-bread'), 8);
  assert.equal((await p.missing(b.id, 'wheat-bread', null)).status, 409);
  await p.pick(b.id, 'toned-milk', 1);
  assert.equal(await p.act(`orders/${b.id}/packed`), 409);
  assert.equal((await boss('POST', `orders/${b.id}/packed`)).status, 409);
  o = await view(c, b.id);
  assert.deepEqual([o.changes[0].status, o.changes[0].price, o.changes[0].secondsLeft > 80], ['asked', 4000, true]);
  assert.equal(await answer(await customer(), b.id, 'wheat-bread', true), 404);
  assert.deepEqual((await Promise.all([answer(c, b.id, 'wheat-bread', true), answer(c, b.id, 'wheat-bread', true)])).sort(), [200, 409]);
  o = await view(c, b.id);
  assert.deepEqual(o.items.map((i: any) => [i.productId, i.qty, i.price]), [['toned-milk', 1, 2800], ['white-bread', 2, 4000]]);
  assert.equal(o.bill.total, b.bill.total - 1000);
  assert.deepEqual(await refunds(b.id), [{ amount: 1000, reason: 'not_in_store' }]);
  await p.pick(b.id, 'white-bread', 2);
  assert.equal(await p.act(`orders/${b.id}/packed`), 204);

  // No answer in time, with a coupon on the missing item and cash on delivery: no refund, only a smaller bill.
  const d = await order(c, { 'masala-chips': 2, cola: 1 }, 'cod', 'SNACK20');
  assert.ok(d.bill.discount > 0);
  await p.act(`orders/${d.id}/start`);
  await p.missing(d.id, 'masala-chips', 'potato-chips');
  await tick();
  assert.equal((await view(c, d.id)).changes[0].status, 'asked');
  await db.query(`UPDATE order_changes SET asked_at = now() - interval '2 minutes' WHERE order_id = $1`, [d.id]);
  await tick();
  o = await view(c, d.id);
  assert.deepEqual([o.changes[0].status, o.items.length, o.bill.itemTotal], ['expired', 1, 4000]);
  assert.equal(o.bill.total, o.bill.itemTotal + o.bill.deliveryFee + o.bill.handlingFee - o.bill.discount);
  assert.ok(o.bill.total < d.bill.total && o.bill.discount < d.bill.discount && o.bill.discount >= 0);
  assert.deepEqual([await refunds(d.id), await stock('potato-chips'), await stock('masala-chips')], [[], 9, 0]);

  // Cancelled while the customer is thinking: only what exists goes back on the shelf.
  await setStock('wheat-bread', 5);
  const cola = await stock('cola');
  const e = await order(c, { 'wheat-bread': 3, cola: 1 });
  await p.act(`orders/${e.id}/start`);
  await p.pick(e.id, 'wheat-bread', 1);
  const white = await stock('white-bread');
  await p.missing(e.id, 'wheat-bread', 'white-bread');
  assert.equal((await boss('POST', `orders/${e.id}/cancel`)).status, 204);
  assert.deepEqual([await stock('wheat-bread'), await stock('white-bread'), await stock('cola')], [1, white, cola]);
  assert.equal(await answer(c, e.id, 'wheat-bread', true), 409);
  assert.deepEqual(await refunds(e.id), [{ amount: e.bill.total, reason: 'order_cancelled' }]);

  // The only item is missing: the whole order is cancelled and every rupee comes back.
  const f = await order(c, { cola: 2 });
  await p.act(`orders/${f.id}/start`);
  assert.deepEqual((await p.missing(f.id, 'cola', null)).data, { kept: false });
  o = await view(c, f.id);
  assert.deepEqual([o.status, await stock('cola'), await refunds(f.id)], ['cancelled', 0, [{ amount: f.bill.total, reason: 'order_cancelled' }]]);
  await p.act('logout');
});

test('a delivery is checked product by product and joins the stock once', async () => {
  const p = await newPicker();
  const { id } = (await boss('POST', 'purchase-orders', { supplier: 'Test supplier', expectedAt: new Date().toISOString(), items: [{ productId: 'fresh-curd', qty: 70 }, { productId: 'onions', qty: 20 }, { productId: 'paneer', qty: 5 }] })).data;
  const [curd, onions, paneer] = [await stock('fresh-curd'), await stock('onions'), await stock('paneer')];
  const check = (product: string, arrived: number, expiresOn: string | null) => p.act(`deliveries/${id}/items/${product}`, { arrived, expiresOn }, 'PUT');
  assert.equal(await p.act(`deliveries/${id}/finish`), 409);
  assert.equal(await check('fresh-curd', 70, dateOf(-1)), 400);
  assert.equal(await check('fresh-curd', 70, '2030-02-31'), 400);
  assert.equal(await check('cola', 5, null), 409);
  assert.equal(await check('fresh-curd', 70, dateOf(9)), 204);
  assert.equal(await check('fresh-curd', 68, dateOf(2)), 204);
  assert.equal(await check('onions', 20, null), 204);
  assert.deepEqual([(await p.get('deliveries')).find((d: any) => d.id === id).checked, await stock('fresh-curd')], [2, curd]);
  const shown = (await boss('GET', 'stock')).data.expected.find((d: any) => d.id === id).items.find((i: any) => i.productId === 'fresh-curd');
  assert.deepEqual([shown.arrived, shown.expiresOn], [68, dateOf(2)]);
  assert.deepEqual((await Promise.all([p.act(`deliveries/${id}/finish`), p.act(`deliveries/${id}/finish`)])).sort(), [204, 409]);
  assert.deepEqual([await stock('fresh-curd'), await stock('onions'), await stock('paneer')], [curd + 68, onions + 20, paneer]);
  assert.ok((await boss('GET', 'stock')).data.expiring.some((b: any) => b.productId === 'fresh-curd' && b.qty === 68));
  assert.equal(await check('paneer', 5, null), 409);

  // The demo leaves orders to a packer who has the app open, and never finishes what a packer started.
  await boss('PUT', 'autopilot', { on: true });
  const c = await customer();
  const [a, b] = [await order(c, { onions: 1 }), await order(c, { onions: 1 })];
  await p.act(`orders/${a.id}/start`);
  const age = async (seconds: number) => { await db.query('UPDATE orders SET confirmed_at = now() - make_interval(secs => $2::int), packing_at = now() - make_interval(secs => $2::int) WHERE id = ANY($1::int[])', [[a.id, b.id], seconds]); await p.get('home'); await tick(); };
  await age(20);
  assert.equal((await view(c, b.id)).status, 'confirmed');
  await age(70);
  assert.notEqual((await view(c, b.id)).status, 'confirmed');
  assert.equal((await view(c, a.id)).status, 'packing');
});
