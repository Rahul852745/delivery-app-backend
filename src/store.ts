import {
  BadRequestException, Body, CanActivate, ConflictException, Controller, createParamDecorator, ExecutionContext, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, Param, ParseIntPipe,
  Post, Put, Req, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AdminGuard } from './admin-auth.js';
import { ASK_LEFT, reportMissing } from './changes.js';
import { config } from './config.js';
import { Db, type Query } from './db.js';
import { Orders } from './orders.js';
import { phone, phoneAndCode, sendCode, useCode } from './otp.js';
import { batchesLeft, dateOf, plainDate, receiveDelivery } from './stock.js';
import { dayStart, parse, sha256 } from './util.js';

export type Picker = { id: number; name: string; phone: string };
const key = (number: string) => `picker:${number}`;
/** A1, A2, A10, B1. Products without a rack come last. */
const byRack = (a: { rack: string | null }, b: { rack: string | null }) => (a.rack ? 0 : 1) - (b.rack ? 0 : 1) || (a.rack ?? '').localeCompare(b.rack ?? '', 'en', { numeric: true });

@Injectable()
export class PickerGuard implements CanActivate {
  constructor(private readonly db: Db) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest();
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException('Please log in');
    const [picker] = await this.db.query<Picker>(
      `UPDATE picker_sessions s SET seen_at = now() FROM pickers p WHERE p.id = s.picker_id AND p.active AND s.token_hash = $1 AND s.expires_at > now() RETURNING p.id, p.name, p.phone`, [sha256(token)],
    );
    if (!picker) throw new UnauthorizedException('Please log in again');
    request.picker = picker;
    request.token = token;
    return true;
  }
}
export const CurrentPicker = createParamDecorator((_: unknown, context: ExecutionContext): Picker => context.switchToHttp().getRequest().picker);

@Controller('store')
export class StoreAuthController {
  constructor(private readonly db: Db) {}

  @Post('otp') @HttpCode(200)
  send(@Body() body: unknown) { return sendCode(this.db, key(parse(z.object({ phone }), body).phone)); }

  @Post('verify') @HttpCode(200)
  async verify(@Body() body: unknown) {
    const input = parse(phoneAndCode, body);
    const token = randomBytes(32).toString('hex');
    await useCode(this.db, key(input.phone), input.code, async (query) => {
      const [picker] = await query('SELECT id FROM pickers WHERE phone = $1 AND active', [input.phone]);
      if (!picker) throw new ForbiddenException('This number is not registered as a packer. Ask your store manager to add it.');
      await query('DELETE FROM picker_sessions WHERE expires_at < now()');
      await query(`INSERT INTO picker_sessions (token_hash, picker_id, expires_at) VALUES ($1, $2, now() + interval '30 days')`, [sha256(token), picker.id]);
    });
    return { token };
  }
}

@Controller('store')
@UseGuards(PickerGuard)
export class StoreController {
  constructor(private readonly db: Db, private readonly orders: Orders) {}

  /** Every order that is still in the store, or on its way back to it. */
  @Get('home')
  async home(@CurrentPicker() picker: Picker) {
    const [store] = await this.db.query('SELECT name FROM stores ORDER BY id LIMIT 1');
    const rows = await this.db.query(
      `SELECT o.id, o.status, o.slot, EXTRACT(EPOCH FROM (now() - o.confirmed_at))::int AS seconds, EXTRACT(EPOCH FROM (now() - o.confirmed_at)) > o.promised_seconds AS late, k.id AS "pickerId", k.name AS picker, r.name AS rider,
         (SELECT sum(qty)::int FROM order_items WHERE order_id = o.id) AS items, (SELECT sum(picked)::int FROM order_items WHERE order_id = o.id) AS picked,
         (SELECT array_agg(DISTINCT p.rack) FROM order_items i JOIN products p ON p.id = i.product_id WHERE i.order_id = o.id AND p.rack IS NOT NULL) AS racks
       FROM orders o LEFT JOIN pickers k ON k.id = o.picker_id LEFT JOIN riders r ON r.id = o.rider_id WHERE o.status IN ('confirmed', 'packing', 'packed', 'returning') ORDER BY o.confirmed_at`,
    );
    const [{ deliveries }] = await this.db.query('SELECT count(*)::int AS deliveries FROM purchase_orders WHERE received_at IS NULL');
    const [today] = await this.db.query(
      `SELECT count(*)::int AS orders, avg(EXTRACT(EPOCH FROM (packed_at - packing_at)))::int AS seconds FROM orders WHERE picker_id = $1 AND packed_at >= $2`, [picker.id, dayStart()],
    );
    // Shelves are named by letter, so A3 and A7 are one stop.
    const shelves = (racks: string[] | null) => [...new Set((racks ?? []).map((r) => r.replace(/\d+$/, '') || r))].sort();
    return { demo: config.demo, picker, store: store.name, today, deliveries, orders: rows.map(({ pickerId, ...o }) => ({ ...o, racks: shelves(o.racks), mine: pickerId === picker.id })) };
  }

