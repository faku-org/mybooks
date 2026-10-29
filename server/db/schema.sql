-- mybooks canon. The graph is temporal: every fact, name, summary and link
-- knows the chapter where it was revealed. That is the spoiler firewall.

CREATE TABLE IF NOT EXISTS book (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  author TEXT,
  epub_sha256 TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL
);

-- ord = position in the spine (every section); idx = reader chapter, 1-based,
-- only for body chapters. Skipped sections (front matter, licence) keep idx NULL.
CREATE TABLE IF NOT EXISTS chapter (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES book(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  idx INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('body','skip')),
  title TEXT,
  text TEXT NOT NULL,
  token_count INTEGER,
  processed_at INTEGER,
  UNIQUE (book_id, ord),
  UNIQUE (book_id, idx),
  CHECK ((kind = 'body') = (idx IS NOT NULL))
);

-- first_seen_chapter is the firewall: an entity is never shown to a reader
-- whose chapter is lower. Names and summaries live in their own temporal tables.
CREATE TABLE IF NOT EXISTS entity (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES book(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('person','place','org','object','concept')),
  first_seen_chapter INTEGER NOT NULL,
  unresolved INTEGER NOT NULL DEFAULT 0 CHECK (unresolved IN (0,1)),
  potential_match_id TEXT REFERENCES entity(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_entity_book ON entity (book_id, first_seen_chapter);

-- Every textual occurrence. Offsets over chapter.text. Only verified rows exist.
CREATE TABLE IF NOT EXISTS mention (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL REFERENCES chapter(id) ON DELETE CASCADE,
  surface TEXT NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL CHECK (end_offset > start_offset),
  verified INTEGER NOT NULL CHECK (verified = 1),
  confidence REAL,
  UNIQUE (chapter_id, start_offset, surface)
);
CREATE INDEX IF NOT EXISTS idx_mention_chapter ON mention (chapter_id);
CREATE INDEX IF NOT EXISTS idx_mention_entity ON mention (entity_id);

-- A name becomes visible from the chapter that reveals it.
CREATE TABLE IF NOT EXISTS entity_name (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  revealed_chapter INTEGER NOT NULL,
  mention_id TEXT NOT NULL REFERENCES mention(id) ON DELETE CASCADE,
  UNIQUE (entity_id, name)
);

-- Per-entity summary as known at the end of chapter_idx (<= 60 words).
CREATE TABLE IF NOT EXISTS entity_summary (
  entity_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  summary TEXT NOT NULL,
  PRIMARY KEY (entity_id, chapter_idx)
);

-- "from" is the same entity as "to" starting at chapter_idx (an epithet
-- confirmed later). Before that chapter they are shown apart.
CREATE TABLE IF NOT EXISTS entity_link (
  from_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  PRIMARY KEY (from_id, to_id),
  CHECK (from_id <> to_id)
);

CREATE TABLE IF NOT EXISTS chapter_summary (
  chapter_id TEXT PRIMARY KEY REFERENCES chapter(id) ON DELETE CASCADE,
  summary TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fact (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES book(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL REFERENCES chapter(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('attribute','action','relation')),
  predicate TEXT NOT NULL,
  object_entity_id TEXT REFERENCES entity(id) ON DELETE SET NULL,
  value TEXT,
  quote TEXT NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL CHECK (end_offset > start_offset),
  verified INTEGER NOT NULL CHECK (verified = 1),
  status TEXT NOT NULL DEFAULT 'canon' CHECK (status IN ('canon','rejected')),
  spoiler_score INTEGER NOT NULL DEFAULT 0 CHECK (spoiler_score BETWEEN 0 AND 3),
  needs_review INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0,1))
);
CREATE INDEX IF NOT EXISTS idx_fact_chapter ON fact (book_id, chapter_id);
CREATE INDEX IF NOT EXISTS idx_fact_entity ON fact (entity_id);

-- Reader's own data. The pipeline never writes here.
CREATE TABLE IF NOT EXISTS annotation (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES book(id) ON DELETE CASCADE,
  entity_id TEXT REFERENCES entity(id) ON DELETE SET NULL,
  entity_surface TEXT,
  reader_chapter_idx INTEGER,
  body TEXT NOT NULL,
  color TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tag (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES book(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('user','pipeline')),
  UNIQUE (entity_id, label, source)
);
