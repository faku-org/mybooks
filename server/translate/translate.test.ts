import { describe, expect, test } from 'bun:test'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { compareEpubs } from './compare'
import { extractEpub, type ExtractResult } from './extract'
import { MdError, inlineToMd, mdToXhtml } from './markdown'
import { renderEpub } from './render'
import { parseXml, type XEl } from './xml'

// ---- synthetic EPUB --------------------------------------------------------

const PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 253, 254, 255,
])
const CSS = 'body { margin: 1em }\n.sc { font-variant: small-caps }\n'

const NS = 'xmlns="http://www.w3.org/1999/xhtml"'
const DOC1 = `<?xml version="1.0" encoding="utf-8"?>
<html ${NS} lang="es"><head><title>Uno</title><link rel="stylesheet" href="css/style.css"/></head>
<body class="main">
<h1 id="top">Capitulo <span class="sc">uno</span></h1>
<p class="first">Hola <em>mundo</em> y <strong>todos</strong>, con <i>itálica</i>, <b>negrita</b> y <code>x_y*z</code>.<br/>
Segunda línea con 2 * 3 = 6 y snake_case_name y [corchetes] &amp; más.</p>
<p>Ver <a href="two.xhtml#anchor">el segundo</a> y <a href="https://example.com/a_b?x=1&amp;y=2">fuera</a>. <a id="mark"/>Aquí<sup>1</sup> H<sub>2</sub>O.</p>
<blockquote><p>Cita uno</p><p>Cita dos con <em>énfasis</em></p></blockquote>
<ul><li>Uno<ul><li>Uno-a</li><li>Uno-b</li></ul></li><li>Dos con <em>marca</em></li></ul>
<ol><li>Primero</li><li>Segundo</li></ol>
<div class="box"><p>Dentro de un div</p>texto suelto<p>otro</p></div>
<hr class="sep"/>
<table class="t"><tr><td>a &lt; b</td><td><em>c</em></td></tr></table>
<p><img src="images/pic.png" alt="Una imagen"/></p>
<pre>  línea 1
    línea 2</pre>
</body></html>
`
const DOC2 = `<?xml version="1.0" encoding="utf-8"?>
<html ${NS}><head><title>Dos</title></head>
<body><h2 id="anchor">Capítulo dos</h2><p>Volver a <a href="one.xhtml#top">uno</a>. <em>a</em><em>b</em> y *literal* con _guiones_.</p></body></html>
`
const NAV = `<?xml version="1.0" encoding="utf-8"?>
<html ${NS} xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Nav</title></head>
<body><nav epub:type="toc"><ol><li><a href="one.xhtml">Uno</a><ol><li><a href="one.xhtml#mark">Marca</a></li></ol></li><li><a href="two.xhtml#anchor">Dos</a></li></ol></nav></body></html>
`
const OPF = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">urn:test:synthetic</dc:identifier>
<dc:title>Libro de prueba</dc:title>
<dc:creator>Autora Uno</dc:creator>
<dc:language>es</dc:language>
<meta property="dcterms:modified">2020-01-02T03:04:05Z</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="c1" href="one.xhtml" media-type="application/xhtml+xml"/>
<item id="c2" href="two.xhtml" media-type="application/xhtml+xml"/>
<item id="css" href="css/style.css" media-type="text/css"/>
<item id="pic" href="images/pic.png" media-type="image/png"/>
</manifest>
<spine><itemref idref="c1"/><itemref idref="c2" linear="no"/></spine>
</package>
`
const CONTAINER = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>
`

function buildEpub(): Uint8Array {
  return zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(CONTAINER),
    'OEBPS/content.opf': strToU8(OPF),
    'OEBPS/nav.xhtml': strToU8(NAV),
    'OEBPS/one.xhtml': strToU8(DOC1),
    'OEBPS/two.xhtml': strToU8(DOC2),
    'OEBPS/css/style.css': strToU8(CSS),
    'OEBPS/images/pic.png': PNG,
  })
}

function roundTrip(
  r: ExtractResult,
  edit?: (name: string, md: string) => string,
): Uint8Array {
  const md = new Map<string, string>()
  for (const f of r.book.files) {
    const text = r.files.get(`src/${f.md}`) as string
    md.set(f.md, edit ? edit(f.md, text) : text)
  }
  const resources = new Map<string, Uint8Array>()
  for (const x of r.book.resources) {
    resources.set(x.local, r.files.get(x.local) as Uint8Array)
  }
  return renderEpub({ book: r.book, lang: 'src', md, resources })
}

const src = buildEpub()

// ---- extract ---------------------------------------------------------------

