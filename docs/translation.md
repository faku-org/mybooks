# Translation — plan

Date: 2026-11-13 · Scope: translate a DRM-free EPUB for personal use · Decision: [ADR 0004](adr/0004-translation-markdown.md)

## Flow

```
EPUB ──extract──► data/translations/<slug>/src/NNN-<title>.md   (+ assets/, css/, book.json)
                    │  blocks carry ids: <!-- b:0042 -->
                    ▼
        translate ──► data/translations/<slug>/<lang>/NNN-<title>.md
                    │  glossary + previous-block tail as context
                    │  validate per block: markers, tags, count, length ratio
                    ▼
          (edit by hand, optional)
                    ▼
         render ──► data/translations/<slug>/<slug>.<lang>.epub
```

Storage: SQLite table `translation_block (book_id, lang, block_id, src_hash, text, status, prompt_version)` with `status` in `auto | manual | failed`. The Markdown files are the human view, the table is the cache. Re-running only translates blocks whose `src_hash` or `prompt_version` changed and never touches `manual`.

## Markdown rules

- Kept: headings, emphasis, strong, blockquote, ordered/unordered lists, links, images (`![](assets/…)`), footnotes, hard breaks (verse).
- Unknown inline markup stays as raw HTML (`<span class="smcp">…</span>`). The validator requires the same tags in the same order after translation.
- Block-level layouts Markdown cannot hold (tables, `<aside>`) stay as raw HTML blocks and are translated text-only. Extraction prints a warning per case.
- No style information is inferred or invented: CSS is copied from the source.

## Translation rules

- Context per call: style guide (register, treatment of dialogue, quotes), glossary, tail of the previous chunk, current chunk of blocks up to a token budget. The model returns the blocks with the same ids.
- Glossary: `glossary.yaml` per book (name → fixed translation, or "do not translate"). A first pass extracts proper nouns from the source and proposes entries. Faku reviews before the main run.
- Validation, per block: id present, no block missing or extra, same count of `*`, `_`, `[`, `](`, `![`, same raw tags in the same order, length ratio inside a per-language window, no leftover source-language chunks when it is not a quote. A failing block is retried once, then marked `failed`.
- Never send secrets. The endpoint is local ([ADR 0005](adr/0005-no-deepseek-local-llm.md)): `MYBOOKS_LLM_BASE_URL`, `MYBOOKS_LLM_MODEL`, optional `MYBOOKS_LLM_API_KEY`; `DEEPSEEK_API_KEY` is never read.

## Phases

| Phase | Deliverable                                                               | Exit                                                                | Est.     |
| ----- | ------------------------------------------------------------------------- | ------------------------------------------------------------------- | -------- |
| T0    | `extract`: EPUB → Markdown + assets + CSS, round trip with no translation | extract → render gives an EPUB that opens and looks like the source | 1-2 days |
| T1    | `translate` over one chapter, LLM client, block table, validator          | 0 invalid blocks on 3 chapters, fixtures for tests                  | 1-2 days |
| T2    | glossary pass, context window, resumable full-book run                    | full book runs, interrupted and resumed with no repeated calls      | 1 day    |
| T3    | `render` with translated blocks, `manual` protection                      | translated EPUB opens, a hand edit survives a re-run                | 1 day    |
| T4    | CLI: `mybooks translate <book> --to <lang> [--chapter N]`, cost report    | one command from EPUB to translated EPUB, tokens and cost printed   | 0.5 day  |

## T1-T4 implemented (2026-12-09, v0.5.0)

`bun run mybooks translate <slug-or-epub> --to <lang> [--chapter N]` runs the
whole flow (extracts first when given an EPUB) and prints a cost report
(calls, tokens, blocks translated/skipped/manual/failed). The block cache is
`translation_block` in `<book-dir>/translate.db` (`src_hash` +
`prompt_version` short-circuit re-runs; a resumed run makes no repeated
calls). Hand edits in `<lang>/` are detected and marked `manual`, never
overwritten. `translate glossary <slug>` writes a review draft
(`glossary.draft.yaml`), never `glossary.yaml`. Covered by
`server/translate/translate-run.test.ts` with a fake transport (39 tests in
`server/translate`, T0 suite untouched); not yet run against a live endpoint.

## T0 results (2026-11-14, v0.3.0)

Commands: `bun run mybooks translate extract data/books/marianela.epub`, `bun run mybooks translate render marianela` (writes `data/translations/marianela/marianela.src.epub`), `bun run scripts/translate-compare.ts data/books/marianela.epub <rendered.epub>`.

Marianela: 4 spine documents, 1334 blocks, 4 resources (cover JPEG, 3 CSS), 1 warning (`<table>` kept as raw HTML block in `002-marianela.md`).

Verification:

- epubcheck 5.4.0 (Temurin 21 JRE, both in `E:\Proyectos\_scratch\epubcheck\`): rendered EPUB = 0 fatals, 0 errors, 0 warnings. The source EPUB itself has 1 error (`aria-label` on its `toc.xhtml`).
- `translate-compare`, per spine document: normalized text, tag histogram, element ids, link targets (mapped to the new layout), table of contents (titles, levels, targets), spine order and `linear`, `dc:title/creator/language/identifier`: all equal. Resources: 4/4 byte-identical.
- Render is reproducible: two renders have the same MD5 (fixed zip mtime, `dcterms:modified` stored in `book.json`).
- Synthetic fixtures in `server/translate/translate.test.ts`: stable block ids across runs, inline markup, raw tables, nested lists, quotes, escapes, round trip, byte-identical assets, `mimetype` first and stored.

What differs from the source (all intentional, none visible when reading):

- Layout: everything under `OEBPS/`; documents renamed `NNN-<title>.xhtml`, resources under `assets/` and `css/`. Manifest ids are kept. Links are rewritten once (`.md` <-> `.xhtml`, new asset paths).
- No NCX: output is EPUB 3 only, the table of contents is `nav.xhtml` (rebuilt from the source nav, else from the NCX). Marianela's `toc.ncx` and the `spine toc=` attribute are dropped.
- XML prolog and DOCTYPE normalized to `<!DOCTYPE html>`; comments dropped; named HTML entities decoded to characters; `opf:` attributes dropped from metadata (EPUB 3 uses `refines`).
- Whitespace: runs collapsed, whitespace around `<br/>` and between blocks normalized, indentation gone. Text is equal after normalization.
- Containers with no text (`<div style=.../>`) become an empty block (e.g. `b:0011`); the translation phase must skip empty blocks.

Limits found:

- Relative `url()` in CSS is only warned about, not rewritten (CSS stays byte-identical). Marianela has none.
- EPUB 2 sources are extracted but not tested; fixed-layout, media overlays and scripted content are out of scope.
- `<table>` and `<aside>` stay raw HTML inside Markdown, so the T1 validator must compare raw tags there.

## Rules for this module

1. Tests never call the API: responses come from `fixtures/`.
2. `bun run check` passes before every commit, one commit per phase `feat(<phase>): <msg> [v<version>]`, on `poc`, PR into `main`.
3. No UI. Editing is done on the Markdown files.
4. DRM-free input only. Personal use only: no publishing of translated books.

## Open

- Language pair and the first book to try. `data/books/marianela.epub` is Spanish public domain and is enough for T0-T1.
- Target register (literary vs neutral) per book goes in `book.json`.
