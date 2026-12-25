import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

process.env.DATA_DIR = 'memory://';
process.env.ADMIN_EMAIL = 'boss@example.com';
process.env.ADMIN_PASSWORD = 'test-only-password';
const { createApp } = await import('../src/app.js');
const { Db } = await import('../src/db.js');
const { Orders } = await import('../src/orders.js');

let base = '';
let app: Awaited<ReturnType<typeof createApp>>;
let db: InstanceType<typeof Db>;
let admin = '';
let phoneCounter = 9200000000;
let key = 0;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const response = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}
const boss = async (method: string, path: string, body?: unknown) => call(method, `/admin/${path}`, admin, method === 'GET' ? undefined : body ?? {});
async function customer() {
  const phone = String(phoneCounter++);
  const { token } = (await call('POST', '/auth/verify', undefined, { phone, code: (await call('POST', '/auth/otp', undefined, { phone })).data.demoCode })).data;
  const address = await call('POST', '/addresses', token, { label: 'Home', line: 'B-204', area: 'Green Park, Sector 12', lat: 28.569, lng: 77.211 });
  return { token, addressId: address.data.id as number };
}
async function order(c: Awaited<ReturnType<typeof customer>>, paymentMethod = 'cod') {
  const items = [{ productId: 'cola', qty: 1 }];
  const quote = (await call('POST', '/cart/quote', c.token, { items, addressId: c.addressId })).data;
  const made = await call('POST', '/orders', c.token, { items, addressId: c.addressId, paymentMethod, requestKey: `request-${key++}`, expectedTotal: quote.bill.total });
  if (paymentMethod !== 'cod') await call('POST', `/orders/${made.data.id}/demo-pay`, c.token, { outcome: 'success' });
  // The code exists once the order is confirmed.
  return (await call('GET', `/orders/${made.data.id}`, c.token)).data as { id: number; deliveryCode: string; bill: { total: number } };
}
async function riderLogin(phone: string) {
  const { demoCode } = (await call('POST', '/rider/otp', undefined, { phone })).data;
  return call('POST', '/rider/verify', undefined, { phone, code: demoCode });
}
const phones = ['9811100001', '9811100002', '9811100003', '9811100004', '9811100005'];
let next = 0;
async function newRider() {
  const phone = phones[next++];
  const { id } = (await boss('POST', 'riders', { name: `Rider ${next}`, phone })).data;
  const token = (await riderLogin(phone)).data.token as string;
  const act = async (path: string, body?: unknown, method = 'POST') => (await call(method, `/rider/${path}`, token, body ?? {})).status;
  return { id, token, act, home: async () => (await call('GET', '/rider/home', token)).data, off: () => act('shift', { on: false }, 'PUT') };
}
const tick = () => app.get(Orders).tick();
const pack = async (id: number) => { await boss('POST', `orders/${id}/pack`); await boss('POST', `orders/${id}/packed`); };
const status = async (c: { token: string }, id: number) => (await call('GET', `/orders/${id}`, c.token)).data;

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

test('only registered riders get in, and the three logins do not mix', async () => {
  const unknown = await riderLogin('9811199999');
  assert.equal(unknown.status, 403);
  const c = await customer();
  for (const token of [undefined, c.token, admin]) assert.equal((await call('GET', '/rider/home', token)).status, 401);
  const r = await newRider();
  for (const path of ['/orders', '/admin/riders']) assert.equal((await call('GET', path, r.token)).status, 401);
  // A code for the customer app does not open the rider app.
  const { demoCode } = (await call('POST', '/auth/otp', undefined, { phone: phones[1] })).data;
  assert.equal((await call('POST', '/rider/verify', undefined, { phone: phones[1], code: demoCode })).status, 401);
  assert.equal(await r.act('logout'), 204);
  assert.equal((await call('GET', '/rider/home', r.token)).status, 401);
});

