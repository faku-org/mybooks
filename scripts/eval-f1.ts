// Stage 1 eval: replays fixtures over chapters 1-3, scores against the labels
// and prints the metric table. Never calls the API.
//   bun run eval:f1 [slug] [--write]     --write also writes docs/eval/f1.md
// Exits 1 if any threshold fails.

import { openDb } from '../server/db/connection'
import { loadLabels } from '../server/eval/labels'
import { renderReport, scoreChapter, summarize } from '../server/eval/metrics'
import { ingestEpub, runStage1 } from '../server/eval/run-f1'
import { ReplayClient } from '../server/llm/fixtures'

const args = Bun.argv.slice(2)
const write = args.includes('--write')
const slug = args.find((a) => !a.startsWith('--')) ?? 'marianela'

const labels = await loadLabels(`data/labels/${slug}.jsonl`)
const db = openDb(':memory:')
await ingestEpub(db, `data/books/${slug}.epub`, slug)
const runs = await runStage1(
  db,
  new ReplayClient(),
  slug,
  labels.map((l) => l.chapter),
)

const metrics = runs.map((r) => {
  const l = labels.find((x) => x.chapter === r.chapter)
  if (!l) throw new Error(`no labels for chapter ${r.chapter}`)
  return scoreChapter(l, r.text, r.result)
})
const report = renderReport(metrics)
console.log(report)

if (write) {
  const usage = { prompt: 0, completion: 0, reasoning: 0, calls: 0, splits: 0 }
  for (const r of runs) {
    usage.prompt += r.result.stats.usage.promptTokens
    usage.completion += r.result.stats.usage.completionTokens
    usage.reasoning += r.result.stats.usage.reasoningTokens
    usage.calls += r.result.stats.calls
    usage.splits += r.result.stats.splits
  }
  const body = [
    '# F1 — stage 1 discovery',
    '',
    `Book: ${slug}, chapters ${labels.map((l) => l.chapter).join(', ')}. Replayed from \`fixtures/llm/${slug}/\` (recorded once against the live API). Regenerate: \`bun run eval:f1 --write\`.`,
    '',
    `Model calls: ${usage.calls} (${usage.splits} scene splits). Tokens: prompt ${usage.prompt}, completion ${usage.completion} (reasoning ${usage.reasoning}).`,
    '',
    report,
    '',
    summarize(metrics).allPass
      ? 'Exit criterion: **met**.'
      : 'Exit criterion: **not met**. See ADR 0005 and the failing cases above.',
    '',
  ].join('\n')
  await Bun.write('docs/eval/f1.md', body)
}
process.exit(summarize(metrics).allPass ? 0 : 1)
