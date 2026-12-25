import { ConflictException } from '@nestjs/common';
import type { Query } from './db.js';

/** How long a customer has to answer when the store offers a replacement. After that the item is taken off the bill. */
export const ASK_SECONDS = 90;
export const ASK_LEFT = `CASE WHEN c.status = 'asked' THEN GREATEST(0, CEIL(${ASK_SECONDS} - EXTRACT(EPOCH FROM (now() - c.asked_at))))::int END AS "secondsLeft"`;

/** Cancels and puts the stock back, once, only from the given states. Paid orders get a refund to approve. */
export async function cancelOrder(query: Query, id: number, from: string[], paymentStatus: string) {
  const [order] = await query<{ store_id: number; payment_status: string; total: number }>(
    `UPDATE orders SET status = 'cancelled', payment_status = CASE WHEN payment_status = 'paid' THEN 'refund_due' ELSE $3 END, cancelled_at = now()
     WHERE id = $1 AND status = ANY($2::text[]) RETURNING store_id, payment_status, total`, [id, from, paymentStatus],
  );
  if (!order) return false;
  // Packs that were not on the shelf cannot go back there. A replacement the customer had not answered about can.
  const rows = await query<{ product_id: string; qty: number }>(
    `SELECT product_id, sum(qty)::int AS qty FROM (
       SELECT i.product_id, CASE WHEN c.order_id IS NULL THEN i.qty ELSE i.picked END AS qty FROM order_items i LEFT JOIN order_changes c ON c.order_id = i.order_id AND c.product_id = i.product_id WHERE i.order_id = $1
       UNION ALL SELECT replacement_id, qty FROM order_changes WHERE order_id = $1 AND status = 'asked') x GROUP BY product_id ORDER BY product_id`, [id],
  );
  for (const r of rows) await query('UPDATE stock SET qty = qty + $1 WHERE store_id = $2 AND product_id = $3', [r.qty, order.store_id, r.product_id]);
  await query(`UPDATE order_changes SET status = 'cancelled', decided_at = now() WHERE order_id = $1 AND status = 'asked'`, [id]);
  if (order.payment_status === 'refund_due') await query(`INSERT INTO refunds (order_id, amount, reason, items) VALUES ($1, $2, 'order_cancelled', 'Whole order')`, [id, order.total]);
  return true;
}

type Change = { product_id: string; name: string; unit: string; art: string; price: number; qty: number; replacement_id: string | null; replacement_price: number | null };

/**
 * The picker cannot find what is left to pick of a product. With a replacement the customer is asked first, otherwise it comes off the bill.
 * The order row must be locked. Returns false if this leaves nothing to deliver and the order was cancelled.
 */
export async function reportMissing(query: Query, orderId: number, productId: string, replacementId: string | null) {
  const [item] = await query<{ missing: number; price: number; store_id: number }>(
    `SELECT i.qty - i.picked AS missing, i.price, o.store_id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.order_id = $1 AND i.product_id = $2`, [orderId, productId],
  );
  if (!item || item.missing < 1) throw new ConflictException('This item is already in the bag');
  if ((await query('SELECT 1 FROM order_changes WHERE order_id = $1 AND product_id = $2', [orderId, productId])).length) throw new ConflictException('This item is already being sorted out');
  // The shelf is empty, whatever the system thought. Nobody else should order it until it is counted or delivered again.
  await query('UPDATE stock SET qty = 0 WHERE store_id = $1 AND product_id = $2', [item.store_id, productId]);
  let price: number | null = null;
  if (replacementId) {
    const [r] = await query<{ price: number }>('SELECT price FROM products p WHERE id = $1 AND active AND NOT EXISTS (SELECT 1 FROM order_items WHERE order_id = $2 AND product_id = p.id)', [replacementId, orderId]);
    const taken = r && await query('UPDATE stock SET qty = qty - $1 WHERE store_id = $2 AND product_id = $3 AND qty >= $1 RETURNING qty', [item.missing, item.store_id, replacementId]);
    if (!taken?.length) throw new ConflictException('This replacement is no longer available. Choose another one.');
    price = Math.min(item.price, r.price); // The customer never pays more because the store ran out.
  }
  await query(`INSERT INTO order_changes (order_id, product_id, qty, replacement_id, replacement_price, status) VALUES ($1, $2, $3, $4, $5, 'asked')`, [orderId, productId, item.missing, replacementId, price]);
  return replacementId ? true : settle(query, orderId, productId, 'removed');
}

/** Ends an open question once. Accepted: the replacement joins the order. Otherwise the item comes off the bill. */
export async function settle(query: Query, orderId: number, productId: string, status: 'accepted' | 'declined' | 'expired' | 'removed') {
  const [order] = await query<{ store_id: number; status: string; item_total: number; discount: number; payment_status: string }>('SELECT store_id, status, item_total, discount, payment_status FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  const [c] = await query<Change>(
    `UPDATE order_changes c SET status = $3, decided_at = now() FROM order_items i WHERE c.order_id = $1 AND c.product_id = $2 AND c.status = 'asked' AND i.order_id = c.order_id AND i.product_id = c.product_id
     RETURNING c.product_id, c.qty, c.replacement_id, c.replacement_price, i.name, i.unit, i.art, i.price`, [orderId, productId, status],
  );
  if (!order || order.status !== 'packing' || !c) throw new ConflictException('This has already been decided');
  const accepted = status === 'accepted';
  if (!accepted && c.replacement_id) await query('UPDATE stock SET qty = qty + $1 WHERE store_id = $2 AND product_id = $3', [c.qty, order.store_id, c.replacement_id]);
  if (!accepted) {
    const [{ left }] = await query<{ left: number }>('SELECT (sum(qty) - $2)::int AS left FROM order_items WHERE order_id = $1', [orderId, c.qty]);
    if (left < 1) { await cancelOrder(query, orderId, ['packing'], 'cancelled'); return false; }
  }

  await query('DELETE FROM order_items WHERE order_id = $1 AND product_id = $2 AND picked = 0', [orderId, productId]);
  await query('UPDATE order_items SET qty = picked WHERE order_id = $1 AND product_id = $2', [orderId, productId]);
  if (accepted) await query('INSERT INTO order_items (order_id, product_id, name, unit, art, price, qty) SELECT $1, id, name, unit, art, $3, $4 FROM products WHERE id = $2', [orderId, c.replacement_id, c.replacement_price, c.qty]);

  // Fees stay as they were promised. A discount shrinks with the items it was given on.
  const off = c.qty * (c.price - (accepted ? c.replacement_price! : 0));
  const refund = off - (order.item_total ? Math.floor((order.discount * off) / order.item_total) : 0);
  await query('UPDATE orders SET item_total = item_total - $2, discount = discount - $3, total = total - $4 WHERE id = $1', [orderId, off, off - refund, refund]);
  await query('UPDATE order_changes SET refund = $3 WHERE order_id = $1 AND product_id = $2', [orderId, productId, refund]);
  if (order.payment_status === 'paid' && refund > 0) {
    await query(`INSERT INTO refunds (order_id, amount, reason, items, note, art) VALUES ($1, $2, 'not_in_store', $3, $4, $5)`, [
      orderId, refund, `${c.qty > 1 ? `${c.qty} × ` : ''}${c.name}, ${c.unit}`, accepted ? 'The customer took a cheaper replacement.' : 'The store did not have this item.', c.art,
    ]);
  }
  return true;
}
