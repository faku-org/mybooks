// Span verifier: the model proposes, this decides. No model, no I/O.

import { normalize, type Normalized } from './normalize'

export interface Span {
  start: number
  end: number
}

export type Verified = ({ ok: true } & Span) | { ok: false }

const WORD = /[\p{L}\p{N}]/u

let cacheKey: string | null = null
let cacheValue: Normalized | null = null

function normalized(text: string): Normalized {
  if (cacheKey !== text || cacheValue === null) {
    cacheKey = text
    cacheValue = normalize(text)
  }
  return cacheValue
}

function wordBefore(s: string, i: number): boolean {
  return i > 0 && WORD.test(s[i - 1] ?? '')
}

function wordAt(s: string, i: number): boolean {
  return i < s.length && WORD.test(s[i] ?? '')
}

function startsWithWord(s: string): boolean {
  return WORD.test(s[0] ?? '')
}

function endsWithWord(s: string): boolean {
  return WORD.test(s[s.length - 1] ?? '')
}

/** Lowest normalized index whose original start is >= offset. */
function toNormalized(n: Normalized, offset: number): number {
  let lo = 0
  let hi = n.starts.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((n.starts[mid] ?? 0) < offset) lo = mid + 1
    else hi = mid
  }
  return lo
}

function exactAll(needle: string, text: string, within: Span): Span[] {
  const out: Span[] = []
  let from = within.start
  for (;;) {
    const i = text.indexOf(needle, from)
    if (i < 0 || i + needle.length > within.end) break
    const wordEdges =
      (!startsWithWord(needle) || !wordBefore(text, i)) &&
      (!endsWithWord(needle) || !wordAt(text, i + needle.length))
    if (wordEdges) out.push({ start: i, end: i + needle.length })
    from = i + 1
  }
  return out
}

function normalizedAll(needle: string, text: string, within: Span): Span[] {
  const hay = normalized(text)
  const ndl = normalize(needle).text
  if (ndl.length === 0) return []
  const out: Span[] = []
  let from = toNormalized(hay, within.start)
  for (;;) {
    const i = hay.text.indexOf(ndl, from)
    if (i < 0) break
    const last = i + ndl.length - 1
    const start = hay.starts[i] ?? 0
    const end = hay.ends[last] ?? 0
    if (end > within.end) break
    const wordEdges =
      (!startsWithWord(ndl) || !wordBefore(hay.text, i)) &&
      (!endsWithWord(ndl) || !wordAt(hay.text, last + 1))
    if (wordEdges) out.push({ start, end })
    from = i + 1
  }
  return out
}

/**
 * Every place `surface` occurs in `text` (inside `within` if given), matched
 * on whole words. Exact matches first; normalized matches when there is none.
 */
export function locateAll(
  surface: string,
  text: string,
  within: Span = { start: 0, end: text.length },
): Span[] {
  if (surface.trim().length === 0) return []
  const exact = exactAll(surface, text, within)
  return exact.length > 0 ? exact : normalizedAll(surface, text, within)
}

export function verify(surface: string, text: string, within?: Span): Verified {
  const first = locateAll(surface, text, within)[0]
  return first ? { ok: true, ...first } : { ok: false }
}

/**
 * Anchors a surface through the quote it was proposed with: the quote must
 * exist, and the surface must exist inside it. When the surface is not in the
 * quote, the first occurrence in the chapter is used.
 */
export function anchor(
  surface: string,
  quote: string,
  text: string,
): { quote: Span | null; surface: Span | null } {
  const q = locateAll(quote, text)[0] ?? null
  if (q) {
    const inside = locateAll(surface, text, q)[0]
    if (inside) return { quote: q, surface: inside }
  }
  return { quote: q, surface: locateAll(surface, text)[0] ?? null }
}
