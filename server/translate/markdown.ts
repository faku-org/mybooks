// Inline XHTML <-> Markdown for the translation module (docs/translation.md).
//
// Mapping (lossless on purpose, so render gives back the same tags):
//   <em> *x*   <i> _x_   <strong> **x**   <b> __x__   <code> `x`
//   <a href> [x](href)   <img src alt> ![alt](src)   <br/> "\" + newline
// Anything else stays as raw inline HTML with its text still translatable.

import {
  type AttrRewrite,
  type XEl,
  type XNode,
  VOID,
  esc,
  escAttr,
} from './xml'

export class MdError extends Error {}

export interface MdCtx {
  /** Maps a URL attribute value (href/src/xlink:href). */
  rewrite: (value: string) => string
  warn: (msg: string) => void
  /** Headings cannot hold a line break: <br/> is kept raw there. */
  heading?: boolean
  /** Keep whitespace as is (<pre>, <style>, <script>). */
  preserve?: boolean
}

export const INLINE_TAGS = new Set([
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'br',
  'cite',
  'code',
  'data',
  'del',
  'dfn',
  'em',
  'i',
  'img',
  'ins',
  'kbd',
  'mark',
  'math',
  'q',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'svg',
  'time',
  'u',
  'var',
  'wbr',
])

const PRESERVE = new Set(['pre', 'script', 'style', 'textarea'])
const WS = /[ \t\r\n\f]+/g
const SAFE_URL = /^[^\s()<>\\[\]]*$/

export function escapeMd(s: string): string {
  return s.replace(/[\\*_[\]`<]/g, '\\$&')
}

/** Escapes constructs that would read as block markup at the start of a line. */
export function escapeLineStarts(md: string): string {
  return md
    .replace(/(^|\n)([#>+-])/g, '$1\\$2')
    .replace(/(^|\n)(\d+)([.)])/g, '$1$2\\$3')
}

function rawOpen(el: XEl, cx: MdCtx): string {
  const rewrite: AttrRewrite = (_el, _name, v) => cx.rewrite(v)
  let out = `<${el.tag}`
  for (const [k, v] of Object.entries(el.attrs)) {
    const val = ['href', 'src', 'xlink:href', 'poster', 'data'].includes(k)
      ? rewrite(el, k, v)
      : v
    out += ` ${k}="${escAttr(val)}"`
  }
  return out
}

interface St {
  prevSpace: boolean
  /** Last character emitted before the current element (delimiter clashes). */
  tail: string
}

function nodesToMd(nodes: XNode[], cx: MdCtx, st: St): string {
  let out = ''
  for (const n of nodes) {
    if (typeof n === 'string') {
      if (cx.preserve) {
        out += escapeMd(n)
        continue
      }
      let s = n.replace(WS, ' ')
      if (st.prevSpace && s.startsWith(' ')) s = s.slice(1)
      if (s === '') continue
      st.prevSpace = s.endsWith(' ')
      out += escapeMd(s)
    } else {
      st.tail = out.slice(-1)
      out += elToMd(n, cx, st)
    }
  }
  return out
}

function wrap(el: XEl, delim: string, cx: MdCtx, st: St): string {
  const tail = st.tail
  const inner = nodesToMd(el.children, cx, st)
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)
  const lead = m?.[1] ?? ''
  const core = m?.[2] ?? inner
  const trail = m?.[3] ?? ''
  if (core === '') return inner
  const c = delim[0] ?? '*'
  const plain = Object.keys(el.attrs).length === 0
  if (!plain || tail === c || core.startsWith(c) || core.endsWith(c)) {
    return `${lead}${rawOpen(el, cx)}>${core}</${el.tag}>${trail}`
  }
  return `${lead}${delim}${core}${delim}${trail}`
}

function elToMd(el: XEl, cx: MdCtx, st: St): string {
  const attrNames = Object.keys(el.attrs)
  switch (el.tag) {
    case 'br': {
      st.prevSpace = true
      return cx.heading || attrNames.length > 0 ? '<br/>' : '\\\n'
    }
    case 'em':
      return wrap(el, '*', cx, st)
    case 'i':
      return wrap(el, '_', cx, st)
    case 'strong':
      return wrap(el, '**', cx, st)
    case 'b':
      return wrap(el, '__', cx, st)
    case 'a': {
      const href = el.attrs.href
      if (href !== undefined && attrNames.length === 1) {
        const mapped = cx.rewrite(href)
        const inner = nodesToMd(el.children, cx, st)
        if (SAFE_URL.test(mapped) && inner.trim() !== '' && mapped !== '') {
          return `[${inner}](${mapped})`
        }
        return `${rawOpen(el, cx)}>${inner}</a>`
      }
      break
    }
    case 'img': {
      const { src, alt } = el.attrs
      if (src !== undefined && alt !== undefined && attrNames.length === 2) {
        const mapped = cx.rewrite(src)
        if (SAFE_URL.test(mapped) && mapped !== '') {
          return `![${escapeMd(alt)}](${mapped})`
        }
      }
      break
    }
    case 'code': {
      const only = el.children.length === 1 ? el.children[0] : undefined
      if (
        attrNames.length === 0 &&
        typeof only === 'string' &&
        !only.includes('`') &&
        !/[\r\n]/.test(only) &&
        only !== ''
      ) {
        st.prevSpace = only.endsWith(' ')
        return `\`${only}\``
      }
      break
    }
  }
  // unknown (or non-representable) inline markup: raw HTML, text still md
  if (el.children.length === 0) {
    if (el.tag === 'img' || VOID.has(el.tag)) st.prevSpace = false
    return `${rawOpen(el, cx)}/>`
  }
  const inner = nodesToMd(el.children, cx, st)
  return `${rawOpen(el, cx)}>${inner}</${el.tag}>`
}

