// Minimal XML/XHTML DOM for the translation module: parse (fast-xml-parser),
// walk, serialize. Not a general DOM: just what extract and render need.

import { XMLParser } from 'fast-xml-parser'

export type Attrs = Record<string, string>
export interface XEl {
  tag: string
  attrs: Attrs
  children: XNode[]
}
export type XNode = XEl | string

export const VOID = new Set([
  'br',
  'hr',
  'img',
  'link',
  'meta',
  'input',
  'wbr',
  'col',
  'area',
  'base',
])

const NO_SELF_CLOSE = new Set(['script', 'style', 'title', 'textarea'])

// Named entities that are not XML but show up in sloppy XHTML.
const HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  copy: '©',
  reg: '®',
  laquo: '«',
  raquo: '»',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  middot: '·',
}

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true,
  alwaysCreateTextNode: true,
  commentPropName: '#comment',
  cdataPropName: '#cdata',
  ignoreDeclaration: true,
  ignorePiTags: true,
})

type Raw = Record<string, unknown>

function convert(items: unknown): XNode[] {
  const out: XNode[] = []
  for (const item of items as Raw[]) {
    for (const key of Object.keys(item)) {
      if (key === ':@') continue
      if (key === '#comment') continue
      if (key === '#text') {
        out.push(String(item[key]))
        continue
      }
      if (key === '#cdata') {
        const inner = item[key] as Raw[]
        out.push(inner.map((t) => String(t['#text'] ?? '')).join(''))
        continue
      }
      const attrs = (item[':@'] as Attrs | undefined) ?? {}
      out.push({ tag: key, attrs: { ...attrs }, children: convert(item[key]) })
    }
  }
  return out
}

/** Parses a fragment (any number of sibling nodes, or one document). */
export function parseXml(src: string): XNode[] {
  const cleaned = src
    .replace(/^﻿/, '')
    .replace(/<!DOCTYPE[^>]*>/i, '')
    .replace(/&([a-z]+);/gi, (m, name: string) => {
      const n = name.toLowerCase()
      if (['amp', 'lt', 'gt', 'quot', 'apos'].includes(n)) return m
      return HTML_ENTITIES[n] ?? m
    })
  return convert(parser.parse(cleaned))
}

export function parseDocument(src: string): XEl {
  const nodes = parseXml(src).filter((n): n is XEl => typeof n !== 'string')
  const root = nodes[0]
  if (!root) throw new Error('empty XML document')
  return root
}

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function escAttr(s: string): string {
  return esc(s).replace(/"/g, '&quot;')
}

export function child(el: XEl, tag: string): XEl | undefined {
  return el.children.find(
    (c): c is XEl => typeof c !== 'string' && c.tag === tag,
  )
}

export function childrenOf(el: XEl, tag: string): XEl[] {
  return el.children.filter(
    (c): c is XEl => typeof c !== 'string' && c.tag === tag,
  )
}

export function textContent(n: XNode): string {
  if (typeof n === 'string') return n
  return n.children.map(textContent).join('')
}

/** Local name without the namespace prefix. */
export function local(tag: string): string {
  const i = tag.indexOf(':')
  return i < 0 ? tag : tag.slice(i + 1)
}

export type AttrRewrite = (el: XEl, name: string, value: string) => string

const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'poster', 'data'])

export function serializeAttrs(el: XEl, rewrite?: AttrRewrite): string {
  let out = ''
  for (const [k, v] of Object.entries(el.attrs)) {
    const val = rewrite && URL_ATTRS.has(k) ? rewrite(el, k, v) : v
    out += ` ${k}="${escAttr(val)}"`
  }
  return out
}

export function serializeXml(n: XNode, rewrite?: AttrRewrite): string {
  if (typeof n === 'string') return esc(n)
  const open = `<${n.tag}${serializeAttrs(n, rewrite)}`
  if (n.children.length === 0) {
    return NO_SELF_CLOSE.has(n.tag) ? `${open}></${n.tag}>` : `${open}/>`
  }
  return `${open}>${n.children.map((c) => serializeXml(c, rewrite)).join('')}</${n.tag}>`
}

export function serializeChildren(el: XEl, rewrite?: AttrRewrite): string {
  return el.children.map((c) => serializeXml(c, rewrite)).join('')
}
