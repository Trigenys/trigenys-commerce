import type { Entitlement } from "../core/types.ts";
import type { ChartSpec, ChartsClient, EntitlementClient, NotifyClient, NotifyMessage, PlanGrant } from "../ports.ts";

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface ClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetch?: FetchLike;
}

/** Error that never carries the response body or the token: only the service name, route and status. */
export class UpstreamError extends Error {
  readonly service: string;
  readonly status: number;

  constructor(service: string, route: string, status: number) {
    super(`${service} ${route} -> ${status === 0 ? "réseau" : status}`);
    this.name = "UpstreamError";
    this.service = service;
    this.status = status;
  }
}

class Http {
  private readonly o: ClientOptions;
  private readonly service: string;

  constructor(service: string, o: ClientOptions) {
    this.service = service;
    this.o = o;
  }

  async call(method: "GET" | "POST" | "PUT", path: string, requestId: string, body?: unknown): Promise<unknown> {
    const doFetch: FetchLike = this.o.fetch ?? ((u, i) => fetch(u, i));
    const base = this.o.baseUrl.replace(/\/+$/, "");
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.o.token}`,
          "x-request-id": requestId,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 8000),
      });
    } catch {
      throw new UpstreamError(this.service, `${method} ${routeOf(path)}`, 0);
    }
    if (!res.ok) throw new UpstreamError(this.service, `${method} ${routeOf(path)}`, res.status);
    const text = await res.text();
    return text ? (JSON.parse(text) as unknown) : null;
  }
}

/** Route without identifiers, safe to log. */
function routeOf(path: string): string {
  return path.replace(/\/entitlements\/[^/?]+/, "/entitlements/:account_id").replace(/\/tenants\/[^/]+\/schedules\/[^/]+/, "/tenants/:id/schedules/:shop");
}

export class HttpNotifyClient implements NotifyClient {
  private readonly http: Http;

  constructor(o: ClientOptions) {
    this.http = new Http("notify", o);
  }

  async send(m: NotifyMessage): Promise<void> {
    // Contract §4. Notify de-duplicates on idempotency_key, so a retry is harmless.
    await this.http.call("POST", "/v1/messages", m.idempotency_key, {
      tenant_id: m.tenant_id,
      to: m.to,
      idempotency_key: m.idempotency_key,
      text: m.text,
      ...(m.media ? { media: m.media } : {}),
      ...(m.template ? { template: m.template } : {}),
    });
  }

  async syncSchedule(tenantId: string, shopId: string): Promise<{ changed: boolean; removed?: true }> {
    const path = `/v1/tenants/${encodeURIComponent(tenantId)}/schedules/${encodeURIComponent(shopId)}`;
    const body = (await this.http.call("PUT", path, `schedule:${shopId}`)) as { changed?: unknown; removed?: unknown } | null;
    // Notify drops its row when Commerce answers shop_not_found: a stored-nothing outcome, never "unchanged".
    if (body?.removed === true) return { changed: false, removed: true };
    if (typeof body?.changed !== "boolean") throw new Error("notify_schedule_not_stored");
    return { changed: body.changed };
  }
}

const STATES = new Set(["trial", "active", "reminder", "read_only", "dormant"]);

export class HttpEntitlementClient implements EntitlementClient {
  private readonly http: Http;

  constructor(o: ClientOptions) {
    this.http = new Http("entitlement", o);
  }

  async get(accountId: string): Promise<Entitlement | null> {
    let raw: Record<string, unknown> | null;
    try {
      raw = (await this.http.call("GET", `/v1/entitlements/${encodeURIComponent(accountId)}`, `ent-get:${accountId}`)) as Record<string, unknown> | null;
    } catch (e) {
      if (e instanceof UpstreamError && e.status === 404) return null;
      throw e;
    }
    const features = (raw?.["features"] ?? {}) as Record<string, unknown>;
    const state = String(raw?.["state"]);
    if (!STATES.has(state)) throw new UpstreamError("entitlement", "GET /v1/entitlements/:account_id", 502);
    return {
      plan: String(raw?.["plan"] ?? ""),
      state: state as Entitlement["state"],
      ends_at: raw?.["ends_at"] == null ? null : String(raw["ends_at"]),
      features: {
        charts: features["charts"] === true,
        members_max: Number(features["members_max"] ?? 1),
        shops_max: Number(features["shops_max"] ?? 1),
      },
    };
  }

  async createTrial(requestId: string, accountId: string): Promise<void> {
    await this.http.call("POST", "/v1/entitlements", requestId, { request_id: requestId, account_id: accountId });
  }

  async grant(accountId: string, body: PlanGrant): Promise<void> {
    await this.http.call("POST", `/v1/entitlements/${encodeURIComponent(accountId)}/grant`, body.request_id, body);
  }
}

export class HttpChartsClient implements ChartsClient {
  private readonly http: Http;

  constructor(o: ClientOptions) {
    this.http = new Http("charts", o);
  }

  async render(requestId: string, spec: ChartSpec): Promise<{ url: string; expires_at: string }> {
    const raw = (await this.http.call("POST", "/v1/render", requestId, { request_id: requestId, spec })) as Record<string, unknown> | null;
    const url = raw?.["url"];
    if (typeof url !== "string" || !url.startsWith("https://")) throw new UpstreamError("charts", "POST /v1/render", 502);
    return { url, expires_at: String(raw?.["expires_at"] ?? "") };
  }
}
