import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { D1Like, D1Stmt } from "../../src/adapters/d1-store.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "..", "migrations");

type SqlValue = string | number | bigint | null | Uint8Array;

/**
 * D1-compatible shim over node:sqlite for local tests.
 * - batch() runs in one transaction (all or nothing), like D1.
 * - `writes` counts rows changed by INSERT/UPDATE/DELETE, to assert "second call = zero writes".
 */
export class SqliteD1 implements D1Like {
  readonly db: DatabaseSync;
  writes = 0;

  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec("PRAGMA foreign_keys = ON");
  }

  /** Applies the sorted migrations of `dir`; `only` selects some of them (e.g. to load a journal before 0003). */
  static withMigrations(dir = MIGRATIONS, only: (file: string) => boolean = () => true): SqliteD1 {
    const d1 = new SqliteD1();
    d1.migrate(dir, only);
    return d1;
  }

  migrate(dir = MIGRATIONS, only: (file: string) => boolean = () => true): void {
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql") && only(f)).sort();
    for (const f of files) this.db.exec(readFileSync(join(dir, f), "utf8"));
  }

  prepare(sql: string): D1Stmt {
    return new Stmt(this, sql, []);
  }

  async batch(statements: D1Stmt[]): Promise<unknown[]> {
    this.db.exec("BEGIN");
    const snapshot = this.writes;
    try {
      const out = statements.map((s) => (s as Stmt).exec());
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      this.writes = snapshot;
      throw e;
    }
  }
}

class Stmt implements D1Stmt {
  private readonly owner: SqliteD1;
  private readonly sql: string;
  private readonly params: SqlValue[];

  constructor(owner: SqliteD1, sql: string, params: SqlValue[]) {
    this.owner = owner;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1Stmt {
    return new Stmt(this.owner, this.sql, values.map((v) => (v === undefined ? null : (v as SqlValue))));
  }

  exec(): { changes: number } {
    const res = this.owner.db.prepare(this.sql).run(...this.params);
    const changes = Number(res.changes);
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(this.sql)) this.owner.writes += changes;
    return { changes };
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const row = this.owner.db.prepare(this.sql).get(...this.params);
    return (row ?? null) as T | null;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    return { results: this.owner.db.prepare(this.sql).all(...this.params) as T[] };
  }

  async run(): Promise<{ meta: { changes?: number } }> {
    return { meta: { changes: this.exec().changes } };
  }
}
