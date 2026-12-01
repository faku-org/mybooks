// bun run scripts/translate-compare.ts <source.epub> <rendered.epub>
// Structural diff of a round trip (docs/translation.md, "T0 results").

import { compareEpubs } from '../server/translate/compare'

const [srcPath, outPath] = Bun.argv.slice(2)
if (!srcPath || !outPath) {
  console.error('usage: translate-compare <source.epub> <rendered.epub>')
  process.exit(2)
}

const read = async (p: string) =>
  new Uint8Array(await Bun.file(p).arrayBuffer())
const c = compareEpubs(await read(srcPath), await read(outPath))

console.log(
  `docs compared: ${c.docs}; resources: ${c.resources.identical}/${c.resources.total} byte-identical`,
)
for (const d of c.docDiffs) {
  const bad = !d.textEqual || d.tags.length + d.ids.length + d.links.length > 0
  console.log(`${bad ? 'DIFF' : 'ok  '} ${d.doc}`)
  if (d.textAt) console.log(`  text ${d.textAt}`)
  for (const x of [...d.tags, ...d.ids, ...d.links]) console.log(`  ${x}`)
}
for (const x of [
  ...c.resources.different.map((p) => `bytes differ: ${p}`),
  ...c.resources.missing.map((p) => `missing: ${p}`),
  ...c.meta,
  ...c.toc,
  ...c.spine,
]) {
  console.log(x)
}
console.log(c.ok ? 'MATCH' : 'DIFFERENCES FOUND')
process.exit(c.ok ? 0 : 1)
