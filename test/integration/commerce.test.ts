import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MANAGER, OWNER, SELLER, STRANGER, TOKEN_ELI, TOKEN_NOTIFY, addProduct, makeHarness, seedShop } from "../support/harness.ts";

const mv = (shop: string, body: Record<string, unknown>) => [`/v1/shops/${shop}/movements`, body] as const;

describe("comptes et membres", () => {
  it("crée le compte, la boutique, le patron et l'essai", async () => {
    const h = makeHarness();
    const r = await h.call("POST", "/v1/accounts", { request_id: "a1", owner_phone: "677 00 00 01", owner_name: "Awa", shop_name: "Chez Awa" });
    assert.equal(r.status, 201);
    assert.equal(r.body.role, "owner");
    assert.equal(r.body.trial_created, true);
    assert.equal(h.entitlement.trials.length, 1);
    assert.equal(h.entitlement.trials[0]!.accountId, r.body.account_id);

    const m = await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`);
    assert.equal(m.status, 200);
    assert.equal(m.body.account_id, r.body.account_id);
    assert.equal(m.body.shop_id, r.body.shop_id);
    assert.equal(m.body.role, "owner");
    assert.equal(m.body.shops.length, 1);
  });

  it("numéro inconnu : 404", async () => {
    const h = makeHarness();
    const r = await h.call("GET", `/v1/members/${encodeURIComponent(STRANGER)}`);
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, "unknown_member");
  });

  it("rejouer la création de compte : 200, même réponse, zéro écriture, un seul essai", async () => {
    const h = makeHarness();
    const body = { request_id: "a1", owner_phone: OWNER, owner_name: "Awa", shop_name: "Chez Awa" };
    const first = await h.call("POST", "/v1/accounts", body);
    const writes = h.d1.writes;
    const second = await h.call("POST", "/v1/accounts", body);
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.account_id, first.body.account_id);
    assert.equal(h.d1.writes, writes, "aucune écriture au second appel");
    assert.equal(h.entitlement.trials.length, 1);
  });

  it("même request_id avec un autre contenu : 409", async () => {
    const h = makeHarness();
    await h.call("POST", "/v1/accounts", { request_id: "a1", owner_phone: OWNER, owner_name: "Awa", shop_name: "A" });
    const r = await h.call("POST", "/v1/accounts", { request_id: "a1", owner_phone: OWNER, owner_name: "Awa", shop_name: "B" });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "idempotency_conflict");
  });

  it("l'essai impossible à créer ne bloque pas la création en mode ouvert", async () => {
    const h = makeHarness();
    h.entitlement.unreachable = true;
    const r = await h.call("POST", "/v1/accounts", { request_id: "a1", owner_phone: OWNER, shop_name: "A" });
    assert.equal(r.status, 201);
    assert.equal(r.body.trial_created, false);
  });

  it("création du compte : 401/403 d'Entitlement => 503 et rien d'écrit, même en mode ouvert", async () => {
    for (const status of [401, 403]) {
      const h = makeHarness();
      h.entitlement.rejectWith = status;
      const before = h.d1.writes;
      const r = await h.call("POST", "/v1/accounts", { request_id: "a1", owner_phone: OWNER, shop_name: "A" });
      assert.equal(r.status, 503, `status ${status}`);
      assert.equal(r.body.error.code, "entitlement_unavailable");
      assert.equal(h.d1.writes, before);
    }
  });

  it("création du compte : panne temporaire (429, 5xx) => compte créé sans essai en mode ouvert", async () => {
    for (const status of [429, 502, 503]) {
      const h = makeHarness();
      h.entitlement.rejectWith = status;
      const r = await h.call("POST", "/v1/accounts", { request_id: "a1", owner_phone: OWNER, shop_name: "A" });
      assert.equal(r.status, 201, `status ${status}`);
      assert.equal(r.body.trial_created, false);
    }
  });

  it("mode fermé : essai impossible => 503 et rien d'écrit", async () => {
    const h = makeHarness({ entitlementFailMode: "closed" });
    h.entitlement.unreachable = true;
    const before = h.d1.writes;
    const r = await h.call("POST", "/v1/accounts", { request_id: "a1", owner_phone: OWNER, shop_name: "A" });
    assert.equal(r.status, 503);
    assert.equal(h.d1.writes, before);
  });

  it("rôles : le gérant ajoute un vendeur, pas un gérant ; le vendeur n'ajoute personne", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const ok = await h.call("POST", `/v1/shops/${shop_id}/members`, { request_id: "m1", author_phone: MANAGER, phone: "+237677000010", role: "seller" });
    assert.equal(ok.status, 201);
    const ko = await h.call("POST", `/v1/shops/${shop_id}/members`, { request_id: "m2", author_phone: MANAGER, phone: "+237677000011", role: "manager" });
    assert.equal(ko.status, 403);
    const ko2 = await h.call("POST", `/v1/shops/${shop_id}/members`, { request_id: "m3", author_phone: SELLER, phone: "+237677000012", role: "seller" });
    assert.equal(ko2.status, 403);
  });

  it("limite de membres de la formule", async () => {
    const h = makeHarness();
    h.entitlement.membersMax = 3;
    const { shop_id } = await seedShop(h); // 3 membres
    const r = await h.call("POST", `/v1/shops/${shop_id}/members`, { request_id: "m9", author_phone: OWNER, phone: "+237677000020", role: "seller" });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "limit_reached");
  });

  it("un membre retiré ne peut plus écrire", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const rm = await h.call("POST", `/v1/shops/${shop_id}/members/${encodeURIComponent(SELLER)}/remove`, { request_id: "rm1", author_phone: OWNER });
    assert.equal(rm.status, 200);
    assert.ok(!JSON.stringify(rm.body).includes(SELLER), "numéro masqué");
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce" });
    const r = await h.call("POST", ...mv(shop_id, { request_id: "x", type: "in", author_phone: SELLER, items: [{ product: "savon", qty: 1 }] }));
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "not_member");
  });
});

describe("nom du membre et client de la vente", () => {
  const nameUrl = (shop: string, phone: string) => `/v1/shops/${shop}/members/${encodeURIComponent(phone)}/name`;

  it("chacun enregistre son nom ; GET /v1/members le renvoie ; rejouer ne réécrit rien", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const r = await h.call("POST", nameUrl(shop_id, SELLER), { request_id: "n1", author_phone: SELLER, name: "  Jean   Paul " });
    assert.equal(r.status, 200);
    assert.equal(r.body.member.name, "Jean Paul");
    assert.ok(!JSON.stringify(r.body).includes(SELLER), "numéro masqué");
    const again = await h.call("POST", nameUrl(shop_id, SELLER), { request_id: "n1", author_phone: SELLER, name: "  Jean   Paul " });
    assert.deepEqual(again.body, { ...r.body, duplicate: true });
    const m = await h.call("GET", `/v1/members/${encodeURIComponent(SELLER)}`);
    assert.equal(m.body.name, "Jean Paul");
    const same = await h.call("POST", nameUrl(shop_id, SELLER), { request_id: "n2", author_phone: SELLER, name: "Jean Paul" });
    assert.equal(same.status, 200, "même nom, autre request_id : succès sans écriture");
  });

  it("le vendeur ne renomme pas un autre ; le patron renomme le vendeur ; nom vide refusé", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const ko = await h.call("POST", nameUrl(shop_id, OWNER), { request_id: "n3", author_phone: SELLER, name: "Chef" });
    assert.equal(ko.status, 403);
    const ok = await h.call("POST", nameUrl(shop_id, SELLER), { request_id: "n4", author_phone: OWNER, name: "Awa" });
    assert.equal(ok.status, 200);
    const empty = await h.call("POST", nameUrl(shop_id, OWNER), { request_id: "n5", author_phone: OWNER, name: "   " });
    assert.equal(empty.status, 400);
    const gone = await h.call("POST", nameUrl(shop_id, STRANGER), { request_id: "n6", author_phone: OWNER, name: "X" });
    assert.equal(gone.status, 404);
  });

  it("la vente garde le client s'il est donné, sinon rien ; l'achat l'ignore", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce", price: 500 });
    await h.call("POST", ...mv(shop_id, { request_id: "c0", type: "in", author_phone: OWNER, customer: "Fournisseur", items: [{ product: "savon", qty: 10 }] }));
    const a = await h.call("POST", ...mv(shop_id, { request_id: "c1", type: "out", author_phone: SELLER, customer: "Paul", items: [{ product: "savon", qty: 2 }] }));
    assert.equal(a.status, 201);
    const b = await h.call("POST", ...mv(shop_id, { request_id: "c2", type: "out", author_phone: SELLER, items: [{ product: "savon", qty: 1 }] }));
    assert.equal(b.status, 201);
    const rows = h.d1.db.prepare("SELECT type, customer FROM movements ORDER BY created_at, id").all() as { type: string; customer: string | null }[];
    assert.deepEqual(rows.map((r) => [r.type, r.customer]), [["in", null], ["out", "Paul"], ["out", null]]);
  });
});

describe("produits et mouvements", () => {
  it("résout nom, alias, casse, accents et identifiant ; le stock est la somme des mouvements", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const id = await addProduct(h, shop_id, { name: "Savon Marseille", aliases: ["savon vert"], unit: "pièce", price: 500, cost: 300, threshold: 5 });

    const a = await h.call("POST", ...mv(shop_id, { request_id: "r1", type: "in", author_phone: OWNER, source: "text", items: [{ product: "SAVON  marseille", qty: 20 }] }));
    assert.equal(a.status, 201);
    assert.equal(a.body.movement_ids.length, 1);
    assert.deepEqual(a.body.unknown_products, []);
    assert.equal(a.body.stock[0].qty, 20);

    const b = await h.call("POST", ...mv(shop_id, { request_id: "r2", type: "out", author_phone: SELLER, items: [{ product: "Savon Vert", qty: 3 }, { product: id, qty: 2 }] }));
    assert.equal(b.status, 201);
    assert.equal(b.body.movement_ids.length, 2);

    const s = await h.call("GET", `/v1/shops/${shop_id}/stock?q=savon`);
    assert.equal(s.body.stock[0].qty, 15);
    assert.equal(s.body.stock[0].below_threshold, false);
    assert.equal("cost" in s.body.stock[0], false, "le stock ne montre jamais le coût");
  });

  it("produit inconnu : 422 avec candidats, aucune écriture", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce" });
    await addProduct(h, shop_id, { name: "Sucre", unit: "kg" });
    const before = h.d1.writes;
    const r = await h.call("POST", ...mv(shop_id, { request_id: "u1", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 1 }, { product: "Savonn", qty: 1 }, { product: "xyzzy", qty: 1 }] }));
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, "unknown_product");
    const unknown = r.body.error.details.unknown_products as Array<{ name: string; candidates: unknown[] }>;
    assert.ok(unknown.some((u) => u.name === "xyzzy"));
    assert.equal(h.d1.writes, before, "rien n'est écrit si une ligne est inconnue");
  });

  it("rejouer un mouvement : 200, mêmes ids, zéro écriture, stock inchangé", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce" });
    const body = { request_id: "r1", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 10 }] };
    const first = await h.call("POST", ...mv(shop_id, body));
    const writes = h.d1.writes;
    const again = await h.call("POST", ...mv(shop_id, body));
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.deepEqual(again.body.movement_ids, first.body.movement_ids);
    assert.equal(h.d1.writes, writes);
    const s = await h.call("GET", `/v1/shops/${shop_id}/stock?q=savon`);
    assert.equal(s.body.stock[0].qty, 10);
  });

  it("unité incohérente : 422 unit_mismatch", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Sucre", unit: "kg" });
    const r = await h.call("POST", ...mv(shop_id, { request_id: "r1", type: "in", author_phone: OWNER, items: [{ product: "sucre", qty: 2, unit: "litre" }] }));
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, "unit_mismatch");
  });

  it("inventaire (adjust) : le stock devient la quantité comptée", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Sucre", unit: "kg" });
    await h.call("POST", ...mv(shop_id, { request_id: "r1", type: "in", author_phone: OWNER, items: [{ product: "sucre", qty: 10 }] }));
    const adj = await h.call("POST", ...mv(shop_id, { request_id: "r2", type: "adjust", author_phone: OWNER, items: [{ product: "sucre", qty: 7.5 }] }));
    assert.equal(adj.body.stock[0].qty, 7.5);
    const zero = await h.call("POST", ...mv(shop_id, { request_id: "r3", type: "adjust", author_phone: OWNER, items: [{ product: "sucre", qty: 0 }] }));
    assert.equal(zero.body.stock[0].qty, 0);
  });

  it("produit en double (nom ou alias) : 409", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", aliases: ["sabon"], unit: "pièce" });
    const r = await h.call("POST", `/v1/shops/${shop_id}/products`, { request_id: "p2", name: "SABON", unit: "pièce" });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "duplicate_product");
  });

  it("le vendeur ne fixe pas le prix d'achat", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const r = await h.call("POST", `/v1/shops/${shop_id}/products`, { request_id: "p1", author_phone: SELLER, name: "Savon", unit: "pièce", cost: 300 });
    assert.equal(r.status, 403);
  });

  it("un non-membre ne peut pas saisir", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce" });
    const r = await h.call("POST", ...mv(shop_id, { request_id: "r1", type: "in", author_phone: STRANGER, items: [{ product: "savon", qty: 1 }] }));
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "not_member");
  });
});

describe("recette 10/12 : quantités, réceptions multiproduits, request_id", () => {
  const stockOf = async (h: ReturnType<typeof makeHarness>, shop: string, q: string) =>
    ((await h.call("GET", `/v1/shops/${shop}/stock?q=${q}`)).body.stock[0]?.qty as number | undefined) ?? 0;

  it("5,7 savons en pièce : 422 fractional_quantity, rien d'écrit, même pour la ligne valide", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce" });
    await addProduct(h, shop_id, { name: "Sucre", unit: "kg" });
    const writes = h.d1.writes;
    const items = [{ product: "sucre", qty: 2.5 }, { product: "savon", qty: 5.7 }];
    const r = await h.call("POST", ...mv(shop_id, { request_id: "rx", type: "in", author_phone: OWNER, items }));
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, "fractional_quantity");
    assert.equal(h.d1.writes, writes);
    assert.equal(await stockOf(h, shop_id, "sucre"), 0);
    assert.equal(await stockOf(h, shop_id, "savon"), 0);
  });

  it("les unités de mesure gardent les décimales ; l'inventaire en pièce exige un entier", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Huile", unit: "litre" });
    await addProduct(h, shop_id, { name: "Riz", unit: "sac de 50kg" });
    const ok = await h.call("POST", ...mv(shop_id, { request_id: "r1", type: "in", author_phone: OWNER, items: [{ product: "huile", qty: 1.5 }, { product: "riz", qty: 3 }] }));
    assert.equal(ok.status, 201);
    const adj = await h.call("POST", ...mv(shop_id, { request_id: "r2", type: "adjust", author_phone: OWNER, items: [{ product: "riz", qty: 2.5 }] }));
    assert.equal(adj.status, 422);
    assert.equal(adj.body.error.code, "fractional_quantity");
  });

  it("seuil décimal sur un produit compté en pièce : 422", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const r = await h.call("POST", `/v1/shops/${shop_id}/products`, { request_id: "p1", author_phone: OWNER, name: "Savon", unit: "pièce", threshold: 2.5 });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, "fractional_quantity");
  });

  it("réception multiproduit avec un produit inconnu : 422, aucune ligne écrite ; corrigée puis rejouée sans doublon", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce" });
    const body = { request_id: "eli:abc:movement", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 6 }, { product: "ordinateur", qty: 2 }] };
    const writes = h.d1.writes;
    const r = await h.call("POST", ...mv(shop_id, body));
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, "unknown_product");
    assert.equal(h.d1.writes, writes);
    await addProduct(h, shop_id, { name: "Ordinateur", unit: "pièce" });
    const first = await h.call("POST", ...mv(shop_id, body));
    assert.equal(first.status, 201);
    const again = await h.call("POST", ...mv(shop_id, body));
    assert.equal(again.body.duplicate, true);
    assert.equal(await stockOf(h, shop_id, "savon"), 6);
    assert.equal(await stockOf(h, shop_id, "ordinateur"), 2);
  });

  it("contrat request_id : espaces et accents refusés en 400, sans création ; même id rejoué = même produit", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const bad = await h.call("POST", `/v1/shops/${shop_id}/products`, { request_id: "eli:abc:product:savon de marseille", author_phone: OWNER, name: "Savon de Marseille", unit: "pièce" });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.details.field, "request_id");
    const accent = await h.call("POST", `/v1/shops/${shop_id}/products`, { request_id: "eli:abc:product:pâte", author_phone: OWNER, name: "Pâte", unit: "pièce" });
    assert.equal(accent.status, 400);
    const okBody = { request_id: "eli:abc:product:3f2a9c", author_phone: OWNER, name: "Savon de Marseille", unit: "pièce" };
    const ok = await h.call("POST", `/v1/shops/${shop_id}/products`, okBody);
    assert.equal(ok.status, 201);
    const again = await h.call("POST", `/v1/shops/${shop_id}/products`, okBody);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.product.id, ok.body.product.id);
    const other = await h.call("POST", `/v1/shops/${shop_id}/products`, { ...okBody, request_id: "eli:abd:product:3f2a9c" });
    assert.equal(other.status, 409);
    assert.equal(other.body.error.code, "duplicate_product");
  });

  it("stock négatif signalé dans la réponse du mouvement", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Ordinateur", unit: "pièce" });
    const r = await h.call("POST", ...mv(shop_id, { request_id: "r1", type: "out", author_phone: OWNER, items: [{ product: "ordinateur", qty: 2, unit_price: 1000 }] }));
    assert.equal(r.status, 201);
    assert.equal(r.body.stock[0].qty, -2);
    assert.equal(r.body.stock[0].negative, true);
  });
});

describe("annulation par mouvement inverse", () => {
  async function setup() {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce", price: 500, cost: 300 });
    const first = await h.call("POST", ...mv(shop_id, { request_id: "in1", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 10 }] }));
    const sale = await h.call("POST", ...mv(shop_id, { request_id: "out1", type: "out", author_phone: SELLER, items: [{ product: "savon", qty: 4 }] }));
    return { h, shop_id, inId: first.body.movement_ids[0] as string, saleId: sale.body.movement_ids[0] as string };
  }
  const cancel = (h: Awaited<ReturnType<typeof setup>>["h"], shop: string, id: string, rid: string, who: string) =>
    h.call("POST", `/v1/shops/${shop}/movements/${id}/cancel`, { request_id: rid, author_phone: who });

  it("le vendeur annule sa saisie dans les 10 minutes : le stock revient", async () => {
    const { h, shop_id, saleId } = await setup();
    h.clock.advanceMinutes(9);
    const r = await cancel(h, shop_id, saleId, "c1", SELLER);
    assert.equal(r.status, 201);
    assert.equal(r.body.cancelled_id, saleId);
    assert.equal(r.body.stock[0].qty, 10);
    const rows = h.d1.db.prepare("SELECT COUNT(*) AS c FROM movements").get() as { c: number };
    assert.equal(rows.c, 3, "le journal est append-only : l'original reste, un inverse s'ajoute");
  });

  it("le vendeur ne peut plus annuler après 10 minutes ; le gérant le peut", async () => {
    const { h, shop_id, saleId } = await setup();
    h.clock.advanceMinutes(11);
    const late = await cancel(h, shop_id, saleId, "c1", SELLER);
    assert.equal(late.status, 403);
    assert.equal(late.body.error.code, "cancel_window_expired");
    const ok = await cancel(h, shop_id, saleId, "c2", MANAGER);
    assert.equal(ok.status, 201);
  });

  it("le vendeur n'annule pas la saisie d'un autre", async () => {
    const { h, shop_id, inId } = await setup();
    const r = await cancel(h, shop_id, inId, "c1", SELLER);
    assert.equal(r.status, 403);
  });

  it("double annulation : 409 already_cancelled ; annuler une annulation : 409 not_cancellable", async () => {
    const { h, shop_id, saleId } = await setup();
    const first = await cancel(h, shop_id, saleId, "c1", OWNER);
    const dup = await cancel(h, shop_id, saleId, "c2", OWNER);
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, "already_cancelled");
    const nested = await cancel(h, shop_id, first.body.movement_id, "c3", OWNER);
    assert.equal(nested.status, 409);
    assert.equal(nested.body.error.code, "not_cancellable");
  });

  it("rejouer la même annulation : 200 et zéro écriture", async () => {
    const { h, shop_id, saleId } = await setup();
    await cancel(h, shop_id, saleId, "c1", OWNER);
    const writes = h.d1.writes;
    const again = await cancel(h, shop_id, saleId, "c1", OWNER);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(h.d1.writes, writes);
  });

  it("mouvement d'une autre boutique : 404", async () => {
    const { h, saleId } = await setup();
    const other = await h.call("POST", "/v1/accounts", { request_id: "other", owner_phone: STRANGER, shop_name: "Autre" });
    const r = await cancel(h, other.body.shop_id, saleId, "c1", STRANGER);
    assert.equal(r.status, 404);
  });
});

describe("abonnement (entitlement)", () => {
  for (const state of ["read_only", "dormant"] as const) {
    it(`${state} : toute écriture est refusée (403 read_only), les lectures restent permises`, async () => {
      const h = makeHarness();
      const { shop_id } = await seedShop(h);
      await addProduct(h, shop_id, { name: "Savon", unit: "pièce", price: 500 });
      h.entitlement.state = state;
      const writes = [
        h.call("POST", ...mv(shop_id, { request_id: "w1", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 1 }] })),
        h.call("POST", `/v1/shops/${shop_id}/expenses`, { request_id: "w2", amount: 1000, label: "loyer", author_phone: OWNER }),
        h.call("POST", `/v1/shops/${shop_id}/debts`, { request_id: "w3", who: "Paul", amount: 500, direction: "owed_to_us" }),
        h.call("POST", `/v1/shops/${shop_id}/products`, { request_id: "w4", name: "Riz", unit: "kg" }),
      ];
      const before = h.d1.writes;
      for (const r of await Promise.all(writes)) {
        assert.equal(r.status, 403);
        assert.equal(r.body.error.code, "read_only");
      }
      assert.equal(h.d1.writes, before);
      assert.equal((await h.call("GET", `/v1/shops/${shop_id}/stock`)).status, 200);
      assert.equal((await h.call("GET", `/v1/shops/${shop_id}/summary?period=day`)).status, 200);
    });
  }

  it("compte sans abonnement : l'essai est créé au premier accès, puis ses limites s'appliquent", async () => {
    const h = makeHarness();
    const s = await seedShop(h);
    await addProduct(h, s.shop_id, { name: "Savon", unit: "pièce" });
    h.entitlement.trials = [];
    h.entitlement.missing = true;
    h.entitlement.state = "read_only";
    const r = await h.call("POST", ...mv(s.shop_id, { request_id: "m1", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 1 }] }));
    assert.equal(h.entitlement.trials.length, 1);
    assert.equal(h.entitlement.trials[0]!.requestId, `trial:${s.account_id}`);
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "read_only");
  });

  it("service d'abonnement injoignable : mode ouvert laisse passer, mode fermé répond 503", async () => {
    const open = makeHarness();
    const s1 = await seedShop(open);
    await addProduct(open, s1.shop_id, { name: "Savon", unit: "pièce" });
    open.entitlement.unreachable = true;
    const ok = await open.call("POST", ...mv(s1.shop_id, { request_id: "o1", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 1 }] }));
    assert.equal(ok.status, 201);

    const closed = makeHarness({ entitlementFailMode: "closed" });
    const s2 = await seedShop(closed);
    await addProduct(closed, s2.shop_id, { name: "Savon", unit: "pièce" });
    closed.entitlement.unreachable = true;
    const ko = await closed.call("POST", ...mv(s2.shop_id, { request_id: "o1", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 1 }] }));
    assert.equal(ko.status, 503);
    assert.equal(ko.body.error.code, "entitlement_unavailable");
  });

  it("refus d'authentification (401/403) : jamais d'accès, même en mode ouvert ; une 5xx reste une panne", async () => {
    for (const status of [401, 403]) {
      const h = makeHarness();
      const s = await seedShop(h);
      await addProduct(h, s.shop_id, { name: "Savon", unit: "pièce" });
      h.entitlement.rejectWith = status;
      const r = await h.call("POST", ...mv(s.shop_id, { request_id: "a1", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 1 }] }));
      assert.equal(r.status, 503, `status ${status}`);
      assert.equal(r.body.error.code, "entitlement_unavailable");
    }
    const h = makeHarness();
    const s = await seedShop(h);
    await addProduct(h, s.shop_id, { name: "Savon", unit: "pièce" });
    for (const [i, status] of [429, 502, 503].entries()) {
      h.entitlement.rejectWith = status;
      const r = await h.call("POST", ...mv(s.shop_id, { request_id: `t${i}`, type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 1 }] }));
      assert.equal(r.status, 201, `status ${status}`);
    }
  });
});

describe("dépenses et dettes", () => {
  it("dépense : catégorie déduite, réservée au patron et au gérant", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const ok = await h.call("POST", `/v1/shops/${shop_id}/expenses`, { request_id: "e1", amount: 25000, label: "Loyer de décembre", author_phone: MANAGER });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.category, "loyer");
    const ko = await h.call("POST", `/v1/shops/${shop_id}/expenses`, { request_id: "e2", amount: 500, label: "transport", author_phone: SELLER });
    assert.equal(ko.status, 403);
    const bad = await h.call("POST", `/v1/shops/${shop_id}/expenses`, { request_id: "e3", amount: 12.5, label: "x", author_phone: OWNER });
    assert.equal(bad.status, 400, "montant XAF entier");
  });

  it("dettes : solde par personne et sens, remboursement", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await h.call("POST", `/v1/shops/${shop_id}/debts`, { request_id: "d1", who: "Paul", amount: 5000, direction: "owed_to_us" });
    const part = await h.call("POST", `/v1/shops/${shop_id}/debts`, { request_id: "d2", who: "paul", amount: 2000, direction: "owed_to_us", kind: "repayment" });
    assert.equal(part.body.balance, 3000);
    const list = await h.call("GET", `/v1/shops/${shop_id}/debts`);
    assert.equal(list.body.debts.length, 1);
    assert.equal(list.body.debts[0].balance, 3000);
  });
});

describe("alertes de rupture", () => {
  async function stocked() {
    const h = makeHarness();
    const { shop_id, account_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce", price: 500, cost: 300, threshold: 5 });
    await h.call("POST", ...mv(shop_id, { request_id: "in", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 20 }] }));
    return { h, shop_id, account_id };
  }
  const sell = (h: Awaited<ReturnType<typeof stocked>>["h"], shop: string, rid: string, qty: number) =>
    h.call("POST", ...mv(shop, { request_id: rid, type: "out", author_phone: SELLER, items: [{ product: "savon", qty }] }));

  it("une alerte au passage sous le seuil, envoyée au patron et au gérant, pas au vendeur", async () => {
    const { h, account_id } = await stocked();
    assert.equal(h.notify.sent.length, 0);
    const shop = (await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`)).body.shop_id as string;
    await sell(h, shop, "s1", 16); // 20 -> 4
    assert.equal(h.notify.sent.length, 2);
    assert.deepEqual(h.notify.sent.map((m) => m.to).sort(), [OWNER, MANAGER].sort());
    assert.ok(h.notify.sent.every((m) => m.tenant_id === account_id));
    assert.ok(h.notify.sent.every((m) => m.template?.name === "stock_alert"));
    for (const m of h.notify.sent) {
      assert.deepEqual(Object.keys(m.template!.params).sort(), ["product", "quantity", "shop"]);
      for (const val of Object.values(m.template!.params)) assert.match(String(val), /^[^\r\n\t]{1,250}$/);
    }
    assert.ok(h.notify.sent.every((m) => /^alert:prd_\d+:2026-12-09(:[0-9a-f]{8})?$/.test(m.idempotency_key)));
  });

  it("une seule alerte par produit et par jour, même après un nouveau franchissement", async () => {
    const { h } = await stocked();
    const shop = (await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`)).body.shop_id as string;
    await sell(h, shop, "s1", 16); // franchit
    const n = h.notify.sent.length;
    await h.call("POST", ...mv(shop, { request_id: "in2", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 20 }] }));
    await sell(h, shop, "s2", 20); // franchit de nouveau le même jour
    assert.equal(h.notify.sent.length, n, "pas de seconde alerte le même jour");
  });

  it("l'alerte revient le lendemain", async () => {
    const { h } = await stocked();
    const shop = (await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`)).body.shop_id as string;
    await sell(h, shop, "s1", 16);
    const n = h.notify.sent.length;
    h.clock.set("2026-12-10T10:00:00Z");
    await h.call("POST", ...mv(shop, { request_id: "in2", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 20 }] }));
    await sell(h, shop, "s2", 20);
    assert.equal(h.notify.sent.length, n * 2);
  });

  it("aucune alerte entre 21h30 et 7h (heure de Douala)", async () => {
    const { h } = await stocked();
    const shop = (await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`)).body.shop_id as string;
    h.clock.set("2026-12-09T21:00:00Z"); // 22h00 à Douala (UTC+1)
    const r = await sell(h, shop, "s1", 16);
    assert.equal(r.status, 201);
    assert.equal(r.body.stock[0].below_threshold, true, "la réponse signale quand même la rupture");
    assert.equal(h.notify.sent.length, 0);
  });

  it("Notify en panne : la saisie réussit et l'alerte pourra être renvoyée", async () => {
    const { h } = await stocked();
    const shop = (await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`)).body.shop_id as string;
    h.notify.failWith = new Error("notify down");
    const r = await sell(h, shop, "s1", 16);
    assert.equal(r.status, 201);
    h.notify.failWith = null;
    await h.call("POST", ...mv(shop, { request_id: "in2", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 20 }] }));
    await sell(h, shop, "s2", 20);
    assert.ok(h.notify.sent.length > 0, "le jeton d'alerte a été libéré après l'échec");
  });

  it("pas d'alerte sans franchissement (déjà sous le seuil)", async () => {
    const { h } = await stocked();
    const shop = (await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`)).body.shop_id as string;
    await sell(h, shop, "s1", 16);
    h.notify.sent.length = 0;
    h.clock.set("2026-12-10T10:00:00Z");
    await sell(h, shop, "s2", 1); // 4 -> 3, déjà sous le seuil
    assert.equal(h.notify.sent.length, 0);
  });
});

describe("bilans", () => {
  async function activeDay() {
    const h = makeHarness();
    const { shop_id, account_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce", price: 500, cost: 300 });
    await h.call("POST", ...mv(shop_id, { request_id: "in", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 50 }] }));
    await h.call("POST", ...mv(shop_id, { request_id: "out", type: "out", author_phone: SELLER, items: [{ product: "savon", qty: 10 }] }));
    await h.call("POST", `/v1/shops/${shop_id}/expenses`, { request_id: "e", amount: 1000, label: "transport", author_phone: OWNER });
    return { h, shop_id, account_id };
  }

  it("le vendeur ne voit pas les marges ; le patron si", async () => {
    const { h, shop_id } = await activeDay();
    const seller = await h.call("GET", `/v1/shops/${shop_id}/summary?period=day&date=2026-12-09`, undefined, { actor: SELLER });
    const anon = await h.call("GET", `/v1/shops/${shop_id}/summary?period=day&date=2026-12-09`);
    const owner = await h.call("GET", `/v1/shops/${shop_id}/summary?period=day&date=2026-12-09`, undefined, { actor: OWNER });
    assert.equal(seller.body.view, "seller");
    assert.equal(anon.body.view, "seller", "sans acteur : vue la plus restreinte");
    assert.equal(owner.body.view, "full");
    assert.match(owner.body.text, /Bénéfice/);
    assert.match(owner.body.text, /5 000 XAF/);
    assert.doesNotMatch(seller.body.text, /Bénéfice|Achats|Dépenses|Marge/);
    assert.equal("profit" in seller.body.figures, false);
    assert.equal("expenses" in seller.body.figures, false);
  });

  it("période invalide : 400", async () => {
    const { h, shop_id } = await activeDay();
    const r = await h.call("GET", `/v1/shops/${shop_id}/summary?period=year`);
    assert.equal(r.status, 400);
  });

  it("jobs/summary : envoie le bilan au patron et au gérant avec la clé du contrat", async () => {
    const { h, shop_id, account_id } = await activeDay();
    const r = await h.call("POST", "/v1/jobs/summary", { request_id: "job1", account_id, shop_id, period: "day", date: "2026-12-09" }, { token: TOKEN_NOTIFY });
    assert.equal(r.status, 200);
    assert.equal(r.body.sent, true);
    assert.equal(h.notify.sent.length, 2);
    for (const m of h.notify.sent) {
      assert.ok(m.idempotency_key.startsWith(`summary:${shop_id}:day:2026-12-09`));
      assert.equal(m.tenant_id, account_id);
      assert.equal(m.template?.name, "daily_summary");
      // Notify contract (tenant-templates.ts): exactly these keys, non-empty one-line strings.
      assert.deepEqual(Object.keys(m.template!.params).sort(), ["count", "period", "shop", "top_item", "total"]);
      for (const val of Object.values(m.template!.params)) assert.match(String(val), /^[^\r\n\t]{1,250}$/);
      assert.match(m.text, /Bénéfice/);
    }
    assert.notEqual(h.notify.sent[0]!.idempotency_key, h.notify.sent[1]!.idempotency_key);
  });

  it("jobs/summary rappelé : zéro écriture côté commerce, mêmes clés (Notify dédoublonne)", async () => {
    const { h, shop_id, account_id } = await activeDay();
    const job = { request_id: "job1", account_id, shop_id, period: "day", date: "2026-12-09" };
    await h.call("POST", "/v1/jobs/summary", job, { token: TOKEN_NOTIFY });
    const keys = h.notify.sent.map((m) => m.idempotency_key);
    const writes = h.d1.writes;
    await h.call("POST", "/v1/jobs/summary", job, { token: TOKEN_NOTIFY });
    assert.equal(h.d1.writes, writes);
    assert.deepEqual(h.notify.sent.slice(keys.length).map((m) => m.idempotency_key), keys);
  });

  it("jobs/summary : pas d'activité => rien n'est envoyé", async () => {
    const h = makeHarness();
    const { shop_id, account_id } = await seedShop(h);
    const r = await h.call("POST", "/v1/jobs/summary", { request_id: "j", account_id, shop_id, period: "day", date: "2026-12-09" }, { token: TOKEN_NOTIFY });
    assert.equal(r.status, 200);
    assert.deepEqual({ sent: r.body.sent, reason: r.body.reason }, { sent: false, reason: "no_activity" });
    assert.equal(h.notify.sent.length, 0);
  });

  it("jobs/summary : compte dormant => rien ; boutique d'un autre compte => 403", async () => {
    const { h, shop_id, account_id } = await activeDay();
    const wrong = await h.call("POST", "/v1/jobs/summary", { request_id: "j", account_id: "acc_other", shop_id, period: "day", date: "2026-12-09" }, { token: TOKEN_NOTIFY });
    assert.equal(wrong.status, 403);
    h.entitlement.state = "dormant";
    const r = await h.call("POST", "/v1/jobs/summary", { request_id: "j2", account_id, shop_id, period: "day", date: "2026-12-09" }, { token: TOKEN_NOTIFY });
    assert.equal(r.body.reason, "dormant");
    assert.equal(h.notify.sent.length, 0);
  });

  it("jobs/summary : Notify en panne => 502 pour que Notify réessaie", async () => {
    const { h, shop_id, account_id } = await activeDay();
    h.notify.failWith = new Error("down");
    const r = await h.call("POST", "/v1/jobs/summary", { request_id: "j", account_id, shop_id, period: "day", date: "2026-12-09" }, { token: TOKEN_NOTIFY });
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, "notify_failed");
    assert.ok(!JSON.stringify(r.body).includes(OWNER), "numéros jamais renvoyés en clair");
  });

  it("graphique joint seulement si features.charts ; échec du graphique => bilan envoyé sans image", async () => {
    const { h, shop_id, account_id } = await activeDay();
    const job = (id: string) => ({ request_id: id, account_id, shop_id, period: "day", date: "2026-12-09" });
    await h.call("POST", "/v1/jobs/summary", job("a"), { token: TOKEN_NOTIFY });
    assert.equal(h.charts.specs.length, 0);
    assert.ok(h.notify.sent.every((m) => !m.media));

    h.entitlement.charts = true;
    h.notify.sent.length = 0;
    await h.call("POST", "/v1/jobs/summary", job("b"), { token: TOKEN_NOTIFY });
    assert.equal(h.charts.specs.length, 1);
    assert.ok(h.notify.sent.every((m) => m.media?.url.startsWith(`https://charts.example/summary:${shop_id}:day:2026-12-09:chart`)));
    assert.equal(h.charts.specs[0]!.kind, "bar");

    h.charts.fail = true;
    h.notify.sent.length = 0;
    const r = await h.call("POST", "/v1/jobs/summary", job("c"), { token: TOKEN_NOTIFY });
    assert.equal(r.status, 200);
    assert.equal(h.notify.sent.length, 2);
    assert.ok(h.notify.sent.every((m) => !m.media));
    assert.ok(h.logs.some((l) => l.includes('"e":"chart_failed"') && l.includes(shop_id)), "échec du graphique journalisé");
  });

  it("GET /summary : chart_url seulement si features.charts, identique au bilan envoyé, null sans vente", async () => {
    const { h, shop_id, account_id } = await activeDay();
    const url = `/v1/shops/${shop_id}/summary?period=day&date=2026-12-09`;
    assert.equal((await h.call("GET", url, undefined, { actor: OWNER })).body.chart_url, null, "sans features.charts : pas d'image");
    assert.equal(h.charts.specs.length, 0);

    h.entitlement.charts = true;
    const a = (await h.call("GET", url, undefined, { actor: OWNER })).body.chart_url;
    const b = (await h.call("GET", url, undefined, { actor: SELLER })).body.chart_url;
    assert.ok(a?.startsWith(`https://charts.example/summary:${shop_id}:day:2026-12-09:chart:`));
    assert.equal(b, a, "relecture : même image");
    await h.call("POST", "/v1/jobs/summary", { request_id: "j", account_id, shop_id, period: "day", date: "2026-12-09" }, { token: TOKEN_NOTIFY });
    assert.equal(h.notify.sent[0]!.media?.url, a, "même image que le bilan WhatsApp");

    assert.equal((await h.call("GET", `/v1/shops/${shop_id}/summary?period=day&date=2026-12-01`, undefined, { actor: OWNER })).body.chart_url, null, "aucune vente : pas d'image");
    h.charts.fail = true;
    const r = await h.call("GET", `/v1/shops/${shop_id}/summary?period=week&date=2026-12-09`, undefined, { actor: OWNER });
    assert.equal(r.status, 200, "charts en panne : le bilan répond quand même");
    assert.equal(r.body.chart_url, null);
  });

  it("graphique rejoué après une nouvelle vente : nouvelle image, pas de conflit chez charts", async () => {
    const { h, shop_id, account_id } = await activeDay();
    h.entitlement.charts = true;
    const job = (id: string) => ({ request_id: id, account_id, shop_id, period: "day", date: "2026-12-09" });
    await h.call("POST", "/v1/jobs/summary", job("a"), { token: TOKEN_NOTIFY });
    const first = h.notify.sent[0]!.media?.url;
    assert.ok(first);

    h.notify.sent.length = 0;
    await h.call("POST", "/v1/jobs/summary", job("a2"), { token: TOKEN_NOTIFY });
    assert.equal(h.notify.sent[0]!.media?.url, first, "mêmes chiffres : même image");

    await h.call("POST", ...mv(shop_id, { request_id: "out2", type: "out", author_phone: SELLER, items: [{ product: "savon", qty: 2 }] }));
    h.notify.sent.length = 0;
    await h.call("POST", "/v1/jobs/summary", job("b"), { token: TOKEN_NOTIFY });
    const second = h.notify.sent[0]!.media?.url;
    assert.ok(second, "le graphique est toujours joint");
    assert.notEqual(second, first);
    assert.ok(second.startsWith(`https://charts.example/summary:${shop_id}:day:2026-12-09:chart:`));
  });

  it("graphique conforme aux limites de charts : libellé ≤ 40 car., courbe au-delà de 12 jours", async () => {
    const h = makeHarness({}, "2026-12-01T10:00:00Z");
    const { shop_id, account_id } = await seedShop(h);
    h.entitlement.charts = true;
    const longName = "Savon de Marseille extra doux parfum lavande grand format";
    await addProduct(h, shop_id, { name: longName, unit: "pièce", price: 500, cost: 300 });
    await h.call("POST", ...mv(shop_id, { request_id: "in", type: "in", author_phone: OWNER, items: [{ product: longName, qty: 500 }] }));
    for (let d = 1; d <= 14; d++) {
      h.clock.set(`2026-12-${String(d).padStart(2, "0")}T10:00:00Z`);
      await h.call("POST", ...mv(shop_id, { request_id: `out${d}`, type: "out", author_phone: SELLER, items: [{ product: longName, qty: 1 }] }));
    }
    const job = (period: string, date: string) => ({ request_id: `${period}${date}`, account_id, shop_id, period, date });
    await h.call("POST", "/v1/jobs/summary", job("day", "2026-12-14"), { token: TOKEN_NOTIFY });
    await h.call("POST", "/v1/jobs/summary", job("month", "2026-12-14"), { token: TOKEN_NOTIFY });
    const [day, month] = h.charts.specs;
    assert.equal(day!.kind, "bar");
    assert.ok(day!.labels.every((l) => l.length <= 40), "libellé tronqué");
    assert.equal(month!.kind, "line");
    assert.ok(month!.labels.length > 12 && month!.labels.length <= 31);
  });

  it("schedule : heure du bilan et destinataires (patron et gérant)", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const r = await h.call("GET", `/v1/shops/${shop_id}/schedule`, undefined, { token: TOKEN_NOTIFY });
    assert.equal(r.status, 200);
    assert.equal(r.body.summary_time, "20:00");
    assert.deepEqual([...r.body.recipients].sort(), [OWNER, MANAGER].sort());

    const upd = await h.call("POST", `/v1/shops/${shop_id}/settings`, { request_id: "st", author_phone: OWNER, summary_time: "19:30" });
    assert.equal(upd.status, 200);
    assert.equal((await h.call("GET", `/v1/shops/${shop_id}/schedule`, undefined, { token: TOKEN_NOTIFY })).body.summary_time, "19:30");
    const ko = await h.call("POST", `/v1/shops/${shop_id}/settings`, { request_id: "st2", author_phone: SELLER, summary_time: "18:00" });
    assert.equal(ko.status, 403);
  });
});

