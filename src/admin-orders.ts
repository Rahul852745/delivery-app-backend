import { Body, ConflictException, Controller, Get, HttpCode, NotFoundException, Param, ParseIntPipe, Post, Put, Query as QueryParam, UseGuards } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { AdminGuard } from './admin-auth.js';
import { config } from './config.js';
import { Db } from './db.js';
import { liveOffers, saveSetting, setting } from './offers.js';
import { Orders, RIDER_BUSY, ridePosition } from './orders.js';
import { bill } from './pricing.js';
import { dayStart, metresBetween, parse } from './util.js';

const OPEN = `('confirmed', 'packing', 'packed', 'on_the_way', 'returning')`;
const LATE = `EXTRACT(EPOCH FROM (COALESCE(o.delivered_at, now()) - o.confirmed_at)) > o.promised_seconds`;
/** Seconds each step should take: 7 minutes 40 seconds in all. */
const TARGET = { reach: 10, pack: 120, handover: 30, ride: 300 };

@Controller('admin')
@UseGuards(AdminGuard)
export class AdminOrdersController {
  constructor(private readonly db: Db, private readonly orders: Orders) {}

  @Get('dashboard')
  async dashboard(@QueryParam() params: unknown) {
    const ago = Number(parse(z.object({ ago: z.enum(['0', '1']).default('0') }), params).ago);
    const from = dayStart(ago);
    // Today runs until now, yesterday until midnight.
    const until = ago ? dayStart(ago - 1) : new Date();
    const weekAgo = [dayStart(ago + 7), new Date(until.getTime() - 7 * 86400000)];
    const [today] = await this.db.query(
      `SELECT count(*)::int AS orders, COALESCE(sum(total), 0)::int AS sales, (count(*) FILTER (WHERE ${LATE}))::int AS "lateToday",
         avg(EXTRACT(EPOCH FROM (delivered_at - confirmed_at)))::float AS "deliverySeconds",
         avg(EXTRACT(EPOCH FROM (packing_at - confirmed_at)))::float AS reach, avg(EXTRACT(EPOCH FROM (packed_at - packing_at)))::float AS pack,
         avg(EXTRACT(EPOCH FROM (picked_at - packed_at)))::float AS handover, avg(EXTRACT(EPOCH FROM (delivered_at - picked_at)))::float AS ride
       FROM orders o WHERE confirmed_at >= $1 AND confirmed_at < $2 AND status <> 'cancelled'`, [from, until],
    );
    const [before] = await this.db.query(
      `SELECT count(*)::int AS orders FROM orders WHERE confirmed_at >= $1 AND confirmed_at < $2 AND status <> 'cancelled'`, weekAgo,
    );
    const rows = await this.db.query<{ hour: number; n: number }>(
      `SELECT floor(EXTRACT(EPOCH FROM (confirmed_at - $1::timestamptz)) / 3600)::int AS hour, count(*)::int AS n
       FROM orders WHERE confirmed_at >= $1 AND confirmed_at < $2 AND status <> 'cancelled' GROUP BY 1`, [from, until],
    );
    const last = Math.floor((until.getTime() - 1 - from.getTime()) / 3600000);
    const first = Math.min(7, last, ...rows.map((r) => r.hour));
    const hours = Array.from({ length: last - first + 1 }, (_, i) => ({ hour: first + i, orders: rows.find((r) => r.hour === first + i)?.n ?? 0 }));
    const top = await this.db.query(
      `SELECT p.id, p.name, p.unit, p.art, sum(i.qty)::int AS sold FROM order_items i JOIN orders o ON o.id = i.order_id JOIN products p ON p.id = i.product_id
       WHERE o.confirmed_at >= $1 AND o.confirmed_at < $2 AND o.status <> 'cancelled' GROUP BY p.id ORDER BY sold DESC, p.name LIMIT 5`, [from, until],
    );
    const [late] = await this.db.query(
      `SELECT count(*)::int AS count, max(EXTRACT(EPOCH FROM (now() - confirmed_at)))::int AS oldest FROM orders o WHERE status IN ${OPEN} AND ${LATE}`,
    );
    const out = await this.db.query<{ name: string }>(
      `SELECT p.name FROM products p WHERE p.active AND COALESCE((SELECT sum(qty) FROM stock WHERE product_id = p.id), 0) = 0 ORDER BY p.sort`,
    );
    const [refunds] = await this.db.query(`SELECT count(*)::int AS count, COALESCE(sum(amount), 0)::int AS amount FROM refunds WHERE status = 'waiting'`);
    const { reach, pack, handover, ride, ...totals } = today;
    return {
      ago, ...totals, lastWeekOrders: before.orders, hours, top, late, outOfStock: out.map((p) => p.name), refunds,
      steps: [
        { name: 'Order reaches picker', average: reach, target: TARGET.reach }, { name: 'Picking and packing', average: pack, target: TARGET.pack },
        { name: 'Handover to rider', average: handover, target: TARGET.handover }, { name: 'Ride to customer', average: ride, target: TARGET.ride },
      ],
      targetSeconds: Object.values(TARGET).reduce((a, b) => a + b, 0),
    };
  }

