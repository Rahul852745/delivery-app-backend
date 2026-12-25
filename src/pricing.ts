export type Line = { productId: string; categoryId: string; price: number; qty: number };
export type Offer = {
  id: number; code: string | null; title: string; kind: 'percent' | 'flat' | 'flat_each' | 'free_delivery'; value: number; maxDiscount: number | null;
  minOrder: number; categoryId: string | null; categoryName: string | null; productId: string | null; firstOrder: boolean;
};

const DELIVERY_FEE = 1500;
const HANDLING_FEE = 400;
const sum = (lines: Line[]) => lines.reduce((n, l) => n + l.price * l.qty, 0);

function discountOf(offer: Offer, lines: Line[]) {
  const matching = lines.filter((l) => (!offer.categoryId || l.categoryId === offer.categoryId) && (!offer.productId || l.productId === offer.productId));
  const total = sum(matching);
  const off = offer.kind === 'percent' ? Math.round((total * offer.value) / 100)
    : offer.kind === 'flat' ? offer.value
    : offer.kind === 'flat_each' ? matching.reduce((n, l) => n + Math.min(offer.value, l.price) * l.qty, 0) : 0;
  return Math.min(off, total, offer.maxDiscount ?? Infinity);
}

/** The bill for a cart. `offers` are the offers running right now: those without a code apply by themselves. */
export function bill(lines: Line[], offers: Offer[], customer: { code?: string | null; firstOrder: boolean }) {
  const itemTotal = sum(lines);
  const used: { id: number; amount: number }[] = [];
  const use = (offer: Offer, amount: number) => { if (amount > 0) used.push({ id: offer.id, amount }); return amount; };

  const free = offers.filter((o) => o.kind === 'free_delivery' && !o.code).sort((a, b) => a.minOrder - b.minOrder)[0];
  let deliveryFee = itemTotal === 0 ? 0 : DELIVERY_FEE;
  if (free && itemTotal >= free.minOrder) deliveryFee -= use(free, deliveryFee);
  const handlingFee = itemTotal === 0 ? 0 : HANDLING_FEE;

  let discount = 0;
  for (const offer of offers) {
    if (offer.code || offer.kind === 'free_delivery' || itemTotal < offer.minOrder || (offer.firstOrder && !customer.firstOrder)) continue;
    discount += use(offer, Math.min(discountOf(offer, lines), itemTotal - discount));
  }

  const code = customer.code?.trim().toUpperCase() || null;
  let couponError: string | null = null;
  let coupon: string | null = null;
  if (code) {
    const offer = offers.find((o) => o.code === code);
    if (!offer) couponError = 'This code is not valid';
    else if (offer.firstOrder && !customer.firstOrder) couponError = 'This code is for your first order only';
    else if (itemTotal < offer.minOrder) couponError = `Add ₹${Math.ceil((offer.minOrder - itemTotal) / 100)} more to use this code`;
    else if (offer.kind === 'free_delivery') {
      if (deliveryFee > 0) deliveryFee -= use(offer, deliveryFee);
      coupon = code;
    } else {
      const off = use(offer, Math.min(discountOf(offer, lines), itemTotal - discount));
      discount += off;
      if (off > 0) coupon = code;
      else couponError = offer.categoryName ? `Add something from ${offer.categoryName} to use this code` : 'Nothing in your cart fits this code';
    }
  }
  return {
    itemTotal, deliveryFee, handlingFee, discount, total: itemTotal + deliveryFee + handlingFee - discount, coupon, couponError,
    freeDeliveryFrom: free?.minOrder ?? null, moreForFreeDelivery: free ? Math.max(0, free.minOrder - itemTotal) : 0, used,
  };
}
