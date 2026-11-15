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
- Never send secrets. The key is `DEEPSEEK_API_KEY` from the environment, never logged.

## Phases

| Phase | Deliverable                                                               | Exit                                                                | Est.     |
| ----- | ------------------------------------------------------------------------- | ------------------------------------------------------------------- | -------- |
| T0    | `extract`: EPUB → Markdown + assets + CSS, round trip with no translation | extract → render gives an EPUB that opens and looks like the source | 1-2 days |
| T1    | `translate` over one chapter, DeepSeek client, block table, validator     | 0 invalid blocks on 3 chapters, fixtures for tests                  | 1-2 days |
| T2    | glossary pass, context window, resumable full-book run                    | full book runs, interrupted and resumed with no repeated calls      | 1 day    |
| T3    | `render` with translated blocks, `manual` protection                      | translated EPUB opens, a hand edit survives a re-run                | 1 day    |
| T4    | CLI: `mybooks translate <book> --to <lang> [--chapter N]`, cost report    | one command from EPUB to translated EPUB, tokens and cost printed   | 0.5 day  |

## Rules for this module

1. Tests never call the API: responses come from `fixtures/`.
2. `bun run check` passes before every commit, one commit per phase `feat(<phase>): <msg> [v<version>]`, on `poc`, PR into `main`.
3. No UI. Editing is done on the Markdown files.
4. DRM-free input only. Personal use only: no publishing of translated books.

## Open

- Language pair and the first book to try. `data/books/marianela.epub` is Spanish public domain and is enough for T0-T1.
- Target register (literary vs neutral) per book goes in `book.json`.
