/**
 * Text normalisation and fuzzy matching for product names and aliases.
 * Pure functions: no I/O, no locale assumptions beyond Unicode decomposition.
 */

/** Lower-case, strip accents and punctuation, collapse spaces, singularise long tokens ("savons" -> "savon"). */
export function nameKey(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map(singularise)
    .join(" ");
}

function singularise(token: string): string {
  if (token.length > 3 && /[a-z]/.test(token) && (token.endsWith("s") || token.endsWith("x")) && !token.endsWith("ss")) {
    return token.slice(0, -1);
  }
  return token;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    prev = curr;
  }
  return prev[b.length] ?? 0;
}

/** Similarity in [0,1] between two already-normalised keys. */
export function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const editScore = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  const ta = new Set(a.split(" "));
  const tb = new Set(b.split(" "));
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  const tokenScore = shared / Math.max(ta.size, tb.size);
  const prefixScore = b.startsWith(a) || a.startsWith(b) ? 0.75 : 0;
  return Math.max(editScore, tokenScore, prefixScore);
}

export interface Named {
  id: string;
  name: string;
  keys: string[];
}

export interface Candidate {
  product_id: string;
  name: string;
  score: number;
}

/** Closest products for an unknown input, best first. */
export function closestCandidates(input: string, products: Named[], limit = 3, minScore = 0.5): Candidate[] {
  const key = nameKey(input);
  const scored: Candidate[] = [];
  for (const p of products) {
    const score = Math.max(...p.keys.map((k) => similarity(key, k)));
    if (score >= minScore) scored.push({ product_id: p.id, name: p.name, score: Math.round(score * 100) / 100 });
  }
  return scored.sort((x, y) => y.score - x.score || x.name.localeCompare(y.name)).slice(0, limit);
}

/** Normalise a phone number to +<digits>. Local numbers get the default country code. */
export function normalizePhone(raw: string, defaultCountryCode: string): string | null {
  let s = raw.trim().replace(/[\s.\-()]/g, "");
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (!s.startsWith("+")) {
    if (!/^\d+$/.test(s)) return null;
    s = s.startsWith(defaultCountryCode) && s.length > 9 ? "+" + s : `+${defaultCountryCode}${s}`;
  }
  return /^\+\d{8,15}$/.test(s) ? s : null;
}

/** Mask a phone for logs: +2376••••••12. Never log a full number. */
export function maskPhone(phone: string): string {
  if (phone.length <= 6) return "••••";
  return phone.slice(0, 5) + "•".repeat(Math.max(phone.length - 7, 2)) + phone.slice(-2);
}
