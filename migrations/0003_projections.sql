-- 0003 : état des comptes matérialisé (ADR-0001). Le journal reste la source de vérité ;
-- ces tables sont des projections jetables, tenues par triggers AFTER INSERT et reconstructibles.
CREATE TABLE stock_levels (
  shop_id     TEXT NOT NULL,
  product_id  TEXT NOT NULL,
  qty         REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (shop_id, product_id)
) WITHOUT ROWID;

CREATE TABLE debt_balances (
  shop_id    TEXT NOT NULL,
  who_key    TEXT NOT NULL,
  direction  TEXT NOT NULL,
  who        TEXT NOT NULL,
  balance    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (shop_id, who_key, direction)
) WITHOUT ROWID;

CREATE TABLE daily_totals (
  shop_id              TEXT NOT NULL,
  business_date        TEXT NOT NULL,
  sales                INTEGER NOT NULL DEFAULT 0,
  cogs                 INTEGER NOT NULL DEFAULT 0,
  unknown_cost_sales   INTEGER NOT NULL DEFAULT 0,
  unknown_cost_count   INTEGER NOT NULL DEFAULT 0,
  purchases            INTEGER NOT NULL DEFAULT 0,
  losses               INTEGER NOT NULL DEFAULT 0,
  unknown_cost_losses  INTEGER NOT NULL DEFAULT 0,
  missing_prices       INTEGER NOT NULL DEFAULT 0,
  sales_count          INTEGER NOT NULL DEFAULT 0,
  expenses             INTEGER NOT NULL DEFAULT 0,
  movement_rows        INTEGER NOT NULL DEFAULT 0,
  out_rows             INTEGER NOT NULL DEFAULT 0,
  expense_rows         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (shop_id, business_date)
) WITHOUT ROWID;

CREATE TABLE daily_product_sales (
  shop_id        TEXT NOT NULL,
  business_date  TEXT NOT NULL,
  product_id     TEXT NOT NULL,
  qty            REAL NOT NULL DEFAULT 0,
  sales          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (shop_id, business_date, product_id)
) WITHOUT ROWID;

CREATE VIEW movement_values AS
SELECT id, shop_id, product_id, business_date, type,
  CASE WHEN type = 'out' THEN sold_sign * lp ELSE 0 END AS sales,
  CASE WHEN type = 'out' AND unit_cost IS NOT NULL THEN sold_sign * lc ELSE 0 END AS cogs,
  CASE WHEN type = 'out' AND unit_cost IS NULL THEN sold_sign * lp ELSE 0 END AS unknown_cost_sales,
  CASE WHEN type = 'out' AND unit_cost IS NULL THEN sold_sign ELSE 0 END AS unknown_cost_count,
  CASE WHEN type = 'in' THEN -sold_sign * li ELSE 0 END AS purchases,
  CASE WHEN type = 'loss' AND unit_cost IS NOT NULL THEN sold_sign * lc ELSE 0 END AS losses,
  CASE WHEN type = 'loss' AND unit_cost IS NULL THEN sold_sign ELSE 0 END AS unknown_cost_losses,
  CASE WHEN type = 'out' AND unit_price IS NULL THEN sold_sign ELSE 0 END AS missing_prices,
  CASE WHEN type = 'out' THEN sold_sign ELSE 0 END AS sales_count,
  CASE WHEN type = 'out' THEN -qty ELSE 0 END AS qty_sold,
  CASE WHEN type = 'out' THEN 1 ELSE 0 END AS out_rows
FROM (
  SELECT *,
    CAST(xp AS INTEGER) + (xp - CAST(xp AS INTEGER) >= 0.5) AS lp,
    CAST(xc AS INTEGER) + (xc - CAST(xc AS INTEGER) >= 0.5) AS lc,
    CAST(xi AS INTEGER) + (xi - CAST(xi AS INTEGER) >= 0.5) AS li
  FROM (
    SELECT id, shop_id, product_id, business_date, type, qty, unit_price, unit_cost,
      CASE WHEN qty < 0 THEN 1 ELSE -1 END AS sold_sign,
      abs(qty) * coalesce(unit_price, 0) AS xp,
      abs(qty) * unit_cost AS xc,
      abs(qty) * coalesce(unit_price, unit_cost, 0) AS xi
    FROM movements
  )
);

-- Recalcul complet depuis le journal : référence SQL unique du remplissage, de la réparation et du contrôle.
CREATE VIEW expected_stock_levels AS
  SELECT shop_id, product_id, SUM(qty) AS qty FROM movements GROUP BY shop_id, product_id;

CREATE VIEW expected_debt_balances AS
  SELECT shop_id, who_key, direction, MAX(who) AS who,
         SUM(CASE kind WHEN 'new' THEN amount ELSE -amount END) AS balance
  FROM debt_entries GROUP BY shop_id, who_key, direction;

CREATE VIEW expected_daily_totals AS
  SELECT shop_id, business_date,
    SUM(sales) AS sales, SUM(cogs) AS cogs, SUM(unknown_cost_sales) AS unknown_cost_sales,
    SUM(unknown_cost_count) AS unknown_cost_count, SUM(purchases) AS purchases, SUM(losses) AS losses,
    SUM(unknown_cost_losses) AS unknown_cost_losses, SUM(missing_prices) AS missing_prices,
    SUM(sales_count) AS sales_count, SUM(expenses) AS expenses, SUM(movement_rows) AS movement_rows,
    SUM(out_rows) AS out_rows, SUM(expense_rows) AS expense_rows
  FROM (
    SELECT shop_id, business_date, sales, cogs, unknown_cost_sales, unknown_cost_count, purchases, losses,
           unknown_cost_losses, missing_prices, sales_count, 0 AS expenses, 1 AS movement_rows, out_rows, 0 AS expense_rows
    FROM movement_values
    UNION ALL
    SELECT shop_id, business_date, 0, 0, 0, 0, 0, 0, 0, 0, 0, amount, 0, 0, 1 FROM expenses
  )
  GROUP BY shop_id, business_date;

