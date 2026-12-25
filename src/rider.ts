import {
  Body, CanActivate, ConflictException, Controller, createParamDecorator, ExecutionContext, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, Param, ParseIntPipe,
  Post, Put, Req, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { config } from './config.js';
import { Db } from './db.js';
import { OFFER_SECONDS, Orders, RIDER_BUSY, type RiderPlace, ridePosition } from './orders.js';
import { phone, phoneAndCode, sendCode, useCode } from './otp.js';
import { point, Places } from './places.js';
import { dayStart, parse, sha256 } from './util.js';

export type Rider = { id: number; name: string; phone: string; onShift: boolean; cash: number };
const MAX_ACCURACY_METRES = 200;
const key = (number: string) => `rider:${number}`;

@Injectable()
export class RiderGuard implements CanActivate {
  constructor(private readonly db: Db) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest();
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException('Please log in');
    const [rider] = await this.db.query<Rider>(
      'SELECT r.id, r.name, r.phone, r.on_shift AS "onShift", r.cash FROM rider_sessions s JOIN riders r ON r.id = s.rider_id WHERE s.token_hash = $1 AND s.expires_at > now()', [sha256(token)],
    );
    if (!rider) throw new UnauthorizedException('Please log in again');
    request.rider = rider;
    request.token = token;
    return true;
  }
}
export const CurrentRider = createParamDecorator((_: unknown, context: ExecutionContext): Rider => context.switchToHttp().getRequest().rider);

@Controller('rider')
export class RiderAuthController {
  constructor(private readonly db: Db) {}

  @Post('otp') @HttpCode(200)
  send(@Body() body: unknown) { return sendCode(this.db, key(parse(z.object({ phone }), body).phone)); }

  @Post('verify') @HttpCode(200)
  async verify(@Body() body: unknown) {
    const input = parse(phoneAndCode, body);
    const token = randomBytes(32).toString('hex');
    await useCode(this.db, key(input.phone), input.code, async (query) => {
      const [rider] = await query('SELECT id FROM riders WHERE phone = $1', [input.phone]);
      if (!rider) throw new ForbiddenException('This number is not registered as a rider. Ask your store manager to add it.');
      await query('DELETE FROM rider_sessions WHERE expires_at < now()');
      await query(`INSERT INTO rider_sessions VALUES ($1, $2, now() + interval '30 days')`, [sha256(token), rider.id]);
    });
    return { token };
  }
}

@Controller('rider')
@UseGuards(RiderGuard)
export class RiderController {
  constructor(private readonly db: Db, private readonly orders: Orders, private readonly places: Places) {}

  /** Everything the app shows while working. It asks for this every few seconds. */
  @Get('home')
  async home(@CurrentRider() rider: Rider) {
    const [{ name: store, ...storeAt }] = await this.db.query<{ name: string; lat: number; lng: number }>('SELECT name, lat, lng FROM stores ORDER BY id LIMIT 1');
    const [today] = await this.db.query(
      `SELECT count(*)::int AS deliveries, COALESCE(sum(rider_pay), 0)::int AS earned FROM orders WHERE rider_id = $1 AND status = 'delivered' AND delivered_at >= $2`, [rider.id, dayStart()],
    );
    const recent = await this.db.query(
      `SELECT id, address->>'line' AS line, address->>'area' AS area, rider_pay AS pay, delivered_at AS "deliveredAt" FROM orders WHERE rider_id = $1 AND status = 'delivered' ORDER BY delivered_at DESC LIMIT 3`, [rider.id],
    );
    const [row] = await this.db.query(`SELECT o.*, u.name AS customer, u.phone FROM orders o JOIN users u ON u.id = o.user_id WHERE o.rider_id = $1 AND ${RIDER_BUSY}`, [rider.id]);
    const items = row ? await this.db.query('SELECT product_id AS "productId", name, unit, art, qty FROM order_items WHERE order_id = $1 ORDER BY name', [row.id]) : [];
    const [offer] = row || !rider.onShift ? [] : await this.db.query(
      `SELECT o.id, o.status, o.address, o.distance_m AS metres, o.rider_pay AS pay, (SELECT sum(qty)::int FROM order_items WHERE order_id = o.id) AS items,
         CEIL(${OFFER_SECONDS} - EXTRACT(EPOCH FROM (now() - f.offered_at)))::int AS "secondsLeft"
       FROM rider_offers f JOIN orders o ON o.id = f.order_id
       WHERE f.rider_id = $1 AND NOT f.declined AND f.offered_at > now() - make_interval(secs => ${OFFER_SECONDS}) AND o.rider_id IS NULL AND o.status IN ('confirmed', 'packing', 'packed') LIMIT 1`, [rider.id],
    );
    const place = rider.onShift && !row ? (await this.orders.line(this.db.query)).findIndex((id) => id === rider.id) + 1 : 0;
    const [seen] = await this.db.query<RiderPlace>('SELECT lat, lng, located_at FROM riders WHERE id = $1', [rider.id]);
    return {
      demo: config.demo, rider, store, storeAt, today, recent, place: place || null,
      offer: offer ? { id: offer.id, packed: offer.status === 'packed', address: offer.address, metres: offer.metres, pay: offer.pay, items: offer.items, secondsLeft: offer.secondsLeft } : null,
      order: row ? {
        id: row.id, status: row.status, slot: row.slot, address: row.address, items, total: row.total, pay: row.rider_pay, cod: row.payment_method === 'cod', paidBy: row.paid_by, reached: !!row.reached_at,
        metresAway: ridePosition(row, storeAt, seen).metres,
        // The number is only there while the rider needs it.
        customer: row.status === 'on_the_way' ? { name: row.customer, phone: row.phone } : null,
      } : null,
    };
  }

