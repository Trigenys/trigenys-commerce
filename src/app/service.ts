import { classifyExpense } from "../core/categories.ts";
import { composeStockAlert, composeSummary, composeWelcome, stockAlertTemplateParams, summaryTemplateParams } from "../core/compose.ts";
import { addMonths, businessDate, inQuietHours, localTime, periodLabel, periodRange, previousPeriodRange, type Period } from "../core/dates.ts";
import { DomainError, badRequest, forbidden, notFound } from "../core/errors.ts";
import { sha256Hex } from "../core/hash.ts";
import { closestCandidates, maskPhone, nameKey, normalizePhone } from "../core/normalize.ts";
import { lineTotal } from "../core/money.ts";
import { ADMIN_ACTIONS, allowedActions, assertCan, canCancelAny, canChangeSettings, canManageMember, canRecordExpense, canSeeMargins, canSetCost, receivesReports } from "../core/roles.ts";
import { assertQtyFitsUnit, crossesThreshold, deltaFor, resolveProduct, round3, sameUnit, stockLine, unknownProductError } from "../core/stock.ts";
import { draftCatalogue, draftProblems, draftSummary, expenseCategory, MAX_DRAFT_LINES, type DraftLineInput, type ProductLine } from "../core/onboarding.ts";
import { figuresFromProjections, type SummaryFigures } from "../core/summary.ts";
import type { DebtEntry, DraftLine, Entitlement, Expense, Member, Movement, OnboardingDraft, Product, Role, Shop } from "../core/types.ts";
import * as v from "../core/validation.ts";
import type { AdminAudit, ChartSpec, ChartsClient, Clock, EntitlementClient, Ids, IdempotencyRecord, Logger, NotifyClient, Store, WriteOp } from "../ports.ts";

export interface Config {
  cancelWindowMinutes: number;
  quietStart: string;
  quietEnd: string;
  defaultCountryCode: string;
  /** When false, entitlement is not consulted (ENTITLEMENT_URL unset). */
  entitlementEnabled: boolean;
  /** Behaviour when the entitlement service is unreachable. */
  entitlementFailMode: "open" | "closed";
  /** Platform Superadmin phones (E.164), from server config only (ADR-0002). */
  superadminPhones: readonly string[];
  /** Oldest history a Superadmin draft may import, in months (IMPORT_MAX_AGE_MONTHS). */
  importMaxAgeMonths: number;
}

export const DEFAULT_CONFIG: Config = {
  cancelWindowMinutes: 10,
  quietStart: "21:30",
  quietEnd: "07:00",
  defaultCountryCode: "237",
  entitlementEnabled: false,
  entitlementFailMode: "open",
  superadminPhones: [],
  importMaxAgeMonths: 24,
};

export interface Deps {
  store: Store;
  notify: NotifyClient;
  entitlement: EntitlementClient;
  charts: ChartsClient | null;
  clock: Clock;
  ids: Ids;
  log: Logger;
  config: Config;
  /** Runs side effects (alerts) after the response, e.g. ctx.waitUntil. Awaited inline when absent. */
  defer?: (p: Promise<unknown>) => void;
}

export interface Result {
  status: number;
  body: Record<string, unknown>;
}

type Body = Record<string, unknown>;

interface Outcome {
  status: number;
  body: Body;
  ops: WriteOp[];
  after?: () => Promise<void>;
}

export class CommerceService {
  private readonly d: Deps;

  constructor(deps: Deps) {
    this.d = deps;
  }

  // ───────────────────────── idempotence ─────────────────────────

  private async idempotent(scope: string, requestId: string, cmd: unknown, run: () => Promise<Outcome>): Promise<Result> {
    const hash = await sha256Hex(`${scope}|${v.stableStringify(cmd)}`);
    const replay = await this.replayOf(scope, requestId, hash);
    if (replay) return replay;

    const out = await run();
    const record: IdempotencyRecord = {
      scope,
      request_id: requestId,
      request_hash: hash,
      status: out.status,
      response: JSON.stringify(out.body),
      created_at: this.d.clock.now().toISOString(),
    };
    const committed = await this.d.store.commit(record, out.ops);
    if (committed === "conflict") {
      const raced = await this.replayOf(scope, requestId, hash);
      if (raced) return raced;
      throw new DomainError("idempotency_conflict", 409, "Ce request_id est déjà utilisé avec un contenu différent.");
    }
    if (out.after) await this.runAfter(out.after);
    return { status: out.status, body: out.body };
  }

  private async replayOf(scope: string, requestId: string, hash: string): Promise<Result | null> {
    const rec = await this.d.store.getIdempotency(scope, requestId);
    if (!rec) return null;
    if (rec.request_hash !== hash) {
      throw new DomainError("idempotency_conflict", 409, "Ce request_id est déjà utilisé avec un contenu différent.");
    }
    return { status: 200, body: { ...(JSON.parse(rec.response) as Body), duplicate: true } };
  }

  private async runAfter(fn: () => Promise<void>): Promise<void> {
    const task = fn().catch((e: unknown) => this.d.log.error("after_hook_failed", { error: errMsg(e) }));
    if (this.d.defer) this.d.defer(task);
    else await task;
  }

  // ───────────────────────── gardes ─────────────────────────

  private async loadShop(shopId: string): Promise<Shop> {
    const shop = await this.d.store.getShop(shopId);
    if (!shop) throw notFound("shop_not_found", "Boutique inconnue.");
    return shop;
  }

  private async entitlementOf(accountId: string): Promise<Entitlement | null> {
    if (!this.d.config.entitlementEnabled) return null;
    try {
      const ent = await this.d.entitlement.get(accountId);
      if (ent) return ent;
      // No subscription (e.g. account opened before the wiring, or trial creation failed): start the
      // trial now so open mode never means free access forever. Entitlement keeps an existing one as is.
      await this.d.entitlement.createTrial(`trial:${accountId}`, accountId);
      const created = await this.d.entitlement.get(accountId);
      if (!created) throw new Error("abonnement absent après création de l'essai");
      return created;
    } catch (e) {
      this.entitlementFailure(e, "entitlement_unavailable", accountId, "Abonnement impossible à vérifier pour le moment.");
      return null;
    }
  }

  /** Logs an Entitlement failure, then throws 503 unless it is a temporary outage (network, 429, 5xx) in open mode. */
  private entitlementFailure(e: unknown, event: string, accountId: string, message: string): void {
    this.d.log.warn(event, { account_id: accountId, error: errMsg(e) });
    // A 4xx other than 429 (bad token, forbidden, missing route) is a misconfiguration, not an outage: it never opens access.
    const status = (e as { status?: unknown }).status;
    const rejected = typeof status === "number" && status >= 400 && status < 500 && status !== 429;
    if (rejected || this.d.config.entitlementFailMode === "closed") throw new DomainError("entitlement_unavailable", 503, message);
  }

  private async writableShop(shopId: string): Promise<{ shop: Shop; ent: Entitlement | null }> {
    const shop = await this.loadShop(shopId);
    const ent = await this.entitlementOf(shop.account_id);
    if (ent && (ent.state === "read_only" || ent.state === "dormant")) {
      throw forbidden("read_only", "Abonnement terminé : la consultation reste possible, pas les ajouts.");
    }
    return { shop, ent };
  }

  private async requireMember(shopId: string, phone: string): Promise<Member> {
    const m = await this.d.store.getMember(shopId, phone);
    if (!m || m.removed_at) throw forbidden("not_member", "Ce numéro n'est pas membre de la boutique.");
    return m;
  }

  /** Role of an optional reader. No actor means the least-privileged (seller) view. */
  private async readerRole(shopId: string, actorPhone: string | null): Promise<Role | null> {
    if (!actorPhone) return null;
    const m = await this.d.store.getMember(shopId, actorPhone);
    return m && !m.removed_at ? m.role : null;
  }

  private phone(o: Body, key: string): string {
    return v.phone(o, key, this.d.config.defaultCountryCode);
  }

  private now(): Date {
    return this.d.clock.now();
  }

  // ───────────────────────── comptes ─────────────────────────

