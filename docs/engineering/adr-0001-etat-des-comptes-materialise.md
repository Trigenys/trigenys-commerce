# ADR-0001 — État des comptes matérialisé par triggers SQLite (D1)

- **Statut** : proposé (2026-12-13). Implémentation à faire ; migration de production soumise à l'accord explicite du propriétaire.
- **Périmètre** : stock par produit, soldes des dettes, totaux par jour et par boutique, ventes par produit et par jour. Hors périmètre : le nom du commerçant (route PATCH) et `movements.customer`, traités par une autre session en migration `0002`. La colonne `customer` n'entre dans aucun total ; la vue `movement_values` liste ses colonnes explicitement, donc `0002` n'a aucun effet sur les triggers.
- **Migration** : `migrations/0003_projections.sql`.

## 1. Contexte

Demande du propriétaire : « l'état des comptes doit être dans une table alimentée par trigger quand d'autres tables sont alimentées ; on ne doit pas perdre de temps à calculer, sauf cas exceptionnels ».

État actuel (branche `feat/sales-history`) :

- `movements`, `expenses` et `debt_entries` sont des journaux en insertion seule. `src/adapters/d1-store.ts` ne contient aucun `UPDATE` ni `DELETE` sur ces tables : il ne met à jour que `members` et `shops`, et ne supprime que dans `alerts_sent`. Les tests n'en contiennent pas non plus.
- Une annulation (`cancelMovement`, `src/app/service.ts:468`) insère la ligne inverse : `...original`, `qty` négée, **même `type`, même `business_date`, mêmes `unit_price` et `unit_cost`**, ainsi que `cancels_id`.
- Chaque lecture recalcule tout : `stock()` fait un `SUM(qty)` sur tout le journal de la boutique ; `debtBalances()` fait un `SUM` sur tout le grand livre ; `figuresFor()` (`service.ts:657`) charge tous les mouvements et toutes les dépenses de la période et de la période précédente, puis `buildFigures()` les agrège en JavaScript. `recordMovement`, `cancelMovement` et `recordDebt` relisent aussi `stock()` ou `debtBalances()` avant chaque écriture.
- Toute écriture passe par `D1Store.commit()` : **un seul `db.batch()`**, donc une seule transaction, qui commence par l'enregistrement d'idempotence. Un rejeu est servi par `replayOf()` avant `commit()` et n'écrit rien.
- Les tests (`test/support/sqlite-d1.ts`) appliquent tous les `migrations/*.sql` triés, avec `DatabaseSync.exec`, sur une base `node:sqlite` en mémoire. Le compteur `writes` additionne `changes`, qui **n'inclut pas** les lignes écrites par les triggers (sémantique de `sqlite3_changes`).

## 2. Options comparées

| Option | Pour | Contre | Verdict |
|---|---|---|---|
| A. Statu quo : calcul à la lecture | toujours exact, aucun schéma en plus | coût O(lignes du journal) à chaque `/summary`, `/stock`, `/debts` et à chaque écriture de mouvement | rejeté (demande explicite) |
| B. Projections tenues par l'application (le TS calcule les deltas et ajoute des UPSERT au batch) | arrondi calculé une seule fois, en TS ; portable vers un autre SGBD | chaque chemin d'écriture doit y penser ; une écriture SQL hors application (script, réparation) désynchronise | rejeté : l'invariant doit vivre dans le schéma (voir lessons-learned, « put the invariant in the schema ») |
| **C. Tables de synthèse tenues par triggers `AFTER INSERT` (UPSERT), dans la même transaction** | toujours à jour, atomique avec l'écriture, aucun oubli possible, lecture en O(jours) | logique de calcul aussi écrite en SQL, donc à prouver équivalente au TS ; liée à SQLite | **retenu** |
| D. Vue matérialisée native | — | SQLite, donc D1, n'en a pas | sans objet |
| E. Instantanés périodiques (cron) ou cache KV | écritures légères | données périmées, invalidation complexe ; contraire à « pas de calcul sauf exception » | rejeté |

Sources :

