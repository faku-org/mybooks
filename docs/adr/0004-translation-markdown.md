# 0004 — Translation: EPUB → Markdown → translated EPUB

Status: proposed (2026-11-13).

Faku wants to translate DRM-free books for personal use. Markdown is the working format.

## Decision

1. A separate module, `server/translate/`, with its own tables. It never writes to `chapter` or to any canon table, so invariants 1-4 are untouched.
2. Extraction goes spine document by spine document (not TOC chapters like `ingest`), so each output file maps 1:1 to an input file. `ingest` keeps flattening to text for the legend pipeline; it is not reused.
3. HTML becomes Markdown that keeps the semantics (headings, emphasis, quotes, lists, links, images, footnotes, line breaks in verse). Anything Markdown cannot say (`<span class>`, inline styles) stays as raw inline HTML. The translator may change the text inside it, never the tags.
4. Styling is not translated: the original CSS, fonts and images are copied byte for byte into the output EPUB and the Markdown is rendered back to XHTML against them.
5. The unit of translation is the block (paragraph, heading, list item), each with a stable id. Translations are stored per block, so runs are resumable, cacheable and editable.
6. Models: the translation module talks to any OpenAI-compatible endpoint (base URL + model in config). Default is local `llama-server` with Aya Expanse 8B Q8 (free, private, ~60 tok/s on the RTX 5070). Cloud is opt-in by changing the endpoint (DeepSeek, Claude Haiku, Gemini). This amends [ADR 0002](0002-deepseek-only.md) for translation only; the legend pipeline keeps DeepSeek. Local test on 2 paragraphs of Marianela (2026-11-13): Aya 8B faithful and fast; TranslateGemma 12B best prose but 7 tok/s at Q8 (does not fit in VRAM); Hy-MT2 7B fluent but paraphrases; LFM3 1.7B and LFM2.5 8B-A1B rejected (omissions, reasoning loops). All models failed on rare terms (`guinderos`, `gemelos de campo`), so the glossary is mandatory.

## Why

- Markdown is cheaper in tokens than HTML, and the model cannot break markup it never sees.
- Plain files in `data/translations/<slug>/<lang>/` are editable with any editor. A hand edit is marked `manual` and later runs do not overwrite it.
- Block ids make validation mechanical (same count, same markers) instead of a judgment call.

## Consequences

- A second EPUB reader is needed (`extract.ts`), plus a writer (`render.ts`). The writer is small: new OPF and nav, original CSS and assets, `dc:language` set to the target.
- Complex layouts (tables, multi-column, fixed-layout) are out. Extraction warns and keeps them as raw HTML blocks.
- Quality depends on terminology consistency across chapters. That is a glossary job, not a prompt job (see the plan).
