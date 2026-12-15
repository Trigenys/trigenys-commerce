/** Domain types shared by core, ports and adapters. Amounts are integer XAF. */

export type Role = "owner" | "manager" | "seller";
export type MovementType = "in" | "out" | "loss" | "adjust";
export type DebtDirection = "owed_to_us" | "we_owe";
export type EntitlementState = "trial" | "active" | "reminder" | "read_only" | "dormant";

export interface Account {
  id: string;
  created_at: string;
}

export interface Shop {
  id: string;
  account_id: string;
  name: string;
  summary_time: string; // HH:MM, local time
  timezone: string;
  created_at: string;
}

export interface Member {
  shop_id: string;
  phone: string;
  name: string | null;
  role: Role;
  created_at: string;
  removed_at: string | null;
}

export interface Product {
  id: string;
  shop_id: string;
  name: string;
  name_key: string;
  unit: string;
  price: number | null;
  cost: number | null;
  threshold: number | null;
  /** Normalised keys of the name and of every alias. */
  keys: string[];
  aliases: string[];
  created_at: string;
}

/** Append-only journal row. `qty` is a signed stock delta. */
export interface Movement {
  id: string;
  shop_id: string;
  product_id: string;
  type: MovementType;
  qty: number;
  unit_price: number | null;
  unit_cost: number | null;
  author_phone: string;
  source: string;
  occurred_at: string;
  business_date: string;
  batch_id: string;
  cancels_id: string | null;
  /** Client nommé à la vente, sinon null. */
  customer: string | null;
  created_at: string;
}

export interface Expense {
  id: string;
  shop_id: string;
  amount: number;
  label: string;
  category: string;
  author_phone: string | null;
  occurred_at: string;
  business_date: string;
  /** "onboarding" for lines imported from a Superadmin draft; absent otherwise. */
  source?: string | null;
}

export interface DebtEntry {
  id: string;
  shop_id: string;
  who: string;
  who_key: string;
  direction: DebtDirection;
  kind: "new" | "repayment";
  amount: number;
  author_phone: string | null;
  created_at: string;
  business_date: string;
  source?: string | null;
}

export interface DebtBalance {
  who: string;
  direction: DebtDirection;
  balance: number;
}

/** One row of the materialized daily totals (ADR-0001): raw signed sums of one shop's business day. */
export interface DayTotals {
  business_date: string; sales: number; cogs: number; unknown_cost_sales: number; unknown_cost_count: number;
  purchases: number; losses: number; unknown_cost_losses: number; missing_prices: number; sales_count: number;
  expenses: number; movement_rows: number; out_rows: number; expense_rows: number;
}

export interface ProductSales { product_id: string; qty: number; sales: number }

export interface Entitlement {
  plan: string;
  state: EntitlementState;
  ends_at: string | null;
  features: { charts: boolean; members_max: number; shops_max: number };
}

export interface StockLine {
  product_id: string;
  name: string;
  qty: number;
  unit: string;
  threshold: number | null;
  below_threshold: boolean;
  /** Stock below zero: more went out than was recorded in. To check. */
  negative: boolean;
}

/** One line of a Superadmin onboarding draft, validated on entry (ADR-0002, drafts). */
export type DraftLine = { id: string } & (
  | { type: "product"; name: string; aliases: string[]; unit: string; price: number | null; cost: number | null; threshold: number | null; stock: number | null }
  | { type: "sale"; date: string; product: string; qty: number; unit_price: number }
  | { type: "purchase"; date: string; product: string; qty: number; unit_cost: number }
  | { type: "expense"; date: string; amount: number; label: string; category: string | null }
  | { type: "debt"; who: string; direction: DebtDirection; amount: number; date: string }
  | { type: "member"; phone: string; name: string | null; role: "manager" | "seller" }
);

export interface OnboardingDraft {
  id: string;
  created_by: string;
  owner_phone: string | null;
  owner_name: string | null;
  shop_name: string;
  lines: DraftLine[];
  /** Next line number: ids are never reused. */
  next_line: number;
  status: "draft" | "committed" | "cancelled";
  version: number;
  account_id: string | null;
  shop_id: string | null;
  committed_at: string | null;
  welcome_sent_at: string | null;
  created_at: string;
  updated_at: string;
}
