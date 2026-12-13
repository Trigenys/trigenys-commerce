import { CommerceService, DEFAULT_CONFIG, type Config } from "./app/service.ts";
import { HttpChartsClient, HttpEntitlementClient, HttpNotifyClient } from "./adapters/http-clients.ts";
import { D1Store, type D1Like } from "./adapters/d1-store.ts";
import { createRouter } from "./http/router.ts";
import type { ChartsClient, EntitlementClient, Logger, NotifyClient } from "./ports.ts";

export interface Env {
  DB: D1Like;
  // Variables (wrangler.jsonc)
  NOTIFY_URL?: string;
  ENTITLEMENT_URL?: string;
  CHARTS_URL?: string;
  CANCEL_WINDOW_MINUTES?: string;
  QUIET_START?: string;
  QUIET_END?: string;
  DEFAULT_COUNTRY_CODE?: string;
  ENTITLEMENT_FAIL_MODE?: string;
  /** Superadmin E.164 phones, comma-separated (ADR-0002). Empty: nobody. */
  SUPERADMIN_PHONES?: string;
  IMPORT_MAX_AGE_MONTHS?: string;
  // Secrets (wrangler secret put)
  TOKEN_ELI?: string;
  TOKEN_NOTIFY?: string;
  NOTIFY_TOKEN?: string;
  ENTITLEMENT_TOKEN?: string;
  CHARTS_TOKEN?: string;
}

interface Ctx {
  waitUntil(p: Promise<unknown>): void;
}

export function configFrom(env: Env): Config {
  const minutes = Number(env.CANCEL_WINDOW_MINUTES);
  const maxAge = Number(env.IMPORT_MAX_AGE_MONTHS);
  return {
    cancelWindowMinutes: Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_CONFIG.cancelWindowMinutes,
    quietStart: env.QUIET_START || DEFAULT_CONFIG.quietStart,
    quietEnd: env.QUIET_END || DEFAULT_CONFIG.quietEnd,
    defaultCountryCode: env.DEFAULT_COUNTRY_CODE || DEFAULT_CONFIG.defaultCountryCode,
    entitlementEnabled: Boolean(env.ENTITLEMENT_URL && env.ENTITLEMENT_TOKEN),
    entitlementFailMode: env.ENTITLEMENT_FAIL_MODE === "closed" ? "closed" : "open",
    // Strict E.164 only: a malformed entry grants nothing.
    superadminPhones: (env.SUPERADMIN_PHONES ?? "").split(",").map((p) => p.trim()).filter((p) => /^\+\d{8,15}$/.test(p)),
    importMaxAgeMonths: Number.isInteger(maxAge) && maxAge > 0 ? maxAge : DEFAULT_CONFIG.importMaxAgeMonths,
  };
}

/** Logs one JSON line per event. Phone numbers (even by accident) and bearer tokens are masked. */
export function jsonLogger(sink: (line: string) => void = (l) => console.log(l)): Logger {
  const emit = (level: string, event: string, fields?: Record<string, unknown>) =>
    sink(redact(JSON.stringify({ level, event, ...fields })));
  return {
    info: (e, f) => emit("info", e, f),
    warn: (e, f) => emit("warn", e, f),
    error: (e, f) => emit("error", e, f),
  };
}

export function redact(line: string): string {
  return line
    .replace(/\+(\d{3,4})\d{4,}(\d{2})/g, (_m, head: string, tail: string) => `+${head}••••${tail}`)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ••••");
}

export function buildService(env: Env, ctx: Ctx | null): CommerceService {
  const notify: NotifyClient = env.NOTIFY_URL && env.NOTIFY_TOKEN
    ? new HttpNotifyClient({ baseUrl: env.NOTIFY_URL, token: env.NOTIFY_TOKEN })
    : { send: notConfigured, syncSchedule: notConfigured };
  const entitlement: EntitlementClient = env.ENTITLEMENT_URL && env.ENTITLEMENT_TOKEN
    ? new HttpEntitlementClient({ baseUrl: env.ENTITLEMENT_URL, token: env.ENTITLEMENT_TOKEN })
    : { get: () => Promise.reject(new Error("entitlement non configuré")), createTrial: () => Promise.reject(new Error("entitlement non configuré")), grant: () => Promise.reject(new Error("entitlement non configuré")) };
  const charts: ChartsClient | null = env.CHARTS_URL && env.CHARTS_TOKEN
    ? new HttpChartsClient({ baseUrl: env.CHARTS_URL, token: env.CHARTS_TOKEN })
    : null;

  return new CommerceService({
    store: new D1Store(env.DB),
    notify,
    entitlement,
    charts,
    clock: { now: () => new Date() },
    ids: { next: (prefix) => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}` },
    log: jsonLogger(),
    config: configFrom(env),
    ...(ctx ? { defer: (p: Promise<unknown>) => ctx.waitUntil(p) } : {}),
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
    const handle = createRouter({
      service: buildService(env, ctx),
      tokens: { eli: env.TOKEN_ELI, notify: env.TOKEN_NOTIFY },
      defaultCountryCode: configFrom(env).defaultCountryCode,
      log: jsonLogger(),
      newRequestId: () => `req_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    });
    return handle(request);
  },
};

function notConfigured(): Promise<never> {
  return Promise.reject(new Error("NOTIFY_URL / NOTIFY_TOKEN non configurés"));
}