/** Phrasing content -> one Markdown block body (no id, no block prefix). */
export function inlineToMd(nodes: XNode[], cx: MdCtx): string {
  let md = nodesToMd(nodes, cx, { prevSpace: true, tail: '' })
  md = md.replace(/ +(\\\n|<br\/>)/g, '$1')
  md = md.replace(/(\\\n|<br\/>| )+$/g, '')
  return escapeLineStarts(md.replace(/^ +/, ''))
}

/** A block element Markdown cannot hold: raw HTML, one element per line. */
export function rawBlockToMd(el: XEl, ctx: MdCtx): string {
  const cx = PRESERVE.has(el.tag) ? { ...ctx, preserve: true } : ctx
  const open = rawOpen(el, cx)
  if (el.children.length === 0) return `${open}/>`
  const st: St = { prevSpace: true, tail: '' }
  let body = ''
  for (const c of el.children) {
    if (typeof c === 'string') {
      body += c.trim() === '' && !cx.preserve ? '' : nodesToMd([c], cx, st)
    } else if (INLINE_TAGS.has(c.tag)) {
      body += nodesToMd([c], cx, st)
    } else {
      body += `\n${rawBlockToMd(c, cx)}`
      st.prevSpace = true
    }
  }
  const nl = body.startsWith('\n') || body.includes('\n<') ? '\n' : ''
  return `${open}>${body}${nl}</${el.tag}>`
}

// ---- Markdown -> XHTML -----------------------------------------------------

const RAW_TAG =
  /^<(\/?)([A-Za-z][\w:.-]*)((?:\s+[^\s"'=<>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>/
const ATTR = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g

function decodeAttr(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp =
        e[1] === 'x' || e[1] === 'X'
          ? Number.parseInt(e.slice(2), 16)
          : Number.parseInt(e.slice(1), 10)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m
    }
    const map: Record<string, string> = {
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
    }
    return map[e.toLowerCase()] ?? m
  })
}