describe("HTTP : authentification et format d'erreur", () => {
  it("sans jeton : 401 ; jeton inconnu : 401 ; format d'erreur du contrat", async () => {
    const h = makeHarness();
    const none = await h.call("GET", "/v1/shops/x/stock", undefined, { token: null });
    assert.equal(none.status, 401);
    assert.deepEqual(Object.keys(none.body), ["error"]);
    assert.equal(typeof none.body.error.code, "string");
    assert.equal(typeof none.body.error.message, "string");
    const bad = await h.call("GET", "/v1/shops/x/stock", undefined, { token: "nope" });
    assert.equal(bad.status, 401);
  });

  it("cloisonnement : Notify n'accède pas aux routes de saisie, Eli n'accède pas aux jobs", async () => {
    const h = makeHarness();
    const { shop_id, account_id } = await seedShop(h);
    const a = await h.call("POST", `/v1/shops/${shop_id}/expenses`, { request_id: "x", amount: 1, label: "x", author_phone: OWNER }, { token: TOKEN_NOTIFY });
    assert.equal(a.status, 403);
    const b = await h.call("POST", "/v1/jobs/summary", { request_id: "j", account_id, shop_id, period: "day", date: "2026-12-09" }, { token: TOKEN_ELI });
    assert.equal(b.status, 403);
  });

  it("jeton non configuré : personne ne peut s'authentifier avec une valeur vide", async () => {
    const h = makeHarness();
    const r = await h.call("GET", "/v1/shops/x/stock", undefined, { token: "" });
    assert.equal(r.status, 401);
  });

  it("boutique inconnue : 404 ; JSON invalide : 400 ; route inconnue : 404", async () => {
    const h = makeHarness();
    assert.equal((await h.call("GET", "/v1/shops/shop_nope/stock")).status, 404);
    const res = await fetchRaw(h, "POST", "/v1/accounts", "{pas du json");
    assert.equal(res.status, 400);
    assert.equal((await h.call("GET", "/v1/inconnu")).status, 404);
  });

  it("aucun numéro complet ni jeton dans les journaux", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce", threshold: 5 });
    await h.call("POST", ...mv(shop_id, { request_id: "in", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 20 }] }));
    await h.call("POST", ...mv(shop_id, { request_id: "out", type: "out", author_phone: SELLER, items: [{ product: "savon", qty: 19 }] }));
    const all = h.logs.join("\n");
    for (const phone of [OWNER, MANAGER, SELLER]) assert.ok(!all.includes(phone), `numéro ${phone} trouvé dans les logs`);
    assert.ok(!all.includes(TOKEN_ELI));
  });
});

