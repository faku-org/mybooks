// Calls the configured LLM endpoint once per chapter (MYBOOKS_LLM_PROVIDER,
// default deepseek; see server/llm/profiles.ts) and saves the responses to
// fixtures/llm/. Everything else (tests, eval) replays them.
//   bun run scripts/record-fixtures.ts [slug] [chapters, default 1,2,3]
// Requires data/books/<slug>.epub and the provider's key. Overwrites fixtures.

import { openDb } from '../server/db/connection'
import { ingestEpub, runStage1 } from '../server/eval/run-f1'
import { OpenAiCompatClient } from '../server/llm/openai-compat'
import { RecordingClient } from '../server/llm/fixtures'
import { formatCost } from '../server/llm/cost'

const slug = Bun.argv[2] ?? 'marianela'
const chapters = (Bun.argv[3] ?? '1,2,3')
  .split(',')
  .map((n) => Number.parseInt(n, 10))

const llm = new OpenAiCompatClient()
console.log(`recording with ${llm.label}`)
const db = openDb(':memory:')
await ingestEpub(db, `data/books/${slug}.epub`, slug)
const runs = await runStage1(db, new RecordingClient(llm), slug, chapters)

const total = {
  promptTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  cacheHitTokens: 0,
}
for (const r of runs) {
  const s = r.result.stats
  console.log(
    `ch${r.chapter}: calls=${s.calls} splits=${s.splits} candidates=${s.candidatesVerified}/${s.candidatesEmitted} facts=${s.factsVerified}/${s.factsEmitted} tokens in=${s.usage.promptTokens} out=${s.usage.completionTokens}`,
  )
  for (const k of Object.keys(total) as (keyof typeof total)[])
    total[k] += s.usage[k]
}
console.log(formatCost(total))
