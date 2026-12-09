import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { closestCandidates, levenshtein, maskPhone, nameKey, normalizePhone, similarity } from "../../src/core/normalize.ts";

describe("nameKey", () => {
  it("ignore casse, accents, ponctuation et espaces multiples", () => {
    assert.equal(nameKey("  Crème   Brûlée! "), "creme brulee");
    assert.equal(nameKey("ÉPICES"), "epice");
    assert.equal(nameKey("Savon-de-Marseille"), "savon de marseille");
  });
  it("met au singulier les mots longs, pas les mots courts ni les nombres", () => {
    assert.equal(nameKey("Savons"), "savon");
    assert.equal(nameKey("riz"), "riz");
    assert.equal(nameKey("bus"), "bus");
    assert.equal(nameKey("500g"), "500g");
    assert.equal(nameKey("Glass"), "glass");
  });
  it("vide pour une entrée sans lettre ni chiffre", () => {
    assert.equal(nameKey("  !!! "), "");
  });
});

describe("similarité", () => {
  it("levenshtein", () => {
    assert.equal(levenshtein("savon", "savon"), 0);
    assert.equal(levenshtein("savon", "sabon"), 1);
    assert.equal(levenshtein("", "abc"), 3);
  });
  it("score entre 0 et 1, 1 si identique", () => {
    assert.equal(similarity("savon", "savon"), 1);
    assert.equal(similarity("", "savon"), 0);
    assert.ok(similarity("savon", "sabon") > 0.7);
    assert.ok(similarity("savon", "xyzzy") < 0.4);
  });
  it("candidats proches, meilleur d'abord, limités, via alias aussi", () => {
    const products = [
      { id: "1", name: "Savon", keys: ["savon", "sabon"] },
      { id: "2", name: "Sucre", keys: ["sucre"] },
      { id: "3", name: "Savon liquide", keys: ["savon liquide"] },
    ];
    const c = closestCandidates("savonn", products);
    assert.equal(c[0]?.product_id, "1");
    assert.ok(c.length <= 3);
    assert.deepEqual(closestCandidates("xyzzy", products), []);
    assert.equal(closestCandidates("savonn", products, 1).length, 1);
  });
});

describe("téléphone", () => {
  it("normalise les formats locaux et internationaux", () => {
    assert.equal(normalizePhone("677 00 00 01", "237"), "+237677000001");
    assert.equal(normalizePhone("237677000001", "237"), "+237677000001");
    assert.equal(normalizePhone("+237 677-000-001", "237"), "+237677000001");
    assert.equal(normalizePhone("00237677000001", "237"), "+237677000001");
    assert.equal(normalizePhone("+33 6 12 34 56 78", "237"), "+33612345678");
  });
  it("refuse ce qui n'est pas un numéro", () => {
    assert.equal(normalizePhone("abc", "237"), null);
    assert.equal(normalizePhone("123", "237"), null);
    assert.equal(normalizePhone("+1234567890123456", "237"), null);
  });
  it("masque sans jamais laisser le numéro complet", () => {
    const m = maskPhone("+237677000001");
    assert.ok(m.startsWith("+2376") && m.endsWith("01"));
    assert.ok(!m.includes("7700000"));
    assert.equal(m.length, "+237677000001".length);
    assert.ok(!maskPhone("+23767").match(/\d{6}/));
  });
});
