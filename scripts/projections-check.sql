-- Contrôle d'écart (lecture seule) : 0 partout = projections conformes au journal.
SELECT 'stock_levels' AS projection,
  (SELECT COUNT(*) FROM (SELECT shop_id, product_id, round(qty, 3) FROM stock_levels
     EXCEPT SELECT shop_id, product_id, round(qty, 3) FROM expected_stock_levels))
+ (SELECT COUNT(*) FROM (SELECT shop_id, product_id, round(qty, 3) FROM expected_stock_levels
     EXCEPT SELECT shop_id, product_id, round(qty, 3) FROM stock_levels)) AS drift
UNION ALL SELECT 'debt_balances',
  (SELECT COUNT(*) FROM (SELECT * FROM debt_balances EXCEPT SELECT shop_id, who_key, direction, who, balance FROM expected_debt_balances))
+ (SELECT COUNT(*) FROM (SELECT shop_id, who_key, direction, who, balance FROM expected_debt_balances EXCEPT SELECT * FROM debt_balances))
UNION ALL SELECT 'daily_totals',
  (SELECT COUNT(*) FROM (SELECT * FROM daily_totals EXCEPT SELECT * FROM expected_daily_totals))
+ (SELECT COUNT(*) FROM (SELECT * FROM expected_daily_totals EXCEPT SELECT * FROM daily_totals))
UNION ALL SELECT 'daily_product_sales',
  (SELECT COUNT(*) FROM (SELECT shop_id, business_date, product_id, round(qty, 3), sales FROM daily_product_sales
     EXCEPT SELECT shop_id, business_date, product_id, round(qty, 3), sales FROM expected_daily_product_sales))
+ (SELECT COUNT(*) FROM (SELECT shop_id, business_date, product_id, round(qty, 3), sales FROM expected_daily_product_sales
     EXCEPT SELECT shop_id, business_date, product_id, round(qty, 3), sales FROM daily_product_sales));