describe('extract', () => {
  test('block ids and files are stable across runs', () => {
    const a = extractEpub(src)
    const b = extractEpub(src)
    expect([...a.files.keys()]).toEqual([...b.files.keys()])
    for (const [k, v] of a.files) {
      expect(typeof v === 'string' ? v : [...v]).toEqual(
        typeof b.files.get(k) === 'string'
          ? (b.files.get(k) as string)
          : [...(b.files.get(k) as Uint8Array)],
      )
    }
    expect(a.book.slug).toBe('libro-de-prueba')
    expect(a.book.files.map((f) => f.md)).toEqual(['001-uno.md', '002-dos.md'])
  })

  test('block ids are global, sequential and tagged in the Markdown', () => {
    const r = extractEpub(src)
    const ids = [...r.files.entries()]
      .filter(([k]) => k.endsWith('.md'))
      .flatMap(([, v]) => [...(v as string).matchAll(/<!-- b:(\d{4}) -->/g)])
      .map((m) => m[1])
    expect(ids[0]).toBe('0001')
    expect(ids.map(Number)).toEqual(ids.map((_, i) => i + 1))
    expect(r.book.blocks).toBe(ids.length)
  })

  test('inline markup is kept', () => {
    const md = extractEpub(src).files.get('src/001-uno.md') as string
    expect(md).toContain('# Capitulo <span class="sc">uno</span>')
    expect(md).toContain('*mundo*')
    expect(md).toContain('**todos**')
    expect(md).toContain('_itálica_')
    expect(md).toContain('__negrita__')
    expect(md).toContain('`x_y*z`')
    expect(md).toContain('[el segundo](002-dos.md#anchor)')
    expect(md).toContain('[fuera](https://example.com/a_b?x=1&y=2)')
    expect(md).toContain('<sup>1</sup>')
    expect(md).toContain('![Una imagen](assets/images/pic.png)')
    expect(md).toContain('\\*')
    expect(md).toContain('snake\\_case\\_name')
    expect(md).toContain('- Uno')
    expect(md).toContain('  - Uno-a')
    expect(md).toContain('1. Primero')
    expect(md).toContain('> Cita uno')
  })

  test('tables stay as raw HTML blocks with a warning', () => {
    const r = extractEpub(src)
    const md = r.files.get('src/001-uno.md') as string
    expect(md).toContain('<table class="t">')
    expect(r.warnings.some((w) => w.includes('<table>'))).toBe(true)
  })

  test('assets and css are copied byte for byte', () => {
    const r = extractEpub(src)
    expect([...(r.files.get('assets/images/pic.png') as Uint8Array)]).toEqual([
      ...PNG,
    ])
    expect(
      new TextDecoder().decode(r.files.get('css/css/style.css') as Uint8Array),
    ).toBe(CSS)
  })

  test('book.json carries metadata, spine and toc', () => {
    const { book } = extractEpub(src)
    expect(book.title).toBe('Libro de prueba')
    expect(book.author).toBe('Autora Uno')
    expect(book.lang).toBe('es')
    expect(book.files[1]?.linear).toBe(false)
    expect(book.toc[0]?.href).toBe('001-uno.md')
    expect(book.toc[0]?.children?.[0]?.href).toBe('001-uno.md#mark')
    expect(book.toc[1]?.href).toBe('002-dos.md#anchor')
  })

  test('rejects DRM-protected and non-zip input', () => {
    expect(() => extractEpub(strToU8('nope'))).toThrow()
    const drm = zipSync({
      mimetype: strToU8('application/epub+zip'),
      'META-INF/encryption.xml': strToU8('<encryption/>'),
    })
    expect(() => extractEpub(drm)).toThrow(/DRM/)
  })
})

// ---- render / round trip -----------------------------------------------------

