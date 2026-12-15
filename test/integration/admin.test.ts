import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MANAGER, OWNER, SELLER, STRANGER, TOKEN_NOTIFY, makeHarness, seedShop } from "../support/harness.ts";
import { configFrom } from "../../src/index.ts";

const ADMIN = "+237699000059";
const admin = () => makeHarness({ superadminPhones: [ADMIN] });
const audit = (h: ReturnType<typeof admin>) =>
  h.d1.db.prepare("SELECT actor_phone, action, target_shop, request_id, outcome FROM admin_audit ORDER BY id").all() as Array<Record<string, unknown>>;
const count = (h: ReturnType<typeof admin>, table: string) => (h.d1.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
const newDraft = (h: ReturnType<typeof admin>) =>
  h.call("POST", "/v1/admin/drafts", { request_id: "d1", author_phone: ADMIN, owner_phone: OWNER, owner_name: "Awa", shop_name: "Chez Awa" });
const lines = (h: ReturnType<typeof admin>, id: string, version: number, ops: unknown[], requestId = `l${version}`) =>
  h.call("POST", `/v1/admin/drafts/${id}/lines`, { request_id: requestId, author_phone: ADMIN, version, ops });
/** Two months of history: Savon ends on 12 declared pieces after 10 bought and 9 sold. */
const HISTORY = [
  { type: "product", name: "Savon", unit: "pièce", price: 500, cost: 300, stock: 12 },
  { type: "product", name: "Riz", aliases: ["riz blanc"], unit: "sac" },
  { type: "sale", date: "2026-10-05", product: "savon", qty: 4, unit_price: 500 },
  { type: "purchase", date: "2026-10-02", product: "Savon", qty: 10, unit_cost: 600 },
  { type: "sale", date: "2026-11-20", product: "Savon", qty: 5, unit_price: 500 },
  { type: "expense", date: "2026-10-31", amount: 30000, label: "salaire vendeur", category: "salaire" },
  { type: "expense", date: "2026-11-03", amount: 2000, label: "transport" },
  { type: "debt", who: "Mama Ngo", direction: "owed_to_us", amount: 5000, date: "2026-11-10" },
  { type: "member", phone: SELLER, name: "Paul", role: "seller" },
].map((line) => ({ op: "add", line }));

describe("Superadmin (ADR-0002)", () => {
  it("la liste vient de SUPERADMIN_PHONES, E.164 strict ; vide = personne", () => {
    assert.deepEqual(configFrom({ SUPERADMIN_PHONES: " +237699000059, 699000058 ,+33612345678" } as never).superadminPhones, ["+237699000059", "+33612345678"]);
    assert.deepEqual(configFrom({} as never).superadminPhones, []);
  });

  it("non-superadmin, y compris le patron : 403 sur chaque route, refus journalisé, rien d'autre écrit", async () => {
    const h = admin();
    const { account_id } = await seedShop(h);
    const before = { products: count(h, "products"), members: count(h, "members"), accounts: count(h, "accounts"), drafts: count(h, "onboarding_drafts") };
    const calls = [
      ["POST", "/v1/admin/drafts", { request_id: "x1", author_phone: OWNER, owner_phone: STRANGER, shop_name: "X" }, undefined],
      ["POST", "/v1/admin/drafts/drf_x/lines", { request_id: "x2", author_phone: MANAGER, version: 1, ops: [] }, undefined],
      ["POST", "/v1/admin/drafts/drf_x/commit", { request_id: "x3", author_phone: OWNER, version: 1 }, undefined],
      ["GET", "/v1/admin/drafts", undefined, SELLER],
      ["GET", "/v1/admin/drafts/drf_x", undefined, undefined],
      ["POST", `/v1/admin/accounts/${account_id}/plan`, { request_id: "x4", author_phone: SELLER, plan: "pro", months: 1, reason: "test" }, undefined],
      ["POST", "/v1/admin/drafts", { request_id: "x5", owner_phone: STRANGER, shop_name: "X" }, undefined],
    ] as const;
    for (const [method, path, body, author] of calls) {
      const r = await h.call(method, path, body, author ? { author } : {});
      assert.equal(r.status, 403, path);
      assert.equal(r.body.error.code, "not_superadmin");
    }
    assert.deepEqual({ products: count(h, "products"), members: count(h, "members"), accounts: count(h, "accounts"), drafts: count(h, "onboarding_drafts") }, before);
    assert.equal(h.entitlement.grants.length, 0);
    const rows = audit(h);
    assert.equal(rows.length, 7);
    assert.ok(rows.every((r) => r["outcome"] === "denied"));
    assert.equal(rows[6]!["actor_phone"], null, "auteur absent : refusé, journalisé sans numéro");
  });

  it("brouillon : création, lignes, récapitulatif par mois ; version périmée refusée", async () => {
    const h = admin();
    const d = await newDraft(h);
    assert.equal(d.status, 201);
    assert.equal(count(h, "accounts"), 0, "rien n'existe avant le commit");
    const r = await lines(h, d.body.draft_id, 1, HISTORY);
    assert.equal(r.status, 200);
    assert.equal(r.body.version, 2);
    assert.deepEqual(r.body.problems, []);
    assert.deepEqual(r.body.summary.periods, {
      "2026-10": { sales: 2000, purchases: 6000, expenses: 0, salaries: 30000 },
      "2026-11": { sales: 2500, purchases: 0, expenses: 2000, salaries: 0 },
    });
    assert.deepEqual(r.body.summary.debts, { owed_to_us: 5000, we_owe: 0 });
    assert.equal(r.body.summary.stocked_products, 1);
    const read = await h.call("GET", `/v1/admin/drafts/${d.body.draft_id}`, undefined, { author: ADMIN });
    assert.deepEqual(read.body.summary, r.body.summary);
    const list = await h.call("GET", `/v1/admin/drafts`, undefined, { author: ADMIN });
    assert.deepEqual(list.body.drafts.map((x: { draft_id: string }) => x.draft_id), [d.body.draft_id]);

    const stale = await lines(h, d.body.draft_id, 1, [{ op: "remove", id: "l1" }], "stale");
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "version_conflict");
    const set = await lines(h, d.body.draft_id, 2, [{ op: "set", id: "l3", line: { type: "sale", date: "2026-10-05", product: "savon", qty: 1, unit_price: 500 } }, { op: "remove", id: "l9" }], "set");
    assert.equal(set.body.version, 3);
    assert.equal(set.body.summary.periods["2026-10"].sales, 500);
    assert.equal(set.body.lines.length, HISTORY.length - 1);
  });

  it("dates hors bornes refusées à la saisie ; produit inconnu listé dans problems", async () => {
    const h = admin();
    const { body } = await newDraft(h);
    const sale = (date: string, product = "Savon") => [{ op: "add", line: { type: "sale", date, product, qty: 1, unit_price: 500 } }];
    const future = await lines(h, body.draft_id, 1, sale("2026-12-10"), "f");
    assert.equal(future.status, 400);
    assert.equal(future.body.error.code, "date_in_future");
    const old = await lines(h, body.draft_id, 1, sale("2024-12-08"), "o");
    assert.equal(old.status, 400);
    assert.equal(old.body.error.code, "date_too_old");
    assert.equal((await lines(h, body.draft_id, 1, sale("2024-12-09"), "edge")).status, 200, "24 mois pile : accepté");
    const unknown = await lines(h, body.draft_id, 2, sale("2026-12-09", "Gari"), "u");
    assert.deepEqual(unknown.body.problems.map((p: { code: string }) => p.code), ["unknown_product", "unknown_product"]);
    const commit = await h.call("POST", `/v1/admin/drafts/${body.draft_id}/commit`, { request_id: "c", author_phone: ADMIN, version: 3 });
    assert.equal(commit.status, 400);
    assert.equal(commit.body.error.code, "draft_invalid");
    assert.equal(count(h, "accounts"), 0);
  });

  it("commit : tout en un lot, sans message ; chiffres d'origine par mois, stock déclaré, jour du commit à zéro", async () => {
    const h = admin();
    const { body } = await newDraft(h);
    await lines(h, body.draft_id, 1, HISTORY);
    const commitBody = { request_id: "c1", author_phone: ADMIN, version: 2 };
    const r = await h.call("POST", `/v1/admin/drafts/${body.draft_id}/commit`, commitBody);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.imported, { products: 2, members: 1, sales: 2, purchases: 1, expenses: 2, debts: 1, stocked_products: 1 });
    const { shop_id } = r.body;
    assert.equal(h.notify.sent.length, 0, "aucun message au commit");
    assert.equal(h.entitlement.trials.length, 1);
    assert.equal((await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`)).body.role, "owner");
    assert.equal((await h.call("GET", `/v1/members/${encodeURIComponent(SELLER)}`)).body.role, "seller");

    const month = async (date: string) =>
      (await h.call("GET", `/v1/shops/${shop_id}/summary?period=month&date=${date}`, undefined, { actor: OWNER })).body.figures;
    for (const [date, key] of [["2026-10-15", "2026-10"], ["2026-11-15", "2026-11"]] as const) {
      const f = await month(date);
      const p = (await h.call("GET", `/v1/admin/drafts/${body.draft_id}`, undefined, { author: ADMIN })).body.summary.periods[key];
      // The report counts salaries among expenses; the recap shows them apart.
      assert.deepEqual([f.sales, f.purchases, f.expenses], [p.sales, p.purchases, p.expenses + p.salaries], key);
    }
    const day = (await h.call("GET", `/v1/shops/${shop_id}/summary?period=day&date=2026-12-09`, undefined, { actor: OWNER })).body.figures;
    assert.deepEqual([day.sales, day.purchases, day.expenses], [0, 0, 0]);
    const stock = await h.call("GET", `/v1/shops/${shop_id}/stock?q=savon`);
    assert.equal(stock.body.stock[0].qty, 12, "stock final = stock déclaré");

    const writes = h.d1.writes;
    const again = await h.call("POST", `/v1/admin/drafts/${body.draft_id}/commit`, commitBody);
    assert.equal(again.body.duplicate, true);
    assert.equal(h.d1.writes, writes);
    const other = await h.call("POST", `/v1/admin/drafts/${body.draft_id}/commit`, { ...commitBody, request_id: "c2", version: 3 });
    assert.equal(other.status, 409);
    assert.equal(other.body.error.code, "draft_committed");
    assert.equal(count(h, "accounts"), 1);
    assert.equal(audit(h).filter((a) => a["action"] === "admin.draft.commit").length, 1);
  });

  it("stock d'ouverture : ajustement positif (ventes sans achats) ou négatif, l'ordre du lot n'y change rien", async () => {
    const h = admin();
    const { body } = await newDraft(h);
    const add = (line: Record<string, unknown>) => ({ op: "add", line });
    await lines(h, body.draft_id, 1, [
      add({ type: "product", name: "Savon", unit: "pièce", price: 500, stock: 5 }),
      add({ type: "sale", date: "2026-11-02", product: "Savon", qty: 12, unit_price: 500 }),
      add({ type: "product", name: "Riz", unit: "sac", cost: 15000, stock: 0 }),
      add({ type: "purchase", date: "2026-11-01", product: "Riz", qty: 10, unit_cost: 15000 }),
      add({ type: "sale", date: "2026-11-03", product: "Riz", qty: 4, unit_price: 18000 }),
    ]);
    const r = await h.call("POST", `/v1/admin/drafts/${body.draft_id}/commit`, { request_id: "c", author_phone: ADMIN, version: 2 });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const adjust = h.d1.db.prepare("SELECT qty FROM movements WHERE type = 'adjust' ORDER BY qty").all() as Array<{ qty: number }>;
    assert.deepEqual(adjust.map((a) => a.qty), [-6, 17]);
    const qty = async (q: string) => (await h.call("GET", `/v1/shops/${r.body.shop_id}/stock?q=${q}`)).body.stock[0].qty;
    assert.equal(await qty("savon"), 5);
    assert.equal(await qty("riz"), 0);
  });

  it("borne : 200 lignes validées en un lot, la 201e refusée", async () => {
    const h = admin();
    const { body } = await newDraft(h);
    // Worst case for the batch (about 600 statements): every line a stocked product. A D1 batch counts as one query per invocation.
    const ops = Array.from({ length: 50 }, (_, i) => ({ op: "add", line: { type: "product", name: `P${i}`, unit: "pièce", stock: 1 } }));
    let version = 1;
    for (let i = 0; i < 4; i++) {
      const r = await h.call("POST", `/v1/admin/drafts/${body.draft_id}/lines`, {
        request_id: `b${i}`, author_phone: ADMIN, version, ops: ops.map((o, j) => ({ ...o, line: { ...o.line, name: `P${i * 50 + j}` } })),
      });
      assert.equal(r.status, 200);
      version = r.body.version;
    }
    const over = await lines(h, body.draft_id, version, [ops[0]], "over");
    assert.equal(over.status, 400);
    assert.equal(over.body.error.code, "too_many_lines");
    const r = await h.call("POST", `/v1/admin/drafts/${body.draft_id}/commit`, { request_id: "c", author_phone: ADMIN, version });
    assert.equal(r.status, 201);
    assert.equal(count(h, "products"), 200);
  });

  it("bienvenue : 409 avant commit, envoyée une fois, 502 puis reprise", async () => {
    const h = admin();
    const { body } = await newDraft(h);
    const send = (id: string) => h.call("POST", `/v1/admin/drafts/${body.draft_id}/welcome/send`, { request_id: id, author_phone: ADMIN });
    const preview = await h.call("GET", `/v1/admin/drafts/${body.draft_id}/welcome`, undefined, { author: ADMIN });
    assert.equal(preview.status, 200);
    assert.match(preview.body.text, /Chez Awa/);
    assert.equal(preview.body.to_masked, "••01");
    assert.equal(preview.body.sent, false);
    const early = await send("w0");
    assert.equal(early.status, 409);
    assert.equal(early.body.error.code, "draft_not_committed");

    await lines(h, body.draft_id, 1, [{ op: "add", line: { type: "product", name: "Savon", unit: "pièce" } }]);
    assert.equal((await h.call("POST", `/v1/admin/drafts/${body.draft_id}/commit`, { request_id: "c", author_phone: ADMIN, version: 2 })).status, 201);
    h.notify.failWith = new Error("down");
    const down = await send("w1");
    assert.equal(down.status, 502);
    assert.equal(down.body.error.code, "notify_failed");
    h.notify.failWith = null;
    const ok = await send("w1");
    assert.equal(ok.status, 200, "même request_id : la reprise est permise");
    assert.equal(h.notify.sent.length, 1);
    assert.equal(h.notify.sent[0]!.to, OWNER);
    assert.equal(h.notify.sent[0]!.text, preview.body.text);
    const twice = await send("w2");
    assert.equal(twice.status, 409);
    assert.equal(twice.body.error.code, "welcome_already_sent");
    assert.equal(h.notify.sent.length, 1);
    assert.equal((await h.call("GET", `/v1/admin/drafts/${body.draft_id}/welcome`, undefined, { author: ADMIN })).body.sent, true);
  });

  it("annulation : le brouillon n'est plus modifiable ni validable", async () => {
    const h = admin();
    const { body } = await newDraft(h);
    const c = await h.call("POST", `/v1/admin/drafts/${body.draft_id}/cancel`, { request_id: "k", author_phone: ADMIN });
    assert.deepEqual(c.body, { draft_id: body.draft_id, status: "cancelled" });
    assert.equal((await lines(h, body.draft_id, 2, HISTORY)).body.error.code, "draft_not_editable");
    assert.equal((await h.call("POST", `/v1/admin/drafts/${body.draft_id}/commit`, { request_id: "c", author_phone: ADMIN, version: 2 })).body.error.code, "draft_cancelled");
    assert.equal((await h.call("GET", `/v1/admin/drafts`, undefined, { author: ADMIN })).body.drafts.length, 0);
    assert.equal(count(h, "accounts"), 0);
  });

  it("valide une formule via Abonnement (grant) et journalise", async () => {
    const h = admin();
    const { account_id } = await seedShop(h);
    const body = { request_id: "g1", author_phone: ADMIN, plan: "pro", months: 3, reason: "paiement espèces" };
    const r = await h.call("POST", `/v1/admin/accounts/${account_id}/plan`, body);
    assert.equal(r.status, 200);
    assert.deepEqual(h.entitlement.grants, [{ accountId: account_id, request_id: "g1", plan: "pro", months: 3, reason: "paiement espèces", granted_by: ADMIN }]);
    assert.equal((await h.call("POST", `/v1/admin/accounts/${account_id}/plan`, body)).body.duplicate, true);
    assert.equal(h.entitlement.grants.length, 1);
    assert.equal((await h.call("POST", `/v1/admin/accounts/${account_id}/plan`, { ...body, request_id: "g2", months: 0 })).status, 400);
    const tooLong = await h.call("POST", `/v1/admin/accounts/${account_id}/plan`, { ...body, request_id: "g5", months: 25 });
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.body.error.message, "« months » : entier de 1 à 24 attendu.");
    assert.equal((await h.call("POST", "/v1/admin/accounts/acc_inconnu/plan", { ...body, request_id: "g3" })).status, 404);
    h.entitlement.unreachable = true;
    const down = await h.call("POST", `/v1/admin/accounts/${account_id}/plan`, { ...body, request_id: "g4" });
    assert.notEqual(down.status, 200, "Abonnement injoignable : aucune validation supposée");
    assert.equal(audit(h).filter((a) => a["outcome"] === "ok").length, 1);
  });

  describe("recherche de client", () => {
    const search = (h: ReturnType<typeof admin>, query: unknown, author = ADMIN, extra: Record<string, unknown> = {}) =>
      h.call("POST", "/v1/admin/accounts/search", { author_phone: author, query, ...extra });
    const open = async (h: ReturnType<typeof admin>, shop_name: string, owner_phone: string) => {
      const r = await h.call("POST", "/v1/accounts", { request_id: `acc-${owner_phone.slice(1)}`, owner_phone, shop_name });
      assert.equal(r.status, 201);
      return r.body as { account_id: string; shop_id: string };
    };
    const names = (r: { body: { accounts: Array<{ shop_name: string }> } }) => r.body.accounts.map((x) => x.shop_name);

    it("refus : non-superadmin 403 journalisé, jeton autre qu'Eli refusé, query ou request_id invalide 400", async () => {
      const h = admin();
      await seedShop(h);
      const denied = await search(h, "awa", OWNER, { request_id: "s1" });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error.code, "not_superadmin");
      assert.deepEqual(audit(h).map((r) => ({ ...r })), [{ actor_phone: OWNER, action: "admin.accounts.search", target_shop: null, request_id: "s1", outcome: "denied" }]);
      const notEli = await h.call("POST", "/v1/admin/accounts/search", { author_phone: ADMIN, query: "awa" }, { token: TOKEN_NOTIFY });
      assert.equal(notEli.status, 403);
      assert.equal(notEli.body.error.code, "forbidden");
      for (const q of ["a", " a ", "x".repeat(61), 12, undefined]) assert.equal((await search(h, q)).status, 400, String(q));
      for (const rid of ["", 5, null]) {
        const r = await search(h, "awa", ADMIN, { request_id: rid });
        assert.deepEqual([r.status, r.body.error.details?.field], [400, "request_id"], String(rid));
      }
      assert.equal(audit(h).length, 1);
    });

    it("nom (casse et accents ignorés), numéro du patron, tri, un compte par entrée, statut, journal ; rien d'autre écrit", async () => {
      const h = admin();
      await seedShop(h);
      const a = await open(h, "Épicerie du Coin", "+237677000101");
      await open(h, "epicerie", "+237677000102");
      await open(h, "Boulangerie Ngo", "+237677000103");
      const second = await h.call("POST", `/v1/accounts/${a.account_id}/shops`, { request_id: "s2", author_phone: "+237677000101", name: "Épicerie Marché" });
      assert.equal(second.status, 201);
      const before = { shops: count(h, "shops"), members: count(h, "members"), accounts: count(h, "accounts"), idem: count(h, "idempotency") };

      const none = await search(h, "pressing");
      assert.deepEqual(none, { status: 200, body: { accounts: [], truncated: false } });
      const one = await search(h, "boulang", ADMIN, { request_id: "q2" });
      assert.equal(one.status, 200);
      assert.equal(one.body.accounts.length, 1);
      assert.equal(one.body.accounts[0].owner_phone, "+237677000103", "numéro complet pour le Superadmin");
      assert.equal(one.body.accounts[0].status, "active");
      assert.deepEqual(names(await search(h, "Épicerie")), ["epicerie", "Épicerie du Coin"], "exacte d'abord ; une entrée par compte, sa première boutique trouvée");
      assert.deepEqual(names(await search(h, "EPICERIE")), ["epicerie", "Épicerie du Coin"]);
      assert.deepEqual(names(await search(h, "épicerie du")), ["Épicerie du Coin"]);
      assert.deepEqual(names(await search(h, "marché")), ["Épicerie Marché"]);

      const byPhone = await search(h, "677 000-101");
      assert.deepEqual(byPhone.body.accounts, [{ account_id: a.account_id, shop_name: "Épicerie du Coin", owner_phone: "+237677000101", status: "active" }]);
      assert.deepEqual(names(await search(h, "+237 677 000 10")), ["Boulangerie Ngo", "epicerie", "Épicerie du Coin"]);
      assert.equal((await search(h, "677000003")).body.accounts.length, 0, "un vendeur n'est pas le patron");

      h.entitlement.unreachable = true;
      const down = await search(h, "boulang");
      assert.equal(down.status, 200, "Abonnement injoignable : la recherche répond quand même");
      assert.equal(down.body.accounts[0].status, null);

      assert.deepEqual({ shops: count(h, "shops"), members: count(h, "members"), accounts: count(h, "accounts"), idem: count(h, "idempotency") }, before);
      const rows = audit(h);
      assert.equal(rows.length, 10);
      assert.ok(rows.every((r) => r["action"] === "admin.accounts.search" && r["outcome"] === "ok" && r["actor_phone"] === ADMIN));
      assert.equal(rows[1]!["request_id"], "q2");
      assert.ok(!h.logs.some((l) => l.includes("000-101")), "la requête n'est pas journalisée");
    });

    it("plus de 10 comptes : 10 entrées et truncated", async () => {
      const h = admin();
      for (let i = 0; i < 12; i++) await open(h, `Boutique ${String(i).padStart(2, "0")}`, `+2376770002${String(i).padStart(2, "0")}`);
      const r = await search(h, "boutique");
      assert.equal(r.body.accounts.length, 10);
      assert.equal(r.body.truncated, true);
      assert.equal(r.body.accounts[0].shop_name, "Boutique 00");
      assert.equal((await search(h, "boutique 11")).body.truncated, false);
    });
  });

  it("GET members : superadmin seulement pour un numéro listé, même sans boutique", async () => {
    const h = admin();
    await seedShop(h);
    const owner = await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`);
    assert.equal("superadmin" in owner.body, false);
    assert.equal("admin_actions" in owner.body, false);
    const a = await h.call("GET", `/v1/members/${encodeURIComponent(ADMIN)}`);
    assert.equal(a.status, 200);
    assert.equal(a.body.superadmin, true);
    assert.ok(a.body.admin_actions.includes("admin.plan.grant"));
    assert.equal((await h.call("GET", `/v1/members/${encodeURIComponent(STRANGER)}`)).status, 404);
  });

  it("admin_audit est en ajout seul", async () => {
    const h = admin();
    await h.call("POST", "/v1/admin/drafts", { request_id: "z", author_phone: STRANGER, owner_phone: OWNER, shop_name: "X" });
    assert.throws(() => h.d1.db.prepare("UPDATE admin_audit SET outcome = 'ok'").run(), /append-only/);
    assert.throws(() => h.d1.db.prepare("DELETE FROM admin_audit").run(), /append-only/);
  });
});