  async getMemberships(rawPhone: string): Promise<Result> {
    const phone = v.phone({ phone: decodeURIComponent(rawPhone) }, "phone", this.d.config.defaultCountryCode);
    const list = await this.d.store.membershipsOf(phone);
    const first = list[0];
    if (!first) {
      // A Superadmin may own no shop: Eli still needs to know the platform role.
      if (this.isSuperadmin(phone)) return { status: 200, body: { superadmin: true, admin_actions: ADMIN_ACTIONS, shops: [] } };
      throw notFound("unknown_member", "Numéro inconnu.");
    }
    const shops = list.map((m) => ({ ...m, actions: allowedActions(m.role) }));
    return {
      status: 200,
      body: {
        account_id: first.account_id, shop_id: first.shop_id, role: first.role, name: first.name, actions: allowedActions(first.role), shops,
        // Fields absent for everyone else: the shape of a non-Superadmin answer does not change.
        ...(this.isSuperadmin(phone) ? { superadmin: true, admin_actions: ADMIN_ACTIONS } : {}),
      },
    };
  }

  async createAccount(raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const cmd = {
      owner_phone: this.phone(o, "owner_phone"),
      owner_name: v.optStr(o, "owner_name", 80),
      shop_name: v.str(o, "shop_name", { max: 80 }),
    };
    return this.idempotent("account", requestId, cmd, () => this.openAccount(requestId, cmd));
  }

  private async openAccount(requestId: string, cmd: { owner_phone: string; owner_name: string | null; shop_name: string }): Promise<Outcome> {
    // Deterministic ids: a retried request re-uses the same account for the entitlement call.
    const seed = await sha256Hex(`account:${requestId}`);
    const accountId = `acc_${seed.slice(0, 20)}`;
    const shopId = `shop_${seed.slice(20, 40)}`;
    const at = this.now().toISOString();

    let trialCreated = false;
    if (this.d.config.entitlementEnabled) {
      try {
        await this.d.entitlement.createTrial(requestId, accountId);
        trialCreated = true;
      } catch (e) {
        this.entitlementFailure(e, "trial_creation_failed", accountId, "Essai impossible à créer pour le moment.");
      }
    }
    return {
      status: 201,
      body: { account_id: accountId, shop_id: shopId, role: "owner", trial_created: trialCreated },
      ops: [
        { t: "account", account: { id: accountId, created_at: at } },
        { t: "shop", shop: { id: shopId, account_id: accountId, name: cmd.shop_name, summary_time: "20:00", timezone: "Africa/Douala", created_at: at } },
        { t: "member", member: { shop_id: shopId, phone: cmd.owner_phone, name: cmd.owner_name, role: "owner", created_at: at, removed_at: null } },
      ],
      after: this.scheduleSync(accountId, shopId),
    };
  }

  async createShop(accountId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const cmd = { author_phone: this.phone(o, "author_phone"), name: v.str(o, "name", { max: 80 }) };
    return this.idempotent(`shop:${accountId}`, requestId, cmd, async () => {
      const owned = (await this.d.store.membershipsOf(cmd.author_phone)).find((m) => m.account_id === accountId && m.role === "owner");
      if (!owned) throw forbidden("not_member", "Seul le patron du compte peut ajouter une boutique.");
      const ent = await this.entitlementOf(accountId);
      if (ent && (ent.state === "read_only" || ent.state === "dormant")) throw forbidden("read_only", "Abonnement terminé.");
      if (ent && (await this.d.store.countShops(accountId)) >= ent.features.shops_max) {
        throw forbidden("limit_reached", "Nombre maximum de boutiques atteint pour votre formule.");
      }
      const at = this.now().toISOString();
      const shopId = this.d.ids.next("shop");
      return {
        status: 201,
        body: { shop_id: shopId },
        ops: [
          { t: "shop", shop: { id: shopId, account_id: accountId, name: cmd.name, summary_time: "20:00", timezone: "Africa/Douala", created_at: at } },
          { t: "member", member: { shop_id: shopId, phone: cmd.author_phone, name: null, role: "owner", created_at: at, removed_at: null } },
        ],
        after: this.scheduleSync(accountId, shopId),
      };
    });
  }

  // ───────────────────────── Superadmin (ADR-0002) ─────────────────────────

  private isSuperadmin(phone: string | null): boolean {
    return phone !== null && this.d.config.superadminPhones.includes(phone);
  }

  /**
   * Re-checks the platform role on every admin command. A refusal is journaled on its own
   * (the command writes nothing else) and answered 403; an unreadable author is refused too.
   */
  private async adminActor(o: Body, action: string, target: AuditTarget): Promise<string> {
    let phone: string | null = null;
    try {
      phone = this.phone(o, "author_phone");
    } catch {
      // Unreadable author: refused below like any other non-Superadmin.
    }
    if (this.isSuperadmin(phone)) return phone!;
    const rid = typeof o["request_id"] === "string" ? o["request_id"].slice(0, 100) : null;
    await this.d.store.appendAdminAudit(this.auditEntry(phone, action, target, rid, "denied"));
    this.d.log.warn("admin_denied", { action, actor: phone ? maskPhone(phone) : null });
    throw forbidden("not_superadmin", "Action réservée au Superadmin de la plateforme.");
  }

  private auditEntry(actor: string | null, action: string, target: AuditTarget, requestId: string | null, outcome: AdminAudit["outcome"]): AdminAudit {
    return {
      at: this.now().toISOString(), actor_phone: actor, action, target_account: target.account ?? null, target_shop: target.shop ?? null,
      target_draft: target.draft ?? null, request_id: requestId, outcome,
    };
  }

  private auditOp(actor: string, action: string, target: AuditTarget, requestId: string): WriteOp {
    return { t: "admin_audit", entry: this.auditEntry(actor, action, target, requestId, "ok") };
  }

  // ── brouillons d'inscription : rien n'existe avant le commit ──

  private async loadDraft(draftId: string): Promise<OnboardingDraft> {
    const d = await this.d.store.getDraft(draftId);
    if (!d) throw notFound("unknown_draft", "Brouillon introuvable.");
    return d;
  }

  private draftTarget(d: OnboardingDraft): AuditTarget {
    return { draft: d.id, ...(d.account_id ? { account: d.account_id } : {}), ...(d.shop_id ? { shop: d.shop_id } : {}) };
  }

  private recap(d: OnboardingDraft): Body {
    return {
      draft_id: d.id, status: d.status, version: d.version, owner_phone: d.owner_phone, owner_name: d.owner_name, shop_name: d.shop_name,
      lines: d.lines, summary: draftSummary(d.lines), problems: draftProblems(d),
      ...(d.status === "committed" ? { committed: { account_id: d.account_id, shop_id: d.shop_id, committed_at: d.committed_at } } : {}),
    };
  }

  /** The owner of a shop already has an account: a draft would open a second one. */
  private async assertNoAccount(phone: string): Promise<void> {
    if ((await this.d.store.membershipsOf(phone)).some((m) => m.role === "owner")) {
      throw new DomainError("owner_has_account", 409, "Ce numéro possède déjà un compte.");
    }
  }

  /** Dates of imported history: not in the future (shop time) nor older than IMPORT_MAX_AGE_MONTHS. */
  private importDate(o: Body): string {
    const date = v.isoDate(typeof o["date"] === "string" ? o["date"] : null);
    const today = businessDate(this.now(), DRAFT_TIMEZONE);
    if (date > today) throw new DomainError("date_in_future", 400, `« ${date} » est dans le futur.`, { field: "date" });
    const months = this.d.config.importMaxAgeMonths;
    if (date < addMonths(today, -months)) {
      throw new DomainError("date_too_old", 400, `« ${date} » remonte à plus de ${months} mois.`, { field: "date", max_age_months: months });
    }
    return date;
  }

  private draftLine(o: Body): DraftLineInput {
    const type = v.oneOf(o, "type", ["product", "sale", "purchase", "expense", "debt", "member"] as const);
    switch (type) {
      case "product": {
        const p = { ...productFields(o), aliases: v.stringList(o, "aliases", 10) };
        const stock = v.optQty(o, "stock");
        if (stock !== null) assertQtyFitsUnit(p.name, p.unit, stock, "stock");
        return { type, ...p, stock };
      }
      case "sale":
        return { type, date: this.importDate(o), product: v.str(o, "product", { max: 80 }), qty: v.qty(o, "qty"), unit_price: v.xaf(o, "unit_price") };
      case "purchase":
        return { type, date: this.importDate(o), product: v.str(o, "product", { max: 80 }), qty: v.qty(o, "qty"), unit_cost: v.xaf(o, "unit_cost") };
      case "expense":
        return { type, date: this.importDate(o), amount: v.xaf(o, "amount"), label: v.str(o, "label", { max: 120 }), category: v.optStr(o, "category", 40) };
      case "debt":
        return { type, who: v.str(o, "who", { max: 80 }), direction: v.oneOf(o, "direction", v.DIRECTIONS), amount: v.xaf(o, "amount"), date: this.importDate(o) };
      case "member":
        return { type, phone: this.phone(o, "phone"), name: v.optStr(o, "name", 80), role: v.oneOf(o, "role", ["manager", "seller"] as const) };
    }
  }