describe('round trip', () => {
  const r = extractEpub(src)
  const out = roundTrip(r)

  test('text, structure, ids, links, toc and assets match the source', () => {
    const c = compareEpubs(src, out)
    expect(c.docDiffs.filter((d) => !d.textEqual)).toEqual([])
    expect(c).toMatchObject({ ok: true, docs: 2 })
    expect(c.resources).toMatchObject({ total: 2, identical: 2 })
  })

  test('assets in the rendered EPUB are byte-identical', () => {
    const files = unzipSync(out)
    expect([...(files['OEBPS/assets/images/pic.png'] as Uint8Array)]).toEqual([
      ...PNG,
    ])
    expect(new TextDecoder().decode(files['OEBPS/css/css/style.css'])).toBe(CSS)
  })

  test('mimetype is first and stored, OPF and nav are EPUB 3', () => {
    expect(new TextDecoder().decode(out.slice(30, 30 + 8))).toBe('mimetype')
    // local header: method at offset 8 is 0 (stored)
    expect(out[8]).toBe(0)
    expect(out[9]).toBe(0)
    const files = unzipSync(out)
    expect(Object.keys(files)[0]).toBe('mimetype')
    const opf = new TextDecoder().decode(files['OEBPS/content.opf'])
    expect(opf).toContain('version="3.0"')
    expect(opf).toContain('<dc:language>es</dc:language>')
    expect(opf).toContain('properties="nav"')
    expect(opf).toContain('<itemref idref="c2" linear="no"/>')
    expect(opf).toContain('2020-01-02T03:04:05Z')
    const nav = new TextDecoder().decode(files['OEBPS/nav.xhtml'])
    expect(nav).toContain('epub:type="toc"')
    expect(nav).toContain('001-uno.xhtml#mark')
  })

  test('render is reproducible', () => {
    expect([...roundTrip(extractEpub(src))]).toEqual([...out])
  })

  test('a translated block is rendered, the rest is untouched', () => {
    const edited = roundTrip(r, (name, md) =>
      name === '002-dos.md' ? md.replace('Capítulo dos', 'Chapter two') : md,
    )
    const html = new TextDecoder().decode(
      unzipSync(edited)['OEBPS/002-dos.xhtml'],
    )
    expect(html).toContain('<h2 id="anchor">Chapter two</h2>')
    expect(html).toContain('<a href="001-uno.xhtml#top">uno</a>')
  })

  test('the target language replaces dc:language and lang', () => {
    const md = new Map(
      r.book.files.map((f) => [f.md, r.files.get(`src/${f.md}`) as string]),
    )
    const res = new Map(
      r.book.resources.map((x) => [
        x.local,
        r.files.get(x.local) as Uint8Array,
      ]),
    )
    const files = unzipSync(
      renderEpub({ book: r.book, lang: 'en', md, resources: res }),
    )
    expect(new TextDecoder().decode(files['OEBPS/content.opf'])).toContain(
      '<dc:language>en</dc:language>',
    )
    expect(new TextDecoder().decode(files['OEBPS/001-uno.xhtml'])).toContain(
      'lang="en"',
    )
  })

  test('a missing block fails loudly', () => {
    expect(() =>
      roundTrip(r, (name, md) =>
        name === '001-uno.md' ? md.replace('<!-- b:0001 -->', '') : md,
      ),
    ).toThrow(MdError)
  })

  test('rendered XHTML is well-formed', () => {
    const files = unzipSync(out)
    for (const name of [
      'OEBPS/001-uno.xhtml',
      'OEBPS/002-dos.xhtml',
      'OEBPS/nav.xhtml',
    ]) {
      const root = parseXml(new TextDecoder().decode(files[name])).find(
        (n): n is XEl => typeof n !== 'string',
      )
      expect(root?.tag).toBe('html')
    }
  })
})

// ---- Markdown edge cases -------------------------------------------------------

describe('markdown', () => {
  const ctx = { rewrite: (v: string) => v, warn: () => {} }
  const rt = (xhtml: string) => {
    const nodes = parseXml(`<p>${xhtml}</p>`)
    const p = nodes[0] as XEl
    const md = inlineToMd(p.children, ctx)
    return { md, back: mdToXhtml(md, (v) => v) }
  }

  test.each([
    ['adjacent emphasis', '<i>a</i><i>b</i>'],
    ['literal stars and underscores', 'a * b _ c *d* _e_'],
    ['emphasis inside strong', '<strong>a <em>b</em> c</strong>'],
    ['nested raw span', '<span class="x">a <em>b</em></span>'],
    ['line break', 'a<br/>b'],
    ['entities', 'a &lt; b &amp; c &gt; d'],
    ['backslash and brackets', 'a \\ b [c] (d) ![e]'],
    ['leading list-like text', '1. no es lista'],
    ['leading hash', '# no es titulo'],
  ])('%s survives the round trip', (_n, xhtml) => {
    const { back } = rt(xhtml)
    const again = parseXml(`<p>${back}</p>`)
    const orig = parseXml(`<p>${xhtml}</p>`)
    const flat = (n: unknown): string => JSON.stringify(n)
    // same tags and text once emphasis spelling is normalized
    const norm = (s: string) =>
      s
        .replace(/<\/?(i|em)\b[^>]*>/g, '<em>')
        .replace(/<\/?(b|strong)\b[^>]*>/g, '<strong>')
    expect(norm(flat(again).replace(/\s+/g, ' '))).toBe(
      norm(flat(orig).replace(/\s+/g, ' ')),
    )
  })

  test('unclosed raw tags are an error', () => {
    expect(() => mdToXhtml('<span class="x">sin cerrar', (v) => v)).toThrow(
      MdError,
    )
  })

  test('internal .md links are rewritten by the callback', () => {
    expect(
      mdToXhtml('[a](001-uno.md#x)', (v) => v.replace('.md', '.xhtml')),
    ).toBe('<a href="001-uno.xhtml#x">a</a>')
  })
})
