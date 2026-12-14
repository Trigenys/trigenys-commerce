import { CommerceService, DEFAULT_CONFIG, type Config } from "../../src/app/service.ts";
import { D1Store } from "../../src/adapters/d1-store.ts";
import { createRouter } from "../../src/http/router.ts";
import type { Entitlement } from "../../src/core/types.ts";
import type { ChartSpec, ChartsClient, EntitlementClient, Logger, NotifyClient, NotifyMessage, PlanGrant } from "../../src/ports.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

export const TOKEN_ELI = "test-token-eli";
export const TOKEN_NOTIFY = "test-token-notify";

export const OWNER = "+237677000001";
export const MANAGER = "+237677000002";
export const SELLER = "+237677000003";
export const STRANGER = "+237677000099";

export class FakeNotify implements NotifyClient {
  sent: NotifyMessage[] = [];
  failWith: Error | null = null;

  async send(m: NotifyMessage): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.sent.push(m);
  }

  /** Like Notify: a PUT re-reads the shop's schedule from Commerce and stores it only when it changed. */
  readSchedule: (shopId: string) => Promise<unknown> = () => Promise.reject(new Error("readSchedule not wired"));
  schedules = new Map<string, string>();
  scheduleCalls: string[] = [];
  scheduleFailWith: Error | null = null;
  scheduleRemoved = false;

  async syncSchedule(tenantId: string, shopId: string): Promise<{ changed: boolean; removed?: true }> {
    this.scheduleCalls.push(`${tenantId}/${shopId}`);
    if (this.scheduleFailWith) throw this.scheduleFailWith;
    if (this.scheduleRemoved) {
      this.schedules.delete(`${tenantId}/${shopId}`);
      return { changed: false, removed: true };
    }
    const value = JSON.stringify(await this.readSchedule(shopId));
    const changed = this.schedules.get(`${tenantId}/${shopId}`) !== value;
    this.schedules.set(`${tenantId}/${shopId}`, value);
    return { changed };
  }
}

export class FakeEntitlement implements EntitlementClient {
  state: Entitlement["state"] = "active";
  charts = false;
  membersMax = 5;
  shopsMax = 2;
  unreachable = false;
  /** true: the account has no subscription yet (Entitlement answers 404) until a trial is created. */
  missing = false;
  trials: Array<{ requestId: string; accountId: string }> = [];

  /** HTTP status Entitlement answers with (e.g. 401): thrown like the HTTP adapter does. */
  rejectWith: number | null = null;

  async get(): Promise<Entitlement | null> {
    if (this.rejectWith !== null) throw Object.assign(new Error(`entitlement -> ${this.rejectWith}`), { status: this.rejectWith });
    if (this.unreachable) throw new Error("réseau");
    if (this.missing) return null;
    return { plan: "pro", state: this.state, ends_at: null, features: { charts: this.charts, members_max: this.membersMax, shops_max: this.shopsMax } };
  }

  async createTrial(requestId: string, accountId: string): Promise<void> {
    if (this.rejectWith !== null) throw Object.assign(new Error(`entitlement -> ${this.rejectWith}`), { status: this.rejectWith });
    if (this.unreachable) throw new Error("réseau");
    this.trials.push({ requestId, accountId });
    this.missing = false;
  }

  grants: Array<{ accountId: string } & PlanGrant> = [];

  async grant(accountId: string, body: PlanGrant): Promise<void> {
    if (this.rejectWith !== null) throw Object.assign(new Error(`entitlement -> ${this.rejectWith}`), { status: this.rejectWith });
    if (this.unreachable) throw new Error("réseau");
    this.grants.push({ accountId, ...body });
  }
}

export class FakeCharts implements ChartsClient {
  specs: ChartSpec[] = [];
  fail = false;
  private byId = new Map<string, string>();

  async render(requestId: string, spec: ChartSpec): Promise<{ url: string; expires_at: string }> {
    if (this.fail) throw new Error("charts down");
    const json = JSON.stringify(spec);
    const seen = this.byId.get(requestId);
    if (seen !== undefined && seen !== json) throw new Error("charts 409 request_id_conflict"); // like the real service
    this.byId.set(requestId, json);
    this.specs.push(spec);
    return { url: `https://charts.example/${requestId}.png`, expires_at: "2026-12-10T00:00:00Z" };
  }
}

