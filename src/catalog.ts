import { Controller, Get, HttpCode, NotFoundException, Param, Post, Query as QueryParam, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AuthGuard, CurrentUser, type User } from './auth.js';
import { Db } from './db.js';
import { type Banner, liveOffers, setting } from './offers.js';
import { parse } from './util.js';

// One demo store for now, so stock is added up over stores.
const PRODUCT = `SELECT p.id, p.category_id AS "categoryId", p.type, p.name, p.unit, p.price, p.art, p.details,
  COALESCE((SELECT sum(qty) FROM stock WHERE product_id = p.id), 0)::int AS stock FROM products p`;

@Controller()
export class CatalogController {
  constructor(private readonly db: Db) {}

  @Get('home')
  @UseGuards(AuthGuard)
  async home(@CurrentUser() user: User) {
    const categories = await this.db.query('SELECT id, name, art FROM categories ORDER BY sort');
    const again = await this.db.query(
      `${PRODUCT} JOIN order_items i ON i.product_id = p.id JOIN orders o ON o.id = i.order_id
       WHERE p.active AND o.user_id = $1 AND o.status <> 'cancelled' GROUP BY p.id ORDER BY max(o.id) DESC LIMIT 10`, [user.id],
    );
    const popular = await this.db.query(`${PRODUCT} WHERE p.active AND p.id = ANY($1::text[]) ORDER BY p.sort`, [
      ['toned-milk', 'farm-eggs', 'wheat-bread', 'bananas', 'potato-chips', 'cola'],
    ]);
    const banner = await setting<Banner>(this.db.query, 'banner');
    const offer = banner?.offerId ? (await liveOffers(this.db.query)).find((o) => o.id === banner.offerId) : undefined;
    // A banner for an offer that has stopped would promise something the cart refuses.
    const showing = banner && new Date(banner.from) <= new Date() && new Date(banner.until) > new Date() && (!banner.offerId || offer);
    return {
      categories,
      banner: showing ? { title: banner.headline, text: banner.line, categoryId: offer?.categoryId ?? null } : null,
      shelf: again.length ? { title: 'Buy again', products: again } : { title: 'Popular near you', products: popular },
    };
  }

  @Get('categories')
  categories() {
    return this.db.query('SELECT id, name, art FROM categories ORDER BY sort');
  }

  @Get('products')
  async products(@QueryParam() params: unknown) {
    const { category, q, ids } = parse(z.object({
      category: z.string().max(40).optional(), q: z.string().trim().max(60).optional(), ids: z.string().max(2000).optional(),
    }), params);
    const like = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null;
    return this.db.query(
      `${PRODUCT} JOIN categories c ON c.id = p.category_id
       WHERE p.active AND ($1::text IS NULL OR p.category_id = $1) AND ($2::text IS NULL OR p.name ILIKE $2 OR p.type ILIKE $2 OR c.name ILIKE $2)
         AND ($3::text[] IS NULL OR p.id = ANY($3::text[])) ORDER BY p.sort`,
      [category ?? null, like, ids ? ids.split(',') : null],
    );
  }

  @Get('products/:id')
  async product(@Param('id') id: string) {
    const [product] = await this.db.query(`${PRODUCT} WHERE p.active AND p.id = $1`, [id]);
    if (!product) throw new NotFoundException('Product not found');
    const similar = await this.db.query(`${PRODUCT} WHERE p.active AND p.category_id = $1 AND p.id <> $2 ORDER BY (p.type = $3) DESC, p.sort LIMIT 6`, [
      product.categoryId, id, product.type,
    ]);
    return { ...product, similar };
  }

  @Post('products/:id/alert')
  @HttpCode(204)
  @UseGuards(AuthGuard)
  async alert(@CurrentUser() user: User, @Param('id') id: string) {
    const [product] = await this.db.query('SELECT id FROM products WHERE id = $1', [id]);
    if (!product) throw new NotFoundException('Product not found');
    await this.db.query('INSERT INTO restock_alerts VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, id]);
  }

  @Get('offers')
  async offers() {
    return (await liveOffers(this.db.query)).filter((o) => o.code).map((o) => ({ code: o.code, text: o.title }));
  }
}