describe("planning poussé vers Notify", () => {
  const key = (s: { account_id: string; shop_id: string }) => `${s.account_id}/${s.shop_id}`;

  it("création : Notify relit le planning de la boutique", async () => {
    const h = makeHarness();
    const s = await seedShop(h);
    assert.ok(h.notify.scheduleCalls.includes(key(s)));
    assert.deepEqual(JSON.parse(h.notify.schedules.get(key(s))!), { summary_time: "20:00", timezone: "Africa/Douala", recipients: [OWNER, MANAGER] });
  });

  it("changement d'heure : nouvelle synchro avec la nouvelle heure ; rejeu idempotent sans nouvel appel", async () => {
    const h = makeHarness();
    const s = await seedShop(h);
    const body = { request_id: "st", author_phone: OWNER, summary_time: "19:30" };
    assert.equal((await h.call("POST", `/v1/shops/${s.shop_id}/settings`, body)).status, 200);
    assert.equal(JSON.parse(h.notify.schedules.get(key(s))!).summary_time, "19:30");
    const calls = h.notify.scheduleCalls.length;
    assert.equal((await h.call("POST", `/v1/shops/${s.shop_id}/settings`, body)).status, 200);
    assert.equal(h.notify.scheduleCalls.length, calls, "un rejeu ne repousse pas");
  });

  it("Notify en panne : l'écriture du commerçant réussit et l'échec est journalisé", async () => {
    const h = makeHarness();
    h.notify.scheduleFailWith = new Error("notify down");
    const acc = await h.call("POST", "/v1/accounts", { request_id: "a1", owner_phone: OWNER, owner_name: "Awa", shop_name: "Chez Awa" });
    assert.equal(acc.status, 201);
    assert.equal((await h.call("GET", `/v1/shops/${acc.body.shop_id}/schedule`, undefined, { token: TOKEN_NOTIFY })).status, 200);
    assert.ok(h.logs.some((l) => l.includes('"schedule_sync_failed"') && l.includes(acc.body.shop_id)));
  });

  it("rattrapage : pousse toutes les boutiques, pagine, et un second passage ne change rien", async () => {
    const h = makeHarness();
    const s = await seedShop(h);
    const second = await h.call("POST", `/v1/accounts/${s.account_id}/shops`, { request_id: "sh2", author_phone: OWNER, name: "Annexe" });
    assert.equal(second.status, 201);
    h.notify.schedules.clear(); // Notify ne connaît encore aucune boutique (boutiques d'avant le correctif)
    const p1 = await h.call("POST", "/v1/jobs/schedules/sync?limit=1", undefined, { token: TOKEN_NOTIFY });
    assert.deepEqual({ ...p1.body, next: Boolean(p1.body.next) }, { shops: 1, changed: 1, unchanged: 0, removed: 0, failed: 0, failed_shops: [], next: true });
    const p2 = await h.call("POST", `/v1/jobs/schedules/sync?limit=1&after=${p1.body.next}`, undefined, { token: TOKEN_NOTIFY });
    assert.equal(p2.body.changed, 1);
    const again = await h.call("POST", "/v1/jobs/schedules/sync", undefined, { token: TOKEN_NOTIFY });
    assert.deepEqual(again.body, { shops: 2, changed: 0, unchanged: 2, removed: 0, failed: 0, failed_shops: [], next: null });
    assert.equal(h.notify.schedules.size, 2);
    assert.ok(h.notify.schedules.has(key(s)));
    assert.equal((await h.call("POST", "/v1/jobs/schedules/sync")).status, 403, "réservé à Notify");
  });

  it("A-13 : un planning retiré ou en échec chez Notify n'est jamais compté « unchanged » et la boutique est listée", async () => {
    const h = makeHarness();
    const s = await seedShop(h);
    h.notify.scheduleRemoved = true;
    const removed = await h.call("POST", "/v1/jobs/schedules/sync", undefined, { token: TOKEN_NOTIFY });
    assert.deepEqual(removed.body, { shops: 1, changed: 0, unchanged: 0, removed: 1, failed: 0, failed_shops: [s.shop_id], next: null });
    assert.ok(h.logs.some((l) => l.includes('"schedule_sync_removed"') && l.includes(s.shop_id)));
    h.notify.scheduleRemoved = false;
    h.notify.scheduleFailWith = new Error("notify_schedule_not_stored");
    const failed = await h.call("POST", "/v1/jobs/schedules/sync", undefined, { token: TOKEN_NOTIFY });
    assert.deepEqual(failed.body, { shops: 1, changed: 0, unchanged: 0, removed: 0, failed: 1, failed_shops: [s.shop_id], next: null });
  });

  it("A-13 : GET schedule d'une boutique inconnue répond 404 shop_not_found (contrat du filtre Notify)", async () => {
    const h = makeHarness();
    const r = await h.call("GET", "/v1/shops/shop_inconnue/schedule", undefined, { token: TOKEN_NOTIFY });
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, "shop_not_found");
  });
});