export class TestClock {
  current: Date;

  constructor(iso: string) {
    this.current = new Date(iso);
  }

  now(): Date {
    return new Date(this.current);
  }

  set(iso: string): void {
    this.current = new Date(iso);
  }

  advanceMinutes(min: number): void {
    this.current = new Date(this.current.getTime() + min * 60000);
  }
}

export interface Harness {
  d1: SqliteD1;
  notify: FakeNotify;
  entitlement: FakeEntitlement;
  charts: FakeCharts;
  clock: TestClock;
  logs: string[];
  service: CommerceService;
  call: (method: string, path: string, body?: unknown, opts?: { token?: string | null; actor?: string; author?: string }) => Promise<{ status: number; body: any }>;
}

export function makeHarness(overrides: Partial<Config> = {}, startAt = "2026-12-09T10:00:00Z"): Harness {
  const d1 = SqliteD1.withMigrations();
  const notify = new FakeNotify();
  const entitlement = new FakeEntitlement();
  const charts = new FakeCharts();
  const clock = new TestClock(startAt);
  const logs: string[] = [];
  const log: Logger = {
    info: (e, f) => logs.push(JSON.stringify({ e, ...f })),
    warn: (e, f) => logs.push(JSON.stringify({ e, ...f })),
    error: (e, f) => logs.push(JSON.stringify({ e, ...f })),
  };
  let n = 0;
  const config: Config = { ...DEFAULT_CONFIG, entitlementEnabled: true, ...overrides };
  const service = new CommerceService({
    store: new D1Store(d1),
    notify,
    entitlement,
    charts,
    clock,
    ids: { next: (prefix) => `${prefix}_${String(++n).padStart(4, "0")}` },
    log,
    config,
  });
  const handle = createRouter({
    service,
    tokens: { eli: TOKEN_ELI, notify: TOKEN_NOTIFY },
    defaultCountryCode: config.defaultCountryCode,
    log,
    newRequestId: () => "req_test",
  });
  notify.readSchedule = async (shopId) => (await service.getSchedule(shopId)).body;
  const call: Harness["call"] = async (method, path, body, opts = {}) => {
    const headers: Record<string, string> = {};
    const token = opts.token === undefined ? TOKEN_ELI : opts.token;
    if (token) headers["authorization"] = `Bearer ${token}`;
    if (opts.actor) headers["x-actor-phone"] = opts.actor;
    if (opts.author) headers["x-author-phone"] = opts.author;
    const res = await handle(new Request(`https://commerce.test${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    return { status: res.status, body: await res.json() };
  };
  return { d1, notify, entitlement, charts, clock, logs, service, call };
}

/** Creates an account (owner OWNER) with a manager and a seller. Returns ids. */
export async function seedShop(h: Harness): Promise<{ account_id: string; shop_id: string }> {
  const acc = await h.call("POST", "/v1/accounts", { request_id: "seed-acc", owner_phone: OWNER, owner_name: "Awa", shop_name: "Chez Awa" });
  if (acc.status !== 201) throw new Error(`seed account: ${JSON.stringify(acc.body)}`);
  const { account_id, shop_id } = acc.body as { account_id: string; shop_id: string };
  for (const [i, [phone, role]] of ([[MANAGER, "manager"], [SELLER, "seller"]] as const).entries()) {
    const r = await h.call("POST", `/v1/shops/${shop_id}/members`, { request_id: `seed-m${i}`, author_phone: OWNER, phone, role });
    if (r.status !== 201) throw new Error(`seed member: ${JSON.stringify(r.body)}`);
  }
  return { account_id, shop_id };
}

export async function addProduct(h: Harness, shopId: string, p: Record<string, unknown>): Promise<string> {
  const r = await h.call("POST", `/v1/shops/${shopId}/products`, { request_id: `prd-${String(p["name"]).replace(/[^A-Za-z0-9]/g, "")}`, author_phone: OWNER, ...p });
  if (r.status !== 201) throw new Error(`seed product: ${JSON.stringify(r.body)}`);
  return (r.body as { product: { id: string } }).product.id;
}
