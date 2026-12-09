# MyBooks

Spoiler-safe reading companion. Given a DRM-free EPUB and the chapter you are on,
`mybooks` emits the state of the book's cast up to that chapter — names, aliases,
facts and per-entity summaries — as JSON, with every name and fact traceable to
a verified quote in the text.

Status: PoC, CLI only, no UI. The database, the span verifier, the spoiler
firewall, the extraction pipeline (F1-F4) and the translation stages (T1-T4)
are implemented and covered by synthetic tests; neither has been run against
a live model endpoint. [Status](#status) lists every phase; the
specs live in
[docs/plan.md](docs/plan.md) and [docs/translation.md](docs/translation.md).

## Quick start

Bun 1.4+, no npm.

```bash
bun install
bun run mybooks ingest data/books/marianela.epub --slug marianela
bun run mybooks chapters marianela
bun run mybooks text marianela 3
bun run mybooks process marianela --from 1 --to 3
bun run mybooks state marianela 3
bun run check
```

EPUBs go in `data/books/` and are not committed.
[_Marianela_](https://www.gutenberg.org/ebooks/17340) (Benito Pérez Galdós, 1878,
public domain) is the book the labelled set uses. The database lives in
`data/mybooks.db` (override with `MYBOOKS_DB`).

`state` is the product: the legend at chapter N, and every query behind it is
bounded by `first_seen_chapter <= N`. Run `process` first to fill the canon;
until then it runs over an empty canon.

## Translation

```bash
bun run mybooks translate extract data/books/marianela.epub
bun run mybooks translate render marianela
bun run scripts/translate-compare.ts data/books/marianela.epub \
  data/translations/marianela/marianela.src.epub
```

`extract` writes one Markdown file per spine document, plus the original assets
and CSS, into `data/translations/<slug>/`; `render` rebuilds an EPUB from them.
That round trip is T0 and it is reproducible. Translation itself (T1-T4) is
implemented: `translate <slug|epub> --to <lang>` with glossary, per-block
validation, resumable cache and manual-edit protection; it has not been run
against a live endpoint yet. The translation module works on its own files and never touches the
canon, and the input must be DRM-free because output is for personal use only.

## Status

| Phase | Deliverable                                          | State        |
| ----- | ---------------------------------------------------- | ------------ |
| F0    | EPUB ingest, span verifier, spoiler firewall, labels | done, v0.1.0 |
| F1    | Discovery: the model proposes, the verifier decides  | done, v0.4.0 |
| F2    | Resolution: closed-set linking, no-merge rules       | done, v0.4.0 |
| F3    | Compression: chapter and per-entity summaries        | done, v0.4.0 |
| F4    | `mybooks state` over a processed book                | done, v0.4.0 |
| T0    | EPUB → Markdown → EPUB round trip                    | done, v0.3.0 |
| T1    | Translate one chapter: client, block table, checks   | done, v0.5.0 |
| T2    | Glossary, context window, resumable full-book run    | done, v0.5.0 |
| T3    | Render translated blocks, manual edits protected     | done, v0.5.0 |
| T4    | `mybooks translate <book> --to <lang>`, cost report  | done, v0.5.0 |

The UI starts after F3 passes: the Vite app in `src/` is the untouched scaffold.

## Commands

| Command                                      | What it does                                                                 |
| -------------------------------------------- | ---------------------------------------------------------------------------- |
| `bun run check`                              | typecheck, lint, format check and tests (CI also runs `check:queries`)       |
| `bun run typecheck`                          | `tsc -b` for the web app and `tsc -p tsconfig.server.json` for the server    |
| `bun run lint`                               | oxlint                                                                       |
| `bun run format`                             | oxfmt, writes; `format:check` verifies without writing                       |
| `bun test`                                   | unit tests; nothing calls a third party, LLM responses come from `fixtures/` |
| `bun run check:queries`                      | fails when canon tables are read outside the single legend path              |
| `bun run labels <slug>`                      | resolves `data/labels/<slug>.jsonl` against the ingested text                |
| `mybooks process <slug>`                     | runs stages 1-3 over chapters (`--from`, `--to`, `--rebuild-from`)           |
| `mybooks eval <slug> <labels.jsonl>`         | metric table vs the labelled set, per chapter                                |
| `mybooks translate <slug\|epub> --to <lang>` | translate a book (`--chapter N`, `--force`); prints cost report              |

`ingest` accepts `--slug`, `--skip` and `--keep` (section numbers to force out of
or into the body). `--db` points the book commands at another SQLite file.

## Layout

| Path                       | Role                                                   |
| -------------------------- | ------------------------------------------------------ |
| `server/domain/`           | pure logic: normalization and the span verifier        |
| `server/ingest/`           | EPUB → chapters cut at the TOC anchors                 |
| `server/db/`               | schema, the only write path, the only legend read path |
| `server/pipeline/`         | stages 1-3: discover, resolve, compress (F1-F3)        |
| `server/llm/`              | local OpenAI-compatible client (ADR 0005)              |
| `server/translate/`        | EPUB → Markdown → EPUB (T0)                            |
| `server/eval/`, `scripts/` | labelled set resolution, guards, round-trip diff       |
| `src/`                     | Vite + React scaffold, untouched until F3              |
| `docs/`                    | plan, ADRs, translation plan, eval                     |

## Invariants

1. Nothing enters the graph with `verified = 0`: the schema enforces it and
   `server/db/writes.ts` re-checks every span against the stored chapter text.
2. Every legend read goes through `legendAt`; `bun run check:queries` fails on
   canon-table SQL anywhere else.
3. Anything revealed in chapter N carries N, and the view at chapter M shows only
   what has `N <= M`.
4. Stage 1 (discovery) and stage 2 (resolution) are separate modules with
   separate JSON contracts.
5. No UI before F3 passes.

[CLAUDE.md](CLAUDE.md) holds the working rules, [ARCHITECTURE.md](ARCHITECTURE.md)
the module map and [docs/README.md](docs/README.md) the index of docs.