CREATE VIEW expected_daily_product_sales AS
  SELECT shop_id, business_date, product_id, SUM(qty_sold) AS qty, SUM(sales) AS sales
  FROM movement_values WHERE type = 'out' GROUP BY shop_id, business_date, product_id;

-- Remplissage depuis l'existant, AVANT la création des triggers (pas de double comptage).
INSERT INTO stock_levels (shop_id, product_id, qty) SELECT shop_id, product_id, qty FROM expected_stock_levels;
INSERT INTO debt_balances (shop_id, who_key, direction, who, balance)
  SELECT shop_id, who_key, direction, who, balance FROM expected_debt_balances;
INSERT INTO daily_totals (shop_id, business_date, sales, cogs, unknown_cost_sales, unknown_cost_count, purchases, losses,
    unknown_cost_losses, missing_prices, sales_count, expenses, movement_rows, out_rows, expense_rows)
  SELECT shop_id, business_date, sales, cogs, unknown_cost_sales, unknown_cost_count, purchases, losses,
    unknown_cost_losses, missing_prices, sales_count, expenses, movement_rows, out_rows, expense_rows
  FROM expected_daily_totals;
INSERT INTO daily_product_sales (shop_id, business_date, product_id, qty, sales)
  SELECT shop_id, business_date, product_id, qty, sales FROM expected_daily_product_sales;

-- Projections tenues dans la même transaction que l'INSERT du journal (batch D1). BEGIN/END en majuscules (découpage wrangler).
CREATE TRIGGER trg_movements_projections AFTER INSERT ON movements
BEGIN
  INSERT INTO stock_levels (shop_id, product_id, qty) VALUES (NEW.shop_id, NEW.product_id, NEW.qty)
    ON CONFLICT (shop_id, product_id) DO UPDATE SET qty = qty + excluded.qty;

  INSERT INTO daily_totals (shop_id, business_date, sales, cogs, unknown_cost_sales, unknown_cost_count, purchases,
      losses, unknown_cost_losses, missing_prices, sales_count, movement_rows, out_rows)
    SELECT shop_id, business_date, sales, cogs, unknown_cost_sales, unknown_cost_count, purchases,
      losses, unknown_cost_losses, missing_prices, sales_count, 1, out_rows
    FROM movement_values WHERE id = NEW.id
    ON CONFLICT (shop_id, business_date) DO UPDATE SET
      sales = sales + excluded.sales,
      cogs = cogs + excluded.cogs,
      unknown_cost_sales = unknown_cost_sales + excluded.unknown_cost_sales,
      unknown_cost_count = unknown_cost_count + excluded.unknown_cost_count,
      purchases = purchases + excluded.purchases,
      losses = losses + excluded.losses,
      unknown_cost_losses = unknown_cost_losses + excluded.unknown_cost_losses,
      missing_prices = missing_prices + excluded.missing_prices,
      sales_count = sales_count + excluded.sales_count,
      movement_rows = movement_rows + 1,
      out_rows = out_rows + excluded.out_rows;

  INSERT INTO daily_product_sales (shop_id, business_date, product_id, qty, sales)
    SELECT shop_id, business_date, product_id, qty_sold, sales
    FROM movement_values WHERE id = NEW.id AND type = 'out'
    ON CONFLICT (shop_id, business_date, product_id) DO UPDATE SET
      qty = qty + excluded.qty, sales = sales + excluded.sales;
END;

CREATE TRIGGER trg_expenses_projections AFTER INSERT ON expenses
BEGIN
  INSERT INTO daily_totals (shop_id, business_date, expenses, expense_rows)
    VALUES (NEW.shop_id, NEW.business_date, NEW.amount, 1)
    ON CONFLICT (shop_id, business_date) DO UPDATE SET
      expenses = expenses + excluded.expenses, expense_rows = expense_rows + 1;
END;

CREATE TRIGGER trg_debt_entries_projections AFTER INSERT ON debt_entries
BEGIN
  INSERT INTO debt_balances (shop_id, who_key, direction, who, balance)
    VALUES (NEW.shop_id, NEW.who_key, NEW.direction, NEW.who,
            CASE NEW.kind WHEN 'new' THEN NEW.amount ELSE -NEW.amount END)
    ON CONFLICT (shop_id, who_key, direction) DO UPDATE SET
      balance = balance + excluded.balance, who = max(who, excluded.who);
END;

-- Journal append-only garanti par le schéma : une mise à jour ou suppression fausserait les projections.
CREATE TRIGGER trg_movements_no_update BEFORE UPDATE ON movements
BEGIN SELECT RAISE(ABORT, 'movements is append-only'); END;
CREATE TRIGGER trg_movements_no_delete BEFORE DELETE ON movements
BEGIN SELECT RAISE(ABORT, 'movements is append-only'); END;
CREATE TRIGGER trg_expenses_no_update BEFORE UPDATE ON expenses
BEGIN SELECT RAISE(ABORT, 'expenses is append-only'); END;
CREATE TRIGGER trg_expenses_no_delete BEFORE DELETE ON expenses
BEGIN SELECT RAISE(ABORT, 'expenses is append-only'); END;
CREATE TRIGGER trg_debt_entries_no_update BEFORE UPDATE ON debt_entries
BEGIN SELECT RAISE(ABORT, 'debt_entries is append-only'); END;
CREATE TRIGGER trg_debt_entries_no_delete BEFORE DELETE ON debt_entries
BEGIN SELECT RAISE(ABORT, 'debt_entries is append-only'); END;
