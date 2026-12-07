CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  request_key TEXT NOT NULL UNIQUE,
  project TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  issue_url TEXT NOT NULL,
  pr_url TEXT NOT NULL,
  pdf_url TEXT NOT NULL,
  preview_url TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  expected_effect TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'notifying',
  merge_sha TEXT,
  last_actor_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS proposals_project_status_idx
  ON proposals(project, status, created_at DESC);

CREATE TABLE IF NOT EXISTS proposal_actions (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id),
  action TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  status TEXT NOT NULL,
  detail_code TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS proposal_actions_proposal_idx
  ON proposal_actions(proposal_id, created_at DESC);
