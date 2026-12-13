// Per-block validation for translated Markdown (docs/translation.md).
// The translator may change words, never markup: delimiter counts, link/image
// syntax and the raw HTML tag-name sequence must survive exactly.

export interface ValidateOpts {
  minRatio?: number
  maxRatio?: number
  /** length-ratio check is skipped below this many src chars */
  minLengthForRatio?: number
}

const DEFAULT_MIN_RATIO = 0.5
const DEFAULT_MAX_RATIO = 2.0
const DEFAULT_MIN_LENGTH = 20

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let at = haystack.indexOf(needle)
  while (at >= 0) {
    count++
    at = haystack.indexOf(needle, at + needle.length)
  }
  return count
}

function tagSequence(text: string): string[] {
  return [...text.matchAll(/<\/?([a-zA-Z][\w-]*)/g)].map((m) => m[1] ?? '')
}

export function validateBlock(
  src: string,
  dst: string,
  opts: ValidateOpts = {},
): string[] {
  const errors: string[] = []
  if (src.trim() === '') {
    if (dst.trim() !== '') errors.push('empty src block must stay empty')
    return errors
  }
  if (dst.trim() === '') {
    errors.push('dst is empty for a non-empty src block')
    return errors
  }
  if (dst.includes('<!-- b:')) {
    errors.push('dst contains a block marker')
  }
  // Exact counts, deliberately simple: `_` counts every underscore char
  // (emphasis pairs, but also literal underscores inside words/URLs, which
  // the model must preserve verbatim anyway).
  for (const token of ['*', '_']) {
    const a = countOccurrences(src, token)
    const b = countOccurrences(dst, token)
    if (a !== b) errors.push(`count of '${token}' differs: src ${a}, dst ${b}`)
  }
  for (const token of ['](', '![']) {
    const a = countOccurrences(src, token)
    const b = countOccurrences(dst, token)
    if (a !== b) errors.push(`count of '${token}' differs: src ${a}, dst ${b}`)
  }
  const srcTags = tagSequence(src)
  const dstTags = tagSequence(dst)
  if (
    srcTags.length !== dstTags.length ||
    srcTags.some((t, i) => t !== dstTags[i])
  ) {
    errors.push(
      `raw HTML tags differ: src [${srcTags.join(',')}], dst [${dstTags.join(',')}]`,
    )
  }
  const minLength = opts.minLengthForRatio ?? DEFAULT_MIN_LENGTH
  if (src.length >= minLength) {
    const ratio = dst.length / src.length
    const min = opts.minRatio ?? DEFAULT_MIN_RATIO
    const max = opts.maxRatio ?? DEFAULT_MAX_RATIO
    if (ratio < min || ratio > max) {
      errors.push(
        `length ratio ${ratio.toFixed(2)} outside [${min}, ${max}] (src ${src.length} chars, dst ${dst.length})`,
      )
    }
  }
  return errors
}

/** Per-id validation of a whole chunk: missing and extra ids included. */
export function validateChunk(
  srcBlocks: Map<string, string>,
  dstBlocks: Map<string, string>,
  opts?: ValidateOpts,
): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const [id, src] of srcBlocks) {
    const dst = dstBlocks.get(id)
    if (dst === undefined) {
      out.set(id, ['missing block in dst'])
    } else {
      const errors = validateBlock(src, dst, opts)
      if (errors.length > 0) out.set(id, errors)
    }
  }
  for (const id of dstBlocks.keys()) {
    if (!srcBlocks.has(id)) out.set(id, ['extra block in dst'])
  }
  return out
}
