import { forbidden } from "./errors.ts";
import type { Role } from "./types.ts";

export const ROLES: readonly Role[] = ["owner", "manager", "seller"];

/** Sellers never see margins, purchase costs, expenses or profit. */
export const canSeeMargins = (role: Role | null): boolean => role === "owner" || role === "manager";
export const canSetCost = canSeeMargins;
export const canRecordExpense = canSeeMargins;
export const canChangeSettings = canSeeMargins;
export const canCancelAny = canSeeMargins;

export function canManageMember(actor: Role, target: Role): boolean {
  if (actor === "owner") return target !== "owner";
  if (actor === "manager") return target === "seller";
  return false;
}

export function assertCan(allowed: boolean, message: string): void {
  if (!allowed) throw forbidden("forbidden", message);
}

/** Recipients of summaries and alerts: owner and managers. */
export const receivesReports = canSeeMargins;

/**
 * Actions a role may trigger, derived from the rules above (never stored).
 * Menus only: every write re-checks the member's current role when it runs.
 */
/** Platform actions of a Superadmin (ADR-0002); never derived from a shop role. */
export const ADMIN_ACTIONS: readonly string[] = [
  "admin.draft.create", "admin.draft.read", "admin.draft.contact", "admin.draft.lines", "admin.draft.cancel", "admin.draft.commit",
  "admin.welcome.preview", "admin.welcome.send", "admin.plan.grant", "admin.accounts.search",
];

export function allowedActions(role: Role): string[] {
  const staff = canSeeMargins(role);
  return [
    "movement.record", "product.create", "debt.record", "cancel.own", "member.rename_self",
    "stock.read", "debts.read", "sales.read", "summary.read",
    ...(staff ? ["product.cost", "expense.record", "settings.update", "cancel.any", "margins.read"] : []),
    ...ROLES.filter((t) => canManageMember(role, t)).flatMap((t) => [`member.add.${t}`, `member.remove.${t}`, `member.rename.${t}`]),
  ];
}