describe("Inscription sans coordonnées", () => {
  it("prépare, complète, valide sans compte ni envoi prématuré", async () => {
    const h = admin();
    const before = count(h,"accounts");
    const create = {request_id:"deferred",author_phone:ADMIN,shop_name:"Parfurama"};
    const d = await h.call("POST","/v1/admin/drafts",create);
    assert.equal(d.status,201);
    assert.equal(d.body.owner_phone,null);
    const id=d.body.draft_id;
    assert.equal((await h.call("POST","/v1/admin/drafts",create)).body.duplicate,true);
    const added=await lines(h,id,1,[{op:"add",line:{type:"product",name:"Fiole 30 ml",unit:"pièce",stock:12}}]);
    assert.equal(added.status,200);
    const commit = (version:number) => h.call("POST",`/v1/admin/drafts/${id}/commit`,{request_id:"commit-"+version,author_phone:ADMIN,version});
    assert.equal((await commit(2)).body.error.code,"owner_phone_required");
    assert.equal(count(h,"accounts"),before);
    assert.equal(h.notify.sent.length,0);
    const contact = {request_id:"contact",author_phone:ADMIN,version:2,owner_phone:OWNER,owner_name:"Awa"};
    const path=`/v1/admin/drafts/${id}/contact`;
    assert.equal((await h.call("POST",path,{...contact,author_phone:SELLER})).status,403);
    const saved=await h.call("POST",path,contact);
    assert.equal(saved.status,200);
    assert.equal(saved.body.version,3);
    assert.equal(saved.body.lines.length,1);
    assert.equal((await h.call("POST",path,contact)).body.duplicate,true);
    assert.equal((await h.call("POST",path,{...contact,request_id:"stale"})).body.error.code,"version_conflict");
    assert.equal(count(h,"accounts"),before);
    assert.equal((await commit(3)).status,201);
    assert.equal(count(h,"accounts"),before+1);
    assert.equal(h.notify.sent.length,0);
    assert.equal((await h.call("POST",path,{...contact,request_id:"late",version:4})).body.error.code,"draft_not_editable");
  });
});
