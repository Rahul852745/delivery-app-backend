import {
  Body, ConflictException, Controller, Get, HttpCode, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit, Param, ParseIntPipe, Post,
  UnprocessableEntityException, UseGuards,
} from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { AuthGuard, CurrentUser, type User } from './auth.js';
import { config } from './config.js';
import { Db, type Query } from './db.js';
import { ASK_LEFT, ASK_SECONDS, cancelOrder, settle } from './changes.js';
import { Places } from './places.js';
import { isFirstOrder, liveOffers, setting } from './offers.js';
import { bill } from './pricing.js';
import { metresBetween, parse, rideSeconds } from './util.js';

export type Status = 'awaiting_payment' | 'confirmed' | 'packing' | 'packed' | 'on_the_way' | 'returning' | 'delivered' | 'cancelled';
const items = z.array(z.object({ productId: z.string().max(60), qty: z.number().int().min(1).max(20) })).min(1, 'Your cart is empty').max(50)
  .refine((list) => new Set(list.map((i) => i.productId)).size === list.length, 'A product is listed twice');
const cart = z.object({ items, coupon: z.string().max(30).nullish(), addressId: z.number().int().nullish() });
const newOrder = cart.extend({
  addressId: z.number().int(), paymentMethod: z.enum(['upi', 'card', 'cod']), requestKey: z.string().min(8).max(80), expectedTotal: z.number().int(),
});

/** Seconds an order stays in each step when the demo moves it. */
const DEMO = { confirmed: 8, packing: 10, packed: 7, on_the_way: 60 };
/** Part of the promised time that is packing and handover. The rest is the ride. */
const PREPARE_SECONDS = 220;
/** Share of the preparing time still ahead in each step. */
const PREPARE_LEFT: Partial<Record<Status, number>> = { confirmed: 1, packing: 0.6, packed: 0.2 };

/** How long a rider has to answer an offer. */
export const OFFER_SECONDS = 45;
/** How long the demo waits for riders who use the app before a demo rider takes the order. */
const APP_RIDER_SECONDS = 60;
/** The same for packers, while one has the store app open. */
const APP_PICKER_SECONDS = 60;
/** An order the rider in the same query is working on, as `o`. */
export const RIDER_BUSY = `o.status IN ('confirmed', 'packing', 'packed', 'on_the_way', 'returning')`;
/** The rider, as `r`, is logged in to the rider app. */
const HAS_APP = 'EXISTS (SELECT 1 FROM rider_sessions s WHERE s.rider_id = r.id AND s.expires_at > now())';
const FREE = `r.on_shift AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.rider_id = r.id AND ${RIDER_BUSY})`;

/** How much of the ride is done, from 0 to 1, estimated from the time. */
function rideProgress(order: { status: string; picked_at: string | Date | null; promised_seconds: number; by_app?: boolean; reached_at?: string | Date | null }) {
  if (order.status === 'returning' || order.reached_at) return 1;
  if (order.status !== 'on_the_way' || !order.picked_at) return 0;
  const whole = config.demo && !order.by_app ? DEMO.on_the_way : Math.max(60, order.promised_seconds - PREPARE_SECONDS);
  // A rider with the app says when they have arrived. Until then they are never quite there.
  return Math.min(order.by_app ? 0.95 : 1, Math.max(0, (Date.now() - new Date(order.picked_at).getTime()) / 1000 / whole));
}

type Point = { lat: number; lng: number };
export type RiderPlace = { lat: number | null; lng: number | null; located_at: string | Date | null };
/** A position older than this is shown as the last known one. */
const LIVE_SECONDS = 30;

