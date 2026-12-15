import type { CommerceService, Result } from "../app/service.ts";
import { DomainError } from "../core/errors.ts";
import { safeEqual } from "../core/hash.ts";
import { normalizePhone } from "../core/normalize.ts";
import type { Logger } from "../ports.ts";

export type Caller = "eli" | "notify";

export interface RouterOptions {
  service: CommerceService;
  /** Bearer token per caller. A caller without a token configured can never authenticate. */
  tokens: Record<Caller, string | undefined>;
  defaultCountryCode: string;
  log: Logger;
  newRequestId: () => string;
}

interface Ctx {
  params: string[];
  query: URLSearchParams;
  body: () => Promise<unknown>;
  actor: string | null;
  /** Superadmin reads: X-Author-Phone, checked like author_phone in a write body. */
  author: string | null;
}

interface Route {
  method: "GET" | "POST";
  pattern: RegExp;
  callers: readonly Caller[];
  run: (svc: CommerceService, c: Ctx) => Promise<Result>;
}

const ID = "([A-Za-z0-9_.:+%-]+)";
const ELI = ["eli"] as const;
const NOTIFY = ["notify"] as const;

/** Declarative access table: who may call what. */
export const ROUTES: readonly Route[] = [
  { method: "POST", pattern: re("/v1/accounts"), callers: ELI, run: (s, c) => c.body().then((b) => s.createAccount(b)) },
  { method: "POST", pattern: re(`/v1/accounts/${ID}/shops`), callers: ELI, run: (s, c) => c.body().then((b) => s.createShop(c.params[0]!, b)) },
  { method: "GET", pattern: re(`/v1/members/${ID}`), callers: ELI, run: (s, c) => s.getMemberships(c.params[0]!) },
  // Superadmin (ADR-0002): each command re-checks author_phone against SUPERADMIN_PHONES.
  { method: "POST", pattern: re("/v1/admin/drafts"), callers: ELI, run: (s, c) => c.body().then((b) => s.adminCreateDraft(b)) },
  { method: "GET", pattern: re("/v1/admin/drafts"), callers: ELI, run: (s, c) => s.adminListDrafts(c.author) },
  { method: "GET", pattern: re(`/v1/admin/drafts/${ID}`), callers: ELI, run: (s, c) => s.adminGetDraft(c.params[0]!, c.author) },
  { method: "POST", pattern: re(`/v1/admin/drafts/${ID}/contact`), callers: ELI, run: (s, c) => c.body().then((b) => s.adminDraftContact(c.params[0]!, b)) },
  { method: "POST", pattern: re(`/v1/admin/drafts/${ID}/lines`), callers: ELI, run: (s, c) => c.body().then((b) => s.adminDraftLines(c.params[0]!, b)) },
  { method: "POST", pattern: re(`/v1/admin/drafts/${ID}/cancel`), callers: ELI, run: (s, c) => c.body().then((b) => s.adminCancelDraft(c.params[0]!, b)) },
  { method: "POST", pattern: re(`/v1/admin/drafts/${ID}/commit`), callers: ELI, run: (s, c) => c.body().then((b) => s.adminCommitDraft(c.params[0]!, b)) },
  { method: "GET", pattern: re(`/v1/admin/drafts/${ID}/welcome`), callers: ELI, run: (s, c) => s.adminWelcomePreview(c.params[0]!, c.author) },
  { method: "POST", pattern: re(`/v1/admin/drafts/${ID}/welcome/send`), callers: ELI, run: (s, c) => c.body().then((b) => s.adminWelcomeSend(c.params[0]!, b)) },
  { method: "POST", pattern: re("/v1/admin/accounts/search"), callers: ELI, run: (s, c) => c.body().then((b) => s.adminSearchAccounts(b)) },
  { method: "POST", pattern: re(`/v1/admin/accounts/${ID}/plan`), callers: ELI, run: (s, c) => c.body().then((b) => s.adminGrantPlan(c.params[0]!, b)) },
  { method: "POST", pattern: re(`/v1/shops/${ID}/members`), callers: ELI, run: (s, c) => c.body().then((b) => s.addMember(c.params[0]!, b)) },
  { method: "POST", pattern: re(`/v1/shops/${ID}/members/${ID}/name`), callers: ELI, run: (s, c) => c.body().then((b) => s.setMemberName(c.params[0]!, c.params[1]!, b)) },
  { method: "POST", pattern: re(`/v1/shops/${ID}/members/${ID}/remove`), callers: ELI, run: (s, c) => c.body().then((b) => s.removeMember(c.params[0]!, c.params[1]!, b)) },
  { method: "POST", pattern: re(`/v1/shops/${ID}/settings`), callers: ELI, run: (s, c) => c.body().then((b) => s.updateSettings(c.params[0]!, b)) },
  { method: "POST", pattern: re(`/v1/shops/${ID}/products`), callers: ELI, run: (s, c) => c.body().then((b) => s.createProduct(c.params[0]!, b)) },
  { method: "POST", pattern: re(`/v1/shops/${ID}/movements`), callers: ELI, run: (s, c) => c.body().then((b) => s.recordMovement(c.params[0]!, b)) },
  { method: "POST", pattern: re(`/v1/shops/${ID}/movements/${ID}/cancel`), callers: ELI, run: (s, c) => c.body().then((b) => s.cancelMovement(c.params[0]!, c.params[1]!, b)) },
  { method: "POST", pattern: re(`/v1/shops/${ID}/expenses`), callers: ELI, run: (s, c) => c.body().then((b) => s.recordExpense(c.params[0]!, b)) },
  { method: "POST", pattern: re(`/v1/shops/${ID}/debts`), callers: ELI, run: (s, c) => c.body().then((b) => s.recordDebt(c.params[0]!, b)) },
  { method: "GET", pattern: re(`/v1/shops/${ID}/debts`), callers: ELI, run: (s, c) => s.listDebts(c.params[0]!) },
  { method: "GET", pattern: re(`/v1/shops/${ID}/stock`), callers: ELI, run: (s, c) => s.getStock(c.params[0]!, c.query.get("q")) },
  { method: "GET", pattern: re(`/v1/shops/${ID}/summary`), callers: ELI, run: (s, c) => s.getSummary(c.params[0]!, c.query.get("period"), c.query.get("date"), c.actor) },
  { method: "GET", pattern: re(`/v1/shops/${ID}/sales`), callers: ELI, run: (s, c) => s.listSales(c.params[0]!, c.query.get("period"), c.query.get("date"), c.query.get("seller"), c.query.get("product"), c.actor) },
  { method: "POST", pattern: re("/v1/jobs/summary"), callers: NOTIFY, run: (s, c) => c.body().then((b) => s.runSummaryJob(b)) },
  { method: "GET", pattern: re(`/v1/shops/${ID}/schedule`), callers: NOTIFY, run: (s, c) => s.getSchedule(c.params[0]!) },
  { method: "POST", pattern: re("/v1/jobs/schedules/sync"), callers: NOTIFY, run: (s, c) => s.syncAllSchedules(c.query.get("after"), c.query.get("limit")) },
];