  @Get('orders/:id')
  async order(@CurrentPicker() picker: Picker, @Param('id', ParseIntPipe) id: number) {
    const [o] = await this.db.query(
      `SELECT o.id, o.status, o.slot, o.picker_id, k.name AS picker, r.name AS rider, o.payment_status, u.name AS customer, u.phone,
         EXTRACT(EPOCH FROM (o.packed_at - o.packing_at))::int AS "packSeconds", EXTRACT(EPOCH FROM (now() - o.confirmed_at))::int AS seconds
       FROM orders o JOIN users u ON u.id = o.user_id LEFT JOIN pickers k ON k.id = o.picker_id LEFT JOIN riders r ON r.id = o.rider_id WHERE o.id = $1 AND o.status <> 'awaiting_payment'`, [id],
    );
    if (!o) throw new NotFoundException('Order not found');
    const dates = await batchesLeft(this.db.query, '9999-12-31');
    const items = (await this.db.query(
      `SELECT i.product_id AS "productId", i.name, i.unit, i.art, i.price, i.qty, i.picked, p.rack, p.barcode, p.category_id = 'dairy' AS cold FROM order_items i JOIN products p ON p.id = i.product_id WHERE i.order_id = $1 ORDER BY i.name`, [id],
    )).sort(byRack).map((i) => ({ ...i, bestBefore: dates.find((b) => b.productId === i.productId)?.expiresOn ?? null }));
    const changes = await this.db.query(
      `SELECT c.product_id AS "productId", p.name, c.qty, c.status, c.refund, r.name AS replacement, ${ASK_LEFT}
       FROM order_changes c JOIN products p ON p.id = c.product_id LEFT JOIN products r ON r.id = c.replacement_id WHERE c.order_id = $1 ORDER BY c.asked_at`, [id],
    );
    const { picker_id, payment_status, customer, phone: number, ...order } = o;
    const mine = picker_id === picker.id;
    return {
      ...order, mine, paid: payment_status === 'paid', items, changes, today: dateOf(),
      // The number is only there while this picker is packing the order.
      customer: mine && o.status === 'packing' ? { name: customer, phone: number } : null,
    };
  }

  @Post('orders/:id/start') @HttpCode(204)
  async start(@CurrentPicker() picker: Picker, @Param('id', ParseIntPipe) id: number) {
    if (!(await this.orders.startPacking(id, picker.id))) throw new ConflictException('Someone else has already started this order');
  }

  /** Takes over an order someone else has started. */
  @Post('orders/:id/take') @HttpCode(204)
  async take(@CurrentPicker() picker: Picker, @Param('id', ParseIntPipe) id: number) {
    const done = await this.db.query(`UPDATE orders SET picker_id = $2 WHERE id = $1 AND status = 'packing' RETURNING id`, [id, picker.id]);
    if (!done.length) throw new ConflictException('This order has already moved on');
  }

  /** Runs `work` with the order locked, if this picker is packing it. */
  private packing<T>(picker: Picker, id: number, work: (query: Query) => Promise<T>) {
    return this.db.tx(async (query) => {
      const [order] = await query(`SELECT id FROM orders WHERE id = $1 AND picker_id = $2 AND status = 'packing' FOR UPDATE`, [id, picker.id]);
      if (!order) throw new ConflictException('You are no longer packing this order');
      return work(query);
    });
  }

