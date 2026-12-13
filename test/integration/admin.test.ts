import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MANAGER, OWNER, SELLER, STRANGER, makeHarness, seedShop } from "../support/harness.ts";
import { configFrom } from "../../src/index.ts";
import { MAX_IMPORT_ROWS } from "../../src/app/service.ts";

const ADMIN = "+237699000059";
const admin = () => makeHarness({ superadminPhones: [ADMIN] });
const audit = (h: ReturnType<typeof admin>) =>
  h.d1.db.prepare("SELECT actor_phone, action, target_shop, request_id, outcome FROM admin_audit ORDER BY id").all() as Array<Record<string, unknown>>;
const count = (h: ReturnType<typeof admin>, table: string) => (h.d1.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;

describe("Superadmin (ADR-0002)", () => {
  it("la liste vient de SUPERADMIN_PHONES, E.164 strict ; vide = personne", () => {
    assert.deepEqual(configFrom({ SUPERADMIN_PHONES: " +237699000059, 699000058 ,+33612345678" } as never).superadminPhones, ["+237699000059", "+33612345678"]);
    assert.deepEqual(configFrom({} as never).superadminPhones, []);
  });

  it("non-superadmin, y compris le patron : 403 sur chaque route, refus journalisé, rien d'autre écrit", async () => {
    const h = admin();
    const { account_id, shop_id } = await seedShop(h);
    const before = { products: count(h, "products"), members: count(h, "members"), accounts: count(h, "accounts") };
    const calls = [
      ["/v1/admin/accounts", { request_id: "x1", author_phone: OWNER, owner_phone: STRANGER, shop_name: "X" }],
      [`/v1/admin/shops/${shop_id}/products/import`, { request_id: "x2", author_phone: MANAGER, items: [{ name: "Riz", unit: "sac" }] }],
      [`/v1/admin/shops/${shop_id}/members`, { request_id: "x3", author_phone: OWNER, phone: STRANGER, role: "manager" }],
      [`/v1/admin/accounts/${account_id}/plan`, { request_id: "x4", author_phone: SELLER, plan: "pro", months: 1, reason: "test" }],
      ["/v1/admin/accounts", { request_id: "x5", owner_phone: STRANGER, shop_name: "X" }],
    ] as const;
    for (const [path, body] of calls) {
      const r = await h.call("POST", path, body);
      assert.equal(r.status, 403, path);
      assert.equal(r.body.error.code, "not_superadmin");
    }
    assert.deepEqual({ products: count(h, "products"), members: count(h, "members"), accounts: count(h, "accounts") }, before);
    assert.equal(h.entitlement.grants.length, 0);
    const rows = audit(h);
    assert.equal(rows.length, 5);
    assert.ok(rows.every((r) => r["outcome"] === "denied"));
    assert.equal(rows[4]!["actor_phone"], null, "auteur absent : refusé, journalisé sans numéro");
  });

  it("crée compte + boutique pour un patron, journalisé dans le même lot ; rejeu = zéro écriture", async () => {
    const h = admin();
    const body = { request_id: "acc-1", author_phone: ADMIN, owner_phone: OWNER, owner_name: "Awa", shop_name: "Chez Awa" };
    const r = await h.call("POST", "/v1/admin/accounts", body);
    assert.equal(r.status, 201);
    assert.equal(r.body.role, "owner");
    const m = await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`);
    assert.equal(m.body.role, "owner", "le patron est bien patron, pas le Superadmin");
    assert.equal(audit(h).length, 1);
    assert.equal(audit(h)[0]!["outcome"], "ok");

    const writes = h.d1.writes;
    const again = await h.call("POST", "/v1/admin/accounts", body);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.account_id, r.body.account_id);
    assert.equal(h.d1.writes, writes);
    assert.equal(h.entitlement.trials.length, 1);

    const other = await h.call("POST", "/v1/admin/accounts", { ...body, shop_name: "Autre" });
    assert.equal(other.status, 409, "même request_id, autre commande");
  });

  it("ajoute gérant et vendeur sans être membre ; jamais un patron ; limites de formule appliquées", async () => {
    const h = admin();
    const { shop_id } = await seedShop(h);
    const ok = await h.call("POST", `/v1/admin/shops/${shop_id}/members`, { request_id: "m1", author_phone: ADMIN, phone: STRANGER, role: "seller" });
    assert.equal(ok.status, 201);
    assert.equal((await h.call("POST", `/v1/admin/shops/${shop_id}/members`, { request_id: "m1", author_phone: ADMIN, phone: STRANGER, role: "seller" })).body.duplicate, true);
    const owner = await h.call("POST", `/v1/admin/shops/${shop_id}/members`, { request_id: "m2", author_phone: ADMIN, phone: "+237677000050", role: "owner" });
    assert.equal(owner.status, 400);
    h.entitlement.membersMax = 4;
    const full = await h.call("POST", `/v1/admin/shops/${shop_id}/members`, { request_id: "m3", author_phone: ADMIN, phone: "+237677000051", role: "manager" });
    assert.equal(full.status, 403);
    assert.equal(full.body.error.code, "limit_reached");
  });

  it("import : produits + stock initial en un lot, idempotent", async () => {
    const h = admin();
    const { shop_id } = await seedShop(h);
    const body = {
      request_id: "imp-1", author_phone: ADMIN,
      items: [{ name: "Savon", unit: "pièce", price: 500, cost: 300, stock: 12 }, { name: "Riz", aliases: ["riz blanc"], unit: "sac" }],
    };
    const r = await h.call("POST", `/v1/admin/shops/${shop_id}/products/import`, body);
    assert.equal(r.status, 201);
    assert.deepEqual([r.body.imported, r.body.stocked], [2, 1]);
    const s = await h.call("GET", `/v1/shops/${shop_id}/stock?q=savon`);
    assert.equal(s.body.stock[0].qty, 12);
    const writes = h.d1.writes;
    const again = await h.call("POST", `/v1/admin/shops/${shop_id}/products/import`, body);
    assert.equal(again.body.duplicate, true);
    assert.equal(h.d1.writes, writes);
    assert.equal(count(h, "products"), 2);
    assert.equal(audit(h).filter((a) => a["action"] === "admin.products.import").length, 1);
  });

  it("import refusé au-delà de la borne, et tout-ou-rien sur un doublon : rien n'est écrit", async () => {
    const h = admin();
    const { shop_id } = await seedShop(h);
    const items = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => ({ name: `P${i}`, unit: "pièce" }));
    const big = await h.call("POST", `/v1/admin/shops/${shop_id}/products/import`, { request_id: "big", author_phone: ADMIN, items });
    assert.equal(big.status, 400);
    const dup = await h.call("POST", `/v1/admin/shops/${shop_id}/products/import`, {
      request_id: "dup", author_phone: ADMIN, items: [{ name: "Savon", unit: "pièce", stock: 3 }, { name: "savon", unit: "pièce" }],
    });
    assert.equal(dup.status, 409);
    assert.equal(count(h, "products"), 0);
    assert.equal(count(h, "movements"), 0);
    assert.equal(audit(h).length, 0);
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
    assert.equal((await h.call("POST", "/v1/admin/accounts/acc_inconnu/plan", { ...body, request_id: "g3" })).status, 404);
    h.entitlement.unreachable = true;
    const down = await h.call("POST", `/v1/admin/accounts/${account_id}/plan`, { ...body, request_id: "g4" });
    assert.notEqual(down.status, 200, "Abonnement injoignable : aucune validation supposée");
    assert.equal(audit(h).filter((a) => a["outcome"] === "ok").length, 1);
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
    await h.call("POST", "/v1/admin/accounts", { request_id: "z", author_phone: STRANGER, owner_phone: OWNER, shop_name: "X" });
    assert.throws(() => h.d1.db.prepare("UPDATE admin_audit SET outcome = 'ok'").run(), /append-only/);
    assert.throws(() => h.d1.db.prepare("DELETE FROM admin_audit").run(), /append-only/);
  });
});