function re(path: string): RegExp {
  return new RegExp(`^${path}$`);
}

const MAX_BODY_BYTES = 64 * 1024;

export function createRouter(o: RouterOptions): (req: Request) => Promise<Response> {
  return async (req) => {
    const requestId = clean(req.headers.get("x-request-id")) ?? o.newRequestId();
    const url = new URL(req.url);
    const started = Date.now();
    let res: Response;
    try {
      res = await dispatch(o, req, url);
    } catch (e) {
      res = errorResponse(e, o.log, requestId);
    }
    res.headers.set("x-request-id", requestId);
    o.log.info("request", { request_id: requestId, method: req.method, route: routeLabel(url.pathname), status: res.status, ms: Date.now() - started });
    return res;
  };
}

async function dispatch(o: RouterOptions, req: Request, url: URL): Promise<Response> {
  if (url.pathname === "/health" && req.method === "GET") return json(200, { ok: true });

  const matches = ROUTES.map((r) => ({ r, m: r.pattern.exec(url.pathname) })).filter((x) => x.m !== null);
  if (matches.length === 0) throw new DomainError("not_found", 404, "Route inconnue.");
  const hit = matches.find((x) => x.r.method === req.method);
  if (!hit) throw new DomainError("method_not_allowed", 405, "Méthode non autorisée.");

  const caller = authenticate(req, o.tokens);
  if (!caller) throw new DomainError("unauthorized", 401, "Jeton manquant ou invalide.");
  if (!hit.r.callers.includes(caller)) throw new DomainError("forbidden", 403, "Ce jeton n'a pas accès à cette route.");

  const params = (hit.m as RegExpExecArray).slice(1).map((p) => decodeSafe(p));
  const actorRaw = clean(req.headers.get("x-actor-phone"));
  const ctx: Ctx = {
    params,
    query: url.searchParams,
    actor: actorRaw ? normalizePhone(actorRaw, o.defaultCountryCode) : null,
    author: clean(req.headers.get("x-author-phone")),
    body: () => readJson(req),
  };
  const out = await hit.r.run(o.service, ctx);
  return json(out.status, out.body);
}

function authenticate(req: Request, tokens: Record<Caller, string | undefined>): Caller | null {
  const header = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) return null;
  const presented = m[1]!.trim();
  let found: Caller | null = null;
  // Compare against every configured token (no early exit) to keep timing uniform.
  for (const caller of Object.keys(tokens) as Caller[]) {
    const expected = tokens[caller];
    if (expected && safeEqual(presented, expected)) found = caller;
  }
  return found;
}

async function readJson(req: Request): Promise<unknown> {
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    throw new DomainError("payload_too_large", 413, "Corps de requête trop volumineux.");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DomainError("invalid_request", 400, "Corps JSON invalide.");
  }
}

function errorResponse(e: unknown, log: Logger, requestId: string): Response {
  if (e instanceof DomainError) {
    return json(e.status, { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } });
  }
  // Never echo internals: log the type only, the message may contain data.
  log.error("unhandled", { request_id: requestId, type: e instanceof Error ? e.name : typeof e });
  return json(500, { error: { code: "internal_error", message: "Erreur interne." } });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

function clean(v: string | null): string | null {
  const t = v?.trim();
  return t && t.length <= 128 ? t : null;
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new DomainError("invalid_request", 400, "Identifiant invalide.");
  }
}

/** Log label without identifiers or phone numbers. */
function routeLabel(path: string): string {
  return path
    .replace(/\/members\/[^/]+/, "/members/:phone")
    .replace(/\/(shops|accounts)\/[^/]+/, "/$1/:id")
    .replace(/\/movements\/[^/]+/, "/movements/:id");
}
