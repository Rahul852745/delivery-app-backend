import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, NotFoundException, Param, ParseIntPipe, Post, Put, Query as QueryParam, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { type Admin, AdminGuard, CurrentAdmin } from './admin-auth.js';
import { config } from './config.js';
import { Db, type Query } from './db.js';
import { type Banner, saveSetting, setting } from './offers.js';
import { batchesLeft, dateOf, plainDate, receiveDelivery } from './stock.js';
import { dayStart, parse } from './util.js';

const PAGE = 10;
const page = z.coerce.number().int().min(1).max(100000).default(1);
const search = z.string().trim().max(60).default('');
const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
const money = z.number().int().min(100, 'Enter a price of at least ₹1').max(10000000);
const count = z.number().int().min(0).max(100000);
const date = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'Enter a date');
const arts = ['milk', 'cream', 'bread', 'white', 'eggs', 'banana', 'veg', 'onion', 'chips', 'cola', 'rice', 'soap', 'baby', 'curd', 'paneer', 'butter', 'cheese', 'buns', 'basket'] as const;

const product = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(80), unit: z.string().trim().min(1, 'Enter a pack size').max(40), categoryId: z.string(),
  type: z.string().trim().min(1, 'Enter a type').max(40), price: money, art: z.enum(arts), barcode: z.string().trim().max(40).nullish(), lowAt: count, rack: z.string().trim().toUpperCase().max(8).nullish(),
});
const imported = z.array(z.object({
  name: product.shape.name, unit: product.shape.unit, category: z.string().trim(), type: z.string().trim().max(40).default(''), price: money, stock: count, barcode: z.string().trim().max(40).default(''), rack: product.shape.rack,
})).min(1, 'The file has no products').max(300, 'Import up to 300 products at a time');
const offer = z.object({
  title: z.string().trim().min(1, 'Enter a name').max(80), code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{3,20}$/, 'Use 3 to 20 letters and numbers').nullable(),
  kind: z.enum(['percent', 'flat', 'flat_each', 'free_delivery']), value: z.number().int().min(0).max(1000000), maxDiscount: z.number().int().positive().nullable(), minOrder: z.number().int().min(0),
  categoryId: z.string().nullable(), productId: z.string().nullable(), firstOrder: z.boolean(), startsAt: date, endsAt: date.nullable(),
}).superRefine((o, ctx) => {
  const problem = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (o.kind === 'percent' && (o.value < 1 || o.value > 100)) problem('value', 'Enter a percentage from 1 to 100');
  if ((o.kind === 'flat' || o.kind === 'flat_each') && o.value < 100) problem('value', 'Enter at least ₹1');
  if (o.kind === 'flat_each' && !o.productId) problem('productId', 'Choose a product');
  if (o.endsAt && Date.parse(o.endsAt) <= Date.parse(o.startsAt)) problem('endsAt', 'The end must be after the start');
});
const SOLD = (days: string) => `COALESCE((SELECT sum(i.qty) FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.product_id = p.id AND o.status <> 'cancelled' AND o.confirmed_at >= ${days}), 0)`;

@Controller('admin')
@UseGuards(AdminGuard)
export class AdminShopController {
  constructor(private readonly db: Db) {}

  // Products

  @Get('products')
  async products(@QueryParam() params: unknown) {
    const f = parse(z.object({ show: z.enum(['all', 'low', 'out', 'hidden']).default('all'), category: z.string().max(40).default(''), q: search, page }), params);
    const rows = `(SELECT p.*, COALESCE((SELECT sum(qty) FROM stock WHERE product_id = p.id), 0)::int AS stock FROM products p) p`;
    const is = { all: 'true', low: 'p.active AND p.stock > 0 AND p.stock <= p.low_at', out: 'p.active AND p.stock = 0', hidden: 'NOT p.active' };
    const [counts] = await this.db.query(
      `SELECT count(*)::int AS all, (count(*) FILTER (WHERE ${is.low}))::int AS low, (count(*) FILTER (WHERE ${is.out}))::int AS out, (count(*) FILTER (WHERE ${is.hidden}))::int AS hidden FROM ${rows}`,
    );
    const where = `WHERE ${is[f.show]} AND ($1 = '' OR p.category_id = $1) AND ($2 = '%%' OR p.name ILIKE $2 OR p.barcode ILIKE $2)`;
    const [{ total }] = await this.db.query(`SELECT count(*)::int AS total FROM ${rows} ${where}`, [f.category, like(f.q)]);
    const list = await this.db.query(
      `SELECT p.id, p.name, p.unit, p.art, p.type, p.price, p.stock, p.active, p.barcode, p.rack, p.low_at AS "lowAt", p.category_id AS "categoryId", c.name AS category, ${SOLD('$3')}::int AS "soldToday"
       FROM ${rows} JOIN categories c ON c.id = p.category_id ${where} ORDER BY p.sort, p.name LIMIT ${PAGE} OFFSET $4`, [f.category, like(f.q), dayStart(), (f.page - 1) * PAGE],
    );
    const categories = await this.db.query('SELECT id, name FROM categories ORDER BY sort');
    return { counts, total, pageSize: PAGE, products: list, categories };
  }

