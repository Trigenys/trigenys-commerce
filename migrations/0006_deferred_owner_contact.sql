-- Rebuild the isolated draft table, preserving every field and existing version.
CREATE TABLE onboarding_drafts_next (
  id              TEXT PRIMARY KEY,
  created_by      TEXT NOT NULL,
  owner_phone     TEXT,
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
  updated_at      TEXT NOT NULL,
  CHECK (status <> 'committed' OR owner_phone IS NOT NULL)
);
INSERT INTO onboarding_drafts_next SELECT * FROM onboarding_drafts;
DROP TABLE onboarding_drafts;
ALTER TABLE onboarding_drafts_next RENAME TO onboarding_drafts;
CREATE INDEX idx_onboarding_drafts_status ON onboarding_drafts (status, updated_at);

-- Verrou optimiste dans le batch : une version qui ne suit pas la précédente annule tout le batch.
CREATE TRIGGER trg_onboarding_drafts_version BEFORE UPDATE OF version ON onboarding_drafts
WHEN NEW.version <> OLD.version + 1 OR OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'onboarding_drafts version_conflict'); END;
-- Le message de bienvenue n'est marqué qu'une fois.
CREATE TRIGGER trg_onboarding_drafts_welcome BEFORE UPDATE OF welcome_sent_at ON onboarding_drafts
WHEN OLD.welcome_sent_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'onboarding_drafts welcome_already_sent'); END;