  async adminCreateDraft(raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const actor = await this.adminActor(o, "admin.draft.create", {});
    const requestId = v.requestId(o);
    const cmd = { owner_phone: v.optPhone(o, "owner_phone", this.d.config.defaultCountryCode), owner_name: v.optStr(o, "owner_name", 80), shop_name: v.str(o, "shop_name", { max: 80 }) };
    return this.idempotent("admin:draft", requestId, { ...cmd, author_phone: actor }, async () => {
      if (cmd.owner_phone) await this.assertNoAccount(cmd.owner_phone);
      const at = this.now().toISOString();
      const draft: OnboardingDraft = {
        id: this.d.ids.next("drf"), created_by: actor, ...cmd, lines: [], next_line: 1, status: "draft", version: 1,
        account_id: null, shop_id: null, committed_at: null, welcome_sent_at: null, created_at: at, updated_at: at,
      };
      return {
        status: 201,
        body: { draft_id: draft.id, status: draft.status, version: draft.version, ...cmd, lines: [] },
        ops: [{ t: "draft", draft, insert: true }, this.auditOp(actor, "admin.draft.create", { draft: draft.id }, requestId)],
      };
    });
  }

  /** Complete contact information without creating an account; retain the same draft and lines. */
  async adminDraftContact(draftId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const actor = await this.adminActor(o, "admin.draft.contact", { draft: draftId });
    const requestId = v.requestId(o);
    const version = draftVersion(o);
    const owner_phone = this.phone(o, "owner_phone");
    const hasName = Object.hasOwn(o, "owner_name");
    const owner_name = hasName ? v.optStr(o, "owner_name", 80) : null;
    return this.idempotent(`admin:contact:${draftId}`, requestId, { version, owner_phone, owner_name, hasName, author_phone: actor }, async () => {
      const d = await this.loadDraft(draftId);
      if (d.status !== "draft") throw draftNotEditable();
      if (d.version !== version) throw versionConflict(d.version);
      await this.assertNoAccount(owner_phone);
      if (d.lines.some(l => l.type === "member" && l.phone === owner_phone)) {
        throw new DomainError("member_exists", 400, "Ce numéro figure déjà parmi les membres du brouillon.");
      }
      const updated: OnboardingDraft = { ...d, owner_phone, owner_name: hasName ? owner_name : d.owner_name,
        version: d.version + 1, updated_at: this.now().toISOString() };
      return { status: 200, body: this.recap(updated),
        ops: [{ t: "draft", draft: updated, insert: false }, this.auditOp(actor, "admin.draft.contact", { draft: draftId }, requestId)] };
    });
  }

  /** Open drafts, newest first: lets Eli resume after a break. Every Superadmin sees them all. */
  async adminListDrafts(authorPhone: string | null): Promise<Result> {
    const actor = await this.adminActor({ author_phone: authorPhone }, "admin.draft.read", {});
    const drafts = await this.d.store.listOpenDrafts(20);
    await this.d.store.appendAdminAudit(this.auditEntry(actor, "admin.draft.read", {}, null, "ok"));
    return {
      status: 200,
      body: { drafts: drafts.map((d) => ({ draft_id: d.id, shop_name: d.shop_name, owner_phone: d.owner_phone, version: d.version, updated_at: d.updated_at })) },
    };
  }

  async adminGetDraft(draftId: string, authorPhone: string | null): Promise<Result> {
    const actor = await this.adminActor({ author_phone: authorPhone }, "admin.draft.read", { draft: draftId });
    const d = await this.loadDraft(draftId);
    await this.d.store.appendAdminAudit(this.auditEntry(actor, "admin.draft.read", this.draftTarget(d), null, "ok"));
    return { status: 200, body: this.recap(d) };
  }

  /** add / set / remove, all or nothing, against the version the Superadmin read. */
  async adminDraftLines(draftId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const actor = await this.adminActor(o, "admin.draft.lines", { draft: draftId });
    const requestId = v.requestId(o);
    const version = draftVersion(o);
    const rawOps = o["ops"];
    if (!Array.isArray(rawOps) || rawOps.length === 0 || rawOps.length > 50) {
      throw badRequest("« ops » : 1 à 50 opérations attendues.", { field: "ops", max: 50 });
    }
    const ops = rawOps.map((r, i) => {
      try {
        const x = v.asObject(r);
        const op = v.oneOf(x, "op", ["add", "set", "remove"] as const);
        if (op === "add") return { op, line: this.draftLine(v.asObject(x["line"])) };
        const id = v.str(x, "id", { max: 20 });
        return op === "set" ? { op, id, line: this.draftLine(v.asObject(x["line"])) } : { op, id };
      } catch (e) {
        if (e instanceof DomainError) throw new DomainError(e.code, e.status, `Opération ${i + 1} : ${e.message}`, { ...e.details, op: i });
        throw e;
      }
    });
    return this.idempotent(`admin:lines:${draftId}`, requestId, { version, ops, author_phone: actor }, async () => {
      const d = await this.loadDraft(draftId);
      if (d.status !== "draft") throw draftNotEditable();
      if (d.version !== version) throw versionConflict(d.version);
      const lines = [...d.lines];
      let next = d.next_line;
      ops.forEach((op, i) => {
        if (op.op === "add") {
          lines.push({ ...op.line, id: `l${next++}` } as DraftLine);
          return;
        }
        const at = lines.findIndex((l) => l.id === op.id);
        if (at < 0) throw badRequest(`Opération ${i + 1} : ligne « ${op.id} » introuvable.`, { field: "id", op: i });
        if (op.op === "set") lines[at] = { ...op.line, id: op.id } as DraftLine;
        else lines.splice(at, 1);
      });
      if (lines.length > MAX_DRAFT_LINES) {
        throw new DomainError("too_many_lines", 400, `Un brouillon compte au plus ${MAX_DRAFT_LINES} lignes.`, { max: MAX_DRAFT_LINES });
      }
      const updated: OnboardingDraft = { ...d, lines, next_line: next, version: d.version + 1, updated_at: this.now().toISOString() };
      return {
        status: 200,
        body: this.recap(updated),
        ops: [{ t: "draft", draft: updated, insert: false }, this.auditOp(actor, "admin.draft.lines", { draft: draftId }, requestId)],
      };
    });
  }

  async adminCancelDraft(draftId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const actor = await this.adminActor(o, "admin.draft.cancel", { draft: draftId });
    const requestId = v.requestId(o);
    return this.idempotent(`admin:cancel:${draftId}`, requestId, { author_phone: actor }, async () => {
      const d = await this.loadDraft(draftId);
      if (d.status !== "draft") throw draftNotEditable();
      const updated: OnboardingDraft = { ...d, status: "cancelled", version: d.version + 1, updated_at: this.now().toISOString() };
      return {
        status: 200,
        body: { draft_id: draftId, status: "cancelled" },
        ops: [{ t: "draft", draft: updated, insert: false }, this.auditOp(actor, "admin.draft.cancel", { draft: draftId }, requestId)],
      };
    });
  }