/** Where the rider is and how far they have to go. From their phone if it has sent a position on this ride, otherwise estimated from the time. */
export function ridePosition(
  order: Parameters<typeof rideProgress>[0] & { distance_m: number; address: Point }, store: Point, rider?: RiderPlace,
): { at: Point; metres: number; progress: number; gps: boolean; seenSecondsAgo: number | null } {
  const home = { lat: order.address.lat, lng: order.address.lng };
  const there = order.status === 'returning' || !!order.reached_at;
  if (order.by_app && order.picked_at && rider?.located_at && rider.lat !== null && rider.lng !== null) {
    const seen = new Date(rider.located_at).getTime();
    if (seen >= new Date(order.picked_at).getTime() - LIVE_SECONDS * 1000) {
      const at = { lat: rider.lat, lng: rider.lng };
      const metres = there ? 0 : metresBetween(at, home);
      const age = Math.max(0, Math.round((Date.now() - seen) / 1000));
      return { at, metres, progress: there ? 1 : Math.min(0.95, Math.max(0, 1 - metres / Math.max(1, order.distance_m))), gps: true, seenSecondsAgo: age > LIVE_SECONDS ? age : null };
    }
  }
  const progress = rideProgress(order);
  const at = { lat: store.lat + (home.lat - store.lat) * progress, lng: store.lng + (home.lng - store.lng) * progress };
  return { at, metres: Math.round(order.distance_m * (1 - progress)), progress, gps: false, seenSecondsAgo: null };
}

