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