  /**
   * Account, shop, owner, members, products, history at its dates of origin and opening stock, in
   * one batch. No alert and no message: only the trial and the Notify schedule, like POST /v1/accounts.
   */
  async adminCommitDraft(draftId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const actor = await this.adminActor(o, "admin.draft.commit", { draft: draftId });
    const requestId = v.requestId(o);
    const version = draftVersion(o);
    return this.idempotent(`admin:commit:${draftId}`, requestId, { version, author_phone: actor }, async () => {
      const d = await this.loadDraft(draftId);
      if (d.status === "committed") throw new DomainError("draft_committed", 409, "Ce brouillon est déjà validé.", { account_id: d.account_id, shop_id: d.shop_id });
      if (d.status === "cancelled") throw new DomainError("draft_cancelled", 409, "Ce brouillon a été annulé.");
      if (d.version !== version) throw versionConflict(d.version);
      if (!d.owner_phone) throw new DomainError("owner_phone_required", 400, "Renseignez le numéro WhatsApp du propriétaire avant de valider.");
      const problems = draftProblems(d);
      if (problems.length) throw new DomainError("draft_invalid", 400, "Le brouillon contient des erreurs : corrigez-les avant de valider.", { problems });
      await this.assertNoAccount(d.owner_phone);

      // Ids derive from the draft: a retried commit re-uses the same account for the trial.
      const opened = await this.openAccount(`draft:${d.id}`, { ...d, owner_phone: d.owner_phone });
      const accountId = String(opened.body["account_id"]);
      const shopId = String(opened.body["shop_id"]);
      const memberLines = d.lines.filter((l) => l.type === "member");
      const ent = await this.entitlementOf(accountId);
      if (ent && 1 + memberLines.length > ent.features.members_max) {
        throw forbidden("limit_reached", "Nombre maximum de membres atteint pour la formule d'essai.");
      }

      const now = this.now();
      const at = now.toISOString();
      const today = businessDate(now, DRAFT_TIMEZONE);
      const ops: WriteOp[] = [...opened.ops];
      for (const l of memberLines) ops.push({ t: "member", member: { shop_id: shopId, phone: l.phone, name: l.name, role: l.role, created_at: at, removed_at: null } });

      const productOf = new Map<ProductLine, Product>();
      for (const l of d.lines) {
        if (l.type !== "product") continue;
        const { stock: _stock, id: _id, type: _type, ...fields } = l;
        const product = this.newProduct(shopId, fields, [...productOf.values()]);
        productOf.set(l, product);
        ops.push({ t: "product", product });
      }

      const catalogue = draftCatalogue(d.lines);
      // Sales add back, purchases take off: the opening adjustment lands every product on its declared stock.
      const imported = new Map<string, number>();
      const movement = (product: Product, type: Movement["type"], qty: number, unitPrice: number | null, unitCost: number | null, date: string, occurredAt: string): WriteOp => ({
        t: "movement",
        movement: {
          id: this.d.ids.next("mov"), shop_id: shopId, product_id: product.id, type, qty, unit_price: unitPrice, unit_cost: unitCost, author_phone: actor,
          source: "onboarding", occurred_at: occurredAt, business_date: date, batch_id: d.id, cancels_id: null, customer: null, created_at: at,
        },
      });
      let sales = 0;
      let purchases = 0;
      let expenses = 0;
      let debts = 0;
      for (const l of d.lines) {
        if (l.type === "sale" || l.type === "purchase") {
          const product = productOf.get(catalogue.get(nameKey(l.product))!)!;
          const sale = l.type === "sale";
          imported.set(product.id, (imported.get(product.id) ?? 0) + (sale ? l.qty : -l.qty));
          ops.push(sale
            ? movement(product, "out", -l.qty, l.unit_price, product.cost, l.date, historyInstant(l.date))
            : movement(product, "in", l.qty, l.unit_cost, l.unit_cost, l.date, historyInstant(l.date)));
          if (sale) sales++;
          else purchases++;
        } else if (l.type === "expense") {
          expenses++;
          ops.push({ t: "expense", expense: {
            id: this.d.ids.next("exp"), shop_id: shopId, amount: l.amount, label: l.label, category: expenseCategory(l), author_phone: actor,
            occurred_at: historyInstant(l.date), business_date: l.date, source: "onboarding",
          } });
        } else if (l.type === "debt") {
          debts++;
          ops.push({ t: "debt", entry: {
            id: this.d.ids.next("debt"), shop_id: shopId, who: l.who, who_key: nameKey(l.who), direction: l.direction, kind: "new", amount: l.amount,
            author_phone: actor, created_at: historyInstant(l.date), business_date: l.date, source: "onboarding",
          } });
        }
      }
      for (const [l, product] of productOf) {
        const qty = round3((l.stock ?? 0) + (imported.get(product.id) ?? 0));
        if (qty !== 0) ops.push(movement(product, "adjust", qty, null, product.cost, today, at));
      }

      const committed: OnboardingDraft = { ...d, status: "committed", version: d.version + 1, account_id: accountId, shop_id: shopId, committed_at: at, updated_at: at };
      ops.push({ t: "draft", draft: committed, insert: false }, this.auditOp(actor, "admin.draft.commit", this.draftTarget(committed), requestId));
      const summary = draftSummary(d.lines);
      return {
        status: 201,
        body: {
          draft_id: d.id, account_id: accountId, shop_id: shopId,
          imported: { products: summary.products, members: summary.members, sales, purchases, expenses, debts, stocked_products: summary.stocked_products },
        },
        ops,
        ...(opened.after ? { after: opened.after } : {}),
      };
    });
  }

  /** Exactly the text that will be sent; readable before the commit. */
  async adminWelcomePreview(draftId: string, authorPhone: string | null): Promise<Result> {
    const actor = await this.adminActor({ author_phone: authorPhone }, "admin.welcome.preview", { draft: draftId });
    const d = await this.loadDraft(draftId);
    await this.d.store.appendAdminAudit(this.auditEntry(actor, "admin.welcome.preview", this.draftTarget(d), null, "ok"));
    return {
      status: 200,
      body: {
        text: composeWelcome(d.shop_name, d.owner_name), to_masked: d.owner_phone ? `••${d.owner_phone.slice(-2)}` : null, sent: d.welcome_sent_at !== null,
        ...(d.welcome_sent_at ? { sent_at: d.welcome_sent_at } : {}),
      },
    };
  }

  /** Sent once per draft: the Notify key holds to the draft, so a retry after a failure never sends twice. */
  async adminWelcomeSend(draftId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const actor = await this.adminActor(o, "admin.welcome.send", { draft: draftId });
    const requestId = v.requestId(o);
    return this.idempotent(`admin:welcome:${draftId}`, requestId, { author_phone: actor }, async () => {
      const d = await this.loadDraft(draftId);
      if (d.status !== "committed" || !d.account_id || !d.owner_phone) throw new DomainError("draft_not_committed", 409, "Validez d'abord le brouillon.");
      if (d.welcome_sent_at) throw new DomainError("welcome_already_sent", 409, "Le message de bienvenue a déjà été envoyé.", { sent_at: d.welcome_sent_at });
      try {
        await this.d.notify.send({ tenant_id: d.account_id, to: d.owner_phone, idempotency_key: `welcome:${d.id}`, text: composeWelcome(d.shop_name, d.owner_name) });
      } catch (e) {
        this.d.log.error("welcome_send_failed", { draft_id: d.id, to: maskPhone(d.owner_phone), error: errMsg(e) });
        throw new DomainError("notify_failed", 502, "Envoi du message de bienvenue impossible pour le moment.");
      }
      const sentAt = this.now().toISOString();
      return {
        status: 200,
        body: { draft_id: d.id, sent: true, sent_at: sentAt },
        ops: [{ t: "draft_welcome", draft_id: d.id, at: sentAt }, this.auditOp(actor, "admin.welcome.send", this.draftTarget(d), requestId)],
      };
    });
  }

  /** Paid-plan validation without payment, delegated to Abonnement (idempotent there on request_id). */
  async adminGrantPlan(accountId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const actor = await this.adminActor(o, "admin.plan.grant", { account: accountId });
    const requestId = v.requestId(o);
    const months = o["months"];
    if (typeof months !== "number" || !Number.isInteger(months) || months < 1 || months > 24) {
      throw badRequest("« months » : entier de 1 à 24 attendu.", { field: "months" });
    }
    const cmd = { plan: v.str(o, "plan", { max: 40 }), months, reason: v.str(o, "reason", { max: 200 }) };
    return this.idempotent(`admin:plan:${accountId}`, requestId, { ...cmd, author_phone: actor }, async () => {
      if (!this.d.config.entitlementEnabled) throw new DomainError("entitlement_unavailable", 503, "Service Abonnement non configuré.");
      if ((await this.d.store.countShops(accountId)) === 0) throw notFound("unknown_account", "Compte introuvable.");
      await this.d.entitlement.grant(accountId, { request_id: requestId, ...cmd, granted_by: actor });
      return {
        status: 200,
        body: { account_id: accountId, plan: cmd.plan, months: cmd.months, granted: true },
        ops: [{ t: "admin_audit", entry: this.auditEntry(actor, "admin.plan.grant", { account: accountId }, requestId, "ok") }],
      };
    });
  }