- Microsoft, *Materialized View pattern* : la vue est une projection en lecture seule, « completely disposable because they can be entirely rebuilt from the source data stores ». Le document recommande de surveiller la dérive et de reconstruire sur incident. <https://learn.microsoft.com/en-us/azure/architecture/patterns/materialized-view>
- Microsoft, *Event Sourcing pattern* : un journal append-only fait foi et les projections s'en déduisent. <https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing>
- M. Fowler, *CQRS* : séparer le modèle d'écriture du modèle de lecture. <https://martinfowler.com/bliki/CQRS.html>
- SQLite, *CREATE TRIGGER* : `ON CONFLICT` est autorisé dans le corps d'un trigger ; un CTE n'y est pas permis au premier niveau, mais il l'est dans une sous-requête ; les noms de table ne sont pas qualifiés. <https://www.sqlite.org/lang_createtrigger.html>
- SQLite, *UPSERT* (3.24+) : pour lever l'ambiguïté d'un `INSERT … SELECT … ON CONFLICT`, il faut une clause `WHERE`. <https://www.sqlite.org/lang_upsert.html>
- Cloudflare D1 : limites de 100 KB par requête SQL et de 30 s par requête ou batch, et taille maximale de la base. <https://developers.cloudflare.com/d1/platform/limits/>. Le PRAGMA `recursive_triggers` est supporté, ce qui suppose le support des triggers : <https://developers.cloudflare.com/d1/sql-api/sql-statements/>. Une migration en erreur est annulée : <https://developers.cloudflare.com/d1/reference/migrations/>. La facturation se fait en lignes lues et écrites : <https://developers.cloudflare.com/d1/platform/pricing/>
- Pièges connus de wrangler avec `BEGIN … END` : découpage aux `;` (<https://github.com/nuxt-hub/core/issues/442>) et `begin`/`end` en minuscules refusés à distance (<https://www.answeroverflow.com/m/1241829128693481502>).
- Exemple réel de migration D1 avec trigger et UPSERT : `jorgepb96/nodus-research`, `cloudflare/migrations/0005_sync_safety.sql` (trouvé avec `gh search code`).

**Adopt / Adapt / Learn / Build** :
- **Adopt** : triggers et UPSERT natifs de SQLite/D1, migrations wrangler.
- **Learn** : les patterns Materialized View et Event Sourcing (projection jetable et reconstructible, contrôle de dérive).
- **Build** : le SQL des projections (une quarantaine de lignes utiles). Il n'existe pas de bibliothèque pour D1, et Drizzle comme Prisma laissent les triggers au SQL brut.

## 3. Décision

1. Quatre tables de projection : `stock_levels`, `debt_balances`, `daily_totals` et `daily_product_sales`. Elles sont alimentées **uniquement** par des triggers `AFTER INSERT` sur `movements`, `expenses` et `debt_entries`, dans la transaction de l'INSERT. Le journal reste la source de vérité.
2. Une vue `movement_values` donne la contribution comptable signée d'**une** ligne du journal, en reproduisant ligne à ligne `computeTotals()` (`src/core/summary.ts:52`). Le trigger la lit par clé (`WHERE id = NEW.id`) ; les vues `expected_*` l'agrègent pour le remplissage, la réparation et le contrôle. **Il n'y a qu'une seule définition SQL du calcul.**
3. Les lectures `/stock`, `/debts`, `/summary`, les relectures de stock et de dette faites pendant les écritures, et le classement des meilleurs produits lisent les projections. `/sales` reste une liste lue dans le journal : c'est un relevé ligne à ligne et non un état des comptes ; sa période est bornée à un mois.
4. Le recalcul complet n'a lieu qu'en cas exceptionnel, avec deux scripts SQL : `scripts/projections-check.sql` (lecture seule, renvoie le nombre d'écarts par projection) et `scripts/projections-rebuild.sql` (DELETE puis INSERT depuis `expected_*`). Les deux sont idempotents. Aucune route HTTP n'est ajoutée (moindre privilège).
5. Le caractère append-only devient **garanti par le schéma** : des triggers `BEFORE UPDATE/DELETE … RAISE(ABORT)` sur les trois journaux, car un UPDATE ou un DELETE fausserait silencieusement les projections.
6. `computeTotals`, `buildFigures` et `topProducts` restent inchangés. Ils deviennent **l'oracle** du test d'équivalence et la référence métier.

### Points durs tranchés

**(a) Arrondi de `lineTotal`.** `lineTotal(q, p) = Math.round(q * p)` est toujours appelé avec `q = |qty| ≥ 0`. Le `round()` de SQLite calcule `(x + 0.5)` tronqué et **diverge** de JavaScript : pour `0.49999999999999994`, `round()` donne 1 alors que `Math.round` donne 0 (vérifié sous SQLite 3.53). Le SQL utilise donc l'émulation exacte suivante, valable pour `x ≥ 0` :

```sql
CAST(x AS INTEGER) + (x - CAST(x AS INTEGER) >= 0.5)   -- x = abs(qty) * prix
```

La soustraction `x - trunc(x)` est exacte en IEEE-754 pour `x < 2^52`, et le produit `abs(qty) * prix` est le même double en JavaScript et dans SQLite, car `qty` est stocké en REAL et le prix en INTEGER converti exactement. Vérification faite pendant la conception : 300 000 couples aléatoires avec 0 écart, cas limites compris. L'alternative « stocker le montant de ligne calculé par l'application dans `movements` » est **écartée pour l'instant** : elle demande de modifier le type `Movement`, l'annulation et `toMovement`, et le remplissage de l'historique exigerait de toute façon la même formule SQL. Elle reste le repli si le test de propriété échoue un jour sur D1. Elle deviendrait aussi utile si l'on voulait figer des montants historiques face à un changement de règle d'arrondi.

**(b) Signe des annulations.** Chaque contribution est une fonction impaire de `qty` : `sold_sign * lineTotal(|qty|, prix)`, avec `sold_sign = +1` si `qty < 0`. La ligne inverse garde type, prix, coût et `business_date` ; elle annule donc exactement l'original, **le même jour**. Une vente du 1er annulée le 3 diminue le 1er, comme le fait l'oracle. Les compteurs (`sales_count`, `unknown_cost_count`, `missing_prices`, `unknown_cost_losses`) reçoivent ±1. Chaque jour est ≥ 0, puisque toute annulation tombe le jour de son original. La borne `max(0, …)` est appliquée **à la lecture, sur la somme de la période**, exactement comme `computeTotals`.

**(c) UPSERT dans un trigger.** C'est autorisé (doc SQLite ; vérifié sous `node:sqlite` 3.53 et sous wrangler 4.44 `--local`). Dans `DO UPDATE`, une colonne non qualifiée désigne la ligne existante et `excluded.x` la valeur proposée. Les `INSERT … SELECT … ON CONFLICT` ont toujours une clause `WHERE` (ambiguïté de l'analyseur). D1 sérialise les écritures, donc les compteurs incrémentés ne perdent aucune mise à jour.

**(d) D1 et migrations.** `CREATE TRIGGER` passe par `wrangler d1 migrations apply --local` : migration `0003` appliquée, 9 triggers et 5 vues créés, puis une vente et son annulation donnent bien `sales = 0` et `qty = 0`. Règles à respecter : `BEGIN` et `END` **en majuscules**, aucun `;` dans un littéral à l'intérieur d'un corps de trigger. Le remplissage passe par des `INSERT … SELECT` ensemblistes : quelques instructions, bien sous 100 KB, et la durée est proportionnelle au journal. Il faut découper par boutique si `movements` dépasse environ 10⁶ lignes, pour rester sous 30 s. Volume actuel : marginal. Une migration en erreur est annulée.

**(e) `qty` REAL et `round3`.** Les projections stockent la **somme brute** de `qty`, comme le `SUM(qty)` d'aujourd'hui. L'arrondi `round3` reste appliqué à la lecture, en TS, comme dans `D1Store.stock()`. Chaque delta est déjà un multiple de 0,001 (passé par `round3` dans `deltaFor`) ; l'erreur flottante cumulée, de l'ordre de n·ulp (environ 1e-7 pour 10⁶ lignes), reste très en deçà de 5e-4, donc `round3` restitue la même valeur. Le contrôle de dérive compare `round(qty, 3)` des deux côtés.

**(f) Batch et `WriteOp`.** Aucune ligne de journal n'est réécrite : seuls `members` (UPSERT) et `shops` (UPDATE) le sont, et ce ne sont pas des journaux. Les triggers s'exécutent dans chaque INSERT du `batch()`, d'où le tout ou rien : un conflit d'idempotence, une double annulation (index unique `cancels_id`) ou n'importe quelle erreur annulent aussi les effets sur les projections. Un rejeu ne déclenche rien. `statementsFor()` reste inchangé.

## 4. Patterns retenus

- **Materialized View / Read Model (CQRS léger)** : les lectures deviennent bon marché et les écritures restent inchangées.
- **Event-sourced projection** : journal append-only et projections jetables, reconstructibles par `expected_*`.
- **Summary table / daily rollup** : agrégat additif par (boutique, jour). Une période (jour, semaine ou mois) se lit en ≤ 31 lignes et une période précédente en ≤ 31 lignes.
- **Single source of truth du calcul SQL** : la vue `movement_values`, partagée par le trigger, le remplissage, la réparation et le contrôle.
- **Schema-enforced invariant (guard triggers)** : le journal est append-only par construction.
- **Test oracle + property-based testing** : le code TS historique sert d'oracle sur des journaux générés aléatoirement, avec une graine fixe.
- **Expand / Contract (parallel change)** : la migration d'abord (les triggers remplissent pendant que l'ancien code lit encore le journal), puis le code lecteur.
- **Ports & Adapters** : les signatures de `Store.stock()` et `debtBalances()` ne changent pas ; seul l'adaptateur change de requête.