test('a cash order from offer to delivered', async () => {
  const c = await customer();
  const r = await newRider();
  assert.equal((await r.home()).place, 1);
  const o = await order(c);
  await tick();
  const { offer } = await r.home();
  assert.deepEqual([offer.id, offer.items, offer.packed], [o.id, 1, false]);
  assert.ok(offer.secondsLeft > 40);
  assert.equal(await r.act(`offers/${o.id}/accept`), 204);
  assert.equal(await r.off(), 409);
  assert.equal(await r.act('logout'), 409);
  assert.equal(await r.act(`orders/${o.id}/pickup`), 409);
  await pack(o.id);
  let mine = (await r.home()).order;
  assert.deepEqual([mine.status, mine.slot, mine.customer], ['packed', 1, null]);
  assert.equal((await boss('POST', `orders/${o.id}/assign`, { riderId: 1 })).status, 409);

  assert.equal(await r.act(`orders/${o.id}/pickup`), 204);
  assert.equal(await r.act(`orders/${o.id}/deliver`, { code: o.deliveryCode }), 409);
  assert.equal(await r.act(`orders/${o.id}/reached`), 204);
  assert.equal((await status(c, o.id)).rider.reached, true);
  // No position from the phone: the distance is not known.
  assert.equal((await boss('GET', `orders/${o.id}`)).data.reachedMetres, null);
  assert.equal(await r.act(`orders/${o.id}/deliver`, { code: o.deliveryCode }), 409);
  assert.equal(await r.act(`orders/${o.id}/collect`, { method: 'cash' }), 204);
  assert.equal(await r.act(`orders/${o.id}/collect`, { method: 'upi' }), 409);
  mine = (await r.home()).order;
  assert.ok(mine.customer.phone && mine.paidBy === 'cash');
  assert.ok(!('deliveryCode' in mine) && !('delivery_code' in mine));
  // The demo must not finish a ride that a real rider is doing.
  await db.query(`UPDATE orders SET picked_at = now() - interval '10 minutes' WHERE id = $1`, [o.id]);
  await tick();
  assert.equal((await status(c, o.id)).status, 'on_the_way');
  assert.equal(await r.act(`orders/${o.id}/deliver`, { code: o.deliveryCode }), 204);
  assert.equal(await r.act(`orders/${o.id}/deliver`, { code: o.deliveryCode }), 409);
  const home = await r.home();
  assert.deepEqual([home.order, home.today, home.rider.cash], [null, { deliveries: 1, earned: 3500 }, o.bill.total]);
  const e = (await call('GET', '/rider/earnings', r.token)).data;
  assert.deepEqual([e.week, e.days.at(-1).deliveries], [3500, 1]);
  assert.equal(await r.off(), 204);
});

