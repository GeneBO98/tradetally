CREATE TABLE IF NOT EXISTS practice_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  style text NOT NULL,
  focus text NOT NULL,
  started_on date NOT NULL
);
CREATE TABLE IF NOT EXISTS practice_reviews (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_day date NOT NULL,
  focus text NOT NULL,
  kept boolean NOT NULL,
  PRIMARY KEY (user_id, session_day)
);
