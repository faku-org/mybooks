// Per-book glossary (docs/translation.md): `glossary.yaml` next to book.json.
// Flat subset parsed by hand (no new dependencies):
//   Name: fixed translation
//   Name:            <- empty value = do-not-translate marker
//   # comment lines are ignored; a later line for the same Name wins.

import { existsSync } from 'node:fs'
import { join } from 'node:path'

export interface Glossary {
  entries: Map<string, string>
  doNotTranslate: string[]
}

export function emptyGlossary(): Glossary {
  return { entries: new Map(), doNotTranslate: [] }
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1)
  }
  return value
}

export function parseGlossary(text: string): Glossary {
  const glossary = emptyGlossary()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const at = line.indexOf(':')
    if (at < 0) continue
    const name = line.slice(0, at).trim()
    if (name === '') continue
    let value = line.slice(at + 1).trim()
    // trailing YAML comment on an unquoted value
    if (!value.startsWith('"') && !value.startsWith("'")) {
      const hash = value.indexOf(' #')
      if (hash >= 0) value = value.slice(0, hash).trim()
    }
    value = unquote(value)
    if (value === '') {
      glossary.entries.delete(name)
      if (!glossary.doNotTranslate.includes(name)) {
        glossary.doNotTranslate.push(name)
      }
    } else {
      const dnt = glossary.doNotTranslate.indexOf(name)
      if (dnt >= 0) glossary.doNotTranslate.splice(dnt, 1)
      glossary.entries.set(name, value)
    }
  }
  return glossary
}

/** Reads `<bookDir>/glossary.yaml` when present, else an empty glossary. */
export async function loadGlossary(bookDir: string): Promise<Glossary> {
  const path = join(bookDir, 'glossary.yaml')
  if (!existsSync(path)) return emptyGlossary()
  return parseGlossary(await Bun.file(path).text())
}

interface Token {
  word: string
  index: number
  end: number
  capitalized: boolean
  sentenceStart: boolean
}

const WORD = /[\p{L}][\p{L}\p{M}'’-]*/gu

/**
 * Proper-noun candidates from Markdown texts.
 *
 * Heuristic (simple, documented): maximal runs of capitalized words
 * (Uppercase + at least one lowercase letter, length >= 2) count as one
 * candidate. A run at a sentence/line start drops its first word, because
 * that capitalization may be orthographic ("Juan Perez went..." -> "Perez");
 * the rest of the run still counts. Markdown markers, HTML tags and link
 * URLs are blanked out first. Only candidates seen at least twice survive,
 * sorted by frequency desc, then name asc.
 */
export function proposeGlossary(mdTexts: string[]): string {
  const counts = new Map<string, number>()
  for (const md of mdTexts) {
    // Blank out (same length, so offsets stay valid) everything that is not
    // prose: block markers, tags, link/image destinations, markdown symbols.
    const cleaned = md
      .replace(/<!--[\s\S]*?-->/g, (s) => ' '.repeat(s.length))
      .replace(/<\/?[A-Za-z][^>]*>/g, (s) => ' '.repeat(s.length))
      .replace(/\]\([^)]*\)/g, (s) => `]${' '.repeat(s.length - 1)}`)
      .replace(/[#>*_`]/g, ' ')
    const tokens: Token[] = []
    for (const m of cleaned.matchAll(WORD)) {
      const word = m[0]
      const index = m.index ?? 0
      const prev = tokens[tokens.length - 1]
      const gap = prev
        ? cleaned.slice(prev.end, index)
        : cleaned.slice(0, index)
      tokens.push({
        word,
        index,
        end: index + word.length,
        capitalized:
          word.length >= 2 && /^\p{Lu}/u.test(word) && /\p{Ll}/u.test(word),
        // line starts count too: headings/paragraphs begin blocks
        sentenceStart: !prev || /[.!?;:\n]/.test(gap),
      })
    }
    let i = 0
    while (i < tokens.length) {
      const tok = tokens[i] as Token
      if (!tok.capitalized) {
        i++
        continue
      }
      const run: Token[] = [tok]
      let j = i + 1
      while (j < tokens.length) {
        const next = tokens[j] as Token
        const prevTok = run[run.length - 1] as Token
        const gap = cleaned.slice(prevTok.end, next.index)
        if (!next.capitalized || !/^\s+$/.test(gap)) break
        run.push(next)
        j++
      }
      const kept = tok.sentenceStart ? run.slice(1) : run
      if (kept.length > 0) {
        const name = kept.map((t) => t.word).join(' ')
        counts.set(name, (counts.get(name) ?? 0) + 1)
      }
      i = j
    }
  }
  const candidates = [...counts.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const lines = [
    '# REVIEW: proposed proper nouns (frequency >= 2).',
    '# Fill in a fixed translation after the colon, or leave the value empty',
    '# to mark the name as do-not-translate. Review before renaming this file',
    '# to glossary.yaml.',
    ...candidates.map(([name]) => `${name}:`),
  ]
  return `${lines.join('\n')}\n`
}
