// book.json: everything needed to render the Markdown back into an EPUB.

import type { Attrs } from './xml'

/** Skeleton of a spine document. Text lives in the Markdown, keyed by block id. */
export type SNode =
  /** container element (div, section, blockquote, ul, ol...) */
  | { t: 'el'; tag: string; a?: Attrs; c: SNode[] }
  /** text block. tag '' = anonymous (inline content directly in its parent).
   *  `c` holds the nested lists of an <li>. */
  | { t: 'leaf'; tag: string; a?: Attrs; b: string; c?: SNode[] }
  /** raw HTML block (tables, aside, pre...): Markdown holds it as raw HTML */
  | { t: 'raw'; b: string }

export interface FileEntry {
  /** manifest id in the source */
  id: string
  /** path inside the source zip, for reference */
  href: string
  /** Markdown file name inside src/ and <lang>/ ; the XHTML is the same name */
  md: string
  title: string
  mediaType: string
  /** manifest properties without `nav` (svg, scripted...) */
  properties?: string
  linear: boolean
  htmlAttrs: Attrs
  /** inner XML of <head>, with URLs already pointing at the local layout */
  headXml: string
  bodyAttrs: Attrs
  skeleton: SNode[]
}

export interface ResourceEntry {
  id: string
  /** `assets/...` or `css/...` relative to the book folder and to OEBPS/ */
  local: string
  mediaType: string
  properties?: string
}

export interface TocItem {
  title: string
  /** `NNN-title.md#frag`, or '' for a heading with no link */
  href: string
  children?: TocItem[]
}

export interface BookJson {
  version: 1
  slug: string
  title: string
  author: string | null
  /** source language (dc:language) */
  lang: string
  identifier: string
  /** id attribute of the dc:identifier element (package unique-identifier) */
  identifierId: string
  /** dcterms:modified, fixed at extract time so renders are reproducible */
  modified: string
  /** package `prefix` attribute, if the source had one */
  prefix?: string
  /** serialized dc:* / meta elements, minus dc:language and dcterms:modified */
  meta: string[]
  sha256: string
  files: FileEntry[]
  resources: ResourceEntry[]
  toc: TocItem[]
  blocks: number
}

export function slugify(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

export function blockId(n: number): string {
  return String(n).padStart(4, '0')
}

export const MARKER = /^<!-- b:(\d+) -->$/

export function localHref(local: string): string {
  return local.split('/').map(encodeURIComponent).join('/')
}