  /** Every product by name, for pickers. */
  @Get('product-names')
  names() {
    return this.db.query('SELECT p.id, p.name, p.unit, p.art, COALESCE((SELECT sum(qty) FROM stock WHERE product_id = p.id), 0)::int AS stock FROM products p ORDER BY p.name, p.unit');
  }

  private async addProduct(query: Query, p: z.infer<typeof product>, stock: number) {
    const [category] = await query('SELECT id FROM categories WHERE id = $1', [p.categoryId]);
    if (!category) throw new BadRequestException('Choose a category');
    const base = p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'product';
    const taken = (await query<{ id: string }>('SELECT id FROM products WHERE id = $1 OR id LIKE $2', [base, `${base}-%`])).map((r) => r.id);
    let id = base;
    for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
    await query(
      `INSERT INTO products (id, category_id, type, name, unit, price, art, barcode, low_at, rack, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, (SELECT COALESCE(max(sort), 0) + 1 FROM products))`,
      [id, p.categoryId, p.type, p.name, p.unit, p.price, p.art, p.barcode || null, p.lowAt, p.rack || null],
    );
    await query('INSERT INTO stock SELECT id, $1, $2 FROM stores', [id, stock]);
    return id;
  }

  private async checkBarcode(query: Query, barcode: string | null | undefined, id = '') {
    if (barcode && (await query('SELECT 1 FROM products WHERE barcode = $1 AND id <> $2', [barcode, id])).length) throw new ConflictException(`Barcode ${barcode} is already used`);
  }

  @Post('products')
  async create(@Body() body: unknown) {
    const input = parse(product.extend({ stock: count }), body);
    return this.db.tx(async (query) => {
      await this.checkBarcode(query, input.barcode);
      return { id: await this.addProduct(query, input, input.stock) };
    });
  }

  @Post('products/import')
  async importProducts(@Body() body: unknown) {
    const rows = parse(z.object({ products: imported }), body).products;
    const categories = await this.db.query('SELECT id, name, art FROM categories');
    // All or nothing: a half-imported file is hard to clean up.
    await this.db.tx(async (query) => {
      for (const [i, row] of rows.entries()) {
        const category = categories.find((c) => [c.name, c.id].some((n) => n.toLowerCase() === row.category.toLowerCase()));
        if (!category) throw new BadRequestException(`Product ${i + 1} (${row.name}): there is no category called “${row.category}”`);
        await this.checkBarcode(query, row.barcode);
        await this.addProduct(query, { ...row, categoryId: category.id, type: row.type || category.name, art: category.art, lowAt: 15 }, row.stock);
      }
    });
    return { added: rows.length };
  }

  @Put('products/:id') @HttpCode(204)
  async update(@Param('id') id: string, @Body() body: unknown) {
    const p = parse(product, body);
    await this.db.tx(async (query) => {
      await this.checkBarcode(query, p.barcode, id);
      if (!(await query('SELECT 1 FROM categories WHERE id = $1', [p.categoryId])).length) throw new BadRequestException('Choose a category');
      const done = await query('UPDATE products SET name = $2, unit = $3, category_id = $4, type = $5, price = $6, art = $7, barcode = $8, low_at = $9, rack = $10 WHERE id = $1 RETURNING id',
        [id, p.name, p.unit, p.categoryId, p.type, p.price, p.art, p.barcode || null, p.lowAt, p.rack || null]);
      if (!done.length) throw new NotFoundException('Product not found');
    });
  }

  @Put('products/:id/active') @HttpCode(204)
  async active(@Param('id') id: string, @Body() body: unknown) {
    const { on } = parse(z.object({ on: z.boolean() }), body);
    if (!(await this.db.query('UPDATE products SET active = $2 WHERE id = $1 RETURNING id', [id, on])).length) throw new NotFoundException('Product not found');
  }

