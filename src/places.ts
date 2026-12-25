import { Body, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, ParseIntPipe, Post, UnprocessableEntityException, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AuthGuard, CurrentUser, type User } from './auth.js';
import { Db } from './db.js';
import { saveSetting, setting } from './offers.js';
import { areas } from './seed.js';
import { deliverySeconds, metresBetween, parse } from './util.js';

export type Address = { id: number; label: string; line: string; area: string; landmark: string; lat: number; lng: number };
export const point = { lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) };

@Injectable()
export class Places {
  constructor(private readonly db: Db) {}

  /** The nearest store that delivers to this point, or null. */
  async storeFor(at: { lat: number; lng: number }) {
    const stores = await this.db.query<{ id: number; name: string; lat: number; lng: number; radius_m: number }>('SELECT * FROM stores');
    const near = stores.map((s) => ({ ...s, metres: metresBetween(s, at) })).filter((s) => s.metres <= s.radius_m);
    near.sort((a, b) => a.metres - b.metres);
    const store = near[0];
    return store ? { id: store.id, name: store.name, metres: store.metres, seconds: deliverySeconds(store.metres) } : null;
  }

  async address(userId: number, id: number) {
    const [address] = await this.db.query<Address>(
      'SELECT id, label, line, area, landmark, lat, lng FROM addresses WHERE id = $1 AND user_id = $2', [id, userId],
    );
    if (!address) throw new NotFoundException('Address not found');
    return address;
  }

  /** How far the demo store has been moved from where it started. */
  private async shift() {
    return (await setting<{ lat: number; lng: number }>(this.db.query, 'demo_shift')) ?? { lat: 0, lng: 0 };
  }

  async areas() {
    const by = await this.shift();
    return areas.map((a) => ({ ...a, lat: a.lat + by.lat, lng: a.lng + by.lng }));
  }

  /** Moves the demo store here, with everything around it: areas, saved addresses and the orders that are still open. */
  async moveDemoStore(to: { lat: number; lng: number }) {
    const before = await this.shift();
    await this.db.tx(async (query) => {
      const [store] = await query<{ lat: number; lng: number }>('SELECT lat, lng FROM stores ORDER BY id LIMIT 1 FOR UPDATE');
      const by = [to.lat - store.lat, to.lng - store.lng];
      for (const table of ['stores', 'addresses', 'area_alerts']) await query(`UPDATE ${table} SET lat = lat + $1::float8, lng = lng + $2::float8`, by);
      await query(
        `UPDATE orders SET address = address || jsonb_build_object('lat', (address->>'lat')::float8 + $1::float8, 'lng', (address->>'lng')::float8 + $2::float8) WHERE status NOT IN ('delivered', 'cancelled')`, by,
      );
      await saveSetting(query, 'demo_shift', { lat: before.lat + by[0], lng: before.lng + by[1] });
    });
  }
}

@Controller()
export class PlacesController {
  constructor(private readonly db: Db, private readonly places: Places) {}

  @Get('areas')
  areas() {
    return this.places.areas();
  }

  @Post('serviceable')
  @HttpCode(200)
  async serviceable(@Body() body: unknown) {
    const store = await this.places.storeFor(parse(z.object(point), body));
    return { minutes: store ? Math.ceil(store.seconds / 60) : null };
  }

  @Get('addresses')
  @UseGuards(AuthGuard)
  async list(@CurrentUser() user: User) {
    return this.db.query('SELECT id, label, line, area, landmark, lat, lng FROM addresses WHERE user_id = $1 ORDER BY id DESC', [user.id]);
  }

  @Post('addresses')
  @UseGuards(AuthGuard)
  async add(@CurrentUser() user: User, @Body() body: unknown) {
    const a = parse(z.object({
      label: z.enum(['Home', 'Work', 'Other']), line: z.string().trim().min(1, 'Enter your house or flat number').max(120),
      area: z.string().trim().min(1).max(120), landmark: z.string().trim().max(120).default(''), ...point,
    }), body);
    if (!(await this.places.storeFor(a))) throw new UnprocessableEntityException('We do not deliver here yet');
    const [row] = await this.db.query(
      `INSERT INTO addresses (user_id, label, line, area, landmark, lat, lng) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, label, line, area, landmark, lat, lng`,
      [user.id, a.label, a.line, a.area, a.landmark, a.lat, a.lng],
    );
    return row;
  }

  @Delete('addresses/:id')
  @HttpCode(204)
  @UseGuards(AuthGuard)
  async remove(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number) {
    await this.db.query('DELETE FROM addresses WHERE id = $1 AND user_id = $2', [id, user.id]);
  }

  @Post('area-alerts')
  @HttpCode(204)
  @UseGuards(AuthGuard)
  async alert(@CurrentUser() user: User, @Body() body: unknown) {
    const a = parse(z.object({ area: z.string().trim().min(1).max(120), ...point }), body);
    await this.db.query('INSERT INTO area_alerts (user_id, area, lat, lng) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [user.id, a.area, a.lat, a.lng]);
  }
}
