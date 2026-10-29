# Eval

## Labelled set

`data/labels/marianela.jsonl` — _Marianela_ (Benito Pérez Galdós, 1878, Project Gutenberg #17340, public domain),
chapters 1-3. One JSON line per chapter.

Labels name **surfaces**, not offsets. `bun run labels marianela` resolves them against the ingested text with the
same verifier the pipeline uses; longest surfaces claim their spans first ("Golfín" inside "Carlos Golfín" is Carlos).
It exits 1 if any surface is missing.

| field                               | meaning                                                                                  |
| ----------------------------------- | ---------------------------------------------------------------------------------------- |
| `people[].surfaces`                 | spans that are certainly this person                                                     |
| `people[].inferred`                 | spans the reader can infer but the text does not confirm; ignored by merge metrics       |
| `people[].same_as` / `confirmed_in` | an epithet entity that the book confirms as another person in a later chapter            |
| `optional`                          | present but not required (animals, people only alluded to); never a miss, never invented |

Hard cases covered:

- the blind guide (Pablo) has no name until chapter 3 ("el joven", "el ciego");
- the singer of chapter 1 is la Nela, confirmed only in chapter 2;
- Teodoro Golfín vs Carlos Golfín;
- María Canela (mother, "le decían Nela") vs María / la Nela (daughter).

## Results

One file per phase: `f1.md`, `f2.md`, `f3.md`.
