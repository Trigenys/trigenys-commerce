import { DomainError } from "../core/errors.ts";
import { nameKey } from "../core/normalize.ts";
import type { DayTotals, DebtBalance, DraftLine, Expense, Member, Movement, OnboardingDraft, Product, ProductSales, Shop } from "../core/types.ts";
import type { AdminAudit, IdempotencyRecord, Membership, ShopOwner, Store, WriteOp } from "../ports.ts";

/** Minimal slice of the D1 API used here (also implemented by the node:sqlite test shim). */
export interface D1Stmt {
  bind(...values: unknown[]): D1Stmt;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number } }>;
}
export interface D1Like {
  prepare(sql: string): D1Stmt;
  batch(statements: D1Stmt[]): Promise<unknown[]>;
}

type Row = Record<string, unknown>;
const s = (v: unknown): string => String(v);
const sn = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const n = (v: unknown): number => Number(v);
const nn = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export class D1Store implements Store {
  private readonly db: D1Like;

  constructor(db: D1Like) {
    this.db = db;
  }

  private q(sql: string, ...params: unknown[]): D1Stmt {
    return this.db.prepare(sql).bind(...params);
  }

  // ── écriture atomique ──

  async commit(rec: IdempotencyRecord, ops: WriteOp[]): Promise<"ok" | "conflict"> {
    const stmts = [
      this.q(
        "INSERT INTO idempotency (scope, request_id, request_hash, status, response, created_at) VALUES (?,?,?,?,?,?)",
        rec.scope, rec.request_id, rec.request_hash, rec.status, rec.response, rec.created_at,
      ),
      ...ops.flatMap((op) => this.statementsFor(op)),
    ];
    try {
      await this.db.batch(stmts); // one transaction: all or nothing
      return "ok";
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/idempotency/i.test(msg) && /UNIQUE|PRIMARY KEY/i.test(msg)) return "conflict";
      if (/onboarding_drafts version_conflict/.test(msg)) {
        throw new DomainError("version_conflict", 409, "Le brouillon a changé entre-temps : relisez le récapitulatif.");
      }
      if (/onboarding_drafts welcome_already_sent/.test(msg)) {
        throw new DomainError("welcome_already_sent", 409, "Le message de bienvenue a déjà été envoyé.");
      }
      if (/cancels/i.test(msg) && /UNIQUE/i.test(msg)) {
        throw new DomainError("already_cancelled", 409, "Ce mouvement est déjà annulé.");
      }
      throw e;
    }
  }

  async appendAdminAudit(entry: AdminAudit): Promise<void> {
    await this.auditStmt(entry).run();
  }

  private auditStmt(a: AdminAudit): D1Stmt {
    return this.q(
      "INSERT INTO admin_audit (at, actor_phone, action, target_account, target_shop, target_draft, request_id, outcome) VALUES (?,?,?,?,?,?,?,?)",
      a.at, a.actor_phone, a.action, a.target_account, a.target_shop, a.target_draft, a.request_id, a.outcome,
    );
  }

  private statementsFor(op: WriteOp): D1Stmt[] {
    switch (op.t) {
      case "account":
        return [this.q("INSERT INTO accounts (id, created_at) VALUES (?,?)", op.account.id, op.account.created_at)];
      case "shop": {
        const x = op.shop;
        return [this.q("INSERT INTO shops (id, account_id, name, summary_time, timezone, created_at) VALUES (?,?,?,?,?,?)", x.id, x.account_id, x.name, x.summary_time, x.timezone, x.created_at)];
      }
      case "member": {
        const m = op.member;
        return [
          this.q(
            "INSERT INTO members (shop_id, phone, name, role, created_at, removed_at) VALUES (?,?,?,?,?,NULL) " +
              "ON CONFLICT(shop_id, phone) DO UPDATE SET name = excluded.name, role = excluded.role, removed_at = NULL",
            m.shop_id, m.phone, m.name, m.role, m.created_at,
          ),
        ];
      }
      case "member_remove":
        return [this.q("UPDATE members SET removed_at = ? WHERE shop_id = ? AND phone = ? AND removed_at IS NULL", op.at, op.shop_id, op.phone)];
      case "member_name":
        return [this.q("UPDATE members SET name = ? WHERE shop_id = ? AND phone = ? AND removed_at IS NULL", op.name, op.shop_id, op.phone)];
      case "shop_settings":
        return [this.q("UPDATE shops SET summary_time = ? WHERE id = ?", op.summary_time, op.shop_id)];
      case "product": {
        const p = op.product;
        const display = new Map<string, string>([[p.name_key, p.name]]);
        for (const a of p.aliases) if (!display.has(nameKey(a))) display.set(nameKey(a), a);
        return [
          this.q("INSERT INTO products (id, shop_id, name, name_key, unit, price, cost, threshold, created_at) VALUES (?,?,?,?,?,?,?,?,?)", p.id, p.shop_id, p.name, p.name_key, p.unit, p.price, p.cost, p.threshold, p.created_at),
          ...p.keys.map((k) => this.q("INSERT INTO product_aliases (shop_id, alias_key, alias, product_id) VALUES (?,?,?,?)", p.shop_id, k, display.get(k) ?? k, p.id)),
        ];
      }
      case "movement": {
        const m = op.movement;
        return [
          this.q(
            "INSERT INTO movements (id, shop_id, product_id, type, qty, unit_price, unit_cost, author_phone, source, occurred_at, business_date, batch_id, cancels_id, customer, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            m.id, m.shop_id, m.product_id, m.type, m.qty, m.unit_price, m.unit_cost, m.author_phone, m.source, m.occurred_at, m.business_date, m.batch_id, m.cancels_id, m.customer, m.created_at,
          ),
        ];
      }
      case "expense": {
        const e = op.expense;
        // `source` (0005) is written only when set: day-to-day writes keep working on a schema not yet migrated.
        const cols = "id, shop_id, amount, label, category, author_phone, occurred_at, business_date";
        const vals = [e.id, e.shop_id, e.amount, e.label, e.category, e.author_phone, e.occurred_at, e.business_date];
        return [e.source
          ? this.q(`INSERT INTO expenses (${cols}, source) VALUES (?,?,?,?,?,?,?,?,?)`, ...vals, e.source)
          : this.q(`INSERT INTO expenses (${cols}) VALUES (?,?,?,?,?,?,?,?)`, ...vals)];
      }
      case "admin_audit":
        return [this.auditStmt(op.entry)];
      case "debt": {
        const d = op.entry;
        const cols = "id, shop_id, who, who_key, direction, kind, amount, author_phone, created_at, business_date";
        const vals = [d.id, d.shop_id, d.who, d.who_key, d.direction, d.kind, d.amount, d.author_phone, d.created_at, d.business_date];
        return [d.source
          ? this.q(`INSERT INTO debt_entries (${cols}, source) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, ...vals, d.source)
          : this.q(`INSERT INTO debt_entries (${cols}) VALUES (?,?,?,?,?,?,?,?,?,?)`, ...vals)];
      }
      case "draft": {
        const x = op.draft;
        const lines = JSON.stringify(x.lines);
        return op.insert
          ? [this.q(
              "INSERT INTO onboarding_drafts (id, created_by, owner_phone, owner_name, shop_name, lines, next_line, status, version, account_id, shop_id, committed_at, welcome_sent_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
              x.id, x.created_by, x.owner_phone, x.owner_name, x.shop_name, lines, x.next_line, x.status, x.version, x.account_id, x.shop_id, x.committed_at, x.welcome_sent_at, x.created_at, x.updated_at,
            )]
          : [this.q(
              "UPDATE onboarding_drafts SET owner_phone = ?, owner_name = ?, lines = ?, next_line = ?, status = ?, version = ?, account_id = ?, shop_id = ?, committed_at = ?, updated_at = ? WHERE id = ?",
              x.owner_phone, x.owner_name, lines, x.next_line, x.status, x.version, x.account_id, x.shop_id, x.committed_at, x.updated_at, x.id,
            )];
      }
      case "draft_welcome":
        return [this.q("UPDATE onboarding_drafts SET welcome_sent_at = ? WHERE id = ?", op.at, op.draft_id)];
    }
  }

  // ── lectures ──

  async getIdempotency(scope: string, requestId: string): Promise<IdempotencyRecord | null> {
    const r = await this.q("SELECT * FROM idempotency WHERE scope = ? AND request_id = ?", scope, requestId).first<Row>();
    return r ? { scope: s(r.scope), request_id: s(r.request_id), request_hash: s(r.request_hash), status: n(r.status), response: s(r.response), created_at: s(r.created_at) } : null;
  }

  async getDraft(draftId: string): Promise<OnboardingDraft | null> {
    const r = await this.q("SELECT * FROM onboarding_drafts WHERE id = ?", draftId).first<Row>();
    return r ? toDraft(r) : null;
  }

  async listOpenDrafts(limit: number): Promise<OnboardingDraft[]> {
    const { results } = await this.q("SELECT * FROM onboarding_drafts WHERE status = 'draft' ORDER BY updated_at DESC, id DESC LIMIT ?", limit).all<Row>();
    return results.map(toDraft);
  }

  async getShop(shopId: string): Promise<Shop | null> {
    const r = await this.q("SELECT * FROM shops WHERE id = ?", shopId).first<Row>();
    return r ? toShop(r) : null;
  }

  async listShops(after: string, limit: number): Promise<Shop[]> {
    const r = await this.q("SELECT * FROM shops WHERE id > ? ORDER BY id LIMIT ?", after, limit).all<Row>();
    return r.results.map(toShop);
  }

  async countShops(accountId: string): Promise<number> {
    const r = await this.q("SELECT COUNT(*) AS c FROM shops WHERE account_id = ?", accountId).first<Row>();
    return n(r?.c ?? 0);
  }

  async listShopOwners(): Promise<ShopOwner[]> {
    const { results } = await this.q(
      "SELECT s.id, s.account_id, s.name, (SELECT m.phone FROM members m WHERE m.shop_id = s.id AND m.role = 'owner' AND m.removed_at IS NULL " +
        "ORDER BY m.created_at LIMIT 1) AS owner_phone FROM shops s",
    ).all<Row>();
    return results.map((r) => ({ account_id: s(r.account_id), shop_id: s(r.id), shop_name: s(r.name), owner_phone: sn(r.owner_phone) }));
  }

  async getMember(shopId: string, phone: string): Promise<Member | null> {
    const r = await this.q("SELECT * FROM members WHERE shop_id = ? AND phone = ?", shopId, phone).first<Row>();
    return r ? toMember(r) : null;
  }

  async listMembers(shopId: string): Promise<Member[]> {
    const { results } = await this.q("SELECT * FROM members WHERE shop_id = ? ORDER BY created_at, phone", shopId).all<Row>();
    return results.map(toMember);
  }

  async membershipsOf(phone: string): Promise<Membership[]> {
    const { results } = await this.q(
      "SELECT s.account_id, s.id AS shop_id, s.name AS shop_name, m.role, m.name FROM members m JOIN shops s ON s.id = m.shop_id " +
        "WHERE m.phone = ? AND m.removed_at IS NULL ORDER BY m.created_at, s.id",
      phone,
    ).all<Row>();
    return results.map((r) => ({ account_id: s(r.account_id), shop_id: s(r.shop_id), shop_name: s(r.shop_name), role: s(r.role) as Member["role"], name: sn(r.name) }));
  }

  async listProducts(shopId: string): Promise<Product[]> {
    const [prods, aliases] = await Promise.all([
      this.q("SELECT * FROM products WHERE shop_id = ? ORDER BY name", shopId).all<Row>(),
      this.q("SELECT * FROM product_aliases WHERE shop_id = ? ORDER BY alias_key", shopId).all<Row>(),
    ]);
    const byProduct = new Map<string, Row[]>();
    for (const a of aliases.results) {
      const list = byProduct.get(s(a.product_id)) ?? [];
      list.push(a);
      byProduct.set(s(a.product_id), list);
    }
    return prods.results.map((r) => {
      const own = byProduct.get(s(r.id)) ?? [];
      return {
        id: s(r.id), shop_id: s(r.shop_id), name: s(r.name), name_key: s(r.name_key), unit: s(r.unit),
        price: nn(r.price), cost: nn(r.cost), threshold: nn(r.threshold), created_at: s(r.created_at),
        keys: own.map((a) => s(a.alias_key)),
        aliases: own.filter((a) => s(a.alias_key) !== s(r.name_key)).map((a) => s(a.alias)),
      };
    });
  }

  async stock(shopId: string): Promise<Map<string, number>> {
    const { results } = await this.q("SELECT product_id, qty FROM stock_levels WHERE shop_id = ?", shopId).all<Row>();
    return new Map(results.map((r) => [s(r.product_id), Math.round(n(r.qty) * 1000) / 1000]));
  }

  async getMovement(id: string): Promise<Movement | null> {
    const r = await this.q("SELECT * FROM movements WHERE id = ?", id).first<Row>();
    return r ? toMovement(r) : null;
  }

  async isCancelled(id: string): Promise<boolean> {
    return (await this.q("SELECT 1 AS x FROM movements WHERE cancels_id = ?", id).first<Row>()) !== null;
  }

  async movementsBetween(shopId: string, from: string, to: string): Promise<Movement[]> {
    const { results } = await this.q("SELECT * FROM movements WHERE shop_id = ? AND business_date BETWEEN ? AND ? ORDER BY occurred_at, id", shopId, from, to).all<Row>();
    return results.map(toMovement);
  }

  async expensesBetween(shopId: string, from: string, to: string): Promise<Expense[]> {
    const { results } = await this.q("SELECT * FROM expenses WHERE shop_id = ? AND business_date BETWEEN ? AND ? ORDER BY occurred_at, id", shopId, from, to).all<Row>();
    return results.map((r) => ({
      id: s(r.id), shop_id: s(r.shop_id), amount: n(r.amount), label: s(r.label), category: s(r.category),
      author_phone: sn(r.author_phone), occurred_at: s(r.occurred_at), business_date: s(r.business_date),
    }));
  }

  async debtBalances(shopId: string): Promise<DebtBalance[]> {
    const { results } = await this.q("SELECT who, direction, balance FROM debt_balances WHERE shop_id = ? ORDER BY who_key, direction", shopId).all<Row>();
    return results.map((r) => ({ who: s(r.who), direction: s(r.direction) as DebtBalance["direction"], balance: n(r.balance) }));
  }

  async dailyTotals(shopId: string, from: string, to: string): Promise<DayTotals[]> {
    const { results } = await this.q("SELECT * FROM daily_totals WHERE shop_id = ? AND business_date BETWEEN ? AND ? ORDER BY business_date", shopId, from, to).all<Row>();
    return results.map((r) => ({
      business_date: s(r.business_date), sales: n(r.sales), cogs: n(r.cogs), unknown_cost_sales: n(r.unknown_cost_sales),
      unknown_cost_count: n(r.unknown_cost_count), purchases: n(r.purchases), losses: n(r.losses),
      unknown_cost_losses: n(r.unknown_cost_losses), missing_prices: n(r.missing_prices), sales_count: n(r.sales_count),
      expenses: n(r.expenses), movement_rows: n(r.movement_rows), out_rows: n(r.out_rows), expense_rows: n(r.expense_rows),
    }));
  }

  async productSales(shopId: string, from: string, to: string): Promise<ProductSales[]> {
    const { results } = await this.q(
      "SELECT product_id, SUM(qty) AS qty, SUM(sales) AS sales FROM daily_product_sales WHERE shop_id = ? AND business_date BETWEEN ? AND ? GROUP BY product_id",
      shopId, from, to,
    ).all<Row>();
    return results.map((r) => ({ product_id: s(r.product_id), qty: n(r.qty), sales: n(r.sales) }));
  }

  async claimAlert(productId: string, date: string): Promise<boolean> {
    const r = await this.q("INSERT OR IGNORE INTO alerts_sent (product_id, business_date) VALUES (?,?)", productId, date).run();
    return (r.meta.changes ?? 0) > 0;
  }

  async releaseAlert(productId: string, date: string): Promise<void> {
    await this.q("DELETE FROM alerts_sent WHERE product_id = ? AND business_date = ?", productId, date).run();
  }
}

function toShop(r: Row): Shop {
  return { id: s(r.id), account_id: s(r.account_id), name: s(r.name), summary_time: s(r.summary_time), timezone: s(r.timezone), created_at: s(r.created_at) };
}

function toMember(r: Row): Member {
  return { shop_id: s(r.shop_id), phone: s(r.phone), name: sn(r.name), role: s(r.role) as Member["role"], created_at: s(r.created_at), removed_at: sn(r.removed_at) };
}

function toMovement(r: Row): Movement {
  return {
    id: s(r.id), shop_id: s(r.shop_id), product_id: s(r.product_id), type: s(r.type) as Movement["type"], qty: n(r.qty),
    unit_price: nn(r.unit_price), unit_cost: nn(r.unit_cost), author_phone: s(r.author_phone), source: s(r.source),
    occurred_at: s(r.occurred_at), business_date: s(r.business_date), batch_id: s(r.batch_id), cancels_id: sn(r.cancels_id), customer: sn(r.customer), created_at: s(r.created_at),
  };
}

function toDraft(r: Row): OnboardingDraft {
  return {
    id: s(r.id), created_by: s(r.created_by), owner_phone: sn(r.owner_phone), owner_name: sn(r.owner_name), shop_name: s(r.shop_name),
    lines: JSON.parse(s(r.lines)) as DraftLine[], next_line: n(r.next_line), status: s(r.status) as OnboardingDraft["status"], version: n(r.version),
    account_id: sn(r.account_id), shop_id: sn(r.shop_id), committed_at: sn(r.committed_at), welcome_sent_at: sn(r.welcome_sent_at),
    created_at: s(r.created_at), updated_at: s(r.updated_at),
  };
}
