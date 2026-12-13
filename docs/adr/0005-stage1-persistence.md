# 0005 — Stage 1 persistence: unresolved entities per chapter, no merging

Status: accepted (2026-11-14).

Stage 1 (discovery) outputs candidates and facts, not identities. Identity is stage 2 (invariant 4). The graph needs
somewhere to put stage 1 output that does not decide identity, but still passes invariants 1-3.

## Decision

`persistDiscovery` (`server/pipeline/persist-discovery.ts`) writes only through `server/db/writes.ts`, in one
transaction per chapter:

- Every distinct `(kind, fold(surface))` inside a chapter becomes one entity with `unresolved = 1`, `first_seen = N`.
  The same surface in chapter 3 is a **different** entity from chapter 2. No merging across chapters or inside a
  chapter beyond identical folded surfaces.
- One mention per verified candidate span (`addMention`).
- A name (`addName`) is added only if the model's `declared_name` verified against the chapter text. A declared name
  that fails verification is cleared; the candidate stays if its own surface verified.
- Facts attach to the subject's entity, carry the quote span and chapter N (`addFact`). A fact whose subject is not a
  verified candidate is dropped before it gets here.
- The chapter is marked processed (`markProcessed`) at the end of the same transaction.

Merging is F2: it links these singletons with `entity_link` (temporal, chapter-stamped), it does not rewrite them.

A JSON artifact with the full verified output and the drop counts goes to `data/discovery/<slug>/ch<n>.json`
(gitignored), so a run can be inspected without querying the graph.

Known context for chapter N is `legendAt(db, bookId, N-1)`: the same reader view a person would get after finishing
chapter N-1. Stage 1 therefore cannot see anything from chapter N or later (invariant 3), and the context code does
not issue canon-table SQL (invariant 2).

## Why not

- **One global entity per surface, merged on insert.** That is resolution inside stage 1 (invariant 4) and would
  silently merge "Pablo" with another Pablo.
- **Do not persist, only emit JSON.** F2 needs mentions and facts anchored in the graph to resolve against, and the
  firewall tests need real rows.
- **Persist unverified candidates flagged `verified = 0`.** Schema forbids it (invariant 1).

## Consequences

- The graph after F1 has many near-duplicate unresolved entities. That is expected; the legend marks them
  `unresolved` and F2 reduces them.
- Re-running a chapter is refused by the CLI (already processed). Replays of fixtures in tests use an in-memory DB.
- Fixtures are keyed by label (`marianela/ch2/whole`, `.../scene-0`) and guarded by `inputHash`, which excludes the
  known-entities block (it contains random ids). A prompt or chapter text change makes replay fail loudly.