function unescapeMd(s: string): string {
  return s.replace(/\\([!-/:-@[-`{-~])/g, '$1')
}

interface Frame {
  kind: 'md' | 'raw'
  key: string // delimiter or tag name
  open: string // XHTML opening tag
  close: string // XHTML closing tag
  literal: string // md source to emit if never closed (md only)
  buf: string
}

const MD_TAG: Record<string, string> = {
  '*': 'em',
  _: 'i',
  '**': 'strong',
  __: 'b',
}

/** Inline Markdown (as written by `inlineToMd`) -> XHTML string. */
export function mdToXhtml(md: string, rewrite: (v: string) => string): string {
  const stack: Frame[] = [
    { kind: 'raw', key: '', open: '', close: '', literal: '', buf: '' },
  ]
  const top = () => stack[stack.length - 1] as Frame
  const emit = (s: string) => {
    top().buf += s
  }

  let i = 0
  while (i < md.length) {
    const ch = md[i] as string

    if (ch === '\\') {
      const next = md[i + 1]
      if (next === '\n') {
        emit('<br/>')
        i += 2
      } else if (next !== undefined && /[!-/:-@[-`{-~]/.test(next)) {
        emit(esc(next))
        i += 2
      } else {
        emit('\\')
        i += 1
      }
      continue
    }

    if (ch === '`') {
      const end = md.indexOf('`', i + 1)
      if (end > i) {
        emit(`<code>${esc(md.slice(i + 1, end))}</code>`)
        i = end + 1
        continue
      }
    }

    if (ch === '!' && md[i + 1] === '[') {
      const m = /^!\[((?:\\.|[^\]\\])*)\]\(([^)\s]*)\)/.exec(md.slice(i))
      if (m) {
        const alt = unescapeMd(m[1] ?? '')
        emit(
          `<img src="${escAttr(rewrite(m[2] ?? ''))}" alt="${escAttr(alt)}"/>`,
        )
        i += m[0].length
        continue
      }
    }

    if (ch === '[') {
      const end = findLinkEnd(md, i)
      if (end) {
        const inner = mdToXhtml(md.slice(i + 1, end.close), rewrite)
        emit(`<a href="${escAttr(rewrite(end.href))}">${inner}</a>`)
        i = end.after
        continue
      }
    }

    if (ch === '*' || ch === '_') {
      const key = md[i + 1] === ch ? ch + ch : ch
      const idx = stack.findLastIndex((f) => f.kind === 'md' && f.key === key)
      if (idx === stack.length - 1 && idx > 0) {
        const f = stack.pop() as Frame
        emit(`${f.open}${f.buf}${f.close}`)
      } else if (idx > 0) {
        // misnested: keep the delimiter as text
        emit(esc(key))
      } else {
        const tag = MD_TAG[key] as string
        stack.push({
          kind: 'md',
          key,
          open: `<${tag}>`,
          close: `</${tag}>`,
          literal: key,
          buf: '',
        })
      }
      i += key.length
      continue
    }

    if (ch === '<') {
      const m = RAW_TAG.exec(md.slice(i))
      if (m) {
        const closing = m[1] === '/'
        const tag = m[2] as string
        const attrSrc = m[3] ?? ''
        const selfClose = m[4] === '/'
        if (closing) {
          const f = top()
          if (f.kind !== 'raw' || f.key !== tag) {
            throw new MdError(`unexpected </${tag}>`)
          }
          stack.pop()
          emit(`${f.open}${f.buf}${f.close}`)
        } else {
          let attrs = ''
          for (const a of attrSrc.matchAll(ATTR)) {
            const name = a[1] as string
            let val = decodeAttr(a[2] ?? a[3] ?? '')
            if (
              ['href', 'src', 'xlink:href', 'poster', 'data'].includes(name)
            ) {
              val = rewrite(val)
            }
            attrs += ` ${name}="${escAttr(val)}"`
          }
          if (selfClose || VOID.has(tag)) {
            emit(`<${tag}${attrs}/>`)
          } else {
            stack.push({
              kind: 'raw',
              key: tag,
              open: `<${tag}${attrs}>`,
              close: `</${tag}>`,
              literal: '',
              buf: '',
            })
          }
        }
        i += m[0].length
        continue
      }
      emit('&lt;')
      i += 1
      continue
    }

    emit(esc(ch))
    i += 1
  }

  // close what is left open
  while (stack.length > 1) {
    const f = stack.pop() as Frame
    if (f.kind === 'raw') throw new MdError(`unclosed <${f.key}>`)
    emit(`${esc(f.literal)}${f.buf}`)
  }
  return stack[0]?.buf ?? ''
}

/** `[text](href)` starting at `start`: index of `]`, the href, and the end. */
function findLinkEnd(
  md: string,
  start: number,
): { close: number; href: string; after: number } | null {
  let depth = 0
  for (let j = start; j < md.length; j++) {
    const c = md[j]
    if (c === '\\') {
      j++
    } else if (c === '[') {
      depth++
    } else if (c === ']') {
      depth--
      if (depth === 0) {
        if (md[j + 1] !== '(') return null
        const m = /^\(([^)\s]*)\)/.exec(md.slice(j + 1))
        if (!m) return null
        return { close: j, href: m[1] ?? '', after: j + 1 + m[0].length }
      }
    }
  }
  return null
}
