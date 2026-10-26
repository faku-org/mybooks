// Normalization for span verification. Every normalized char keeps the
// original range that produced it, so a match maps back to exact offsets.

export interface Normalized {
  text: string
  /** starts[i] = original index of the first char that produced text[i] */
  starts: number[]
  /** ends[i] = original index right after the chars that produced text[i] */
  ends: number[]
}

const QUOTES: Record<string, string> = {
  '“': '"',
  '”': '"',
  '„': '"',
  '‟': '"',
  '«': '"',
  '»': '"',
  '″': '"',
  '‘': "'",
  '’': "'",
  '‚': "'",
  '‛': "'",
  '′': "'",
  '—': '-',
  '–': '-',
  '‑': '-',
  '‒': '-',
  '―': '-',
  '−': '-',
}

const SOFT_HYPHEN = '­'
const MARK = /\p{M}/u
const SPACE = /\s/u
// "caba-\n  llero" → "caballero"
const LINE_BREAK_HYPHEN = /^-[ \t]*\r?\n[ \t]*(?=\p{L})/u

function foldChar(ch: string): string {
  const mapped = QUOTES[ch]
  if (mapped !== undefined) return mapped
  let out = ''
  for (const c of ch.normalize('NFKC').toLowerCase().normalize('NFD')) {
    if (MARK.test(c)) continue
    out += QUOTES[c] ?? c
  }
  return out
}

export function normalize(input: string): Normalized {
  const text: string[] = []
  const starts: number[] = []
  const ends: number[] = []
  let i = 0
  while (i < input.length) {
    const cp = input.codePointAt(i) ?? 0
    const ch = String.fromCodePoint(cp)
    const next = i + ch.length

    if (ch === SOFT_HYPHEN) {
      i = next
      continue
    }
    if (ch === '-') {
      const hy = LINE_BREAK_HYPHEN.exec(input.slice(i, i + 64))
      if (hy) {
        i += hy[0].length
        continue
      }
    }
    if (SPACE.test(ch)) {
      const last = text.length - 1
      if (last >= 0 && text[last] === ' ') ends[last] = next
      else if (last >= 0) {
        text.push(' ')
        starts.push(i)
        ends.push(next)
      }
      i = next
      continue
    }
    // per UTF-16 unit, so text.length === starts.length
    for (const c of foldChar(ch).split('')) {
      text.push(c)
      starts.push(i)
      ends.push(next)
    }
    i = next
  }
  if (text[text.length - 1] === ' ') {
    text.pop()
    starts.pop()
    ends.pop()
  }
  return { text: text.join(''), starts, ends }
}

/** Normalized form only, for comparing names and surfaces. */
export function fold(input: string): string {
  return normalize(input).text
}