async function fetchRaw(h: ReturnType<typeof makeHarness>, method: string, path: string, rawBody: string) {
  // Same router, raw body (invalid JSON).
  const { createRouter } = await import("../../src/http/router.ts");
  const handle = createRouter({
    service: h.service,
    tokens: { eli: TOKEN_ELI, notify: TOKEN_NOTIFY },
    defaultCountryCode: "237",
    log: { info() {}, warn() {}, error() {} },
    newRequestId: () => "req_raw",
  });
  return handle(new Request(`https://commerce.test${path}`, { method, headers: { authorization: `Bearer ${TOKEN_ELI}` }, body: rawBody }));
}

describe("historique des ventes", () => {
  async function day() {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce", price: 500, cost: 300 });
    await addProduct(h, shop_id, { name: "Riz", unit: "kg", price: 800, cost: 600 });
    await h.call("POST", ...mv(shop_id, { request_id: "in", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 50 }, { product: "riz", qty: 50 }] }));
    const a = await h.call("POST", ...mv(shop_id, { request_id: "s1", type: "out", author_phone: SELLER, items: [{ product: "savon", qty: 3 }] }));
    await h.call("POST", ...mv(shop_id, { request_id: "s2", type: "out", author_phone: MANAGER, items: [{ product: "riz", qty: 2 }] }));
    const c = await h.call("POST", ...mv(shop_id, { request_id: "s3", type: "out", author_phone: SELLER, items: [{ product: "riz", qty: 1 }] }));
    await h.call("POST", `/v1/shops/${shop_id}/movements/${c.body.movement_ids[0]}/cancel`, { request_id: "c3", author_phone: SELLER });
    const get = (q: string, actor?: string) => h.call("GET", `/v1/shops/${shop_id}/sales?period=day&date=2026-12-09${q}`, undefined, actor ? { actor } : undefined);
    return { get, saleId: a.body.movement_ids[0] as string };
  }

  it("le patron voit toutes les ventes, annulées marquées et exclues du total", async () => {
    const { get, saleId } = await day();
    const r = await get("", OWNER);
    assert.equal(r.status, 200);
    assert.equal(r.body.sales.length, 3, "ni l'entrée de stock ni l'inverse d'annulation");
    const first = r.body.sales[0];
    assert.equal(first.movement_id, saleId);
    assert.equal(first.product, "Savon");
    assert.equal(first.qty, 3);
    assert.equal(first.total, 1500);
    assert.equal(first.seller_phone, SELLER);
    assert.deepEqual(r.body.sales.map((s: { cancelled: boolean }) => s.cancelled), [false, false, true]);
    assert.equal(r.body.count, 2);
    assert.equal(r.body.total, 1500 + 1600);
  });

  it("filtre par vendeur et par produit", async () => {
    const { get } = await day();
    const bySeller = await get(`&seller=${encodeURIComponent(SELLER)}`, OWNER);
    assert.equal(bySeller.body.sales.length, 2);
    const byProduct = await get("&product=riz", MANAGER);
    assert.deepEqual(byProduct.body.sales.map((s: { product: string }) => s.product), ["Riz", "Riz"]);
  });

  it("le vendeur ne voit que ses ventes ; sans acteur, rien", async () => {
    const { get } = await day();
    const own = await get("", SELLER);
    assert.equal(own.body.sales.length, 2);
    assert.ok(own.body.sales.every((s: { seller_phone: string }) => s.seller_phone === SELLER));
    assert.equal((await get(`&seller=${encodeURIComponent(MANAGER)}`, SELLER)).status, 403);
    assert.equal((await get("")).body.sales.length, 0);
    assert.equal((await get("", STRANGER)).body.sales.length, 0);
  });

  it("paramètres invalides : 400", async () => {
    const { get } = await day();
    assert.equal((await get("&seller=abc", OWNER)).status, 400);
  });
});