  /** Finds a client by shop name or owner phone. A read: the audit row is the only write, the query is not kept. */
  async adminSearchAccounts(raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const actor = await this.adminActor(o, "admin.accounts.search", {});
    const requestId = "request_id" in o ? v.requestId(o) : null;
    const query = v.str(o, "query", { max: 60 });
    if (query.length < 2) throw badRequest("« query » : 2 à 60 caractères attendus.", { field: "query" });
    const digits = query.replace(/\D/g, "");
    const byPhone = digits.length >= 3 && /^[\d\s+.\-]+$/.test(query);
    const key = nameKey(query);
    // shortcut: full scan of shops, add a normalized name_key column + index when shops reach a few thousand
    const matched = (await this.d.store.listShopOwners())
      .map((s) => ({ ...s, key: nameKey(s.shop_name) }))
      .filter((s) => (byPhone ? s.owner_phone !== null && s.owner_phone.replace(/\D/g, "").includes(digits) : key !== "" && s.key.includes(key)))
      .sort((a, b) => Number(b.key === key) - Number(a.key === key) || a.shop_name.localeCompare(b.shop_name, "fr"));
    // One entry per account: its first matching shop in that order.
    const seen = new Set<string>();
    const perAccount = matched.filter((s) => !seen.has(s.account_id) && seen.add(s.account_id));
    const accounts = await Promise.all(
      perAccount.slice(0, 10).map(async (s) => ({
        account_id: s.account_id, shop_name: s.shop_name, owner_phone: s.owner_phone, status: await this.planState(s.account_id),
      })),
    );
    await this.d.store.appendAdminAudit(this.auditEntry(actor, "admin.accounts.search", {}, requestId, "ok"));
    return { status: 200, body: { accounts, truncated: perAccount.length > 10 } };
  }

  /** Subscription state for display only: no trial is created and a failure never blocks the caller. */
  private async planState(accountId: string): Promise<string | null> {
    if (!this.d.config.entitlementEnabled) return null;
    try {
      return (await this.d.entitlement.get(accountId))?.state ?? null;
    } catch (e) {
      this.d.log.warn("entitlement_unavailable", { account_id: accountId, error: errMsg(e) });
      return null;
    }
  }

  // ───────────────────────── membres ─────────────────────────

  async addMember(shopId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const cmd = {
      author_phone: this.phone(o, "author_phone"),
      phone: this.phone(o, "phone"),
      name: v.optStr(o, "name", 80),
      role: v.role(o),
    };
    return this.idempotent(`member:${shopId}`, requestId, cmd, async () => {
      const { shop, ent } = await this.writableShop(shopId);
      const actor = await this.requireMember(shopId, cmd.author_phone);
      assertCan(canManageMember(actor.role, cmd.role), "Vous ne pouvez pas ajouter ce rôle.");
      return this.memberOutcome(shop, ent, cmd);
    });
  }

  /** Adds a member once the author is cleared; subscription limits always apply. */
  private async memberOutcome(shop: Shop, ent: Entitlement | null, cmd: { phone: string; name: string | null; role: Role }): Promise<Outcome> {
    const shopId = shop.id;
    const existing = await this.d.store.getMember(shopId, cmd.phone);
    if (existing && !existing.removed_at) throw new DomainError("member_exists", 409, "Ce numéro est déjà membre.");
    if (ent) {
      const active = (await this.d.store.listMembers(shopId)).filter((m) => !m.removed_at).length;
      if (active >= ent.features.members_max) throw forbidden("limit_reached", "Nombre maximum de membres atteint pour votre formule.");
    }
    const member: Member = { shop_id: shopId, phone: cmd.phone, name: cmd.name, role: cmd.role, created_at: this.now().toISOString(), removed_at: null };
    const after = receivesReports(member.role) ? this.scheduleSync(shop.account_id, shopId) : undefined;
    return { status: 201, body: { member: publicMember(member) }, ops: [{ t: "member", member }], ...(after ? { after } : {}) };
  }

  async removeMember(shopId: string, rawPhone: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const target = v.phone({ phone: decodeURIComponent(rawPhone) }, "phone", this.d.config.defaultCountryCode);
    const cmd = { author_phone: this.phone(o, "author_phone"), phone: target };
    return this.idempotent(`member-remove:${shopId}`, requestId, cmd, async () => {
      const { shop } = await this.writableShop(shopId);
      const actor = await this.requireMember(shopId, cmd.author_phone);
      const member = await this.d.store.getMember(shopId, target);
      if (!member || member.removed_at) throw notFound("member_not_found", "Membre introuvable.");
      assertCan(canManageMember(actor.role, member.role), "Vous ne pouvez pas retirer ce membre.");
      // History is kept: movements keep their author_phone.
      return {
        status: 200,
        body: { removed: true, phone: maskPhone(target) },
        ops: [{ t: "member_remove", shop_id: shopId, phone: target, at: this.now().toISOString() }],
        ...(receivesReports(member.role) ? { after: this.scheduleSync(shop.account_id, shopId) } : {}),
      };
    });
  }

  /** Nom d'affichage d'un membre. Chacun nomme sa propre ligne ; le patron et le gérant, celles qu'ils gèrent. */
  async setMemberName(shopId: string, rawPhone: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const target = v.phone({ phone: decodeURIComponent(rawPhone) }, "phone", this.d.config.defaultCountryCode);
    const name = v.str(o, "name", { max: 80 }).trim().replace(/\s+/g, " ");
    if (!name) throw badRequest("« name » : nom attendu.", { field: "name" });
    const cmd = { author_phone: this.phone(o, "author_phone"), phone: target, name };
    return this.idempotent(`member-name:${shopId}`, requestId, cmd, async () => {
      const actor = await this.requireMember(shopId, cmd.author_phone);
      const member = await this.d.store.getMember(shopId, target);
      if (!member || member.removed_at) throw notFound("member_not_found", "Membre introuvable.");
      if (actor.phone !== target) assertCan(canManageMember(actor.role, member.role), "Vous ne pouvez pas renommer ce membre.");
      const ops: WriteOp[] = member.name === name ? [] : [{ t: "member_name", shop_id: shopId, phone: target, name }];
      return { status: 200, body: { member: publicMember({ ...member, name }) }, ops };
    });
  }

  async updateSettings(shopId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const cmd = { author_phone: this.phone(o, "author_phone"), summary_time: v.time(o, "summary_time") };
    return this.idempotent(`settings:${shopId}`, requestId, cmd, async () => {
      const { shop } = await this.writableShop(shopId);
      const actor = await this.requireMember(shopId, cmd.author_phone);
      assertCan(canChangeSettings(actor.role), "Réservé au patron et aux gérants.");
      return {
        status: 200,
        body: { summary_time: cmd.summary_time },
        ops: [{ t: "shop_settings", shop_id: shopId, summary_time: cmd.summary_time }],
        after: this.scheduleSync(shop.account_id, shopId),
      };
    });
  }

  // ───────────────────────── produits ─────────────────────────

  async createProduct(shopId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const cmd = { ...productFields(o), author_phone: v.optPhone(o, "author_phone", this.d.config.defaultCountryCode) };
    return this.idempotent(`product:${shopId}`, requestId, cmd, async () => {
      await this.writableShop(shopId);
      // Fail closed: a purchase cost with no known author cannot be checked, so it is refused.
      if (cmd.cost !== null && !cmd.author_phone) throw forbidden("author_required", "Indiquez l'auteur pour enregistrer un prix d'achat.");
      if (cmd.author_phone) {
        const actor = await this.requireMember(shopId, cmd.author_phone);
        if (cmd.cost !== null) assertCan(canSetCost(actor.role), "Le prix d'achat est réservé au patron et aux gérants.");
      }
      const product = this.newProduct(shopId, cmd, await this.d.store.listProducts(shopId));
      return { status: 201, body: { product: publicProduct(product) }, ops: [{ t: "product", product }] };
    });
  }

