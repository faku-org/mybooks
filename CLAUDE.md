# mybooks — read before working

| Touching…                 | Read first                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| Anything                  | [docs/plan.md](docs/plan.md) (spec, closed decisions) and [ARCHITECTURE.md](ARCHITECTURE.md) |
| Pipeline, prompts, models | [docs/adr/](docs/adr/)                                                                       |
| Eval, labels              | [docs/eval/README.md](docs/eval/README.md)                                                   |

## Invariants (never break)

1. Nothing enters the graph with `verified = 0`. The schema enforces it (`CHECK (verified = 1)`) and `server/db/writes.ts` re-checks every span against the stored chapter text.
2. Every legend read goes through `legendAt` in `server/db/reader-view.ts`. `bun run check:queries` fails on canon-table SQL anywhere else.
3. Anything revealed in chapter N (entity, name, summary, link, fact) carries N, and the view at chapter M only shows what has N <= M.
4. Stage 1 (discovery) and stage 2 (resolution) are separate modules with separate JSON contracts.
5. Tests never call third parties: LLM responses come from `fixtures/`.
6. No UI before F3 passes.

## Delivery

Bun only. `bun run check` must pass before any commit. One commit per phase,
`feat(<phase>): <msg> [v<version>]` with the metric numbers in the body. Work on
`poc`, PR into `main`, reviewed by Faku.