## 5. Schéma SQL exact — `migrations/0003_projections.sql`

```sql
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
```

### `scripts/projections-check.sql` (lecture seule)

```sql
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
```

### `scripts/projections-rebuild.sql` (exceptionnel, accord du propriétaire en production)

```sql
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
```

Utilisation : `wrangler d1 execute trigenys-commerce-db --remote --file scripts/projections-check.sql`. Si un écart est non nul et que la cause est comprise, lancer `--file scripts/projections-rebuild.sql`, puis relancer le contrôle.

## 6. Changements par fichier

1. **`migrations/0003_projections.sql`** (nouveau) : le contenu du §5.
2. **`scripts/projections-check.sql`** et **`scripts/projections-rebuild.sql`** (nouveaux) : le contenu du §5.
3. **`src/core/types.ts`** : ajouter
   ```ts
   export interface DayTotals {
     business_date: string; sales: number; cogs: number; unknown_cost_sales: number; unknown_cost_count: number;
     purchases: number; losses: number; unknown_cost_losses: number; missing_prices: number; sales_count: number;
     expenses: number; movement_rows: number; out_rows: number; expense_rows: number;
   }
   export interface ProductSales { product_id: string; qty: number; sales: number }
   ```
4. **`src/core/summary.ts`** :
   - extraire de `topProducts` la fonction `export function rankTopProducts(rows: ProductSales[], products: Product[], limit = 3): TopProduct[]` (filtre `p && qty > 0`, tri `sales desc, qty desc, name`, `slice`). `topProducts` garde son accumulation ligne à ligne avec `round3`, puis l'appelle ;
   - ajouter `export function figuresFromProjections(input: { days: DayTotals[]; previousDays: DayTotals[]; productSales: ProductSales[]; products: Product[]; stock: Map<string, number>; debts: DebtBalance[] }): SummaryFigures`. Elle somme les champs des jours, calcule `profit = sales − unknown_cost_sales − cogs`, `net = profit − losses − expenses` et applique `max(0, …)` à `unknown_cost_count`, `unknown_cost_losses`, `missing_prices` (vers `missing_prices`) et `sales_count`. Ensuite : `has_activity = Σ(movement_rows + expense_rows) > 0` ; `top_products = rankTopProducts(productSales.map(r => ({...r, qty: round3(r.qty)})), products)` ; `sales_by_day = days.filter(d => d.out_rows > 0).map(d => ({ date: d.business_date, sales: d.sales }))`, l'oracle ne listant que les jours ayant au moins une ligne `out` ; `restock`, `negative_stock` et `debts` passent par les fonctions existantes ; `previous = { sales: Σ prev.sales, has_activity: Σ prev(movement_rows + expense_rows) > 0 }`. **L'ordre des clés doit être identique à celui de `buildFigures`** ;
   - `computeTotals`, `buildFigures`, `topProducts` et `salesByDay` restent inchangés : ils servent d'oracle.
