-- Réparation exceptionnelle (accord du propriétaire requis en production) : recalcule toutes les projections.
DELETE FROM stock_levels;
INSERT INTO stock_levels (shop_id, product_id, qty) SELECT shop_id, product_id, qty FROM expected_stock_levels;
DELETE FROM debt_balances;
INSERT INTO debt_balances (shop_id, who_key, direction, who, balance)
  SELECT shop_id, who_key, direction, who, balance FROM expected_debt_balances;
DELETE FROM daily_totals;
INSERT INTO daily_totals (shop_id, business_date, sales, cogs, unknown_cost_sales, unknown_cost_count, purchases, losses,
    unknown_cost_losses, missing_prices, sales_count, expenses, movement_rows, out_rows, expense_rows)
  SELECT shop_id, business_date, sales, cogs, unknown_cost_sales, unknown_cost_count, purchases, losses,
    unknown_cost_losses, missing_prices, sales_count, expenses, movement_rows, out_rows, expense_rows
  FROM expected_daily_totals;
DELETE FROM daily_product_sales;
INSERT INTO daily_product_sales (shop_id, business_date, product_id, qty, sales)
  SELECT shop_id, business_date, product_id, qty, sales FROM expected_daily_product_sales;
