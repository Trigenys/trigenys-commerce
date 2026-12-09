import { isIsoDate, isIsoInstant, PERIODS, type Period } from "./dates.ts";
import { badRequest } from "./errors.ts";
import { normalizePhone } from "./normalize.ts";
import { ROLES } from "./roles.ts";
import type { DebtDirection, MovementType, Role } from "./types.ts";

type Obj = Record<string, unknown>;

export function asObject(v: unknown): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw badRequest("Le corps doit être un objet JSON.");
  return v as Obj;
}

export function str(o: Obj, key: string, opts: { max?: number; optional?: boolean } = {}): string {
  const v = o[key];
  if (v === undefined || v === null || v === "") {
    if (opts.optional) return "";
    throw badRequest(`Champ « ${key} » requis.`, { field: key });
  }
  if (typeof v !== "string") throw badRequest(`Champ « ${key} » : texte attendu.`, { field: key });
  const s = v.trim();
  if (!s && !opts.optional) throw badRequest(`Champ « ${key} » requis.`, { field: key });
  if (s.length > (opts.max ?? 200)) throw badRequest(`Champ « ${key} » trop long.`, { field: key });
  return s;
}

export function optStr(o: Obj, key: string, max = 200): string | null {
  const s = str(o, key, { optional: true, max });
  return s === "" ? null : s;
}

export function requestId(o: Obj): string {
  const id = str(o, "request_id", { max: 120 });
  if (!/^[\w.:\-]+$/.test(id)) throw badRequest("« request_id » : caractères autorisés lettres, chiffres, . : _ -", { field: "request_id" });
  return id;
}

function numeric(o: Obj, key: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isFinite(v)) throw badRequest(`Champ « ${key} » : nombre attendu.`, { field: key });
  return v;
}

/** Integer XAF amount, > 0 unless allowZero. */
export function xaf(o: Obj, key: string, allowZero = false): number {
  const n = numeric(o, key);
  if (!Number.isInteger(n) || n < 0 || (!allowZero && n === 0) || n > 1_000_000_000) {
    throw badRequest(`Champ « ${key} » : montant entier en XAF attendu.`, { field: key });
  }
  return n;
}

export function optXaf(o: Obj, key: string): number | null {
  return o[key] === undefined || o[key] === null ? null : xaf(o, key, true);
}

export function qty(o: Obj, key: string, allowZero = false): number {
  const n = numeric(o, key);
  const scaled = Math.round(n * 1000);
  if (Math.abs(scaled / 1000 - n) > 1e-9 || n < 0 || (!allowZero && n === 0) || n > 1_000_000) {
    throw badRequest(`Champ « ${key} » : quantité positive (3 décimales max).`, { field: key });
  }
  return n;
}

export function optQty(o: Obj, key: string): number | null {
  return o[key] === undefined || o[key] === null ? null : qty(o, key, true);
}

export function phone(o: Obj, key: string, defaultCountryCode: string): string {
  const p = normalizePhone(str(o, key, { max: 30 }), defaultCountryCode);
  if (!p) throw badRequest(`Champ « ${key} » : numéro de téléphone invalide.`, { field: key });
  return p;
}

export function optPhone(o: Obj, key: string, cc: string): string | null {
  return o[key] === undefined || o[key] === null || o[key] === "" ? null : phone(o, key, cc);
}

export function oneOf<T extends string>(o: Obj, key: string, allowed: readonly T[]): T {
  const v = str(o, key);
  if (!(allowed as readonly string[]).includes(v)) {
    throw badRequest(`Champ « ${key} » : valeur parmi ${allowed.join(", ")}.`, { field: key });
  }
  return v as T;
}

export const MOVEMENT_TYPES: readonly MovementType[] = ["in", "out", "loss", "adjust"];
export const DIRECTIONS: readonly DebtDirection[] = ["owed_to_us", "we_owe"];

export const role = (o: Obj, key = "role"): Role => oneOf(o, key, ROLES);
export const period = (v: string | null): Period => {
  if (!v || !(PERIODS as readonly string[]).includes(v)) throw badRequest("« period » : day, week ou month.", { field: "period" });
  return v as Period;
};

export function isoDate(v: string | null | undefined, key = "date"): string {
  if (!v || !isIsoDate(v)) throw badRequest(`« ${key} » : date AAAA-MM-JJ attendue.`, { field: key });
  return v;
}

export function optInstant(o: Obj, key: string): string | null {
  const v = o[key];
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !isIsoInstant(v)) throw badRequest(`« ${key} » : date ISO 8601 avec fuseau attendue.`, { field: key });
  return v;
}

export function time(o: Obj, key: string): string {
  const v = str(o, key);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw badRequest(`« ${key} » : heure HH:MM attendue.`, { field: key });
  return v;
}

export function stringList(o: Obj, key: string, maxItems = 20): string[] {
  const v = o[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > maxItems || v.some((x) => typeof x !== "string" || x.length > 100)) {
    throw badRequest(`« ${key} » : liste de textes attendue.`, { field: key });
  }
  return v.map((x: string) => x.trim()).filter(Boolean);
}

/** Deterministic JSON (sorted keys) for request hashing. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Obj;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
