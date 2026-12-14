-- Brouillons d'inscription Superadmin (ADR-0002, additif) : rien n'existe avant le commit.
CREATE TABLE onboarding_drafts (
  id              TEXT PRIMARY KEY,
  created_by      TEXT NOT NULL,
  owner_phone     TEXT NOT NULL,
  owner_name      TEXT,
  shop_name       TEXT NOT NULL,
  lines           TEXT NOT NULL DEFAULT '[]',
  next_line       INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL CHECK (status IN ('draft', 'committed', 'cancelled')),
  version         INTEGER NOT NULL,
  account_id      TEXT,
  shop_id         TEXT,
  committed_at    TEXT,
  welcome_sent_at TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX idx_onboarding_drafts_status ON onboarding_drafts (status, updated_at);

-- Verrou optimiste dans le batch : une version qui ne suit pas la précédente annule tout le batch.
CREATE TRIGGER trg_onboarding_drafts_version BEFORE UPDATE OF version ON onboarding_drafts
WHEN NEW.version <> OLD.version + 1 OR OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'onboarding_drafts version_conflict'); END;
-- Le message de bienvenue n'est marqué qu'une fois.
CREATE TRIGGER trg_onboarding_drafts_welcome BEFORE UPDATE OF welcome_sent_at ON onboarding_drafts
WHEN OLD.welcome_sent_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'onboarding_drafts welcome_already_sent'); END;

ALTER TABLE admin_audit ADD COLUMN target_draft TEXT;
ALTER TABLE expenses ADD COLUMN source TEXT;
ALTER TABLE debt_entries ADD COLUMN source TEXT;
