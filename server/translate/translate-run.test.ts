import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { type LlmRequest, recordingTransport } from '../llm/client'
import type { BookJson } from './book'
import { parseGlossary, proposeGlossary } from './glossary'
import { parseBlocks, renderDir } from './render'
import { getBlock, openStore, srcHashOf, upsertBlock } from './store'
import { translateBookDir } from './translate'
import { validateBlock, validateChunk } from './validate'

// ---- tiny extracted book -----------------------------------------------------

const SRC_MD = `<!-- b:0001 -->
# Hola mundo

<!-- b:0002 -->
El mundo es **hermoso** y ver [el enlace](001-test.md).

<!-- b:0003 -->
<table><tr><td>tabla uno</td></tr></table>

<!-- b:0004 -->


<!-- b:0005 -->
Manolito vive en Madrid feliz.
`

const DICT: Record<string, string> = {
  Hola: 'Hello',
  mundo: 'world',
  El: 'The',
  es: 'is',
  hermoso: 'beautiful',
  y: 'and',
  ver: 'see',
  el: 'the',
  enlace: 'link',
  tabla: 'table',
  uno: 'one',
  vive: 'lives',
  en: 'in',
  feliz: 'happy',
}

function pseudoTranslate(text: string): string {
  return text.replace(/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+/g, (w) => DICT[w] ?? w)
}

type FakeMode = 'ok' | 'dropOnce' | 'alwaysDrop'

function fakeTransport(mode: FakeMode = 'ok') {
  let dropped = false
  return recordingTransport((req: LlmRequest) => {
    const user = req.messages.find((m) => m.role === 'user')?.content ?? ''
    const marker = 'Blocks to translate (JSON): '
    const at = user.indexOf(marker)
    if (at < 0) throw new Error('prompt has no blocks section')
    const blocks = JSON.parse(user.slice(at + marker.length)) as Record<
      string,
      string
    >
    const out: Record<string, string> = {}
    for (const [id, src] of Object.entries(blocks)) {
      let dst = pseudoTranslate(src)
      if (id === '0002' && mode === 'alwaysDrop') {
        dst = dst.replaceAll('**', '')
      } else if (id === '0002' && mode === 'dropOnce' && !dropped) {
        dropped = true
        dst = dst.replaceAll('**', '')
      }
      out[id] = dst
    }
    return {
      content: JSON.stringify({ blocks: out }),
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    }
  })
}

const dirs: string[] = []

async function makeBook(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'mybooks-translate-'))
  dirs.push(dir)
  const book: BookJson = {
    version: 1,
    slug: 'tiny-book',
    title: 'Tiny Book',
    author: null,
    lang: 'es',
    identifier: 'urn:test:tiny',
    identifierId: 'uid',
    modified: '2020-01-02T03:04:05Z',
    meta: [],
    sha256: '0'.repeat(64),
    files: [
      {
        id: 'c1',
        href: 'one.xhtml',
        md: '001-test.md',
        title: 'Test',
        mediaType: 'application/xhtml+xml',
        linear: true,
        htmlAttrs: {},
        headXml: '<title>Test</title>',
        bodyAttrs: {},
        skeleton: [
          { t: 'leaf', tag: 'h1', b: '0001' },
          { t: 'leaf', tag: 'p', b: '0002' },
          { t: 'raw', b: '0003' },
          { t: 'leaf', tag: 'p', b: '0004' },
          { t: 'leaf', tag: 'p', b: '0005' },
        ],
      },
    ],
    resources: [],
    toc: [{ title: 'Test', href: '001-test.md' }],
    blocks: 5,
  }
  await Bun.write(join(dir, 'book.json'), `${JSON.stringify(book, null, 2)}\n`)
  await Bun.write(join(dir, 'src', '001-test.md'), SRC_MD)
  await Bun.write(
    join(dir, 'glossary.yaml'),
    'Madrid: Madrid City\nManolito:\n# a comment\n',
  )
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- validate ----------------------------------------------------------------

