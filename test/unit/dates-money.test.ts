import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { addDays, businessDate, inQuietHours, isIsoDate, isIsoInstant, localTime, periodLabel, periodRange, previousPeriodRange } from "../../src/core/dates.ts";
import { formatQty, formatQtyUnit, formatSigned, formatXaf, lineTotal } from "../../src/core/money.ts";

const TZ = "Africa/Douala";

describe("dates (fuseau Africa/Douala)", () => {
  it("la date métier suit l'heure locale, pas UTC", () => {
    assert.equal(businessDate(new Date("2026-12-09T23:30:00Z"), TZ), "2026-12-10");
    assert.equal(businessDate(new Date("2026-12-09T22:59:00Z"), TZ), "2026-12-09");
    assert.equal(localTime(new Date("2026-12-09T20:30:00Z"), TZ), "21:30");
  });
  it("validation ISO", () => {
    assert.ok(isIsoDate("2026-12-09"));
    assert.ok(!isIsoDate("2026-13-01"));
    assert.ok(!isIsoDate("2026-02-30"));
    assert.ok(!isIsoDate("09/12/2026"));
    assert.ok(isIsoInstant("2026-12-09T10:00:00Z"));
    assert.ok(!isIsoInstant("hier"));
  });
  it("addDays traverse mois et années", () => {
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  });
  it("plages : semaine du lundi au dimanche, mois complet, bissextile", () => {
    assert.deepEqual(periodRange("day", "2026-12-09"), { from: "2026-12-09", to: "2026-12-09" });
    assert.deepEqual(periodRange("week", "2026-12-09"), { from: "2026-12-07", to: "2026-12-13" });
    assert.deepEqual(periodRange("week", "2026-12-13"), { from: "2026-12-07", to: "2026-12-13" });
    assert.deepEqual(periodRange("month", "2026-12-09"), { from: "2026-12-01", to: "2026-12-31" });
    assert.deepEqual(periodRange("month", "2028-02-10"), { from: "2028-02-01", to: "2028-02-29" });
  });
  it("période précédente", () => {
    assert.deepEqual(previousPeriodRange("day", "2026-12-09"), { from: "2026-12-08", to: "2026-12-08" });
    assert.deepEqual(previousPeriodRange("week", "2026-12-09"), { from: "2026-11-30", to: "2026-12-06" });
    assert.deepEqual(previousPeriodRange("month", "2026-01-15"), { from: "2025-12-01", to: "2025-12-31" });
  });
  it("heures calmes 21:30-07:00 (fenêtre à cheval sur minuit, fin exclue)", () => {
    assert.ok(inQuietHours("21:30", "21:30", "07:00"));
    assert.ok(inQuietHours("23:59", "21:30", "07:00"));
    assert.ok(inQuietHours("00:00", "21:30", "07:00"));
    assert.ok(inQuietHours("06:59", "21:30", "07:00"));
    assert.ok(!inQuietHours("07:00", "21:30", "07:00"));
    assert.ok(!inQuietHours("12:00", "21:30", "07:00"));
    assert.ok(!inQuietHours("21:29", "21:30", "07:00"));
    assert.ok(!inQuietHours("12:00", "08:00", "08:00"));
  });
  it("libellés en français", () => {
    assert.equal(periodLabel("day", "2026-12-09"), "mercredi 9 décembre");
    assert.equal(periodLabel("week", "2026-12-09"), "semaine du 7 au 13 décembre");
    assert.equal(periodLabel("week", "2026-12-02"), "semaine du 30 novembre au 6 décembre");
    assert.equal(periodLabel("month", "2026-12-09"), "décembre 2026");
  });
});

describe("montants XAF", () => {
  it("espaces comme séparateur de milliers, suffixe XAF", () => {
    assert.equal(formatXaf(84500), "84 500 XAF");
    assert.equal(formatXaf(0), "0 XAF");
    assert.equal(formatXaf(1234567), "1 234 567 XAF");
    assert.equal(formatXaf(-2500), "-2 500 XAF");
  });
  it("signe explicite pour les écarts", () => {
    assert.equal(formatSigned(500), "+500 XAF");
    assert.equal(formatSigned(-500), "-500 XAF");
    assert.equal(formatSigned(0), "0 XAF");
  });
  it("quantités avec virgule décimale", () => {
    assert.equal(formatQty(2.5), "2,5");
    assert.equal(formatQty(3), "3");
    assert.equal(formatQty(0.1 + 0.2), "0,3");
  });
  it("pluriel de l'unité à partir de 2", () => {
    assert.equal(formatQtyUnit(4, "pièce"), "4 pièces");
    assert.equal(formatQtyUnit(1.5, "pièce"), "1,5 pièce");
    assert.equal(formatQtyUnit(-3, "carton"), "-3 cartons");
    assert.equal(formatQtyUnit(3, "sac de 50kg"), "3 sacs de 50kg");
    assert.equal(formatQtyUnit(5, "kg"), "5 kg");
    assert.equal(formatQtyUnit(2, "pcs"), "2 pcs");
    assert.equal(formatQtyUnit(2, "boîte"), "2 boîtes");
  });
  it("total de ligne arrondi à l'entier", () => {
    assert.equal(lineTotal(2.5, 500), 1250);
    assert.equal(lineTotal(0.333, 100), 33);
  });
});