  @Get('orders/live')
  async live() {
    const rows = await this.db.query(
      `SELECT o.id, o.status, o.total, o.address, o.payment_method, o.promised_seconds, o.distance_m, o.picked_at, o.by_app, o.reached_at, o.reached_metres, o.slot, u.name AS customer, u.phone, r.name AS rider, r.lat, r.lng, r.located_at, k.name AS picker,
         (SELECT sum(picked)::int FROM order_items WHERE order_id = o.id) AS picked, EXISTS (SELECT 1 FROM order_changes c WHERE c.order_id = o.id AND c.status = 'asked') AS asking,
         EXTRACT(EPOCH FROM (now() - o.confirmed_at))::int AS seconds, (SELECT sum(qty)::int FROM order_items WHERE order_id = o.id) AS items
       FROM orders o JOIN users u ON u.id = o.user_id LEFT JOIN riders r ON r.id = o.rider_id LEFT JOIN pickers k ON k.id = o.picker_id WHERE o.status IN ${OPEN} ORDER BY o.confirmed_at`,
    );
    const [store] = await this.db.query('SELECT lat, lng FROM stores ORDER BY id LIMIT 1');
    return {
      autopilot: config.demo ? await setting<boolean>(this.db.query, 'autopilot') : null,
      orders: rows.map((o) => ({
        id: o.id, status: o.status, total: o.total, items: o.items, line: o.address.line, area: o.address.area, customer: o.customer, phone: o.phone,
        cash: o.payment_method === 'cod', seconds: o.seconds, late: o.seconds > o.promised_seconds, rider: o.rider, picker: o.picker, picked: o.picked, asking: o.asking, slot: o.slot, reached: !!o.reached_at, reachedMetres: o.reached_metres,
        metresAway: ridePosition(o, store, o).metres,
      })),
    };
  }

  @Get('orders/:id')
  async order(@Param('id', ParseIntPipe) id: number) {
    const [o] = await this.db.query(
      `SELECT o.id, o.status, o.address, o.item_total AS "itemTotal", o.delivery_fee AS "deliveryFee", o.handling_fee AS "handlingFee", o.discount, o.total, o.coupon,
         o.payment_method AS "paymentMethod", o.payment_status AS "paymentStatus", o.created_at AS "createdAt", o.confirmed_at AS "confirmedAt", o.packing_at AS "packingAt",
         o.packed_at AS "packedAt", o.picked_at AS "pickedAt", o.reached_at AS "reachedAt", o.reached_metres AS "reachedMetres", o.returning_at AS "returningAt", o.slot, o.delivered_at AS "deliveredAt", o.cancelled_at AS "cancelledAt", u.name AS customer, u.phone, r.name AS rider, k.name AS picker
       FROM orders o JOIN users u ON u.id = o.user_id LEFT JOIN riders r ON r.id = o.rider_id LEFT JOIN pickers k ON k.id = o.picker_id WHERE o.id = $1`, [id],
    );
    if (!o) throw new NotFoundException('Order not found');
    const items = await this.db.query('SELECT product_id AS "productId", name, unit, art, price, qty FROM order_items WHERE order_id = $1 ORDER BY name', [id]);
    const changes = await this.db.query(
      'SELECT c.product_id AS "productId", p.name, c.qty, c.status, c.refund, r.name AS replacement FROM order_changes c JOIN products p ON p.id = c.product_id LEFT JOIN products r ON r.id = c.replacement_id WHERE c.order_id = $1 ORDER BY c.asked_at', [id],
    );
    return { ...o, items, changes };
  }