test('offers go down the line, a no is final, and only one rider gets the order', async () => {
  const [a, b] = [await newRider(), await newRider()];
  const c = await customer();
  const o = await order(c, 'upi');
  await tick();
  assert.equal((await a.home()).offer.id, o.id);
  assert.equal((await b.home()).offer, null);
  assert.equal(await b.act(`offers/${o.id}/accept`), 409);
  await a.act(`offers/${o.id}/decline`);
  await tick();
  assert.equal((await a.home()).offer, null);
  assert.equal((await b.home()).offer.id, o.id);
  // No answer in time: asked again, because the other rider said no.
  await db.query(`UPDATE rider_offers SET offered_at = now() - interval '2 minutes'`);
  assert.equal((await b.home()).offer, null);
  assert.equal(await b.act(`offers/${o.id}/accept`), 409);
  await tick();
  assert.deepEqual((await Promise.all([1, 2].map(() => b.act(`offers/${o.id}/accept`)))).sort(), [204, 409]);

  // The manager takes it back and gives it to the first rider.
  await pack(o.id);
  assert.equal((await boss('POST', `orders/${o.id}/unassign`)).status, 204);
  assert.equal(await b.act(`orders/${o.id}/pickup`), 409);
  assert.equal((await boss('POST', `orders/${o.id}/assign`, { riderId: a.id })).status, 204);
  assert.equal((await status(c, o.id)).status, 'packed');
  assert.equal(await a.act(`orders/${o.id}/pickup`), 204);
  assert.equal((await boss('POST', `orders/${o.id}/unassign`)).status, 409);
  await a.act(`orders/${o.id}/reached`);

  // Five wrong codes, then even the right one needs the manager.
  const wrong = o.deliveryCode === '1111' ? '2222' : '1111';
  const tries = await Promise.all([1, 2, 3, 4, 5].map(() => a.act(`orders/${o.id}/deliver`, { code: wrong })));
  assert.deepEqual(tries, [409, 409, 409, 409, 409]);
  assert.equal(await a.act(`orders/${o.id}/deliver`, { code: o.deliveryCode }), 409);
  assert.equal(await b.act(`orders/${o.id}/reached`), 409);
  assert.equal((await boss('POST', `orders/${o.id}/deliver`, { code: o.deliveryCode })).status, 204);
  assert.equal((await a.home()).rider.cash, 0);
  await b.off();

  // Customer not found: the bag comes back, the stock and the money too.
  const p = await order(c, 'upi');
  const stock = async () => (await db.query(`SELECT qty FROM stock WHERE product_id = 'cola'`))[0].qty;
  const before = await stock();
  await tick();
  await a.act(`offers/${p.id}/accept`);
  await pack(p.id);
  await a.act(`orders/${p.id}/pickup`);
  assert.equal(await a.act(`orders/${p.id}/return`), 409);
  await a.act(`orders/${p.id}/reached`);
  assert.equal(await a.act(`orders/${p.id}/return`), 204);
  const back = await status(c, p.id);
  assert.deepEqual([back.status, back.deliveryCode], ['returning', null]);
  assert.equal((await a.home()).order.status, 'returning');
  assert.equal((await boss('GET', 'riders')).data.riders.find((r: any) => r.id === a.id).status, 'returning');
  assert.deepEqual((await Promise.all([1, 2].map(async () => (await boss('POST', `orders/${p.id}/returned`)).status))).sort(), [204, 409]);
  assert.equal(await stock(), before + 1);
  assert.equal((await boss('GET', 'refunds')).data.waiting.filter((r: any) => r.orderId === p.id).length, 1);
  assert.equal((await a.home()).order, null);

  // With the demo running, a rider with the app gets the first chance, then a demo rider goes.
  await boss('PUT', 'autopilot', { on: true });
  const q = await order(c);
  await pack(q.id);
  const age = async (seconds: number) => { await db.query('UPDATE orders SET packed_at = now() - make_interval(secs => $2::int) WHERE id = $1', [q.id, seconds]); await tick(); };
  await age(20);
  assert.equal((await status(c, q.id)).status, 'packed');
  await age(70);
  assert.equal((await status(c, q.id)).status, 'on_the_way');
  await a.off();
});