  // Stock

  @Get('stock')
  async stock() {
    const rows = await this.db.query(
      `SELECT p.id, p.name, p.unit, p.art, p.low_at AS "lowAt", COALESCE((SELECT sum(qty) FROM stock WHERE product_id = p.id), 0)::int AS stock, (${SOLD('$1')} / 7.0)::float AS "perDay",
         COALESCE((SELECT sum(i.qty) FROM purchase_items i JOIN purchase_orders o ON o.id = i.purchase_id WHERE i.product_id = p.id AND o.received_at IS NULL), 0)::int AS "onOrder"
       FROM products p WHERE p.active`, [new Date(Date.now() - 7 * 86400000)],
    );
    const restock = rows.map((p) => {
      const days = p.perDay > 0 ? p.stock / p.perDay : null;
      const wanted = Math.max(p.lowAt + 5, Math.ceil(p.perDay * 3));
      return { ...p, days, suggested: Math.max(0, Math.ceil((wanted - p.stock - p.onOrder) / 5) * 5) };
    }).filter((p) => p.stock <= p.lowAt || (p.days !== null && p.days < 1)).sort((a, b) => (a.stock ? 1 : 0) - (b.stock ? 1 : 0) || (a.days ?? 1e9) - (b.days ?? 1e9) || b.perDay - a.perDay);
    const expected = await this.db.query(
      `SELECT o.id, o.supplier, o.expected_at AS "expectedAt", json_agg(json_build_object('productId', p.id, 'name', p.name, 'unit', p.unit, 'art', p.art, 'qty', i.qty, 'arrived', i.arrived, 'expiresOn', to_char(i.expires_on, 'YYYY-MM-DD')) ORDER BY p.name) AS items
       FROM purchase_orders o JOIN purchase_items i ON i.purchase_id = o.id JOIN products p ON p.id = i.product_id WHERE o.received_at IS NULL GROUP BY o.id ORDER BY o.expected_at`,
    );
    return { restock, expected, expiring: await batchesLeft(this.db.query, dateOf(3)) };
  }

  @Post('stock/count') @HttpCode(204)
  async countStock(@Body() body: unknown) {
    const { items } = parse(z.object({ items: z.array(z.object({ productId: z.string(), was: count, now: count })).min(1).max(500) }), body);
    await this.db.tx(async (query) => {
      for (const i of [...items].sort((a, b) => a.productId.localeCompare(b.productId))) {
        // Only the difference is applied, so sales made while counting still count.
        const done = await query('UPDATE stock SET qty = GREATEST(0, qty + $1) WHERE product_id = $2 AND store_id = (SELECT min(id) FROM stores) RETURNING qty', [i.now - i.was, i.productId]);
        if (!done.length) throw new NotFoundException('Product not found');
      }
    });
  }

  @Post('batches/:id/remove')
  async removeBatch(@Param('id', ParseIntPipe) id: number) {
    return this.db.tx(async (query) => {
      const [batch] = await query('SELECT product_id FROM batches WHERE id = $1', [id]);
      if (!batch) throw new ConflictException('This batch has already been removed');
      await query('SELECT qty FROM stock WHERE product_id = $1 FOR UPDATE', [batch.product_id]);
      const left = (await batchesLeft(query, dateOf(3))).find((b) => b.id === id)?.qty ?? 0;
      if (!(await query('DELETE FROM batches WHERE id = $1 RETURNING id', [id])).length) throw new ConflictException('This batch has already been removed');
      await query('UPDATE stock SET qty = GREATEST(0, qty - $1) WHERE product_id = $2 AND store_id = (SELECT min(id) FROM stores)', [left, batch.product_id]);
      return { removed: left };
    });
  }

  @Post('purchase-orders')
  async purchase(@Body() body: unknown) {
    const input = parse(z.object({
      supplier: z.string().trim().min(1, 'Enter a supplier').max(80), expectedAt: date, items: z.array(z.object({ productId: z.string(), qty: count.min(1) })).min(1, 'Choose at least one product').max(300),
    }), body);
    return this.db.tx(async (query) => {
      const [order] = await query('INSERT INTO purchase_orders (supplier, expected_at) VALUES ($1, $2) RETURNING id', [input.supplier, new Date(input.expectedAt)]);
      for (const i of input.items) {
        const done = await query('INSERT INTO purchase_items (purchase_id, product_id, qty) SELECT $1, id, $3 FROM products WHERE id = $2 ON CONFLICT DO NOTHING RETURNING qty', [order.id, i.productId, i.qty]);
        if (!done.length) throw new BadRequestException('A product is listed twice or no longer exists');
      }
      return order;
    });
  }