5. **`src/ports.ts`** (`Store`) : ajouter
   ```ts
   /** Daily rows of the materialized totals, ordered by date. */
   dailyTotals(shopId: string, from: string, to: string): Promise<DayTotals[]>;
   /** Sold quantity and sales per product over [from, to] (raw sums; rounding is done in core). */
   productSales(shopId: string, from: string, to: string): Promise<ProductSales[]>;
   ```
   `stock()`, `debtBalances()`, `movementsBetween()` (utilisée par `/sales` et l'oracle) et `expensesBetween()` (utilisée par l'oracle) gardent leur signature.
6. **`src/adapters/d1-store.ts`** :
   - `stock()` (l.172) : `SELECT product_id, qty FROM stock_levels WHERE shop_id = ?`, avec le même mapping `Math.round(n*1000)/1000` ;
   - `debtBalances()` (l.199) : `SELECT who, direction, balance FROM debt_balances WHERE shop_id = ? ORDER BY who_key, direction` (même mapping) ;
   - `dailyTotals()` : `SELECT * FROM daily_totals WHERE shop_id = ? AND business_date BETWEEN ? AND ? ORDER BY business_date`, chaque champ passé par `n()` ;
   - `productSales()` : `SELECT product_id, SUM(qty) AS qty, SUM(sales) AS sales FROM daily_product_sales WHERE shop_id = ? AND business_date BETWEEN ? AND ? GROUP BY product_id` ;
   - `commit()` et `statementsFor()` ne changent pas.