  @Post('orders/:id/pack') @HttpCode(204)
  async pack(@Param('id', ParseIntPipe) id: number) {
    if (!(await this.orders.startPacking(id))) throw new ConflictException('This order has already moved on');
  }

  @Post('orders/:id/packed') @HttpCode(204)
  async packed(@Param('id', ParseIntPipe) id: number) {
    if (!(await this.orders.finishPacking(id))) throw new ConflictException('This order has already moved on, or the customer still has to answer about a replacement');
  }

  @Post('orders/:id/assign') @HttpCode(204)
  async assign(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { riderId } = parse(z.object({ riderId: z.number().int() }), body);
    if (!(await this.orders.assignRider(id, riderId))) throw new ConflictException('This order has moved on, or the rider is no longer free');
  }

  @Post('orders/:id/unassign') @HttpCode(204)
  async unassign(@Param('id', ParseIntPipe) id: number) {
    if (!(await this.orders.removeRider(id))) throw new ConflictException('This order has no rider, or the rider already has the bag');
  }

  /** The rider could not deliver and the bag is back in the store. */
  @Post('orders/:id/returned') @HttpCode(204)
  async returned(@Param('id', ParseIntPipe) id: number) {
    if (!(await this.orders.cancel(id, ['returning'], 'cancelled'))) throw new ConflictException('This order is not on its way back');
  }

  /** For when the rider cannot do it themself. The customer reads out the code. */
  @Post('orders/:id/deliver') @HttpCode(204)
  async deliver(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { code } = parse(z.object({ code: z.string().regex(/^\d{4}$/, 'Enter the 4-digit code') }), body);
    const [order] = await this.db.query('SELECT delivery_code FROM orders WHERE id = $1', [id]);
    if (!order) throw new NotFoundException('Order not found');
    if (order.delivery_code !== code) throw new ConflictException('That code does not match this order');
    if (!(await this.orders.deliver(id))) throw new ConflictException('This order is not on the way');
  }

  @Post('orders/:id/cancel') @HttpCode(204)
  async cancel(@Param('id', ParseIntPipe) id: number) {
    if (!(await this.orders.cancel(id, ['confirmed', 'packing', 'packed'], 'cancelled'))) throw new ConflictException('Only orders still in the store can be cancelled');
  }

  @Put('autopilot') @HttpCode(204)
  async autopilot(@Body() body: unknown) {
    if (!config.demo) throw new NotFoundException();
    await saveSetting(this.db.query, 'autopilot', parse(z.object({ on: z.boolean() }), body).on);
  }

  /** Places an order as one of the demo customers. */
  @Post('demo-order')
  async demoOrder() {
    if (!config.demo) throw new NotFoundException();
    const people = await this.db.query('SELECT a.id, a.user_id FROM addresses a JOIN users u ON u.id = a.user_id WHERE EXISTS (SELECT 1 FROM orders WHERE user_id = u.id AND request_key LIKE $1)', ['demo-%']);
    const stocked = await this.db.query('SELECT p.id AS "productId", p.category_id AS "categoryId", p.price FROM products p JOIN stock s ON s.product_id = p.id WHERE p.active AND s.qty > 5');
    if (!people.length || !stocked.length) throw new ConflictException('There is nothing in stock for a demo order');
    const person = people[randomInt(people.length)];
    const count = Math.min(stocked.length, randomInt(1, 5));
    const lines = Array.from({ length: count }, () => ({ ...stocked.splice(randomInt(stocked.length), 1)[0], qty: randomInt(1, 3) }));
    const total = bill(lines, await liveOffers(this.db.query), { firstOrder: false }).total;
    const order = await this.orders.create({ id: person.user_id }, {
      items: lines.map((l) => ({ productId: l.productId, qty: l.qty })), addressId: person.id, paymentMethod: 'cod', requestKey: `demo-${Date.now()}-${randomInt(1e6)}`, expectedTotal: total,
    });
    return { id: order.id };
  }