describe("UX-08 : chaque action est réautorisée au moment où elle s'exécute", () => {
  it("lecture du rôle et des actions permises, sans écriture ; un membre retiré n'a plus d'actions", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const writes = h.d1.writes;
    const seller = await h.call("GET", `/v1/members/${encodeURIComponent(SELLER)}`);
    assert.equal(seller.status, 200);
    assert.equal(seller.body.role, "seller");
    assert.ok(seller.body.actions.includes("movement.record"));
    assert.ok(!seller.body.actions.includes("expense.record"));
    assert.ok(!seller.body.actions.includes("product.cost"));
    assert.deepEqual(seller.body.shops[0].actions, seller.body.actions);
    const manager = await h.call("GET", `/v1/members/${encodeURIComponent(MANAGER)}`);
    assert.ok(manager.body.actions.includes("expense.record"));
    assert.ok(manager.body.actions.includes("member.add.seller"));
    assert.ok(!manager.body.actions.includes("member.add.manager"));
    const owner = await h.call("GET", `/v1/members/${encodeURIComponent(OWNER)}`);
    assert.ok(owner.body.actions.includes("member.add.manager"));
    assert.ok(!owner.body.actions.includes("member.add.owner"));
    assert.equal(h.d1.writes, writes, "une lecture ne modifie rien");

    await h.call("POST", `/v1/shops/${shop_id}/members/${encodeURIComponent(SELLER)}/remove`, { request_id: "rm", author_phone: OWNER });
    assert.equal((await h.call("GET", `/v1/members/${encodeURIComponent(SELLER)}`)).status, 404);
  });

  it("option interdite saisie à la main : le vendeur est refusé, même sans passer par le menu", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const cost = await h.call("POST", `/v1/shops/${shop_id}/products`, { request_id: "p1", author_phone: SELLER, name: "Riz", unit: "kg", cost: 600 });
    assert.equal(cost.status, 403);
    assert.equal(cost.body.error.code, "forbidden");
    const settings = await h.call("POST", `/v1/shops/${shop_id}/settings`, { request_id: "s1", author_phone: SELLER, summary_time: "18:00" });
    assert.equal(settings.body.error.code, "forbidden");
    const add = await h.call("POST", `/v1/shops/${shop_id}/members`, { request_id: "m1", author_phone: SELLER, phone: "+237677000020", role: "seller" });
    assert.equal(add.body.error.code, "forbidden");
    // Sans auteur, un prix d'achat ne peut pas être contrôlé : refusé plutôt qu'accepté.
    const anon = await h.call("POST", `/v1/shops/${shop_id}/products`, { request_id: "p2", name: "Sucre", unit: "kg", cost: 600 });
    assert.equal(anon.status, 403);
    assert.equal(anon.body.error.code, "author_required");
    const rows = h.d1.db.prepare("SELECT COUNT(*) AS c FROM products").get() as { c: number };
    assert.equal(rows.c, 0);
  });

  it("C3 : permission retirée entre l'affichage du menu et l'exécution → refus à l'exécution, aucune écriture", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const menu = await h.call("GET", `/v1/members/${encodeURIComponent(MANAGER)}`);
    assert.ok(menu.body.actions.includes("expense.record"));
    await h.call("POST", `/v1/shops/${shop_id}/members/${encodeURIComponent(MANAGER)}/remove`, { request_id: "rm", author_phone: OWNER });
    const before = h.d1.writes;
    const r = await h.call("POST", `/v1/shops/${shop_id}/expenses`, { request_id: "e1", amount: 1000, label: "transport", author_phone: MANAGER });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "not_member");
    assert.equal(h.d1.writes, before, "aucune écriture");
    assert.equal((h.d1.db.prepare("SELECT COUNT(*) AS c FROM expenses").get() as { c: number }).c, 0);
  });

  async function lastItem() {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", unit: "pièce", price: 500 });
    await h.call("POST", ...mv(shop_id, { request_id: "in1", type: "in", author_phone: OWNER, items: [{ product: "savon", qty: 1 }] }));
    const sale = (request_id: string, author_phone: string) =>
      h.call("POST", ...mv(shop_id, { request_id, type: "out", author_phone, items: [{ product: "savon", qty: 1, unit_price: 500 }] }));
    const outs = () => (h.d1.db.prepare("SELECT COUNT(*) AS c FROM movements WHERE type = 'out'").get() as { c: number }).c;
    return { sale, outs };
  }

  it("C5 : deux employés valident en même temps la vente du dernier article → un seul mouvement, le second reçoit un refus clair", async () => {
    const { sale, outs } = await lastItem();
    const rs = await Promise.all([sale("eli:last", SELLER), sale("eli:last", MANAGER)]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409]);
    assert.equal(rs.find((r) => r.status === 409)!.body.error.code, "idempotency_conflict");
    assert.equal(outs(), 1);
  });

  it("C5 : double validation simultanée par le même employé → un seul mouvement, pas de doublon", async () => {
    const { sale, outs } = await lastItem();
    const rs = await Promise.all([sale("eli:tap", SELLER), sale("eli:tap", SELLER)]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 201]);
    assert.equal(rs.find((r) => r.status === 200)!.body.duplicate, true);
    assert.equal(outs(), 1);
  });

  it("C5 (règle actuelle) : deux ventes distinctes du dernier article passent ; la seconde signale le stock négatif", async () => {
    const { sale, outs } = await lastItem();
    const a = await sale("eli:a", SELLER);
    const b = await sale("eli:b", MANAGER);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(b.body.stock[0].negative, true);
    assert.equal(outs(), 2);
  });

  it("changement de boutique : un membre d'une boutique n'agit pas sur une autre du même compte", async () => {
    const h = makeHarness();
    const s = await seedShop(h);
    const annexe = await h.call("POST", `/v1/accounts/${s.account_id}/shops`, { request_id: "sh2", author_phone: OWNER, name: "Annexe" });
    assert.equal(annexe.status, 201);
    const other = annexe.body.shop_id as string;
    await addProduct(h, other, { name: "Savon", unit: "pièce" });
    for (const phone of [MANAGER, SELLER]) {
      const r = await h.call("POST", ...mv(other, { request_id: `x-${phone.slice(-2)}`, type: "in", author_phone: phone, items: [{ product: "savon", qty: 1 }] }));
      assert.equal(r.status, 403);
      assert.equal(r.body.error.code, "not_member");
    }
    const exp = await h.call("POST", `/v1/shops/${other}/expenses`, { request_id: "e1", amount: 1000, label: "transport", author_phone: MANAGER });
    assert.equal(exp.body.error.code, "not_member");
  });

  it("confirmation venant d'un autre utilisateur : rejouer le request_id avec un autre auteur ne réutilise pas l'action", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const asSeller = { request_id: "eli:conf:expense", amount: 1000, label: "transport", author_phone: SELLER };
    const ko = await h.call("POST", `/v1/shops/${shop_id}/expenses`, asSeller);
    assert.equal(ko.body.error.code, "forbidden");
    // Le gérant « confirme » la même demande : l'auteur fait partie de la requête, ce n'est pas un rejeu.
    const byManager = await h.call("POST", `/v1/shops/${shop_id}/expenses`, { ...asSeller, author_phone: MANAGER });
    assert.equal(byManager.status, 201);
    assert.equal(byManager.body.duplicate, undefined);
    // Et une action réussie ne peut pas être reprise par un autre auteur avec le même request_id.
    const hijack = await h.call("POST", `/v1/shops/${shop_id}/expenses`, { ...asSeller, author_phone: OWNER });
    assert.equal(hijack.status, 409);
    assert.equal(hijack.body.error.code, "idempotency_conflict");
  });
});
