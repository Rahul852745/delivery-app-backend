import { BadRequestException, ConflictException } from '@nestjs/common';
import { z } from 'zod';
import type { Query } from './db.js';
import { dayStart } from './util.js';

/** Today in India as a plain date, or another day counted from today. */
export const dateOf = (inDays = 0) => new Date(dayStart(-inDays).getTime() + 43200000).toISOString().slice(0, 10);
export const plainDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a date').refine((s) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s); }, 'This date does not exist');

export type Batch = { id: number; productId: string; name: string; unit: string; art: string; expiresOn: string; qty: number };
/** What is left of each batch up to a date, if the oldest is always sold first. */
export const batchesLeft = (query: Query, until: string) => query<Batch>(
  `SELECT * FROM (SELECT b.id, p.id AS "productId", p.name, p.unit, p.art, to_char(b.expires_on, 'YYYY-MM-DD') AS "expiresOn",
     LEAST(b.qty, GREATEST(0, (SELECT sum(qty) FROM stock WHERE product_id = p.id)
       - COALESCE(sum(b.qty) OVER (PARTITION BY p.id ORDER BY b.expires_on DESC, b.id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)))::int AS qty
     FROM batches b JOIN products p ON p.id = b.product_id) x WHERE qty > 0 AND "expiresOn" <= $1 ORDER BY "expiresOn", name`, [until],
);

/** Adds what really arrived to the stock, once per purchase order. */
export async function receiveDelivery(query: Query, id: number, items: { productId: string; qty: number; expiresOn?: string | null }[]) {
  const done = await query('UPDATE purchase_orders SET received_at = now() WHERE id = $1 AND received_at IS NULL RETURNING id', [id]);
  if (!done.length) throw new ConflictException('This delivery has already been received');
  const ordered = (await query('SELECT product_id FROM purchase_items WHERE purchase_id = $1', [id])).map((r) => r.product_id);
  if (new Set(items.map((i) => i.productId)).size !== items.length || items.some((i) => !ordered.includes(i.productId))) throw new BadRequestException('This delivery does not have that product');
  for (const i of [...items].sort((a, b) => a.productId.localeCompare(b.productId))) {
    if (!i.qty) continue;
    await query('UPDATE stock SET qty = qty + $1 WHERE product_id = $2 AND store_id = (SELECT min(id) FROM stores)', [i.qty, i.productId]);
    if (i.expiresOn) await query('INSERT INTO batches (product_id, qty, expires_on) VALUES ($1, $2, $3)', [i.productId, i.qty, i.expiresOn]);
  }
}