describe('validate', () => {
  test('markup counts, tags and markers', () => {
    expect(validateBlock('**hola** [x](a.md)', '**hello** [y](a.md)')).toEqual(
      [],
    )
    expect(validateBlock('**hola**', 'hello').join(' ')).toContain("'*'")
    expect(validateBlock('hola', '<!-- b:0001 -->hola').join(' ')).toContain(
      'marker',
    )
    expect(
      validateBlock('<span>a</span> <b>b</b>', '<b>b</b> <span>a</span>').join(
        ' ',
      ),
    ).toContain('tags')
    expect(validateBlock('', 'x').join(' ')).toContain('empty src')
    expect(validateBlock('', '')).toEqual([])
  })

  test('length ratio window, skipped for short src', () => {
    const long = 'una frase suficientemente larga para medir'
    expect(validateBlock(long, 'tiny').join(' ')).toContain('length ratio')
    expect(validateBlock('corto', 'x')).toEqual([])
    expect(validateBlock(long, 'tiny', { minRatio: 0.05 })).toEqual([])
  })

  test('chunk reports missing and extra ids', () => {
    const src = new Map([
      ['0001', 'hola'],
      ['0002', 'mundo'],
    ])
    const dst = new Map([
      ['0001', 'hello'],
      ['0003', 'extra'],
    ])
    const errs = validateChunk(src, dst)
    expect(errs.get('0002')?.join(' ')).toContain('missing')
    expect(errs.get('0003')?.join(' ')).toContain('extra')
    expect(errs.has('0001')).toBe(false)
  })
})

// ---- glossary ------------------------------------------------------------------

describe('glossary', () => {
  test('parses entries, do-not-translate names and comments', () => {
    const g = parseGlossary(
      '# hi\nMadrid: Madrid City\nManolito:\nAna: "Ana"\n',
    )
    expect(g.entries.get('Madrid')).toBe('Madrid City')
    expect(g.entries.get('Ana')).toBe('Ana')
    expect(g.doNotTranslate).toEqual(['Manolito'])
  })

  test('proposes frequent proper nouns, not sentence starts', () => {
    const draft = proposeGlossary([
      'Vio a Juan Perez ayer. Vio a Juan Perez hoy. Maria Lopez vino. Con Maria Lopez vino Ana.',
    ])
    expect(draft).toContain('# REVIEW:')
    expect(draft).toContain('Juan Perez:')
    expect(draft).not.toContain('Maria Lopez:')
  })
})

// ---- store ---------------------------------------------------------------------

describe('store', () => {
  test('round trip on a per-book db', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mybooks-store-'))
    dirs.push(dir)
    const store = openStore(dir)
    try {
      const hash = srcHashOf('hola')
      upsertBlock(store, {
        bookId: 'tiny-book',
        lang: 'en',
        blockId: '0001',
        srcHash: hash,
        text: 'hello',
        status: 'auto',
        promptVersion: 't1-v1',
      })
      const row = getBlock(store, 'tiny-book', 'en', '0001')
      expect(row?.text).toBe('hello')
      expect(row?.srcHash).toBe(hash)
      expect(existsSync(join(dir, 'translate.db'))).toBe(true)
    } finally {
      store.close()
    }
  })
})

// ---- translate run ---------------------------------------------------------------