test('the position from the phone shows on the ride, and only then', async () => {
  const r = await newRider();
  const c = await customer();
  const send = (lat: number, lng: number, accuracy = 10) => r.act('location', { lat, lng, accuracy }, 'PUT');
  const place = async () => (await db.query('SELECT lat, lng, located_at FROM riders WHERE id = $1', [r.id]))[0];
  assert.equal(await send(91, 77.2), 400);
  assert.equal((await call('PUT', '/rider/location', c.token, { lat: 28.56, lng: 77.2 })).status, 401);

  const o = await order(c);
  await tick();
  assert.equal(await r.act(`offers/${o.id}/accept`), 204);
  assert.equal(await send(28.559, 77.206), 204);
  const { gps } = (await boss('GET', 'riders')).data.riders.find((x: any) => x.id === r.id);
  assert.ok(gps.seenSecondsAgo < 5 && gps.metresFromStore === 0);
  await pack(o.id);
  let mine = await status(c, o.id);
  assert.deepEqual([mine.rider, mine.store], [null, { lat: 28.559, lng: 77.206 }]);
  assert.equal(await r.act(`orders/${o.id}/pickup`), 204);

  // Half way: the customer, the rider and the manager all see the same.
  assert.equal(await send(28.564, 77.2085), 204);
  mine = await status(c, o.id);
  assert.deepEqual([mine.rider.at, mine.rider.gps, mine.rider.seenSecondsAgo], [{ lat: 28.564, lng: 77.2085 }, true, null]);
  assert.ok(mine.rider.metresAway > 560 && mine.rider.metresAway < 660, String(mine.rider.metresAway));
  assert.equal(mine.minutesLeft, 3);
  assert.equal((await r.home()).order.metresAway, mine.rider.metresAway);
  assert.deepEqual((await boss('GET', 'riders')).data.riders.find((x: any) => x.id === r.id).at, mine.rider.at);
  assert.equal((await boss('GET', 'orders/live')).data.orders.find((x: any) => x.id === o.id).metresAway, mine.rider.metresAway);

  // A rough position is ignored.
  assert.equal(await send(28.7, 77.4, 2000), 204);
  assert.deepEqual((await status(c, o.id)).rider.at, mine.rider.at);
  // The phone went quiet: the last known position stays, and says how old it is.
  await db.query(`UPDATE riders SET located_at = now() - interval '90 seconds' WHERE id = $1`, [r.id]);
  await db.query(`UPDATE orders SET picked_at = now() - interval '100 seconds' WHERE id = $1`, [o.id]);
  mine = await status(c, o.id);
  assert.ok(mine.rider.gps && mine.rider.seenSecondsAgo >= 90);
  // A position from before this ride says nothing about it, so the time is used.
  await db.query(`UPDATE riders SET located_at = now() - interval '10 minutes' WHERE id = $1`, [r.id]);
  assert.equal((await status(c, o.id)).rider.gps, false);

  // The manager sees how far away the rider was when they said they had arrived. A second press changes nothing.
  assert.equal(await send(28.564, 77.2085), 204);
  await r.act(`orders/${o.id}/reached`);
  assert.equal(await send(28.569, 77.211), 204);
  await r.act(`orders/${o.id}/reached`);
  assert.equal((await status(c, o.id)).rider.metresAway, 0);
  const { reachedMetres } = (await boss('GET', `orders/${o.id}`)).data;
  assert.ok(reachedMetres > 560 && reachedMetres < 660, String(reachedMetres));
  assert.equal((await boss('GET', 'orders/live')).data.orders.find((x: any) => x.id === o.id).reachedMetres, reachedMetres);
  await r.act(`orders/${o.id}/collect`, { method: 'cash' });
  assert.equal(await r.act(`orders/${o.id}/deliver`, { code: o.deliveryCode }), 204);
  assert.equal((await status(c, o.id)).rider, null);
  // Off shift, nothing is kept.
  assert.equal(await r.off(), 204);
  assert.equal(await send(28.56, 77.2), 204);
  assert.deepEqual(await place(), { lat: null, lng: null, located_at: null });
});

test('the demo store moves to the rider with its areas and addresses', async () => {
  const phone = '9811100009';
  await boss('POST', 'riders', { name: 'Mover', phone });
  const { token } = (await riderLogin(phone)).data;
  const c = await customer();
  assert.equal((await call('POST', '/rider/demo-store', token, { lat: 19.07, lng: 72.87 })).status, 204);
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ${b}`);
  const [address] = (await call('GET', '/addresses', c.token)).data;
  near(address.lat, 19.08);
  near(address.lng, 72.875);
  const [area, , , , far] = (await call('GET', '/areas')).data;
  near(area.lat, 19.08);
  assert.ok((await call('POST', '/serviceable', undefined, area)).data.minutes);
  assert.equal((await call('POST', '/serviceable', undefined, far)).data.minutes, null);
  const o = await order(c);
  const seen = await status(c, o.id);
  near(seen.store.lat, 19.07);
  near(seen.address.lat, 19.08);
  // Back again: the moves add up to nothing.
  assert.equal((await call('POST', '/rider/demo-store', token, { lat: 28.559, lng: 77.206 })).status, 204);
  near((await call('GET', '/areas')).data[0].lat, 28.569);
  near((await status(c, o.id)).address.lat, 28.569);
});