7. **`src/app/service.ts`**, `figuresFor()` (l.657-671) : remplacer les quatre lectures du journal par `s.dailyTotals(shop.id, range.from, range.to)`, `s.dailyTotals(shop.id, prev.from, prev.to)` et `s.productSales(shop.id, range.from, range.to)`, puis appeler `figuresFromProjections(...)`. Ajuster l'import (l.10). Rien d'autre ne change : `getStock`, `listDebts`, `recordMovement`, `cancelMovement` et `recordDebt` profitent automatiquement de `stock()` et `debtBalances()`.
8. **`test/support/sqlite-d1.ts`** : `withMigrations(dir = …, only: (file: string) => boolean = () => true)`, pour appliquer `0001`/`0002`, charger un journal, puis appliquer `0003` (test du remplissage).
9. **`AGENTS.md`** : remplacer « Stock is never stored… » par : « The journals (`movements`, `expenses`, `debt_entries`) are append-only and are the source of truth (enforced by guard triggers). Balances are read from projection tables maintained only by `AFTER INSERT` triggers in the same transaction (ADR-0001); application code never writes them. A cancellation is an inverse movement. » **`README.md` l.21** : ajouter la même précision, en une phrase.
10. **`docs/engineering/lessons-learned.md`** : ajouter une entrée « near miss » : SQLite `round()` ≠ `Math.round` (cas `0.49999999999999994`) ; prévention par l'émulation exacte et le test de propriété ; leçon : *tout calcul porté du TS vers le SQL est prouvé par un test d'équivalence contre le code TS, pris comme oracle.*

## 7. Contrat d'API pour Eli