describe('translate run', () => {
  test('happy path translates, keeps markers and markup, sends glossary', async () => {
    const dir = await makeBook()
    const fake = fakeTransport()
    const report = await translateBookDir(dir, 'en', fake.transport)

    expect(report).toMatchObject({
      translated: 4,
      skippedCached: 0,
      manual: 0,
      failed: [],
      calls: 1,
      promptTokens: 10,
      completionTokens: 5,
    })
    const allPrompts = fake.calls
      .map((c) => c.messages.map((m) => m.content).join('\n'))
      .join('\n')
    expect(allPrompts).toContain('[translate-blocks]')
    expect(allPrompts).toContain('Madrid City')
    expect(allPrompts).toContain('Manolito')
    expect(allPrompts).not.toContain('"0004"')

    const out = await Bun.file(join(dir, 'en', '001-test.md')).text()
    for (const marker of ['0001', '0002', '0003', '0004', '0005']) {
      expect(out).toContain(`<!-- b:${marker} -->`)
    }
    expect(out).toContain('# Hello world')
    expect(out).toContain('**beautiful**')
    expect(out).toContain('[the link](001-test.md)')
    expect(out).toContain('<td>table one</td>')
    expect(parseBlocks(out).get('0004')).toBe('')
  })

  test('invalid block is retried once and fixed', async () => {
    const dir = await makeBook()
    const fake = fakeTransport('dropOnce')
    const report = await translateBookDir(dir, 'en', fake.transport)
    expect(report.calls).toBe(2)
    expect(report.failed).toEqual([])
    expect(report.translated).toBe(4)
    const out = await Bun.file(join(dir, 'en', '001-test.md')).text()
    expect(out).toContain('**beautiful**')
  })

  test('persistent failure falls back to src and is recorded failed', async () => {
    const dir = await makeBook()
    const fake = fakeTransport('alwaysDrop')
    const report = await translateBookDir(dir, 'en', fake.transport)
    expect(report.calls).toBe(2)
    expect(report.failed).toHaveLength(1)
    expect(report.failed[0]?.id).toBe('0002')
    expect(report.failed[0]?.error).toContain("'*'")
    const out = await Bun.file(join(dir, 'en', '001-test.md')).text()
    expect(out).toContain('**hermoso**')
    expect(out).toContain('# Hello world')

    const store = openStore(dir)
    try {
      const row = getBlock(store, 'tiny-book', 'en', '0002')
      expect(row?.status).toBe('failed')
      expect(row?.error).toContain("'*'")
    } finally {
      store.close()
    }
  })

  test('hand-edited block is manual: never overwritten, no call for it', async () => {
    const dir = await makeBook()
    await translateBookDir(dir, 'en', fakeTransport().transport)
    const path = join(dir, 'en', '001-test.md')
    const edited = (await Bun.file(path).text()).replace(
      'The world is **beautiful** and see [the link](001-test.md).',
      'Hand edited **world** sentence.',
    )
    await Bun.write(path, edited)

    const fake = fakeTransport()
    const report = await translateBookDir(dir, 'en', fake.transport)
    expect(report.manual).toBeGreaterThanOrEqual(1)
    expect(report.calls).toBe(0)
    expect(report.translated).toBe(0)
    expect(await Bun.file(path).text()).toContain(
      'Hand edited **world** sentence.',
    )
  })

  test('pre-existing lang file with no store row is manual', async () => {
    const dir = await makeBook()
    const manualMd = SRC_MD.replace('# Hola mundo', '# Mi titulo a mano')
    await Bun.write(join(dir, 'en', '001-test.md'), manualMd)
    const fake = fakeTransport()
    const report = await translateBookDir(dir, 'en', fake.transport)
    expect(report.manual).toBeGreaterThanOrEqual(1)
    const out = await Bun.file(join(dir, 'en', '001-test.md')).text()
    expect(out).toContain('# Mi titulo a mano')
    const firstPrompt =
      fake.calls[0]?.messages.map((m) => m.content).join('\n') ?? ''
    const blocksSection = firstPrompt.slice(
      firstPrompt.indexOf('Blocks to translate (JSON): '),
    )
    expect(blocksSection).not.toContain('"0001"')
  })

  test('resume: second run with no changes makes zero calls', async () => {
    const dir = await makeBook()
    await translateBookDir(dir, 'en', fakeTransport().transport)
    const fake = fakeTransport()
    const report = await translateBookDir(dir, 'en', fake.transport)
    expect(report.calls).toBe(0)
    expect(report.translated).toBe(0)
    expect(report.skippedCached).toBe(4)
  })

  test('translated book renders to an EPUB with translated words', async () => {
    const dir = await makeBook()
    await translateBookDir(dir, 'en', fakeTransport().transport)
    const { bytes } = await renderDir(dir, 'en')
    const files = unzipSync(bytes)
    const xhtml = new TextDecoder().decode(files['OEBPS/001-test.xhtml'])
    expect(xhtml).toContain('Hello world')
    expect(xhtml).toContain('beautiful')
    expect(xhtml).not.toContain('hermoso')
  })
})
