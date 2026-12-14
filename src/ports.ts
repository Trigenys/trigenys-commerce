import type {
  Account,
  DayTotals,
  DebtBalance,
  DebtEntry,
  Entitlement,
  Expense,
  Member,
  Movement,
  OnboardingDraft,
  Product,
  ProductSales,
  Shop,
} from "./core/types.ts";

/** One atomic write. A commit applies all operations or none. */
export type WriteOp =
  | { t: "account"; account: Account }
  | { t: "shop"; shop: Shop }
  | { t: "member"; member: Member }
  | { t: "member_remove"; shop_id: string; phone: string; at: string }
  | { t: "member_name"; shop_id: string; phone: string; name: string }
  | { t: "shop_settings"; shop_id: string; summary_time: string }
  | { t: "product"; product: Product }
  | { t: "movement"; movement: Movement }
  | { t: "expense"; expense: Expense }
  | { t: "debt"; entry: DebtEntry }
  | { t: "admin_audit"; entry: AdminAudit }
  /** Insert, or full update of a draft (its version must be the previous one + 1). */
  | { t: "draft"; draft: OnboardingDraft; insert: boolean }
  | { t: "draft_welcome"; draft_id: string; at: string };

/** One line of the append-only Superadmin journal. */
export interface AdminAudit {
  at: string;
  actor_phone: string | null;
  action: string;
  target_account: string | null;
  target_shop: string | null;
  target_draft: string | null;
  request_id: string | null;
  outcome: "ok" | "denied";
}

export interface IdempotencyRecord {
  scope: string;
  request_id: string;
  request_hash: string;
  status: number;
  response: string;
  created_at: string;
}

export interface Membership {
  account_id: string;
  shop_id: string;
  shop_name: string;
  role: Member["role"];
  name: string | null;
}

/** A shop and its active owner's phone (null if it has none), for the Superadmin client search. */
export interface ShopOwner {
  account_id: string;
  shop_id: string;
  shop_name: string;
  owner_phone: string | null;
}

/** Persistence port. Implemented over D1 in production and over node:sqlite in tests. */
export interface Store {
  getIdempotency(scope: string, requestId: string): Promise<IdempotencyRecord | null>;
  /** Applies `ops` and the idempotency record atomically. Returns "conflict" if the key already exists. */
  commit(record: IdempotencyRecord, ops: WriteOp[]): Promise<"ok" | "conflict">;

  getShop(shopId: string): Promise<Shop | null>;
  /** Shops ordered by id, strictly after `after` (keyset page). */
  listShops(after: string, limit: number): Promise<Shop[]>;
  countShops(accountId: string): Promise<number>;
  /** Every shop with its active owner. */
  listShopOwners(): Promise<ShopOwner[]>;
  getMember(shopId: string, phone: string): Promise<Member | null>;
  listMembers(shopId: string): Promise<Member[]>;
  membershipsOf(phone: string): Promise<Membership[]>;

  listProducts(shopId: string): Promise<Product[]>;
  stock(shopId: string): Promise<Map<string, number>>;
  getMovement(movementId: string): Promise<Movement | null>;
  isCancelled(movementId: string): Promise<boolean>;
  movementsBetween(shopId: string, from: string, to: string): Promise<Movement[]>;
  expensesBetween(shopId: string, from: string, to: string): Promise<Expense[]>;
  debtBalances(shopId: string): Promise<DebtBalance[]>;
  /** Daily rows of the materialized totals, ordered by date. */
  dailyTotals(shopId: string, from: string, to: string): Promise<DayTotals[]>;
  /** Sold quantity and sales per product over [from, to] (raw sums; rounding is done in core). */
  productSales(shopId: string, from: string, to: string): Promise<ProductSales[]>;

  /** Inserts the (product, date) alert marker. True if it was newly inserted. */
  claimAlert(productId: string, date: string): Promise<boolean>;
  releaseAlert(productId: string, date: string): Promise<void>;

  getDraft(draftId: string): Promise<OnboardingDraft | null>;
  /** Open drafts (status draft), newest first. */
  listOpenDrafts(limit: number): Promise<OnboardingDraft[]>;

  /** Journals an admin call on its own (a refusal, or a read: nothing else is written). */
  appendAdminAudit(entry: AdminAudit): Promise<void>;
}

export interface NotifyMessage {
  tenant_id: string;
  to: string;
  idempotency_key: string;
  text: string;
  media?: { url: string; mime: string; caption?: string };
  template?: { name: string; params: Record<string, unknown> };
}

export interface NotifyClient {
  send(message: NotifyMessage): Promise<void>;
  /** PUT /v1/tenants/{tenant}/schedules/{shop}: Notify re-reads GET /v1/shops/{shop}/schedule; changed=false when nothing moved. */
  syncSchedule(tenantId: string, shopId: string): Promise<{ changed: boolean; removed?: true }>;
}

export interface EntitlementClient {
  /** null: the account has no subscription yet (404), as opposed to the service being unavailable (throws). */
  get(accountId: string): Promise<Entitlement | null>;
  createTrial(requestId: string, accountId: string): Promise<void>;
  /** Grants a plan without payment (Superadmin). Idempotent on request_id on the Entitlement side. */
  grant(accountId: string, body: PlanGrant): Promise<void>;
}

export interface PlanGrant {
  request_id: string;
  plan: string;
  months: number;
  granted_by: string;
  reason: string;
}

export interface ChartSpec {
  kind: "bar" | "line" | "donut";
  title: string;
  labels: string[];
  series: Array<{ name: string; values: number[] }>;
  unit?: string;
  theme: "light" | "dark";
}

export interface ChartsClient {
  render(requestId: string, spec: ChartSpec): Promise<{ url: string; expires_at: string }>;
}

export interface Clock {
  now(): Date;
}

export interface Ids {
  next(prefix: string): string;
}

export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}
