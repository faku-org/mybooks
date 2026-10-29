// Fails if canon tables are read or written outside the allowed db modules.
// The spoiler firewall only holds if every legend read goes through
// server/db/reader-view.ts.

import { Glob } from 'bun'

const CANON =
  /\b(FROM|JOIN|INTO|UPDATE)\s+(entity|entity_name|entity_summary|entity_link|mention|fact|chapter_summary)\b/i

const ALLOWED = new Set([
  'server/db/reader-view.ts',
  'server/db/writes.ts',
  'server/db/eval-queries.ts',
])

const offenders: string[] = []
for (const root of ['server', 'scripts', 'src']) {
  for await (const path of new Glob(`${root}/**/*.{ts,tsx}`).scan('.')) {
    const file = path.replaceAll('\\', '/')
    if (ALLOWED.has(file) || file.endsWith('.test.ts')) continue
    const lines = (await Bun.file(file).text()).split('\n')
    lines.forEach((line, i) => {
      if (CANON.test(line)) offenders.push(`${file}:${i + 1}: ${line.trim()}`)
    })
  }
}

if (offenders.length > 0) {
  console.error('canon tables accessed outside server/db (spoiler firewall):')
  for (const o of offenders) console.error(`  ${o}`)
  process.exit(1)
}
console.log('check-reader-queries: ok')