  @Get('earnings')
  async earnings(@CurrentRider() rider: Rider) {
    // Weeks start on Monday, in Indian time.
    const sinceMonday = (new Date(dayStart().getTime() + 330 * 60000).getUTCDay() + 6) % 7;
    const rows = await this.db.query<{ delivered_at: Date; pay: number }>(
      `SELECT delivered_at, rider_pay AS pay FROM orders WHERE rider_id = $1 AND status = 'delivered' AND delivered_at >= $2`, [rider.id, dayStart(sinceMonday)],
    );
    const days = Array.from({ length: sinceMonday + 1 }, (_, i) => {
      const from = dayStart(sinceMonday - i).getTime();
      const mine = rows.filter((r) => { const t = new Date(r.delivered_at).getTime(); return t >= from && t < from + 86400000; });
      return { date: new Date(from).toISOString(), deliveries: mine.length, amount: mine.reduce((n, r) => n + r.pay, 0) };
    });
    return { days, week: days.reduce((n, d) => n + d.amount, 0), cash: rider.cash };
  }

  @Put('shift') @HttpCode(204)
  async shift(@CurrentRider() rider: Rider, @Body() body: unknown) {
    const { on } = parse(z.object({ on: z.boolean() }), body);
    if (!(await this.orders.setShift(rider.id, on))) throw new ConflictException('Finish your order before you end your shift');
  }

  /** The app sends this every few seconds during a shift. Off shift nothing is kept. */
  @Put('location') @HttpCode(204)
  async locate(@CurrentRider() rider: Rider, @Body() body: unknown) {
    const { lat, lng, accuracy } = parse(z.object({ ...point, accuracy: z.number().min(0).nullish() }), body);
    // A rough position, for example from a phone mast, would make the rider jump around the map.
    if (accuracy && accuracy > MAX_ACCURACY_METRES) return;
    await this.db.query('UPDATE riders SET lat = $2, lng = $3, located_at = now() WHERE id = $1 AND on_shift', [rider.id, lat, lng]);
  }

  /** For the demo: the store and its areas move to where the rider is, so a real phone can try out the ride anywhere. */
  @Post('demo-store') @HttpCode(204)
  async demoStore(@Body() body: unknown) {
    if (!config.demo) throw new NotFoundException();
    await this.places.moveDemoStore(parse(z.object(point), body));
  }

  @Post('logout') @HttpCode(204)
  async logout(@CurrentRider() rider: Rider, @Req() request: { token: string }) {
    if (!(await this.orders.setShift(rider.id, false))) throw new ConflictException('Finish your order before you log out');
    await this.db.query('DELETE FROM rider_sessions WHERE token_hash = $1', [sha256(request.token)]);
  }

  @Post('offers/:id/accept') @HttpCode(204)
  async accept(@CurrentRider() rider: Rider, @Param('id', ParseIntPipe) id: number) {
    if (!(await this.orders.acceptOffer(id, rider.id))) throw new ConflictException('This order is no longer available');
  }