**Aucun changement.** Aucune route n'est ajoutée ni modifiée, aucun champ ajouté, retiré ou renommé. Les routes `GET /v1/members/{phone}`, `GET /v1/shops/{id}/debts`, `GET /v1/shops/{id}/stock`, `GET /v1/shops/{id}/summary`, `POST /v1/shops/{id}/movements`, `POST …/movements/{id}/cancel`, `POST …/expenses`, `POST …/debts` et `GET …/sales` renvoient exactement les mêmes corps. C'est ce que vérifient les tests existants et le test d'équivalence. Seuls le temps de réponse et le coût en lignes lues baissent. Côté opérateur, il y a deux scripts SQL, sans route HTTP.

## 8. Plan de tests (`test/integration/projections.test.ts`, nouveau)

PRNG à graine fixe (un LCG simple), jamais `Math.random`, pour qu'un échec soit reproductible. Comparaisons faites sur `JSON.stringify`, parce que `deepStrictEqual` distingue `-0` et `0`.

1. **Équivalence (test principal).** Générer environ 300 opérations par le vrai chemin (`D1Store.commit` avec des `WriteOp` ou les routes du service) : ventes, achats, pertes, ajustements, prix et coûts nuls, quantités décimales `kg`, annulations, dépenses, dettes `new`/`repayment` sous plusieurs casses de `who`. Puis, pour `day`, `week` et `month` : `figuresFromProjections(store.dailyTotals, store.productSales, …)` égale `buildFigures(store.movementsBetween, store.expensesBetween, …)` ; `store.stock()` égale `projectStock(tous les mouvements)` ; `store.debtBalances()` égale l'ancienne requête `GROUP BY` ; `projections-check.sql` vaut 0 partout. Un prototype de ce test a été lancé pendant la conception : 0 écart sur 100 journaux aléatoires, et une mutation volontaire du signe des pertes a bien été détectée (240 échecs).
2. **Remplissage.** Une base avec `0001`/`0002` seulement reçoit un journal ; on applique `0003` ; les mêmes égalités doivent tenir.
3. **Réparation.** Corrompre `daily_totals` et `stock_levels` (UPDATE direct) : le contrôle doit être > 0. Lancer `projections-rebuild.sql` : le contrôle doit revenir à 0 et les égalités du test 1 tenir. Relancer le rebuild ne doit rien changer (idempotence).
4. **Annulations.** Vente puis annulation le même jour : `sales`, `sales_count` et `top_products` à 0, stock restauré. Annulation un autre jour : seul le jour d'origine baisse, `sales_by_day` garde ce jour avec 0. Annulation d'un `in`, d'un `loss` (coût connu, puis inconnu) et d'un `adjust`. Annulation d'une vente sans prix (`missing_prices` revient à 0) et sans coût (`unknown_cost_count` revient à 0). Double annulation refusée (409) **et projections inchangées**.
5. **Arrondi.** Test de propriété (environ 10⁴ couples `qty` à 3 décimales × prix entier ≤ 10⁶) : `SELECT … FROM movement_values` égale `lineTotal`. Cas fixes : `2.5 × 1001`, `0.333 × 3`, `1.005 × 1000`.
6. **Atomicité et idempotence.** Un rejeu du même `request_id` laisse les projections identiques (instantané avant/après) et `writes` inchangé. Un batch en échec (produit inconnu, conflit) laisse les projections inchangées.
7. **Garde append-only.** `UPDATE movements …` et `DELETE FROM expenses …` lèvent une erreur `append-only`.
8. **Non-régression.** `npm run check` doit passer entier : tests existants et typecheck. Faire en plus, une fois, `wrangler d1 migrations apply --local` sur `0001`→`0003`.

## 9. Risques

