-- trigenys-commerce : schéma initial (D1 / SQLite).
-- Montants en XAF entiers. Dates ISO 8601 ; business_date = jour local (Africa/Douala).

CREATE TABLE accounts (
  id          TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL
);

CREATE TABLE shops (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  name          TEXT NOT NULL,
  summary_time  TEXT NOT NULL DEFAULT '20:00',
  timezone      TEXT NOT NULL DEFAULT 'Africa/Douala',
  created_at    TEXT NOT NULL
);
CREATE INDEX idx_shops_account ON shops(account_id);

-- Un membre retiré garde sa ligne (removed_at) : l'historique reste attribué.
CREATE TABLE members (
  shop_id     TEXT NOT NULL REFERENCES shops(id),
  phone       TEXT NOT NULL,
  name        TEXT,
  role        TEXT NOT NULL CHECK (role IN ('owner','manager','seller')),
  created_at  TEXT NOT NULL,
  removed_at  TEXT,
  PRIMARY KEY (shop_id, phone)
);
CREATE INDEX idx_members_phone ON members(phone);

CREATE TABLE products (
  id          TEXT PRIMARY KEY,
  shop_id     TEXT NOT NULL REFERENCES shops(id),
  name        TEXT NOT NULL,
  name_key    TEXT NOT NULL,
  unit        TEXT NOT NULL,
  price       INTEGER CHECK (price IS NULL OR price >= 0),
  cost        INTEGER CHECK (cost IS NULL OR cost >= 0),
  threshold   REAL CHECK (threshold IS NULL OR threshold >= 0),
  created_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_products_name ON products(shop_id, name_key);

-- Une clé (nom normalisé ou alias) désigne un seul produit par boutique.
CREATE TABLE product_aliases (
  shop_id     TEXT NOT NULL,
  alias_key   TEXT NOT NULL,
  alias       TEXT NOT NULL,
  product_id  TEXT NOT NULL REFERENCES products(id),
  PRIMARY KEY (shop_id, alias_key)
);
CREATE INDEX idx_aliases_product ON product_aliases(product_id);

-- Journal append-only. qty = variation signée de stock. Le stock est une projection (SUM).
-- Une annulation est une ligne inverse (cancels_id) : jamais de suppression ni de mise à jour.
CREATE TABLE movements (
  id            TEXT PRIMARY KEY,
  shop_id       TEXT NOT NULL REFERENCES shops(id),
  product_id    TEXT NOT NULL REFERENCES products(id),
  type          TEXT NOT NULL CHECK (type IN ('in','out','loss','adjust')),
  qty           REAL NOT NULL,
  unit_price    INTEGER,
  unit_cost     INTEGER,
  author_phone  TEXT NOT NULL,
  source        TEXT NOT NULL,
  occurred_at   TEXT NOT NULL,
  business_date TEXT NOT NULL,
  batch_id      TEXT NOT NULL,
  cancels_id    TEXT REFERENCES movements(id),
  created_at    TEXT NOT NULL
);
CREATE INDEX idx_movements_shop_date ON movements(shop_id, business_date);
CREATE INDEX idx_movements_product ON movements(product_id);
-- Un mouvement ne peut être annulé qu'une fois.
CREATE UNIQUE INDEX uq_movements_cancels ON movements(cancels_id) WHERE cancels_id IS NOT NULL;

CREATE TABLE expenses (
  id            TEXT PRIMARY KEY,
  shop_id       TEXT NOT NULL REFERENCES shops(id),
  amount        INTEGER NOT NULL CHECK (amount > 0),
  label         TEXT NOT NULL,
  category      TEXT NOT NULL,
  author_phone  TEXT,
  occurred_at   TEXT NOT NULL,
  business_date TEXT NOT NULL
);
CREATE INDEX idx_expenses_shop_date ON expenses(shop_id, business_date);

-- Dettes en grand livre : 'new' augmente le solde, 'repayment' le diminue.
CREATE TABLE debt_entries (
  id            TEXT PRIMARY KEY,
  shop_id       TEXT NOT NULL REFERENCES shops(id),
  who           TEXT NOT NULL,
  who_key       TEXT NOT NULL,
  direction     TEXT NOT NULL CHECK (direction IN ('owed_to_us','we_owe')),
  kind          TEXT NOT NULL CHECK (kind IN ('new','repayment')),
  amount        INTEGER NOT NULL CHECK (amount > 0),
  author_phone  TEXT,
  created_at    TEXT NOT NULL,
  business_date TEXT NOT NULL
);
CREATE INDEX idx_debts_shop ON debt_entries(shop_id, who_key, direction);

-- Idempotence : même (scope, request_id) => même réponse, zéro écriture.
CREATE TABLE idempotency (
  scope         TEXT NOT NULL,
  request_id    TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status        INTEGER NOT NULL,
  response      TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (scope, request_id)
);

-- Une alerte de rupture par produit et par jour.
CREATE TABLE alerts_sent (
  product_id     TEXT NOT NULL,
  business_date  TEXT NOT NULL,
  PRIMARY KEY (product_id, business_date)
);
