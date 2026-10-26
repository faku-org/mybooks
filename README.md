# mybooks

Spoiler-safe reading companion. Given a DRM-free EPUB and the chapter you are on,
`mybooks` emits the state of the book's cast up to that chapter, as JSON, with
every name and fact traceable to a verified quote in the text.

Status: PoC, CLI only. See [docs/plan.md](docs/plan.md) for the spec and
[docs/README.md](docs/README.md) for the rest.

```bash
bun install
bun run mybooks ingest data/books/marianela.epub --slug marianela
bun run mybooks chapters marianela
bun run mybooks state marianela 3
bun run labels marianela
bun run check
```

The database lives in `data/mybooks.db` (override with `MYBOOKS_DB`). EPUBs go in
`data/books/` and are not committed.