  @Post('orders/:id/items/:productId/pick') @HttpCode(204)
  async pick(@CurrentPicker() picker: Picker, @Param('id', ParseIntPipe) id: number, @Param('productId') productId: string, @Body() body: unknown) {
    const { barcode, qty } = parse(z.object({ barcode: z.string().trim().max(40).nullish(), qty: z.number().int().min(1).max(20) }), body);
    await this.packing(picker, id, async (query) => {
      const [item] = await query('SELECT p.barcode FROM order_items i JOIN products p ON p.id = i.product_id WHERE i.order_id = $1 AND i.product_id = $2', [id, productId]);
      if (!item) throw new NotFoundException('This item is not in the order');
      if (item.barcode && item.barcode !== barcode) throw new ConflictException('That is a different product. Check the pack.');
      const done = await query(
        `UPDATE order_items i SET picked = picked + $3 WHERE order_id = $1 AND product_id = $2 AND picked + $3 <= qty
           AND NOT EXISTS (SELECT 1 FROM order_changes c WHERE c.order_id = i.order_id AND c.product_id = i.product_id) RETURNING picked`, [id, productId, qty],
      );
      if (!done.length) throw new ConflictException('That is more than the customer ordered');
    });
  }

  /** What could replace a missing item: the same kind first, then the closest price. */
  @Get('orders/:id/items/:productId/replacements')
  replacements(@Param('id', ParseIntPipe) id: number, @Param('productId') productId: string) {
    return this.db.query(
      `SELECT r.id, r.name, r.unit, r.art, r.rack, LEAST(r.price, i.price) AS price FROM order_items i JOIN orders o ON o.id = i.order_id JOIN products p ON p.id = i.product_id
         JOIN products r ON r.category_id = p.category_id AND r.id <> p.id AND r.active AND r.price <= p.price * 1.5 JOIN stock s ON s.product_id = r.id AND s.store_id = o.store_id AND s.qty >= i.qty - i.picked
       WHERE i.order_id = $1 AND i.product_id = $2 AND NOT EXISTS (SELECT 1 FROM order_items x WHERE x.order_id = i.order_id AND x.product_id = r.id)
       ORDER BY r.type = p.type DESC, abs(r.price - p.price), r.sort LIMIT 4`, [id, productId],
    );
  }

  /** Offers a replacement, or takes the item off the bill. `kept` is false if nothing was left and the order was cancelled. */
  @Post('orders/:id/items/:productId/missing') @HttpCode(200)
  async missing(@CurrentPicker() picker: Picker, @Param('id', ParseIntPipe) id: number, @Param('productId') productId: string, @Body() body: unknown) {
    const { replacementId } = parse(z.object({ replacementId: z.string().max(60).nullable() }), body);
    return { kept: await this.packing(picker, id, (query) => reportMissing(query, id, productId, replacementId)) };
  }

  @Post('orders/:id/packed') @HttpCode(204)
  async packed(@CurrentPicker() picker: Picker, @Param('id', ParseIntPipe) id: number) {
    if (!(await this.orders.finishPacking(id, picker.id))) throw new ConflictException('Some items are not in the bag yet, or the order has moved on');
  }

  /** The rider could not deliver and gave the bag back at the store. */
  @Post('orders/:id/returned') @HttpCode(204)
  async returned(@Param('id', ParseIntPipe) id: number) {
    if (!(await this.orders.cancel(id, ['returning'], 'cancelled'))) throw new ConflictException('This order is not on its way back');
  }

  // Deliveries from suppliers

  @Get('deliveries')
  deliveries() {
    return this.db.query(
      `SELECT o.id, o.supplier, o.expected_at AS "expectedAt", count(*)::int AS products, sum(i.qty)::int AS units, count(i.checked_at)::int AS checked
       FROM purchase_orders o JOIN purchase_items i ON i.purchase_id = o.id WHERE o.received_at IS NULL GROUP BY o.id ORDER BY o.expected_at, o.id`,
    );
  }

  @Get('deliveries/:id')
  async delivery(@Param('id', ParseIntPipe) id: number) {
    const [d] = await this.db.query('SELECT id, supplier, expected_at AS "expectedAt", received_at IS NOT NULL AS received FROM purchase_orders WHERE id = $1', [id]);
    if (!d) throw new NotFoundException('Delivery not found');
    const items = await this.db.query(
      `SELECT p.id AS "productId", p.name, p.unit, p.art, p.rack, p.barcode, i.qty, i.arrived, to_char(i.expires_on, 'YYYY-MM-DD') AS "expiresOn" FROM purchase_items i JOIN products p ON p.id = i.product_id WHERE i.purchase_id = $1 ORDER BY p.name, p.unit`, [id],
    );
    return { ...d, items: items.sort(byRack), today: dateOf() };
  }