  /** Builds a product; refused (409) when one of its names is already taken in `existing`. */
  private newProduct(shopId: string, cmd: ProductCmd, existing: readonly Product[]): Product {
    const keys = [...new Set([cmd.name, ...cmd.aliases].map(nameKey).filter(Boolean))];
    const clash = existing.find((p) => p.keys.some((k) => keys.includes(k)));
    if (clash) {
      throw new DomainError("duplicate_product", 409, `« ${clash.name} » existe déjà.`, { product_id: clash.id });
    }
    return {
      id: this.d.ids.next("prd"),
      shop_id: shopId,
      name: cmd.name,
      name_key: nameKey(cmd.name),
      unit: cmd.unit,
      price: cmd.price,
      cost: cmd.cost,
      threshold: cmd.threshold,
      keys,
      aliases: cmd.aliases,
      created_at: this.now().toISOString(),
    };
  }

  // ───────────────────────── mouvements ─────────────────────────

  async recordMovement(shopId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const type = v.oneOf(o, "type", v.MOVEMENT_TYPES);
    const rawItems = o["items"];
    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) {
      throw badRequest("« items » : 1 à 50 lignes attendues.", { field: "items" });
    }
    const items = rawItems.map((it) => {
      const i = v.asObject(it);
      return {
        product: v.str(i, "product", { max: 100 }),
        qty: v.qty(i, "qty", type === "adjust"),
        unit: v.optStr(i, "unit", 20),
        unit_price: v.optXaf(i, "unit_price"),
      };
    });
    const cmd = {
      type,
      author_phone: this.phone(o, "author_phone"),
      source: v.optStr(o, "source", 40) ?? "api",
      items,
      occurred_at: v.optInstant(o, "occurred_at"),
    };
    const customer = v.optStr(o, "customer", 80);
    // Clé absente quand non fournie : l'empreinte des requêtes déjà rejouables ne change pas.
    if (customer) Object.assign(cmd, { customer });
    return this.idempotent(`movement:${shopId}`, requestId, cmd, async () => {
      const { shop } = await this.writableShop(shopId);
      await this.requireMember(shopId, cmd.author_phone);

      const products = await this.d.store.listProducts(shopId);
      const resolved = items.map((it) => ({ it, product: resolveProduct(it.product, products) ?? products.find((p) => p.id === it.product) ?? null }));
      const unknown = resolved.filter((r) => !r.product).map((r) => r.it.product);
      if (unknown.length) throw unknownProductError(unknown, products);
      for (const { it, product } of resolved) {
        if (product && it.unit && !sameUnit(it.unit, product.unit)) {
          throw new DomainError("unit_mismatch", 422, `« ${product.name} » se compte en ${product.unit}, pas en ${it.unit}.`, { product_id: product.id, expected_unit: product.unit });
        }
        if (product) assertQtyFitsUnit(product.name, product.unit, it.qty, "qty", product.id);
      }

      const now = this.now();
      const occurredAt = cmd.occurred_at ?? now.toISOString();
      const date = businessDate(new Date(occurredAt), shop.timezone);
      const batchId = this.d.ids.next("batch");
      const before = await this.d.store.stock(shopId);
      const running = new Map(before);
      const ops: WriteOp[] = [];
      const ids: string[] = [];
      const touched = new Map<string, Product>();

      for (const { it, product } of resolved) {
        if (!product) continue;
        touched.set(product.id, product);
        const current = running.get(product.id) ?? 0;
        const delta = deltaFor(type, it.qty, current);
        running.set(product.id, round3(current + delta));
        if (delta === 0) continue;
        const movement: Movement = {
          id: this.d.ids.next("mov"),
          shop_id: shopId,
          product_id: product.id,
          type,
          qty: delta,
          unit_price: it.unit_price ?? (type === "out" ? product.price : type === "in" ? product.cost : null),
          unit_cost: product.cost,
          author_phone: cmd.author_phone,
          source: cmd.source,
          occurred_at: occurredAt,
          business_date: date,
          batch_id: batchId,
          cancels_id: null,
          customer: customer && type === "out" ? customer : null,
          created_at: now.toISOString(),
        };
        ids.push(movement.id);
        ops.push({ t: "movement", movement });
      }

      const crossings = [...touched.values()].filter((p) => crossesThreshold(p.threshold, before.get(p.id) ?? 0, running.get(p.id) ?? 0));
      const stock = [...touched.values()].map((p) => stockLine(p, running.get(p.id) ?? 0));
      return {
        status: 201,
        body: { movement_ids: ids, stock, unknown_products: [] },
        ops,
        after: () => this.alertCrossings(shop, crossings.map((p) => stockLine(p, running.get(p.id) ?? 0))),
      };
    });
  }

  async cancelMovement(shopId: string, movementId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const cmd = { author_phone: this.phone(o, "author_phone"), movement_id: movementId };
    return this.idempotent(`cancel:${shopId}`, requestId, cmd, async () => {
      await this.writableShop(shopId);
      const actor = await this.requireMember(shopId, cmd.author_phone);
      const original = await this.d.store.getMovement(movementId);
      if (!original || original.shop_id !== shopId) throw notFound("movement_not_found", "Mouvement introuvable.");
      if (original.cancels_id) throw new DomainError("not_cancellable", 409, "Une annulation ne peut pas être annulée.");
      if (await this.d.store.isCancelled(movementId)) throw new DomainError("already_cancelled", 409, "Ce mouvement est déjà annulé.");

      const now = this.now();
      if (!canCancelAny(actor.role)) {
        if (original.author_phone !== actor.phone) throw forbidden("forbidden", "Vous ne pouvez annuler que vos propres saisies.");
        const ageMin = (now.getTime() - new Date(original.created_at).getTime()) / 60000;
        if (ageMin > this.d.config.cancelWindowMinutes) {
          throw forbidden("cancel_window_expired", `Annulation possible ${this.d.config.cancelWindowMinutes} minutes après la saisie. Demandez au patron ou au gérant.`);
        }
      }
      const inverse: Movement = {
        ...original,
        id: this.d.ids.next("mov"),
        qty: -original.qty,
        author_phone: actor.phone,
        source: "cancel",
        cancels_id: original.id,
        customer: original.customer,
        created_at: now.toISOString(),
        occurred_at: now.toISOString(),
      };
      const products = await this.d.store.listProducts(shopId);
      const product = products.find((p) => p.id === original.product_id);
      const current = (await this.d.store.stock(shopId)).get(original.product_id) ?? 0;
      const stock = product ? [stockLine(product, round3(current + inverse.qty))] : [];
      return { status: 201, body: { movement_id: inverse.id, cancelled_id: original.id, stock }, ops: [{ t: "movement", movement: inverse }] };
    });
  }

  // ───────────────────────── dépenses et dettes ─────────────────────────

  async recordExpense(shopId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const cmd = {
      amount: v.xaf(o, "amount"),
      label: v.str(o, "label", { max: 120 }),
      author_phone: this.phone(o, "author_phone"),
      category: v.optStr(o, "category", 40),
      occurred_at: v.optInstant(o, "occurred_at"),
    };
    return this.idempotent(`expense:${shopId}`, requestId, cmd, async () => {
      const { shop } = await this.writableShop(shopId);
      const actor = await this.requireMember(shopId, cmd.author_phone);
      assertCan(canRecordExpense(actor.role), "Les dépenses sont réservées au patron et aux gérants.");
      const occurredAt = cmd.occurred_at ?? this.now().toISOString();
      const expense: Expense = {
        id: this.d.ids.next("exp"),
        shop_id: shopId,
        amount: cmd.amount,
        label: cmd.label,
        category: cmd.category ?? classifyExpense(cmd.label),
        author_phone: cmd.author_phone,
        occurred_at: occurredAt,
        business_date: businessDate(new Date(occurredAt), shop.timezone),
      };
      return { status: 201, body: { expense_id: expense.id, category: expense.category }, ops: [{ t: "expense", expense }] };
    });
  }

  async recordDebt(shopId: string, raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    const requestId = v.requestId(o);
    const kind = o["kind"] === undefined ? "new" : v.oneOf(o, "kind", ["new", "repayment"] as const);
    const cmd = {
      who: v.str(o, "who", { max: 80 }),
      amount: v.xaf(o, "amount"),
      direction: v.oneOf(o, "direction", v.DIRECTIONS),
      kind,
      author_phone: v.optPhone(o, "author_phone", this.d.config.defaultCountryCode),
    };
    return this.idempotent(`debt:${shopId}`, requestId, cmd, async () => {
      const { shop } = await this.writableShop(shopId);
      if (cmd.author_phone) await this.requireMember(shopId, cmd.author_phone);
      const now = this.now();
      const entry: DebtEntry = {
        id: this.d.ids.next("debt"),
        shop_id: shopId,
        who: cmd.who,
        who_key: nameKey(cmd.who),
        direction: cmd.direction,
        kind: cmd.kind,
        amount: cmd.amount,
        author_phone: cmd.author_phone,
        created_at: now.toISOString(),
        business_date: businessDate(now, shop.timezone),
      };
      const balances = await this.d.store.debtBalances(shopId);
      const previous = balances.find((b) => nameKey(b.who) === entry.who_key && b.direction === entry.direction)?.balance ?? 0;
      const balance = previous + (entry.kind === "new" ? entry.amount : -entry.amount);
      return { status: 201, body: { debt_id: entry.id, who: cmd.who, direction: cmd.direction, balance }, ops: [{ t: "debt", entry }] };
    });
  }

  async listDebts(shopId: string): Promise<Result> {
    await this.loadShop(shopId);
    const debts = (await this.d.store.debtBalances(shopId)).filter((b) => b.balance > 0);
    return { status: 200, body: { debts } };
  }

  // ───────────────────────── lectures ─────────────────────────

  async getStock(shopId: string, q: string | null): Promise<Result> {
    await this.loadShop(shopId);
    const products = await this.d.store.listProducts(shopId);
    const stock = await this.d.store.stock(shopId);
    let selected = products;
    let candidates: unknown[] | undefined;
    if (q && nameKey(q)) {
      const key = nameKey(q);
      selected = products.filter((p) => p.keys.some((k) => k === key || k.includes(key)) || p.id === q);
      if (selected.length === 0) {
        candidates = closestCandidates(q, products.map((p) => ({ id: p.id, name: p.name, keys: p.keys })));
      }
    }
    const lines = selected.map((p) => stockLine(p, stock.get(p.id) ?? 0)).sort((a, b) => a.name.localeCompare(b.name));
    return { status: 200, body: { stock: lines, ...(candidates ? { candidates } : {}) } };
  }

  async getSummary(shopId: string, periodRaw: string | null, dateRaw: string | null, actorPhone: string | null): Promise<Result> {
    const shop = await this.loadShop(shopId);
    const period = v.period(periodRaw);
    const date = dateRaw ? v.isoDate(dateRaw) : businessDate(this.now(), shop.timezone);
    const role = await this.readerRole(shopId, actorPhone);
    const figures = await this.figuresFor(shop, period, date);
    const view = canSeeMargins(role) ? "full" : "seller";
    const range = periodRange(period, date);
    return {
      status: 200,
      body: {
        period,
        date,
        from: range.from,
        to: range.to,
        label: periodLabel(period, date),
        view,
        figures: view === "full" ? figures : sellerFigures(figures),
        text: composeSummary(period, date, figures, view),
        chart_url: await this.summaryChartUrl(shop, period, date, figures),
      },
    };
  }

  /** Same image as the scheduled summary (same charts request_id), only when the plan has charts; never fails the read. */
  private async summaryChartUrl(shop: Shop, period: Period, date: string, f: SummaryFigures): Promise<string | null> {
    if (!this.d.charts) return null;
    let ent: Entitlement | null;
    try {
      ent = await this.entitlementOf(shop.account_id);
    } catch {
      return null; // entitlement unavailable: the read still answers, without a chart
    }
    if (!ent?.features.charts || ent.state === "dormant") return null;
    const chart = await this.chartFor(shop, period, date, f, `summary:${shop.id}:${period}:${date}`);
    return chart?.url ?? null;
  }

  /** Sales of a period. Owner and manager see every sale; anyone else only their own (none without an actor). */
  async listSales(shopId: string, periodRaw: string | null, dateRaw: string | null, sellerRaw: string | null, productRaw: string | null, actorPhone: string | null): Promise<Result> {
    const shop = await this.loadShop(shopId);
    const period = v.period(periodRaw);
    const date = dateRaw ? v.isoDate(dateRaw) : businessDate(this.now(), shop.timezone);
    const range = periodRange(period, date);
    const role = await this.readerRole(shopId, actorPhone);
    let seller = sellerRaw ? normalizePhone(sellerRaw, this.d.config.defaultCountryCode) : null;
    if (sellerRaw && !seller) throw badRequest("« seller » : numéro de téléphone invalide.", { field: "seller" });
    if (!canSeeMargins(role)) {
      if (seller && seller !== actorPhone) throw forbidden("forbidden", "Seuls le patron et le gérant voient les ventes des autres.");
      seller = actorPhone ?? "";
    }
    const [products, movements] = await Promise.all([this.d.store.listProducts(shopId), this.d.store.movementsBetween(shopId, range.from, range.to)]);
    const byId = new Map(products.map((p) => [p.id, p]));
    let productIds: Set<string> | null = null;
    if (productRaw) {
      const key = nameKey(productRaw);
      productIds = new Set(products.filter((p) => p.id === productRaw || (key && p.keys.some((k) => k === key || k.includes(key)))).map((p) => p.id));
    }
    const cancelled = new Set(movements.filter((m) => m.type === "out" && m.cancels_id).map((m) => m.cancels_id));
    const sales = movements
      .filter((m) => m.type === "out" && !m.cancels_id && m.qty < 0)
      .filter((m) => seller === null || m.author_phone === seller)
      .filter((m) => productIds === null || productIds.has(m.product_id))
      .map((m) => {
        const qty = -m.qty;
        const p = byId.get(m.product_id);
        return {
          movement_id: m.id,
          occurred_at: m.occurred_at,
          business_date: m.business_date,
          product_id: m.product_id,
          product: p?.name ?? m.product_id,
          unit: p?.unit ?? null,
          qty,
          unit_price: m.unit_price,
          total: m.unit_price === null ? null : lineTotal(qty, m.unit_price),
          seller_phone: m.author_phone,
          cancelled: cancelled.has(m.id),
        };
      });
    const kept = sales.filter((s) => !s.cancelled);
    return {
      status: 200,
      body: {
        period,
        date,
        from: range.from,
        to: range.to,
        sales,
        count: kept.length,
        total: kept.reduce((t, s) => t + (s.total ?? 0), 0),
        missing_price: kept.filter((s) => s.total === null).length,
      },
    };
  }

  private async figuresFor(shop: Shop, period: Period, date: string): Promise<SummaryFigures> {
    const range = periodRange(period, date);
    const prev = previousPeriodRange(period, date);
    const s = this.d.store;
    const [products, stock, days, previousDays, productSales, debts] = await Promise.all([
      s.listProducts(shop.id),
      s.stock(shop.id),
      s.dailyTotals(shop.id, range.from, range.to),
      s.dailyTotals(shop.id, prev.from, prev.to),
      s.productSales(shop.id, range.from, range.to),
      s.debtBalances(shop.id),
    ]);
    return figuresFromProjections({ days, previousDays, productSales, products, stock, debts });
  }

  // ───────────────────────── planification ─────────────────────────

  /** Back-fill: asks Notify to re-read every shop's schedule, one keyset page per call. Writes nothing here. */
  async syncAllSchedules(after: string | null, rawLimit: string | null): Promise<Result> {
    const limit = Math.min(Math.max(Number(rawLimit) || 20, 1), 20); // each PUT costs Notify a GET back here: stay far below subrequest limits
    const shops = await this.d.store.listShops(after ?? "", limit);
    const counts = { changed: 0, unchanged: 0, removed: 0, failed: 0 };
    const failedShops: string[] = [];
    for (const shop of shops) {
      const outcome = await this.syncSchedule(shop.account_id, shop.id);
      counts[outcome]++;
      if (outcome !== "changed" && outcome !== "unchanged") failedShops.push(shop.id); // a live shop Notify did not store
    }
    const next = shops.length === limit ? shops[shops.length - 1]!.id : null;
    return { status: 200, body: { shops: shops.length, ...counts, failed_shops: failedShops, next } };
  }

  /** After a committed write: a Notify failure never fails the merchant's write; the back-fill replays it. */
  private scheduleSync(accountId: string, shopId: string): () => Promise<void> {
    return async () => {
      await this.syncSchedule(accountId, shopId);
    };
  }

  private async syncSchedule(accountId: string, shopId: string): Promise<"changed" | "unchanged" | "removed" | "failed"> {
    try {
      const r = await this.d.notify.syncSchedule(accountId, shopId);
      if (r.removed) {
        this.d.log.error("schedule_sync_removed", { account_id: accountId, shop_id: shopId, retry: "POST /v1/jobs/schedules/sync" });
        return "removed";
      }
      return r.changed ? "changed" : "unchanged";
    } catch (e) {
      this.d.log.error("schedule_sync_failed", { account_id: accountId, shop_id: shopId, error: errMsg(e), retry: "POST /v1/jobs/schedules/sync" });
      return "failed";
    }
  }

  async getSchedule(shopId: string): Promise<Result> {
    const shop = await this.loadShop(shopId);
    return { status: 200, body: { summary_time: shop.summary_time, timezone: shop.timezone, recipients: await this.recipients(shopId) } };
  }

  private async recipients(shopId: string): Promise<string[]> {
    return (await this.d.store.listMembers(shopId)).filter((m) => !m.removed_at && receivesReports(m.role)).map((m) => m.phone);
  }

  /** Called by Notify at the shop's summary time. Writes nothing here: Notify de-duplicates on the idempotency key. */
  async runSummaryJob(raw: unknown): Promise<Result> {
    const o = v.asObject(raw);
    v.requestId(o);
    const accountId = v.str(o, "account_id", { max: 80 });
    const shopId = v.str(o, "shop_id", { max: 80 });
    const period = v.period(v.str(o, "period"));
    const date = v.isoDate(v.str(o, "date"));
    const shop = await this.loadShop(shopId);
    if (shop.account_id !== accountId) throw forbidden("shop_mismatch", "Cette boutique n'appartient pas à ce compte.");

    const ent = await this.entitlementOf(accountId);
    if (ent?.state === "dormant") return { status: 200, body: { sent: false, reason: "dormant" } };
    const figures = await this.figuresFor(shop, period, date);
    if (!figures.has_activity) return { status: 200, body: { sent: false, reason: "no_activity" } };
    const to = await this.recipients(shopId);
    if (to.length === 0) return { status: 200, body: { sent: false, reason: "no_recipients" } };

    const text = composeSummary(period, date, figures, "full");
    const baseKey = `summary:${shopId}:${period}:${date}`;
    const media = ent?.features.charts && this.d.charts ? await this.chartFor(shop, period, date, figures, baseKey) : null;
    const failures: string[] = [];
    for (const phone of to) {
      try {
        await this.d.notify.send({
          tenant_id: accountId,
          to: phone,
          idempotency_key: await this.keyFor(baseKey, phone, to.length),
          text,
          ...(media ? { media } : {}),
          ...(period === "day" ? { template: { name: "daily_summary", params: summaryTemplateParams(shop.name, period, date, figures) } } : {}),
        });
      } catch (e) {
        failures.push(maskPhone(phone));
        this.d.log.error("summary_send_failed", { shop_id: shopId, to: maskPhone(phone), error: errMsg(e) });
      }
    }
    if (failures.length) throw new DomainError("notify_failed", 502, "Envoi du bilan impossible pour le moment.", { failed: failures });
    return { status: 200, body: { sent: true, recipients: to.length, chart: media !== null } };
  }

  private async chartFor(shop: Shop, period: Period, date: string, f: SummaryFigures, summaryKey: string) {
    try {
      const byDay = period !== "day";
      // Charts limits: 40 chars per label, bar <= 12 labels, line <= 31.
      const labels = byDay ? f.sales_by_day.map((d) => d.date.slice(5)) : f.top_products.map((p) => (p.name.length > 40 ? `${p.name.slice(0, 39)}…` : p.name));
      const values = byDay ? f.sales_by_day.map((d) => d.sales) : f.top_products.map((p) => p.sales);
      if (labels.length === 0) return null;
      const label = periodLabel(period, date);
      const spec: ChartSpec = {
        kind: labels.length > 12 ? "line" : "bar",
        title: `Ventes — ${label}`,
        labels,
        series: [{ name: "Ventes", values }],
        unit: "XAF",
        theme: "light",
      };
      // Charts answers 409 when a request_id is reused with another spec: the key carries a hash of the spec,
      // so a replay with the same figures gets the same image and new sales get a new one.
      const res = await this.d.charts!.render(`${summaryKey}:chart:${(await sha256Hex(JSON.stringify(spec))).slice(0, 16)}`, spec);
      return { url: res.url, mime: "image/png", caption: `Ventes — ${label}` };
    } catch (e) {
      this.d.log.warn("chart_failed", { shop_id: shop.id, error: errMsg(e) });
      return null; // the text summary is still sent
    }
  }

  // ───────────────────────── alertes de rupture ─────────────────────────

  private async alertCrossings(shop: Shop, lines: ReturnType<typeof stockLine>[]): Promise<void> {
    if (lines.length === 0) return;
    const now = this.now();
    if (inQuietHours(localTime(now, shop.timezone), this.d.config.quietStart, this.d.config.quietEnd)) {
      this.d.log.info("alert_deferred_quiet_hours", { shop_id: shop.id, products: lines.length });
      return; // the next summary lists these products under "À racheter"
    }
    const date = businessDate(now, shop.timezone);
    const to = await this.recipients(shop.id);
    if (to.length === 0) return;
    for (const line of lines) {
      if (!(await this.d.store.claimAlert(line.product_id, date))) continue; // already alerted today
      try {
        const baseKey = `alert:${line.product_id}:${date}`;
        for (const phone of to) {
          await this.d.notify.send({
            tenant_id: shop.account_id,
            to: phone,
            idempotency_key: await this.keyFor(baseKey, phone, to.length),
            text: composeStockAlert(line),
            template: { name: "stock_alert", params: stockAlertTemplateParams(shop.name, line) },
          });
        }
      } catch (e) {
        await this.d.store.releaseAlert(line.product_id, date); // let a later movement retry
        this.d.log.error("alert_send_failed", { shop_id: shop.id, product_id: line.product_id, error: errMsg(e) });
      }
    }
  }

  /** The contract key, suffixed per recipient only when several people receive the same message. */
  private async keyFor(base: string, phone: string, recipients: number): Promise<string> {
    return recipients > 1 ? `${base}:${(await sha256Hex(phone)).slice(0, 8)}` : base;
  }
}

