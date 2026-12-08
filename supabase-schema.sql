-- Run this in Supabase SQL Editor (https://supabase.com > SQL Editor)
-- The CREATE TABLE statements work for fresh databases.
-- ALTER TABLE statements add columns if they don't exist (for existing databases).

ALTER TABLE documents ADD COLUMN IF NOT EXISTS type TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approved BOOLEAN DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_visits INTEGER DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active TIMESTAMPTZ;
ALTER TABLE comments ADD COLUMN IF NOT EXISTS rating INTEGER DEFAULT 0;

CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  email TEXT,
  password TEXT NOT NULL,
  tokens INTEGER DEFAULT 0,
  "uploadsCount" INTEGER DEFAULT 0,
  admin BOOLEAN DEFAULT false,
  banned BOOLEAN DEFAULT false
);

CREATE TABLE IF NOT EXISTS unlocked_docs (
  username TEXT NOT NULL REFERENCES users(username),
  doc_id TEXT NOT NULL,
  PRIMARY KEY (username, doc_id)
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  score INTEGER DEFAULT 0,
  file_path TEXT,
  file_hash TEXT,
  filiere TEXT,
  niveau TEXT,
  matiere TEXT,
  type TEXT,
  approved BOOLEAN DEFAULT false
);

CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  email TEXT,
  password TEXT NOT NULL,
  tokens INTEGER DEFAULT 0,
  "uploadsCount" INTEGER DEFAULT 0,
  admin BOOLEAN DEFAULT false,
  banned BOOLEAN DEFAULT false,
  avatar_url TEXT,
  last_active TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS comments (
  id SERIAL PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES documents(id),
  "user" TEXT NOT NULL,
  text TEXT NOT NULL,
  rating INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  parent_id INTEGER
);

ALTER TABLE comments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE comments ADD COLUMN IF NOT EXISTS parent_id INTEGER;

CREATE TABLE IF NOT EXISTS comment_likes (
  comment_id INTEGER NOT NULL,
  username TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (comment_id, username)
);

CREATE TABLE IF NOT EXISTS bounties (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  title TEXT NOT NULL,
  "desc" TEXT NOT NULL,
  file_name TEXT DEFAULT 'Specs_Attached.pdf',
  author TEXT NOT NULL,
  settled BOOLEAN DEFAULT false
);

CREATE TABLE IF NOT EXISTS answers (
  id SERIAL PRIMARY KEY,
  bounty_id TEXT NOT NULL REFERENCES bounties(id),
  "user" TEXT NOT NULL,
  text TEXT NOT NULL,
  file_name TEXT DEFAULT 'Solution_Breakdown.pdf',
  winner BOOLEAN DEFAULT false
);

CREATE TABLE IF NOT EXISTS votes (
  doc_id TEXT NOT NULL REFERENCES documents(id),
  username TEXT NOT NULL REFERENCES users(username),
  direction TEXT NOT NULL CHECK (direction IN ('up', 'down')),
  PRIMARY KEY (doc_id, username)
);

CREATE TABLE IF NOT EXISTS reports (
  id SERIAL PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id),
  user_id TEXT NOT NULL REFERENCES users(username),
  reason TEXT NOT NULL,
  custom_review TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW()
);
