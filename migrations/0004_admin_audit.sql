-- Journal des actions Superadmin (ADR-0002). Ajout seul : chaque action admin y écrit une ligne
-- dans le même batch que ses effets ; les refus (403) aussi.
CREATE TABLE admin_audit (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  at             TEXT NOT NULL,
  actor_phone    TEXT,
  action         TEXT NOT NULL,
  target_account TEXT,
  target_shop    TEXT,
  request_id     TEXT,
  outcome        TEXT NOT NULL CHECK (outcome IN ('ok', 'denied'))
);
CREATE INDEX idx_admin_audit_at ON admin_audit (at);

CREATE TRIGGER trg_admin_audit_no_update BEFORE UPDATE ON admin_audit
BEGIN SELECT RAISE(ABORT, 'admin_audit is append-only'); END;
CREATE TRIGGER trg_admin_audit_no_delete BEFORE DELETE ON admin_audit
BEGIN SELECT RAISE(ABORT, 'admin_audit is append-only'); END;