function sellerFigures(f: SummaryFigures) {
  return {
    sales: f.sales,
    has_activity: f.has_activity,
    top_products: f.top_products,
    restock: f.restock,
    negative_stock: f.negative_stock,
    sales_by_day: f.sales_by_day,
    previous: f.previous,
  };
}

function publicProduct(p: Product) {
  return { id: p.id, name: p.name, unit: p.unit, aliases: p.aliases, price: p.price, cost: p.cost, threshold: p.threshold };
}

function publicMember(m: Member) {
  return { phone: maskPhone(m.phone), name: m.name, role: m.role };
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type ProductCmd = ReturnType<typeof productFields>;

type AuditTarget = { account?: string; shop?: string; draft?: string };

/** Shops opened from a draft start in this zone (as in openAccount): it dates the imported history. */
const DRAFT_TIMEZONE = "Africa/Douala";

/** Imported history has a date, not a time: noon UTC stays on that date in the shop's zone. */
function historyInstant(date: string): string {
  return `${date}T12:00:00.000Z`;
}

function draftVersion(o: Body): number {
  const n = o["version"];
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) throw badRequest("« version » : entier attendu (celle du récapitulatif lu).", { field: "version" });
  return n;
}

function versionConflict(current: number): DomainError {
  return new DomainError("version_conflict", 409, "Le brouillon a changé entre-temps : relisez le récapitulatif.", { version: current });
}

function draftNotEditable(): DomainError {
  return new DomainError("draft_not_editable", 409, "Ce brouillon est déjà validé ou annulé.");
}

function productFields(o: Body) {
  const p = {
    name: v.str(o, "name", { max: 80 }),
    aliases: v.stringList(o, "aliases"),
    unit: v.str(o, "unit", { max: 20 }),
    price: v.optXaf(o, "price"),
    cost: v.optXaf(o, "cost"),
    threshold: v.optQty(o, "threshold"),
  };
  if (p.threshold !== null) assertQtyFitsUnit(p.name, p.unit, p.threshold, "threshold");
  return p;
}
