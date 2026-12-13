// Reads the EPUB package (container -> OPF -> manifest/spine/nav) into plain
// data. Spine-document level, unlike ingest/epub.ts which cuts at TOC anchors.

import { strFromU8, unzipSync } from 'fflate'
import { EpubError, dirOf, resolve } from '../ingest/epub'
import { type XEl, child, childrenOf, parseDocument, textContent } from './xml'

export interface ManifestItem {
  id: string
  /** absolute path inside the zip */
  path: string
  type: string
  props: string[]
}

export interface Pkg {
  files: Record<string, Uint8Array>
  opfPath: string
  uid: string
  prefix?: string
  metadata: XEl[]
  manifest: ManifestItem[]
  spine: { idref: string; linear: boolean }[]
  navPath?: string
  ncxPath?: string
}

export function text(files: Record<string, Uint8Array>, path: string): string {
  const f = files[path]
  if (!f) throw new EpubError(`missing file in EPUB: ${path}`)
  return strFromU8(f)
}

export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

export function readPackage(bytes: Uint8Array): Pkg {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes)
  } catch {
    throw new EpubError('not a zip: only DRM-free EPUB files are supported')
  }
  if (files['META-INF/encryption.xml'] || files['META-INF/rights.xml']) {
    throw new EpubError(
      'EPUB is DRM-protected: only DRM-free EPUB files are supported',
    )
  }
  const container = parseDocument(text(files, 'META-INF/container.xml'))
  const rootfile = child(child(container, 'rootfiles') ?? container, 'rootfile')
  const opfPath = rootfile?.attrs['full-path']
  if (!opfPath) throw new EpubError('container.xml has no rootfile')
  const base = dirOf(opfPath)
  const opf = parseDocument(text(files, opfPath))

  const metadata = (child(opf, 'metadata')?.children ?? []).filter(
    (n): n is XEl => typeof n !== 'string',
  )
  const manifestEl = child(opf, 'manifest')
  if (!manifestEl) throw new EpubError('OPF has no manifest')
  const manifest = childrenOf(manifestEl, 'item').map((it) => ({
    id: it.attrs.id ?? '',
    path: resolve(base, safeDecode(it.attrs.href ?? '')),
    type: it.attrs['media-type'] ?? '',
    props: (it.attrs.properties ?? '').split(/\s+/).filter(Boolean),
  }))
  const spineEl = child(opf, 'spine')
  if (!spineEl) throw new EpubError('OPF has no spine')
  const spine = childrenOf(spineEl, 'itemref').map((r) => ({
    idref: r.attrs.idref ?? '',
    linear: r.attrs.linear !== 'no',
  }))
  const ncxId = spineEl.attrs.toc
  return {
    files,
    opfPath,
    uid: opf.attrs['unique-identifier'] ?? '',
    prefix: opf.attrs.prefix,
    metadata,
    manifest,
    spine,
    navPath: manifest.find((m) => m.props.includes('nav'))?.path,
    ncxPath:
      manifest.find((m) => m.id === ncxId)?.path ??
      manifest.find((m) => m.type === 'application/x-dtbncx+xml')?.path,
  }
}

export function metaText(pkg: Pkg, tag: string): string | null {
  const el = pkg.metadata.find((m) => m.tag === tag)
  return el ? textContent(el).trim() : null
}

export interface RawToc {
  title: string
  /** href as written in the nav/NCX (relative to that file) */
  href: string
  children: RawToc[]
}

function normTitle(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function navList(ol: XEl): RawToc[] {
  const out: RawToc[] = []
  for (const li of childrenOf(ol, 'li')) {
    const link = child(li, 'a') ?? child(li, 'span')
    const sub = child(li, 'ol')
    out.push({
      title: normTitle(link ? textContent(link) : ''),
      href: link?.tag === 'a' ? (link.attrs.href ?? '') : '',
      children: sub ? navList(sub) : [],
    })
  }
  return out
}

function findNavToc(el: XEl): XEl | null {
  if (
    el.tag === 'nav' &&
    (el.attrs['epub:type'] === 'toc' || el.attrs.type === 'toc')
  ) {
    return el
  }
  for (const c of el.children) {
    if (typeof c === 'string') continue
    const r = findNavToc(c)
    if (r) return r
  }
  return null
}

function ncxPoints(parent: XEl): RawToc[] {
  return childrenOf(parent, 'navPoint').map((p) => {
    const label = child(child(p, 'navLabel') ?? p, 'text')
    return {
      title: normTitle(label ? textContent(label) : ''),
      href: child(p, 'content')?.attrs.src ?? '',
      children: ncxPoints(p),
    }
  })
}

/** Table of contents from the EPUB 3 nav, else the NCX. Paths are relative to `from`. */
export function readToc(pkg: Pkg): { from: string; items: RawToc[] } | null {
  if (pkg.navPath && pkg.files[pkg.navPath]) {
    const nav = findNavToc(parseDocument(text(pkg.files, pkg.navPath)))
    const ol = nav ? child(nav, 'ol') : undefined
    const items = ol ? navList(ol) : []
    if (items.length > 0) return { from: pkg.navPath, items }
  }
  if (pkg.ncxPath && pkg.files[pkg.ncxPath]) {
    const ncx = parseDocument(text(pkg.files, pkg.ncxPath))
    const items = ncxPoints(child(ncx, 'navMap') ?? ncx)
    if (items.length > 0) return { from: pkg.ncxPath, items }
  }
  return null
}