  /** Notes what arrived of one product. It joins the stock when the whole delivery is finished. */
  @Put('deliveries/:id/items/:productId') @HttpCode(204)
  async check(@Param('id', ParseIntPipe) id: number, @Param('productId') productId: string, @Body() body: unknown) {
    const input = parse(z.object({ arrived: z.number().int().min(0).max(100000), expiresOn: plainDate.nullable() }), body);
    if (input.expiresOn && input.expiresOn < dateOf()) throw new BadRequestException('These packs are past their date. Do not take them in.');
    const done = await this.db.query(
      `UPDATE purchase_items i SET arrived = $3, expires_on = $4, checked_at = now() FROM purchase_orders o WHERE o.id = i.purchase_id AND o.received_at IS NULL AND i.purchase_id = $1 AND i.product_id = $2 RETURNING i.arrived`,
      [id, productId, input.arrived, input.expiresOn],
    );
    if (!done.length) throw new ConflictException('This delivery is already finished, or does not have that product');
  }

  @Post('deliveries/:id/finish') @HttpCode(204)
  async finish(@Param('id', ParseIntPipe) id: number) {
    await this.db.tx(async (query) => {
      await query('SELECT id FROM purchase_orders WHERE id = $1 FOR UPDATE', [id]);
      const items = await query<{ productId: string; qty: number; expiresOn: string | null }>(
        `SELECT product_id AS "productId", arrived AS qty, to_char(expires_on, 'YYYY-MM-DD') AS "expiresOn" FROM purchase_items WHERE purchase_id = $1 AND checked_at IS NOT NULL`, [id],
      );
      if (!items.length) throw new ConflictException('Check at least one product first');
      await receiveDelivery(query, id, items);
    });
  }

  @Post('logout') @HttpCode(204)
  async logout(@CurrentPicker() picker: Picker, @Req() request: { token: string }) {
    const [open] = await this.db.query(`SELECT id FROM orders WHERE picker_id = $1 AND status = 'packing' LIMIT 1`, [picker.id]);
    if (open) throw new ConflictException(`Finish order #${open.id} before you log out, or ask someone to take it over`);
    await this.db.query('DELETE FROM picker_sessions WHERE token_hash = $1', [sha256(request.token)]);
  }
}

@Controller('admin/pickers')
@UseGuards(AdminGuard)
export class AdminPickersController {
  constructor(private readonly db: Db) {}

  @Get()
  list() {
    return this.db.query(
      `SELECT k.id, k.name, k.phone, k.active, EXISTS (SELECT 1 FROM picker_sessions s WHERE s.picker_id = k.id AND s.seen_at > now() - interval '30 seconds') AS online,
         (SELECT min(id) FROM orders WHERE picker_id = k.id AND status = 'packing') AS "orderId", count(o.id)::int AS orders, avg(EXTRACT(EPOCH FROM (o.packed_at - o.packing_at)))::int AS seconds
       FROM pickers k LEFT JOIN orders o ON o.picker_id = k.id AND o.packed_at >= $1 GROUP BY k.id ORDER BY k.active DESC, k.name`, [dayStart()],
    );
  }

  @Post()
  async add(@Body() body: unknown) {
    const input = parse(z.object({ name: z.string().trim().min(1, 'Enter a name').max(60), phone }), body);
    const [row] = await this.db.query('INSERT INTO pickers (name, phone) VALUES ($1, $2) ON CONFLICT (phone) DO NOTHING RETURNING id', [input.name, input.phone]);
    if (!row) throw new ConflictException('A packer with this number already exists');
    return row;
  }

  /** Turning someone off logs them out at once. Others can take over what they were packing. */
  @Put(':id/active') @HttpCode(204)
  async active(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { on } = parse(z.object({ on: z.boolean() }), body);
    await this.db.tx(async (query) => {
      if (!(await query('UPDATE pickers SET active = $2 WHERE id = $1 RETURNING id', [id, on])).length) throw new NotFoundException('Packer not found');
      if (!on) await query('DELETE FROM picker_sessions WHERE picker_id = $1', [id]);
    });
  }
}
