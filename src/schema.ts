/** All money is stored in paise. */
export const schema = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY, phone TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS otps (
  phone TEXT PRIMARY KEY, code_hash TEXT NOT NULL, attempts INT NOT NULL DEFAULT 0, sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS stores (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL, radius_m INT NOT NULL
);
CREATE TABLE IF NOT EXISTS categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, art TEXT NOT NULL, sort INT NOT NULL);
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, category_id TEXT NOT NULL REFERENCES categories(id), type TEXT NOT NULL, name TEXT NOT NULL, unit TEXT NOT NULL,
  price INT NOT NULL CHECK (price > 0), art TEXT NOT NULL, details JSONB NOT NULL DEFAULT '{}', sort INT NOT NULL
);
CREATE TABLE IF NOT EXISTS stock (
  store_id INT NOT NULL REFERENCES stores(id), product_id TEXT NOT NULL REFERENCES products(id),
  qty INT NOT NULL CHECK (qty >= 0), PRIMARY KEY (store_id, product_id)
);
CREATE TABLE IF NOT EXISTS addresses (
  id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), label TEXT NOT NULL, line TEXT NOT NULL, area TEXT NOT NULL,
  landmark TEXT NOT NULL DEFAULT '', lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), store_id INT NOT NULL REFERENCES stores(id),
  request_key TEXT NOT NULL, status TEXT NOT NULL, address JSONB NOT NULL,
  item_total INT NOT NULL, delivery_fee INT NOT NULL, handling_fee INT NOT NULL, discount INT NOT NULL, total INT NOT NULL,
  coupon TEXT, payment_method TEXT NOT NULL, payment_status TEXT NOT NULL, delivery_code TEXT NOT NULL,
  distance_m INT NOT NULL, promised_seconds INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), confirmed_at TIMESTAMPTZ, delivered_at TIMESTAMPTZ, cancelled_at TIMESTAMPTZ,
  UNIQUE (user_id, request_key)
);
CREATE TABLE IF NOT EXISTS order_items (
  order_id INT NOT NULL REFERENCES orders(id), product_id TEXT NOT NULL REFERENCES products(id),
  name TEXT NOT NULL, unit TEXT NOT NULL, art TEXT NOT NULL, price INT NOT NULL, qty INT NOT NULL CHECK (qty > 0),
  PRIMARY KEY (order_id, product_id)
);
CREATE TABLE IF NOT EXISTS restock_alerts (
  user_id INT NOT NULL REFERENCES users(id), product_id TEXT NOT NULL REFERENCES products(id), PRIMARY KEY (user_id, product_id)
);
CREATE TABLE IF NOT EXISTS area_alerts (
  id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), area TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL, UNIQUE (user_id, area)
);
CREATE INDEX IF NOT EXISTS orders_open ON orders (status) WHERE status NOT IN ('delivered', 'cancelled');
ALTER TABLE products ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE products ADD COLUMN IF NOT EXISTS barcode TEXT UNIQUE;
ALTER TABLE products ADD COLUMN IF NOT EXISTS low_at INT NOT NULL DEFAULT 15;
CREATE TABLE IF NOT EXISTS admins (
  id SERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL, password_hash TEXT NOT NULL,
  failed INT NOT NULL DEFAULT 0, locked_until TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY, admin_id INT NOT NULL REFERENCES admins(id), expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS riders (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE, on_shift BOOLEAN NOT NULL DEFAULT true, cash INT NOT NULL DEFAULT 0 CHECK (cash >= 0)
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS packing_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS packed_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS picked_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_id INT REFERENCES riders(id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS offers JSONB NOT NULL DEFAULT '[]';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS slot INT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS by_app BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reached_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS returning_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_by TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS code_tries INT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_pay INT NOT NULL DEFAULT 3500;
ALTER TABLE riders ADD COLUMN IF NOT EXISTS shift_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE TABLE IF NOT EXISTS rider_sessions (
  token_hash TEXT PRIMARY KEY, rider_id INT NOT NULL REFERENCES riders(id), expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS rider_offers (
  order_id INT NOT NULL REFERENCES orders(id), rider_id INT NOT NULL REFERENCES riders(id), offered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  declined BOOLEAN NOT NULL DEFAULT false, PRIMARY KEY (order_id, rider_id)
);
DROP INDEX IF EXISTS one_order_per_rider;
CREATE UNIQUE INDEX IF NOT EXISTS one_open_order_per_rider ON orders (rider_id) WHERE status IN ('confirmed', 'packing', 'packed', 'on_the_way', 'returning');
CREATE INDEX IF NOT EXISTS orders_confirmed ON orders (confirmed_at);
CREATE INDEX IF NOT EXISTS orders_user ON orders (user_id);
CREATE TABLE IF NOT EXISTS refunds (
  id SERIAL PRIMARY KEY, order_id INT NOT NULL REFERENCES orders(id), amount INT NOT NULL CHECK (amount > 0), reason TEXT NOT NULL,
  items TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', art TEXT NOT NULL DEFAULT 'basket', status TEXT NOT NULL DEFAULT 'waiting',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), decided_at TIMESTAMPTZ, decided_by INT REFERENCES admins(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_refund_per_cancel ON refunds (order_id) WHERE reason = 'order_cancelled';
CREATE TABLE IF NOT EXISTS offers (
  id SERIAL PRIMARY KEY, code TEXT UNIQUE, title TEXT NOT NULL, kind TEXT NOT NULL, value INT NOT NULL DEFAULT 0, max_discount INT, min_order INT NOT NULL DEFAULT 0,
  category_id TEXT REFERENCES categories(id), product_id TEXT REFERENCES products(id), first_order BOOLEAN NOT NULL DEFAULT false,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(), ends_at TIMESTAMPTZ, active BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value JSONB NOT NULL);
CREATE TABLE IF NOT EXISTS purchase_orders (
  id SERIAL PRIMARY KEY, supplier TEXT NOT NULL, expected_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), received_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS purchase_items (
  purchase_id INT NOT NULL REFERENCES purchase_orders(id), product_id TEXT NOT NULL REFERENCES products(id), qty INT NOT NULL CHECK (qty > 0),
  PRIMARY KEY (purchase_id, product_id)
);
CREATE TABLE IF NOT EXISTS batches (
  id SERIAL PRIMARY KEY, product_id TEXT NOT NULL REFERENCES products(id), qty INT NOT NULL CHECK (qty > 0), expires_on DATE NOT NULL
);
CREATE TABLE IF NOT EXISTS pickers (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE, active BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS picker_sessions (
  token_hash TEXT PRIMARY KEY, picker_id INT NOT NULL REFERENCES pickers(id), expires_at TIMESTAMPTZ NOT NULL, seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE products ADD COLUMN IF NOT EXISTS rack TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS picker_id INT REFERENCES pickers(id);
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS picked INT NOT NULL DEFAULT 0;
ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS arrived INT;
ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS expires_on DATE;
ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS checked_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS order_changes (
  order_id INT NOT NULL REFERENCES orders(id), product_id TEXT NOT NULL REFERENCES products(id), qty INT NOT NULL CHECK (qty > 0),
  replacement_id TEXT REFERENCES products(id), replacement_price INT, status TEXT NOT NULL, refund INT NOT NULL DEFAULT 0,
  asked_at TIMESTAMPTZ NOT NULL DEFAULT now(), decided_at TIMESTAMPTZ, PRIMARY KEY (order_id, product_id)
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reached_metres INT;
ALTER TABLE riders ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE riders ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
ALTER TABLE riders ADD COLUMN IF NOT EXISTS located_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS changes_open ON order_changes (asked_at) WHERE status = 'asked'
`;