  @Post('offers/:id/decline') @HttpCode(204)
  async decline(@CurrentRider() rider: Rider, @Param('id', ParseIntPipe) id: number) {
    await this.db.query('UPDATE rider_offers SET declined = true WHERE order_id = $1 AND rider_id = $2', [id, rider.id]);
  }

  @Post('orders/:id/pickup') @HttpCode(204)
  async pickup(@CurrentRider() rider: Rider, @Param('id', ParseIntPipe) id: number) {
    const done = await this.db.query(`UPDATE orders SET status = 'on_the_way', picked_at = now() WHERE id = $1 AND rider_id = $2 AND status = 'packed' RETURNING id`, [id, rider.id]);
    if (!done.length) throw new ConflictException('This bag is not ready, or the order is no longer yours');
  }

  @Post('orders/:id/reached') @HttpCode(204)
  async reached(@CurrentRider() rider: Rider, @Param('id', ParseIntPipe) id: number) {
    const [order] = await this.db.query('SELECT * FROM orders WHERE id = $1 AND rider_id = $2', [id, rider.id]);
    const [seen] = await this.db.query<RiderPlace>('SELECT lat, lng, located_at FROM riders WHERE id = $1', [rider.id]);
    // How far off the rider was, for the manager. The app asks a rider who is far away, but does not stop them: GPS can be wrong.
    const place = order && ridePosition(order, order.address, seen);
    const metres = place?.gps && place.seenSecondsAgo === null ? place.metres : null;
    const done = await this.db.query(
      `UPDATE orders SET reached_metres = CASE WHEN reached_at IS NULL THEN $3::int ELSE reached_metres END, reached_at = COALESCE(reached_at, now())
       WHERE id = $1 AND rider_id = $2 AND status = 'on_the_way' RETURNING id`, [id, rider.id, metres],
    );
    if (!done.length) throw new ConflictException('This order is not with you');
  }

  @Post('orders/:id/collect') @HttpCode(204)
  async collect(@CurrentRider() rider: Rider, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { method } = parse(z.object({ method: z.enum(['cash', 'upi']) }), body);
    // A payment provider must confirm UPI payments. Until there is one, only the demo accepts them.
    if (method === 'upi' && !config.demo) throw new NotFoundException('UPI is not set up yet. Collect cash.');
    const done = await this.db.query(
      `UPDATE orders SET paid_by = $3 WHERE id = $1 AND rider_id = $2 AND status = 'on_the_way' AND reached_at IS NOT NULL AND payment_method = 'cod' AND paid_by IS NULL RETURNING id`, [id, rider.id, method],
    );
    if (!done.length) throw new ConflictException('There is nothing to collect for this order');
  }

  @Post('orders/:id/deliver') @HttpCode(204)
  async deliver(@CurrentRider() rider: Rider, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { code } = parse(z.object({ code: z.string().regex(/^\d{4}$/, 'Enter the 4-digit code') }), body);
    // Count the try first, so nobody can guess their way through the codes.
    const [order] = await this.db.query<{ delivery_code: string; code_tries: number }>(
      `UPDATE orders SET code_tries = code_tries + 1 WHERE id = $1 AND rider_id = $2 AND status = 'on_the_way' AND reached_at IS NOT NULL
         AND (payment_method <> 'cod' OR paid_by IS NOT NULL) RETURNING delivery_code, code_tries`, [id, rider.id],
    );
    if (!order) throw new ConflictException('This order cannot be completed yet');
    if (order.code_tries > 5) throw new ConflictException('Too many wrong codes. Call the store manager to complete this order.');
    if (order.delivery_code !== code) throw new ConflictException(order.code_tries === 5 ? 'That code is not right. Call the store manager to complete this order.' : `That code is not right. ${5 - order.code_tries} ${order.code_tries === 4 ? 'try' : 'tries'} left.`);
    if (!(await this.orders.deliver(id))) throw new ConflictException('This order is already finished');
  }

  /** The customer cannot be found: the bag goes back, and the store closes the order when it arrives. */
  @Post('orders/:id/return') @HttpCode(204)
  async giveBack(@CurrentRider() rider: Rider, @Param('id', ParseIntPipe) id: number) {
    const done = await this.db.query(
      `UPDATE orders SET status = 'returning', returning_at = now() WHERE id = $1 AND rider_id = $2 AND status = 'on_the_way' AND reached_at IS NOT NULL AND paid_by IS NULL RETURNING id`, [id, rider.id],
    );
    if (!done.length) throw new ConflictException('This order cannot be taken back');
  }
}
