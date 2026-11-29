CREATE TABLE IF NOT EXISTS screen_arrangements (
  owner text NOT NULL,
  surface text NOT NULL,
  layout json NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner, surface)
);