@Injectable()
export class Orders implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  constructor(private readonly db: Db, private readonly places: Places) {}

  onModuleInit() {
    this.timer = setInterval(() => this.tick().catch((error) => console.error('Order update failed:', error)), 2000);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async lines(query: Query, wanted: { productId: string; qty: number }[], storeId: number | null) {
    const rows = await query(
      `SELECT p.id, p.category_id, p.name, p.unit, p.art, p.price, COALESCE((
         SELECT sum(qty) FROM stock WHERE product_id = p.id AND ($2::int IS NULL OR store_id = $2)), 0)::int AS stock
       FROM products p WHERE p.active AND p.id = ANY($1::text[])`,
      [wanted.map((i) => i.productId), storeId],
    );
    return wanted.flatMap((i) => {
      const p = rows.find((r) => r.id === i.productId);
      return p ? [{ productId: p.id, categoryId: p.category_id, name: p.name, unit: p.unit, art: p.art, price: p.price, stock: p.stock, qty: i.qty }] : [];
    });
  }

  async quote(user: User, body: unknown) {
    const input = parse(cart, body);
    const address = input.addressId ? await this.places.address(user.id, input.addressId) : null;
    const store = address ? await this.places.storeFor(address) : null;
    const lines = await this.lines(this.db.query, input.items, store?.id ?? null);
    const price = bill(lines, await liveOffers(this.db.query), { code: input.coupon, firstOrder: await isFirstOrder(this.db.query, user.id) });
    return { lines, bill: price, minutes: store ? Math.ceil(store.seconds / 60) : null };
  }

  async create(user: Pick<User, 'id'>, body: unknown) {
    const input = parse(newOrder, body);
    const address = await this.places.address(user.id, input.addressId);
    const store = await this.places.storeFor(address);
    if (!store) throw new UnprocessableEntityException('We do not deliver to this address yet');

    const id = await this.db.tx(async (query) => {
      // One order at a time per customer, so a first-order offer cannot be used twice.
      await query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);
      const [before] = await query<{ id: number }>('SELECT id FROM orders WHERE user_id = $1 AND request_key = $2', [user.id, input.requestKey]);
      if (before) return before.id;

      const lines = await this.lines(query, input.items, store.id);
      if (lines.length !== input.items.length) throw new ConflictException('An item in your cart is no longer sold');
      const total = bill(lines, await liveOffers(query), { code: input.coupon, firstOrder: await isFirstOrder(query, user.id) });
      if (total.total !== input.expectedTotal) throw new ConflictException('Prices have changed. Check your cart and try again.');

      const cod = input.paymentMethod === 'cod';
      const [order] = await query<{ id: number }>(
        `INSERT INTO orders (user_id, store_id, request_key, status, address, item_total, delivery_fee, handling_fee, discount, total, coupon,
           payment_method, payment_status, delivery_code, distance_m, promised_seconds, offers, confirmed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, CASE WHEN $4 = 'confirmed' THEN now() END)
         ON CONFLICT (user_id, request_key) DO NOTHING RETURNING id`,
        [user.id, store.id, input.requestKey, cod ? 'confirmed' : 'awaiting_payment', address, total.itemTotal, total.deliveryFee, total.handlingFee,
          total.discount, total.total, total.coupon, input.paymentMethod, cod ? 'cash_due' : 'pending', String(randomInt(1000, 10000)), store.metres, store.seconds, JSON.stringify(total.used)],
      );
      if (!order) {
        const [same] = await query<{ id: number }>('SELECT id FROM orders WHERE user_id = $1 AND request_key = $2', [user.id, input.requestKey]);
        return same.id;
      }
      // Always in the same order, so two carts cannot block each other. The WHERE clause is what stops overselling.
      for (const line of [...lines].sort((a, b) => a.productId.localeCompare(b.productId))) {
        const taken = await query('UPDATE stock SET qty = qty - $1 WHERE store_id = $2 AND product_id = $3 AND qty >= $1 RETURNING qty', [line.qty, store.id, line.productId]);
        if (!taken.length) throw new ConflictException(line.stock > 0 ? `Only ${line.stock} of ${line.name} left` : `${line.name} is out of stock`);
        await query('INSERT INTO order_items (order_id, product_id, name, unit, art, price, qty) VALUES ($1, $2, $3, $4, $5, $6, $7)', [order.id, line.productId, line.name, line.unit, line.art, line.price, line.qty]);
      }
      return order.id;
    });
    return this.get(user, id);
  }

  /** Stands in for the payment provider. A real one confirms through a signed webhook to the server. */
  async demoPay(user: User, id: number, body: unknown) {
    if (!config.demo) throw new NotFoundException();
    const { outcome } = parse(z.object({ outcome: z.enum(['success', 'fail']) }), body);
    const order = await this.get(user, id);
    if (outcome === 'fail') {
      await this.cancel(id, ['awaiting_payment'], 'failed');
    } else if (order.paymentStatus !== 'paid') {
      const paid = await this.db.query(
        `UPDATE orders SET status = 'confirmed', payment_status = 'paid', confirmed_at = now() WHERE id = $1 AND status = 'awaiting_payment' RETURNING id`, [id],
      );
      if (!paid.length) throw new ConflictException('This order can no longer be paid');
    }
    return this.get(user, id);
  }

  async cancelByUser(user: User, id: number) {
    await this.get(user, id);
    const done = await this.cancel(id, ['awaiting_payment', 'confirmed'], 'cancelled');
    if (!done) throw new ConflictException('This order is already being packed and cannot be cancelled');
    return this.get(user, id);
  }

  cancel(id: number, from: Status[], paymentStatus: string) {
    return this.db.tx((query) => cancelOrder(query, id, from, paymentStatus));
  }

  /** The customer answers whether the store may put in a replacement. */
  async answer(user: User, id: number, productId: string, body: unknown) {
    const { accept } = parse(z.object({ accept: z.boolean() }), body);
    await this.get(user, id);
    await this.db.tx((query) => settle(query, id, productId, accept ? 'accepted' : 'declined'));
    return this.get(user, id);
  }

  async tick() {
    const expired = await this.db.query<{ id: number }>(
      `SELECT id FROM orders WHERE status = 'awaiting_payment' AND created_at < now() - make_interval(secs => ${config.paymentHoldSeconds})`,
    );
    for (const { id } of expired) await this.cancel(id, ['awaiting_payment'], 'expired');
    const unanswered = await this.db.query<{ order_id: number; product_id: string }>(`SELECT order_id, product_id FROM order_changes WHERE status = 'asked' AND asked_at < now() - make_interval(secs => ${ASK_SECONDS})`);
    // Each on its own: the customer may answer in the same moment, and then there is nothing left to do.
    for (const c of unanswered) await this.db.tx((query) => settle(query, c.order_id, c.product_id, 'expired')).catch((error) => { if (!(error instanceof ConflictException)) throw error; });
    await this.offerOrders();
    if (!config.demo) return;
    if (await setting<boolean>(this.db.query, 'autopilot')) {
      const due = (status: Status, since: string, seconds: number) => this.db.query<{ id: number }>(
        `SELECT id FROM orders WHERE status = $1 AND picker_id IS NULL AND ${since} < now() - make_interval(secs => $2::int) ORDER BY ${since}`, [status, seconds],
      );
      const forDemoRider = () => this.db.query<{ id: number }>(
        `SELECT p.id FROM orders p WHERE p.status = 'packed' AND p.rider_id IS NULL AND p.packed_at < now() - make_interval(secs => ${DEMO.packed}) AND (p.packed_at < now() - make_interval(secs => ${APP_RIDER_SECONDS})
           OR NOT EXISTS (SELECT 1 FROM riders r WHERE ${FREE} AND ${HAS_APP} AND NOT EXISTS (SELECT 1 FROM rider_offers f WHERE f.order_id = p.id AND f.rider_id = r.id AND f.declined))) ORDER BY p.packed_at`,
      );
      const [{ online }] = await this.db.query<{ online: boolean }>(`SELECT EXISTS (SELECT 1 FROM picker_sessions WHERE seen_at > now() - interval '30 seconds') AS online`);
      for (const { id } of await due('confirmed', 'confirmed_at', online ? APP_PICKER_SECONDS : DEMO.confirmed)) await this.startPacking(id);
      for (const { id } of await due('packing', 'packing_at', DEMO.packing)) await this.finishPacking(id);
      for (const { id } of await forDemoRider()) await this.assignFreeRider(id);
    }
    // Riders without the app are simulated, so the demo finishes their rides.
    const arrived = await this.db.query<{ id: number }>(
      `SELECT id FROM orders WHERE status = 'on_the_way' AND NOT by_app AND picked_at < now() - make_interval(secs => ${DEMO.on_the_way})`,
    );
    for (const { id } of arrived) await this.deliver(id);
  }

  /** False if someone else was first. Without a picker, the admin panel or the demo is packing. */
  async startPacking(id: number, pickerId: number | null = null) {
    return (await this.db.query(`UPDATE orders SET status = 'packing', packing_at = now(), picker_id = $2 WHERE id = $1 AND status = 'confirmed' RETURNING id`, [id, pickerId])).length > 0;
  }

  /** The bag goes to the lowest free slot on the shelf. A picker must have put everything in it first. */
  finishPacking(id: number, pickerId: number | null = null) {
    return this.db.tx(async (query) => {
      const [order] = await query<{ store_id: number; picker_id: number | null }>(`SELECT store_id, picker_id FROM orders WHERE id = $1 AND status = 'packing' FOR UPDATE`, [id]);
      if (!order || (pickerId !== null && order.picker_id !== pickerId)) return false;
      if ((await query(`SELECT 1 FROM order_changes WHERE order_id = $1 AND status = 'asked'`, [id])).length) return false;
      if (pickerId === null) await query('UPDATE order_items SET picked = qty WHERE order_id = $1', [id]);
      else if ((await query('SELECT 1 FROM order_items WHERE order_id = $1 AND picked < qty', [id])).length) return false;
      await query('SELECT id FROM stores WHERE id = $1 FOR UPDATE', [order.store_id]);
      const used = (await query<{ slot: number }>(`SELECT slot FROM orders WHERE store_id = $1 AND status = 'packed' AND slot IS NOT NULL`, [order.store_id])).map((r) => r.slot);
      let slot = 1;
      while (used.includes(slot)) slot++;
      await query(`UPDATE orders SET status = 'packed', packed_at = now(), slot = $2 WHERE id = $1`, [id, slot]);
      return true;
    });
  }

  /** Riders with the app who are free, longest waiting first. */
  async line(query: Query) {
    const rows = await query<{ id: number }>(
      `SELECT r.id FROM riders r WHERE ${FREE} AND ${HAS_APP} ORDER BY GREATEST(r.shift_at, (SELECT max(delivered_at) FROM orders WHERE rider_id = r.id)), r.id`,
    );
    return rows.map((r) => r.id);
  }

  /** Offers each order without a rider to one rider at a time, from the front of the line. */
  private async offerOrders() {
    const active = `f.offered_at > now() - make_interval(secs => ${OFFER_SECONDS}) AND NOT f.declined`;
    const orders = await this.db.query<{ id: number }>(
      `SELECT o.id FROM orders o WHERE o.status IN ('confirmed', 'packing', 'packed') AND o.rider_id IS NULL AND NOT EXISTS (SELECT 1 FROM rider_offers f WHERE f.order_id = o.id AND ${active}) ORDER BY o.confirmed_at`,
    );
    if (!orders.length) return;
    const asked = await this.db.query<{ rider_id: number }>(`SELECT f.rider_id FROM rider_offers f JOIN orders o ON o.id = f.order_id WHERE ${active} AND o.rider_id IS NULL AND ${RIDER_BUSY}`);
    let free = (await this.line(this.db.query)).filter((id) => !asked.some((a) => a.rider_id === id));
    for (const { id } of orders) {
      if (!free.length) return;
      const before = await this.db.query<{ rider_id: number; declined: boolean; offered_at: Date }>('SELECT rider_id, declined, offered_at FROM rider_offers WHERE order_id = $1', [id]);
      const last = (rider: number) => new Date(before.find((b) => b.rider_id === rider)?.offered_at ?? 0).getTime();
      // Someone who did not answer is asked again, after everyone else. Someone who said no is not.
      const [rider] = free.filter((r) => !before.some((b) => b.rider_id === r && b.declined)).sort((a, b) => last(a) - last(b));
      if (rider === undefined) continue;
      await this.db.query('INSERT INTO rider_offers (order_id, rider_id) VALUES ($1, $2) ON CONFLICT (order_id, rider_id) DO UPDATE SET offered_at = now() WHERE NOT rider_offers.declined', [id, rider]);
      free = free.filter((r) => r !== rider);
    }
  }

  /** The rider takes the order they were offered. They collect the bag when it is packed. */
  acceptOffer(id: number, riderId: number) {
    return this.db.tx(async (query) => {
      const [rider] = await query('SELECT id FROM riders r WHERE id = $1 AND on_shift FOR UPDATE', [riderId]);
      if (!rider) return false;
      const taken = await query(
        `UPDATE orders SET rider_id = $2, by_app = true WHERE id = $1 AND rider_id IS NULL AND status IN ('confirmed', 'packing', 'packed')
           AND EXISTS (SELECT 1 FROM rider_offers f WHERE f.order_id = $1 AND f.rider_id = $2 AND NOT f.declined AND f.offered_at > now() - make_interval(secs => ${OFFER_SECONDS + 5}))
           AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.rider_id = $2 AND ${RIDER_BUSY}) RETURNING id`, [id, riderId],
      );
      return taken.length > 0;
    });
  }

  /** Takes the order away from a rider who has not collected it yet, and does not offer it to them again. */
  removeRider(id: number) {
    return this.db.tx(async (query) => {
      const [order] = await query<{ rider_id: number }>(`SELECT rider_id FROM orders WHERE id = $1 AND status IN ('confirmed', 'packing', 'packed') AND rider_id IS NOT NULL FOR UPDATE`, [id]);
      if (!order) return false;
      await query('UPDATE orders SET rider_id = NULL, by_app = false WHERE id = $1', [id]);
      await query('INSERT INTO rider_offers (order_id, rider_id, declined) VALUES ($1, $2, true) ON CONFLICT (order_id, rider_id) DO UPDATE SET declined = true', [id, order.rider_id]);
      return true;
    });
  }

  /** False if the rider still has an order. */
  setShift(riderId: number, on: boolean) {
    return this.db.tx(async (query) => {
      // The same lock as giving a rider an order, so they cannot go off shift with one in hand.
      await query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
      const done = await query(
        `UPDATE riders SET shift_at = CASE WHEN $2 AND NOT on_shift THEN now() ELSE shift_at END, on_shift = $2,
           lat = CASE WHEN $2 THEN lat END, lng = CASE WHEN $2 THEN lng END, located_at = CASE WHEN $2 THEN located_at END
         WHERE id = $1 AND ($2 OR NOT EXISTS (SELECT 1 FROM orders o WHERE o.rider_id = $1 AND ${RIDER_BUSY})) RETURNING id`, [riderId, on],
      );
      return done.length > 0;
    });
  }

  /** Gives a packed order to this rider. With the app they collect it themselves, without it they leave at once. False if the order is not ready or the rider is not free. */
  assignRider(id: number, riderId: number) {
    return this.db.tx(async (query) => {
      const [rider] = await query<{ app: boolean }>(`SELECT ${HAS_APP} AS app FROM riders r WHERE r.id = $1 AND r.on_shift FOR UPDATE`, [riderId]);
      if (!rider) return false;
      const moved = await query(
        `UPDATE orders SET rider_id = $2, by_app = $3, status = CASE WHEN $3 THEN status ELSE 'on_the_way' END, picked_at = CASE WHEN $3 THEN NULL ELSE now() END
         WHERE id = $1 AND status = 'packed' AND rider_id IS NULL AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.rider_id = $2 AND ${RIDER_BUSY}) RETURNING id`, [id, riderId, rider.app],
      );
      return moved.length > 0;
    });
  }

  /** For the demo: a rider without the app. */
  private async assignFreeRider(id: number) {
    const [rider] = await this.db.query<{ id: number }>(
      `SELECT r.id FROM riders r WHERE ${FREE} AND NOT ${HAS_APP}
       ORDER BY (SELECT max(delivered_at) FROM orders o WHERE o.rider_id = r.id) NULLS FIRST, r.id LIMIT 1`,
    );
    if (rider) await this.assignRider(id, rider.id);
  }

  /** Finishes the delivery once. Cash is added to what the rider is holding. */
  deliver(id: number) {
    return this.db.tx(async (query) => {
      const [order] = await query<{ rider_id: number; payment_method: string; paid_by: string | null; total: number }>(
        `UPDATE orders SET status = 'delivered', delivered_at = now(), payment_status = 'paid' WHERE id = $1 AND status = 'on_the_way' RETURNING rider_id, payment_method, paid_by, total`, [id],
      );
      if (!order) return false;
      if (order.payment_method === 'cod' && order.paid_by !== 'upi') await query('UPDATE riders SET cash = cash + $1 WHERE id = $2', [order.total, order.rider_id]);
      return true;
    });
  }

  async list(user: User) {
    const rows = await this.db.query(`SELECT * FROM orders WHERE user_id = $1 AND status <> 'awaiting_payment' AND payment_status NOT IN ('failed', 'expired') ORDER BY id DESC LIMIT 50`, [user.id]);
    return this.view(rows);
  }

  async get(user: Pick<User, 'id'>, id: number) {
    const rows = await this.db.query('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [id, user.id]);
    if (!rows.length) throw new NotFoundException('Order not found');
    return (await this.view(rows))[0];
  }

  private async view(rows: any[]) {
    const all = await this.db.query('SELECT order_id, product_id AS "productId", name, unit, art, price, qty FROM order_items WHERE order_id = ANY($1::int[]) ORDER BY name', [rows.map((r) => r.id)]);
    const riders = await this.db.query<{ id: number; name: string } & RiderPlace>('SELECT id, name, lat, lng, located_at FROM riders WHERE id = ANY($1::int[])', [rows.map((r) => r.rider_id).filter(Boolean)]);
    const stores = await this.db.query<{ id: number; lat: number; lng: number }>('SELECT id, lat, lng FROM stores');
    const changes = await this.db.query(
      `SELECT c.order_id, c.product_id AS "productId", p.name, c.qty, c.status, c.refund, r.name AS replacement, r.unit, r.art, c.replacement_price AS price, ${ASK_LEFT}
       FROM order_changes c JOIN products p ON p.id = c.product_id LEFT JOIN products r ON r.id = c.replacement_id WHERE c.order_id = ANY($1::int[]) ORDER BY c.asked_at`, [rows.map((r) => r.id)],
    );
    return rows.map((r) => {
      const status = r.status as Status;
      const open = ['confirmed', 'packing', 'packed', 'on_the_way'].includes(status);
      const { lat, lng } = stores.find((x) => x.id === r.store_id)!;
      const rider = riders.find((x) => x.id === r.rider_id);
      const ride = ridePosition(r, { lat, lng }, rider);
      const secondsLeft = PREPARE_SECONDS * (PREPARE_LEFT[status] ?? 0) + rideSeconds(ride.metres);
      return {
        id: r.id as number, status, canCancel: status === 'confirmed', address: r.address,
        items: all.filter((i) => i.order_id === r.id).map(({ order_id, ...item }) => item),
        changes: changes.filter((c) => c.order_id === r.id).map(({ order_id, ...change }) => change),
        bill: { itemTotal: r.item_total, deliveryFee: r.delivery_fee, handlingFee: r.handling_fee, discount: r.discount, total: r.total, coupon: r.coupon },
        paymentMethod: r.payment_method, paymentStatus: r.payment_status as string,
        deliveryCode: open ? r.delivery_code : null,
        createdAt: r.created_at, deliveredAt: r.delivered_at,
        minutesTaken: r.delivered_at ? Math.max(1, Math.round((new Date(r.delivered_at).getTime() - new Date(r.confirmed_at).getTime()) / 60000)) : null,
        minutesLeft: open ? Math.max(1, Math.ceil(secondsLeft / 60)) : null,
        store: { lat, lng },
        // Customers see where the rider is only while the rider is bringing their order.
        rider: status === 'on_the_way' && rider
          ? { name: rider.name, reached: !!r.reached_at, metresAway: ride.metres, at: ride.at, gps: ride.gps, seenSecondsAgo: ride.seenSecondsAgo } : null,
      };
    });
  }
}

@Controller()
@UseGuards(AuthGuard)
export class OrdersController {
  constructor(private readonly orders: Orders) {}

  @Post('cart/quote') @HttpCode(200)
  quote(@CurrentUser() user: User, @Body() body: unknown) { return this.orders.quote(user, body); }

  @Get('orders')
  list(@CurrentUser() user: User) { return this.orders.list(user); }

  @Post('orders')
  create(@CurrentUser() user: User, @Body() body: unknown) { return this.orders.create(user, body); }

  @Get('orders/:id')
  get(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number) { return this.orders.get(user, id); }

  @Post('orders/:id/demo-pay') @HttpCode(200)
  pay(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) { return this.orders.demoPay(user, id, body); }

  @Post('orders/:id/changes/:productId') @HttpCode(200)
  answer(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Param('productId') productId: string, @Body() body: unknown) { return this.orders.answer(user, id, productId, body); }

  @Post('orders/:id/cancel') @HttpCode(200)
  cancel(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number) { return this.orders.cancelByUser(user, id); }
}
