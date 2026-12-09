# Architecture

CLI over a local SQLite file. No server, no UI in the PoC (the Vite SPA in
`src/` is the untouched scaffold, for after F3).

```
EPUB ──ingest──► chapter (text, ord, idx)
                   │  one chapter at a time, in order; chapter N sees 1..N only
                   ▼
            stage 1 discover ──► candidates + facts (model proposes)
                   │  verify: every surface and quote must exist in the chapter
                   ▼
            stage 2 resolve ───► link / new entity / unresolved (decision model)
                   │  rules in code: margin, no-merge, spoiler score
                   ▼
            stage 3 compress ──► chapter summary + per-entity summaries
                   ▼
            legendAt(book, N) ─► JSON for the reader at chapter N
```

| Path                       | Role                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `server/domain/`           | pure logic: `normalize`, `verify` (span verifier), decision rules                           |
| `server/ingest/epub.ts`    | EPUB → chapters cut at the TOC anchors (fflate, fast-xml-parser, HTMLRewriter)              |
| `server/db/schema.sql`     | temporal canon: `entity`, `mention`, `entity_name`, `entity_summary`, `entity_link`, `fact` |
| `server/db/writes.ts`      | the only pipeline write path; re-verifies spans                                             |
| `server/db/reader-view.ts` | the only legend read path; every query bounded by N                                         |
| `server/db/queries.ts`     | book / chapter reads (no canon data)                                                        |
| `server/eval/`             | labels and metrics                                                                          |
| `server/llm/`              | OpenAI-compatible local client, injected transports (ADR 0005)                              |
| `server/pipeline/`         | stages 1-3, `processChapter`, `rebuildFrom`                                                 |

Data: SQLite via `bun:sqlite`, WAL, `foreign_keys=ON`, no ORM ([ADR 0001](docs/adr/0001-no-orm.md)).
Models: local OpenAI-compatible endpoint only, no DeepSeek ([ADR 0005](docs/adr/0005-no-deepseek-local-llm.md), supersedes [ADR 0002](docs/adr/0002-deepseek-only.md)).
Temporal canon: [ADR 0003](docs/adr/0003-temporal-canon.md).