  @Get('riders')
  async riders() {
    const [store] = await this.db.query('SELECT lat, lng, radius_m AS radius FROM stores ORDER BY id LIMIT 1');
    const rows = await this.db.query(
      `SELECT r.id, r.name, r.phone, r.on_shift AS "onShift", r.cash, r.lat, r.lng, r.located_at, t.deliveries, t.ride,
         EXISTS (SELECT 1 FROM rider_sessions s WHERE s.rider_id = r.id AND s.expires_at > now()) AS app,
         o.id AS "orderId", o.status, o.address, o.distance_m, o.picked_at, o.promised_seconds, o.by_app, o.reached_at, COALESCE(${LATE}, false) AS late
       FROM riders r LEFT JOIN orders o ON o.rider_id = r.id AND ${RIDER_BUSY}
       CROSS JOIN LATERAL (SELECT count(*)::int AS deliveries, avg(EXTRACT(EPOCH FROM (delivered_at - picked_at)))::float AS ride
         FROM orders WHERE rider_id = r.id AND status = 'delivered' AND delivered_at >= $1) t ORDER BY r.name`, [dayStart()],
    );
    const riders = rows.map(({ status, address, distance_m, picked_at, promised_seconds, by_app, reached_at, lat, lng, located_at, ...r }) => {
      const out = status === 'on_the_way' || status === 'returning';
      const at = out ? ridePosition({ status, address, distance_m, picked_at, promised_seconds, by_app, reached_at }, store, { lat, lng, located_at }).at : null;
      return { ...r, status: status === 'returning' ? 'returning' : r.orderId && !out ? 'collecting' : r.orderId ? (r.late ? 'late' : 'delivering') : r.onShift ? 'free' : 'off', at,
        // Whether the phone is sending its position, also between orders.
        gps: located_at ? { seenSecondsAgo: Math.max(0, Math.round((Date.now() - new Date(located_at).getTime()) / 1000)), metresFromStore: metresBetween(store, { lat, lng }) } : null };
    });
    const rank = ['late', 'delivering', 'returning', 'collecting', 'free', 'off'];
    riders.sort((a, b) => rank.indexOf(a.status) - rank.indexOf(b.status));
    const [waiting] = await this.db.query(
      `SELECT o.id, o.address, EXTRACT(EPOCH FROM (now() - o.confirmed_at))::int AS seconds, (SELECT sum(qty)::int FROM order_items WHERE order_id = o.id) AS items
       FROM orders o WHERE o.status = 'packed' AND o.rider_id IS NULL ORDER BY o.confirmed_at LIMIT 1`,
    );
    return { store, riders, waiting: waiting ? { id: waiting.id, seconds: waiting.seconds, items: waiting.items, address: `${waiting.address.line}, ${waiting.address.area}` } : null };
  }

  @Post('riders')
  async addRider(@Body() body: unknown) {
    const r = parse(z.object({ name: z.string().trim().min(1, 'Enter a name').max(60), phone: z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number') }), body);
    const [row] = await this.db.query('INSERT INTO riders (name, phone) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id', [r.name, r.phone]);
    if (!row) throw new ConflictException('A rider with this number already exists');
    return row;
  }

  @Put('riders/:id/shift') @HttpCode(204)
  async shift(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { on } = parse(z.object({ on: z.boolean() }), body);
    if (!(await this.orders.setShift(id, on))) throw new ConflictException('This rider still has an order to deliver');
  }

  /** The amount is sent along, so cash that arrives in the meantime is not written off. */
  @Post('riders/:id/cash') @HttpCode(204)
  async cash(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { amount } = parse(z.object({ amount: z.number().int().positive() }), body);
    const done = await this.db.query('UPDATE riders SET cash = cash - $2 WHERE id = $1 AND cash >= $2 RETURNING id', [id, amount]);
    if (!done.length) throw new ConflictException('This cash has already been taken in');
  }
}