  /** Adds what really arrived to the stock, once per purchase order. */
  @Post('purchase-orders/:id/receive') @HttpCode(204)
  async receive(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { items } = parse(z.object({ items: z.array(z.object({ productId: z.string(), qty: count, expiresOn: plainDate.nullish() })).max(300) }), body);
    await this.db.tx((query) => receiveDelivery(query, id, items));
  }

  // Customers and refunds

  @Get('customers')
  async customers(@QueryParam() params: unknown) {
    const f = parse(z.object({ show: z.enum(['all', 'new', 'quiet']).default('all'), q: search, page }), params);
    const rows = `(SELECT u.id, u.name, u.phone, u.created_at, count(o.id)::int AS orders, COALESCE(sum(o.total), 0)::int AS spent, max(o.confirmed_at) AS last,
      (SELECT area FROM addresses WHERE user_id = u.id ORDER BY id DESC LIMIT 1) AS area
      FROM users u LEFT JOIN orders o ON o.user_id = u.id AND o.status = 'delivered' GROUP BY u.id) c`;
    const is = { all: 'true', new: `c.created_at > now() - interval '7 days'`, quiet: `COALESCE(c.last, c.created_at) < now() - interval '30 days'` };
    const [counts] = await this.db.query(`SELECT count(*)::int AS all, (count(*) FILTER (WHERE ${is.new}))::int AS new, (count(*) FILTER (WHERE ${is.quiet}))::int AS quiet FROM ${rows}`);
    const where = `WHERE ${is[f.show]} AND ($1 = '%%' OR c.name ILIKE $1 OR c.phone ILIKE $1 OR EXISTS (SELECT 1 FROM orders WHERE user_id = c.id AND '#' || id ILIKE $1 AND $1 LIKE '%#%' OR user_id = c.id AND id::text = $2))`;
    const args = [like(f.q), f.q.replace('#', '')];
    const [{ total }] = await this.db.query(`SELECT count(*)::int AS total FROM ${rows} ${where}`, args);
    const customers = await this.db.query(`SELECT id, name, phone, area, orders, spent, last FROM ${rows} ${where} ORDER BY spent DESC, id LIMIT ${PAGE} OFFSET $3`, [...args, (f.page - 1) * PAGE]);
    return { counts, total, pageSize: PAGE, customers };
  }

  @Get('refunds')
  async refunds() {
    const waiting = await this.db.query(
      `SELECT r.id, r.order_id AS "orderId", r.amount, r.reason, r.items, r.note, r.art, u.name AS customer, u.phone FROM refunds r JOIN orders o ON o.id = r.order_id JOIN users u ON u.id = o.user_id
       WHERE r.status = 'waiting' ORDER BY r.created_at, r.id`,
    );
    const week = await this.db.query(
      `SELECT reason, count(*)::int AS count, sum(amount)::int AS amount FROM refunds WHERE status = 'refunded' AND decided_at > now() - interval '7 days' GROUP BY reason ORDER BY count DESC, reason`,
    );
    return { waiting, week };
  }

  /** Approves a refund once. Sending the money needs a payment provider, so outside the demo this is refused. */
  @Post('refunds/:id/approve') @HttpCode(204)
  async approve(@CurrentAdmin() admin: Admin, @Param('id', ParseIntPipe) id: number) {
    if (!config.demo) throw new ServiceUnavailableException('Payments are not set up yet');
    await this.db.tx(async (query) => {
      const [r] = await query(`UPDATE refunds SET status = 'refunded', decided_at = now(), decided_by = $2 WHERE id = $1 AND status = 'waiting' RETURNING order_id, reason`, [id, admin.id]);
      if (!r) throw new ConflictException('This refund has already been decided');
      if (r.reason === 'order_cancelled') await query(`UPDATE orders SET payment_status = 'refunded' WHERE id = $1`, [r.order_id]);
    });
  }

