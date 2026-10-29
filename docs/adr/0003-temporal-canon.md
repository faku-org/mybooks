# 0003 — Temporal canon tables

Status: accepted (2026-10-26). Amends the plan's data model (section 2).

The plan's `entity.canonical_name`, `last_seen_chapter` and per-entity summary are mutable columns: once chapter 3
names "el ciego" as Pablo, the view for a reader on chapter 1 would show the name. Fix: everything that can be
revealed later carries the chapter that reveals it.

- `entity_name(entity_id, name, revealed_chapter, mention_id)` — the name must be the surface of a verified mention.
- `entity_summary(entity_id, chapter_idx, summary)` — the view at N takes the latest `<= N`.
- `entity_link(from_id, to_id, chapter_idx)` — an epithet folds into a named entity only from the confirming chapter.
- `last_seen` is computed from `mention`, bounded by N.
- `entity.unresolved` is set at creation and never updated; resolution is expressed as a link.

Other amendments: `chapter.ord` (spine order) + `chapter.idx` (reader chapter, NULL for skipped sections) +
`chapter.kind`; `entity.potential_match_id`; `fact.spoiler_score`, `fact.needs_review`;
`annotation.reader_chapter_idx` and `annotation.entity_surface` (relink after `rebuildFrom`), FK `ON DELETE SET NULL`;
`verified` has `CHECK (verified = 1)` and no default.