- **Dérive SQL/TS si la règle métier change** (par exemple une nouvelle colonne prise dans `computeTotals`). Il faut alors modifier **à la fois** `computeTotals` et `movement_values` (nouvelle migration qui recrée la vue et le trigger, puis exécute le rebuild). Le test d'équivalence échoue tant que les deux ne sont pas alignés.
- **Écritures D1 multipliées** : environ 4 lignes écrites par mouvement (journal plus 3 projections, plus les index). Le plan gratuit autorise 100 000 lignes par jour. Le volume actuel est marginal, mais le décompte des écritures faites par les triggers n'est pas confirmé par la documentation D1 : à mesurer avec `meta.rows_written` en recette.
- **Écriture concurrente pendant la migration ou le rebuild.** Il faut appliquer pendant une heure creuse et lancer le contrôle juste après. Si le contrôle n'est pas nul, lancer le rebuild (idempotent).
- **Découpage SQL de wrangler** : `BEGIN`/`END` en majuscules, aucun `;` dans un littéral à l'intérieur d'un corps de trigger. Vérifié en local avec wrangler 4.44 ; la version de production d'AppFactory peut être différente, il faut la vérifier en recette.
- **Numérotation** : `0002` (customer, autre session) doit être fusionnée avant ou indépendamment ; les deux migrations sont indépendantes. Wrangler applique par nom ; un trou `0001` → `0003` ne pose pas de problème.
- **Réparation manuelle du journal** (cas extrême) : il faudra supprimer explicitement le trigger de garde, puis le recréer et lancer le rebuild. C'est voulu.

## 10. Plan de déploiement

1. PR de code et de migration, avec la preuve locale : `npm run check` et `wrangler d1 migrations apply --local`.
2. **Accord explicite du propriétaire** avant toute action sur la base D1 de production.
3. Noter le signet Time Travel : `wrangler d1 time-travel info trigenys-commerce-db`.
4. Appliquer `0003` en production (recette AppFactory « migrations » ou `npm run d1:migrate:remote`) à une heure creuse. **La migration passe avant le code** : l'ancien Worker lit encore le journal pendant que les triggers remplissent déjà les projections.
5. `projections-check.sql` en `--remote` : tous les écarts doivent être à 0. Sinon, rebuild puis nouveau contrôle.
6. Déployer le Worker qui lit les projections, puis vérifier `/summary`, `/stock` et `/debts` sur la boutique de qualification, en les comparant aux valeurs relevées avant le déploiement.
7. Retour arrière : redéployer le Worker précédent, qui relit le journal et reste exact ; les projections et les triggers sont inoffensifs. Retour arrière du schéma uniquement si nécessaire : une nouvelle migration qui supprime triggers, vues et tables, ou une restauration Time Travel au signet.

## 11. Checklist RAIDER

- **R — Reusable** : une seule vue de calcul, réutilisée par le trigger, le remplissage, la réparation et le contrôle ; les scripts servent à toutes les boutiques ; aucune règle propre à une boutique.
- **A — Agnostic** : la projection reste derrière le port `Store`, sans changement de signature pour `stock()` et `debtBalances()`. Le lien à SQLite est assumé : D1 est le stockage choisi et le shim `node:sqlite` s'y conforme. Pour un autre SGBD, il faudrait réécrire l'adaptateur et la migration.
- **I — Idempotent** : le rejeu par `request_id` n'écrit rien, ni dans le journal ni dans les projections ; le rebuild est convergent (DELETE puis recalcul) ; un deuxième rebuild ne change rien ; le contrôle est en lecture seule.
- **D — Durable / non-régressif** : aucun champ d'API ne change ; l'oracle TS reste inchangé ; la suite existante doit rester verte ; le déploiement suit le principe expand/contract avec un retour arrière par simple redéploiement.
- **Failure memory** : nouvelle entrée dans lessons-learned (`round()` ≠ `Math.round`, piège du découpage wrangler) ; prévention par test de propriété et test d'équivalence.
- **E — Engineering-grade** : invariant append-only dans le schéma ; atomicité du batch ; contrôle de dérive mesurable ; réparation en `plan` (contrôle) → `review` (accord) → `apply` (rebuild).
- **Scoped execution** : la surface touchée se limite au schéma, à l'adaptateur D1, à `summary.ts`, à `figuresFor` et aux tests. Aucun changement sur Notify, Entitlement ou Charts.
- **Reuse-first** : on adopte les triggers et l'UPSERT natifs ; on s'inspire des patterns Materialized View et Event Sourcing ; il n'y a pas de bibliothèque à adopter. On ne construit que le SQL minimal.
- **R — Retroactive** : la migration remplit les projections depuis tout l'historique existant ; aucun reset ni aucune réécriture du journal ; un contrôle suit la migration.