  @Post('refunds/:id/reject') @HttpCode(204)
  async reject(@CurrentAdmin() admin: Admin, @Param('id', ParseIntPipe) id: number) {
    const done = await this.db.query(
      `UPDATE refunds SET status = 'rejected', decided_at = now(), decided_by = $2 WHERE id = $1 AND status = 'waiting' AND reason NOT IN ('order_cancelled', 'not_in_store') RETURNING id`, [id, admin.id],
    );
    if (!done.length) throw new ConflictException('This refund is already decided, or it is for something the customer never got and must be paid back');
  }

  // Offers

  @Get('offers')
  async offers() {
    const offers = await this.db.query(
      `SELECT f.id, f.code, f.title, f.kind, f.value, f.max_discount AS "maxDiscount", f.min_order AS "minOrder", f.category_id AS "categoryId", f.product_id AS "productId",
         f.first_order AS "firstOrder", f.starts_at AS "startsAt", f.ends_at AS "endsAt", f.active,
         CASE WHEN f.ends_at <= now() THEN 'past' WHEN f.starts_at > now() THEN 'scheduled' ELSE 'running' END AS state,
         COALESCE(t.used, 0)::int AS used, COALESCE(t.discount, 0)::int AS discount
       FROM offers f LEFT JOIN (SELECT (x->>'id')::int AS id, count(*) AS used, sum((x->>'amount')::int) AS discount
         FROM orders o CROSS JOIN LATERAL jsonb_array_elements(o.offers) x WHERE o.confirmed_at >= $1 AND o.status <> 'cancelled' GROUP BY 1) t ON t.id = f.id ORDER BY f.id`, [dayStart()],
    );
    const [today] = await this.db.query(
      `SELECT count(*)::int AS orders, (count(*) FILTER (WHERE offers <> '[]'))::int AS "withOffer", COALESCE(sum(total), 0)::int AS sales FROM orders WHERE confirmed_at >= $1 AND status <> 'cancelled'`, [dayStart()],
    );
    return { offers, today: { ...today, discount: offers.reduce((n, o) => n + o.discount, 0) }, banner: await setting<Banner>(this.db.query, 'banner') };
  }

  private async saveOffer(id: number | null, body: unknown) {
    const o = parse(offer, body);
    return this.db.tx(async (query) => {
      if (o.code && (await query('SELECT 1 FROM offers WHERE code = $1 AND id <> $2', [o.code, id ?? 0])).length) throw new ConflictException(`The code ${o.code} is already used`);
      if (o.categoryId && !(await query('SELECT 1 FROM categories WHERE id = $1', [o.categoryId])).length) throw new BadRequestException('Choose a category');
      if (o.productId && !(await query('SELECT 1 FROM products WHERE id = $1', [o.productId])).length) throw new BadRequestException('Choose a product');
      const values = [o.code, o.title, o.kind, o.kind === 'free_delivery' ? 0 : o.value, o.kind === 'percent' ? o.maxDiscount : null, o.minOrder, o.categoryId, o.productId, o.firstOrder, new Date(o.startsAt), o.endsAt ? new Date(o.endsAt) : null];
      const columns = 'code, title, kind, value, max_discount, min_order, category_id, product_id, first_order, starts_at, ends_at';
      const [row] = id === null
        ? await query(`INSERT INTO offers (${columns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`, values)
        : await query(`UPDATE offers SET (${columns}) = ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) WHERE id = $12 RETURNING id`, [...values, id]);
      if (!row) throw new NotFoundException('Offer not found');
      return row;
    });
  }

  @Post('offers')
  createOffer(@Body() body: unknown) { return this.saveOffer(null, body); }

  @Put('offers/:id')
  updateOffer(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) { return this.saveOffer(id, body); }

  @Put('offers/:id/active') @HttpCode(204)
  async offerActive(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { on } = parse(z.object({ on: z.boolean() }), body);
    if (!(await this.db.query('UPDATE offers SET active = $2 WHERE id = $1 RETURNING id', [id, on])).length) throw new NotFoundException('Offer not found');
  }

  @Put('banner') @HttpCode(204)
  async banner(@Body() body: unknown) {
    const b = parse(z.object({ headline: z.string().trim().min(1, 'Enter a headline').max(40), line: z.string().trim().max(60), offerId: z.number().int().nullable(), from: date, until: date }), body);
    if (Date.parse(b.until) <= Date.parse(b.from)) throw new BadRequestException('The end must be after the start');
    if (b.offerId !== null && !(await this.db.query('SELECT 1 FROM offers WHERE id = $1', [b.offerId])).length) throw new BadRequestException('Choose an offer');
    await saveSetting(this.db.query, 'banner', b);
  }
}
