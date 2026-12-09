import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { asObject, oneOf, optPhone, phone, qty, requestId, stableStringify, stringList, xaf } from "../../src/core/validation.ts";
import { DomainError } from "../../src/core/errors.ts";
import { jsonLogger, redact, configFrom, type Env } from "../../src/index.ts";
import { sha256Hex, safeEqual } from "../../src/core/hash.ts";

const throwsDomain = (fn: () => unknown, status = 400) =>
  assert.throws(fn, (e: unknown) => e instanceof DomainError && e.status === status);

describe("validation des entrées", () => {
  it("le corps doit être un objet JSON", () => {
    throwsDomain(() => asObject([]));
    throwsDomain(() => asObject(null));
    throwsDomain(() => asObject("x"));
    assert.deepEqual(asObject({ a: 1 }), { a: 1 });
  });
  it("montants XAF entiers positifs", () => {
    assert.equal(xaf({ a: 1500 }, "a"), 1500);
    throwsDomain(() => xaf({ a: 12.5 }, "a"));
    throwsDomain(() => xaf({ a: 0 }, "a"));
    throwsDomain(() => xaf({ a: -3 }, "a"));
    throwsDomain(() => xaf({ a: "10" }, "a"));
    assert.equal(xaf({ a: 0 }, "a", true), 0);
  });
  it("quantités : décimales permises, pas de NaN ni de négatif", () => {
    assert.equal(qty({ q: 2.5 }, "q"), 2.5);
    throwsDomain(() => qty({ q: -1 }, "q"));
    throwsDomain(() => qty({ q: Number.NaN }, "q"));
    assert.equal(qty({ q: 0 }, "q", true), 0);
  });
  it("request_id : caractères sûrs seulement", () => {
    assert.equal(requestId({ request_id: "abc-1.2:3_x" }), "abc-1.2:3_x");
    throwsDomain(() => requestId({ request_id: "a b" }));
    throwsDomain(() => requestId({ request_id: "" }));
    throwsDomain(() => requestId({}));
  });
  it("téléphone normalisé, énumérations fermées, listes bornées", () => {
    assert.equal(phone({ p: "677 00 00 01" }, "p", "237"), "+237677000001");
    assert.equal(optPhone({}, "p", "237"), null);
    throwsDomain(() => phone({ p: "abc" }, "p", "237"));
    assert.equal(oneOf({ r: "owner" }, "r", ["owner", "seller"] as const), "owner");
    throwsDomain(() => oneOf({ r: "root" }, "r", ["owner", "seller"] as const));
    assert.deepEqual(stringList({ a: [" x ", "", "y"] }, "a"), ["x", "y"]);
    throwsDomain(() => stringList({ a: Array.from({ length: 30 }, (_, i) => String(i)) }, "a"));
  });
  it("sérialisation stable : l'ordre des clés ne change pas l'empreinte", () => {
    assert.equal(stableStringify({ b: 1, a: { d: 1, c: [2, { z: 1, y: 2 }] } }), stableStringify({ a: { c: [2, { y: 2, z: 1 }], d: 1 }, b: 1 }));
    assert.notEqual(stableStringify({ a: 1 }), stableStringify({ a: 2 }));
  });
});

describe("hachage et comparaison de jetons", () => {
  it("sha256 connu", async () => {
    assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("comparaison en temps constant : égal, différent, longueurs différentes, vide", () => {
    assert.ok(safeEqual("secret", "secret"));
    assert.ok(!safeEqual("secret", "secreT"));
    assert.ok(!safeEqual("secret", "secret2"));
    assert.ok(!safeEqual("", "secret"));
  });
});

describe("journaux : aucun secret ni numéro complet", () => {
  it("masque les numéros et les jetons", () => {
    const out = redact('{"to":"+237677000001","h":"Bearer abc.DEF-123"}');
    assert.ok(!out.includes("+237677000001"));
    assert.ok(!out.includes("abc.DEF-123"));
    assert.match(out, /\+2376••••01/);
    assert.match(out, /Bearer ••••/);
  });
  it("le journal JSON applique le masquage même par accident", () => {
    const lines: string[] = [];
    const log = jsonLogger((l) => lines.push(l));
    log.info("test", { phone: "+237677000001", note: "Authorization: Bearer s3cr3t" });
    assert.equal(lines.length, 1);
    assert.ok(!lines[0]!.includes("677000001"));
    assert.ok(!lines[0]!.includes("s3cr3t"));
    assert.ok(JSON.parse(lines[0]!).event === "test");
  });
});

describe("configuration du Worker", () => {
  const base = { DB: {} as never, TOKEN_ELI: "a", TOKEN_NOTIFY: "b" } as unknown as Env;
  it("valeurs par défaut sûres si variables absentes ou invalides", () => {
    const c = configFrom({ ...base, CANCEL_WINDOW_MINUTES: "abc" } as Env);
    assert.equal(c.cancelWindowMinutes, 10);
    assert.equal(c.quietStart, "21:30");
    assert.equal(c.quietEnd, "07:00");
    assert.equal(c.defaultCountryCode, "237");
    assert.equal(c.entitlementFailMode, "open");
    assert.equal(c.entitlementEnabled, false);
  });
  it("prend les variables fournies ; l'abonnement n'est actif que si URL et jeton existent", () => {
    const c = configFrom({ ...base, CANCEL_WINDOW_MINUTES: "15", ENTITLEMENT_FAIL_MODE: "closed", ENTITLEMENT_URL: "https://e", ENTITLEMENT_TOKEN: "t" } as Env);
    assert.equal(c.cancelWindowMinutes, 15);
    assert.equal(c.entitlementFailMode, "closed");
    assert.equal(c.entitlementEnabled, true);
  });
});
