import type { Query } from './db.js';
import type { Offer } from './pricing.js';

export type Banner = { headline: string; line: string; offerId: number | null; from: string; until: string };

export const liveOffers = (query: Query) => query<Offer>(
  `SELECT o.id, o.code, o.title, o.kind, o.value, o.max_discount AS "maxDiscount", o.min_order AS "minOrder", o.category_id AS "categoryId", c.name AS "categoryName",
     o.product_id AS "productId", o.first_order AS "firstOrder"
   FROM offers o LEFT JOIN categories c ON c.id = o.category_id WHERE o.active AND o.starts_at <= now() AND (o.ends_at IS NULL OR o.ends_at > now()) ORDER BY o.id`,
);

export async function isFirstOrder(query: Query, userId: number) {
  return (await query(`SELECT 1 FROM orders WHERE user_id = $1 AND status <> 'cancelled' LIMIT 1`, [userId])).length === 0;
}

export async function setting<T>(query: Query, key: string): Promise<T | null> {
  const [row] = await query<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key]);
  return row ? row.value : null;
}

export const saveSetting = (query: Query, key: string, value: unknown) =>
  query('INSERT INTO settings VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2', [key, JSON.stringify(value)]);
