// `mybooks translate extract|render|translate|glossary` (docs/translation.md).
// Own arg parsing so server/cli.ts only needs one intercept block.
//   translate extract <epub> [--slug s] [--force] [--root dir]
//   translate render <slug> [--lang src] [--root dir]
//   translate translate <slug|epub> --to <lang> [--chapter N] [--root dir] [--force]
//   translate glossary <slug> [--root dir] [--force]

import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { join } from 'node:path'
import { EpubError } from '../ingest/epub'
import { httpTransport, llmConfigFromEnv } from '../llm/client'
import type { BookJson } from './book'
import { extractEpub, writeExtract } from './extract'
import { proposeGlossary } from './glossary'
import { MdError } from './markdown'
import { renderDir } from './render'
import { translateBookDir } from './translate'

const USAGE =
  'usage: translate extract <epub> | render <slug> [--lang src] | translate <slug|epub> --to <lang> [--chapter N] [--force] | glossary <slug> [--force]'

export const TRANSLATIONS_ROOT = join('data', 'translations')

function fail(msg: string): never {
  console.error(msg)
  process.exit(1)
}

export async function runTranslate(argv: string[]): Promise<void> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      slug: { type: 'string' },
      lang: { type: 'string' },
      root: { type: 'string' },
      force: { type: 'boolean' },
      to: { type: 'string' },
      chapter: { type: 'string' },
    },
  })
  const [sub, arg] = positionals
  const root = values.root ?? TRANSLATIONS_ROOT

  try {
    if (sub === 'extract') {
      if (!arg) fail('usage: translate extract <epub> [--slug s] [--force]')
      const file = Bun.file(arg)
      if (!(await file.exists())) fail(`file not found: ${arg}`)
      const res = extractEpub(new Uint8Array(await file.arrayBuffer()), {
        slug: values.slug,
      })
      const dir = join(root, res.book.slug)
      const prev = Bun.file(join(dir, 'book.json'))
      if (await prev.exists()) {
        const old = (await prev.json()) as { sha256?: string }
        if (old.sha256 !== res.book.sha256 && !values.force) {
          fail(
            `${dir} holds a different book (sha256 differs); use --slug or --force`,
          )
        }
      }
      await writeExtract(dir, res)
      for (const w of res.warnings) console.warn(`warn: ${w}`)
      console.log(
        `${res.book.slug}: ${res.book.files.length} files, ${res.book.blocks} blocks, ${res.book.resources.length} resources -> ${dir}`,
      )
      return
    }
    if (sub === 'render') {
      if (!arg) fail('usage: translate render <slug> [--lang src]')
      const dir = join(root, arg)
      if (!(await Bun.file(join(dir, 'book.json')).exists())) {
        fail(`not extracted: ${dir}/book.json`)
      }
      const { bytes, name } = await renderDir(dir, values.lang ?? 'src')
      const out = join(dir, name)
      await Bun.write(out, bytes)
      console.log(`${out} (${bytes.length} bytes)`)
      return
    }
    if (sub === 'translate') {
      if (!arg)
        fail('usage: translate translate <slug|epub> --to <lang> [--chapter N]')
      const to = values.to
      if (!to)
        fail('usage: translate translate <slug|epub> --to <lang> [--chapter N]')
      let dir: string
      let slug: string
      if (arg.endsWith('.epub') && existsSync(arg)) {
        const res = extractEpub(
          new Uint8Array(await Bun.file(arg).arrayBuffer()),
          { slug: values.slug },
        )
        slug = res.book.slug
        dir = join(root, slug)
        const prev = Bun.file(join(dir, 'book.json'))
        if (await prev.exists()) {
          const old = (await prev.json()) as { sha256?: string }
          if (old.sha256 !== res.book.sha256 && !values.force) {
            fail(
              `${dir} holds a different book (sha256 differs); use --slug or --force`,
            )
          }
        }
        await writeExtract(dir, res)
        for (const w of res.warnings) console.warn(`warn: ${w}`)
      } else {
        slug = arg
        dir = join(root, arg)
        if (!(await Bun.file(join(dir, 'book.json')).exists())) {
          fail(`not extracted: ${dir}/book.json`)
        }
      }
      const book = (await Bun.file(join(dir, 'book.json')).json()) as BookJson
      let onlyFile: string | undefined
      if (values.chapter !== undefined) {
        const chapter = Number.parseInt(values.chapter, 10)
        if (
          !Number.isInteger(chapter) ||
          chapter < 1 ||
          chapter > book.files.length
        ) {
          fail(`--chapter must be between 1 and ${book.files.length}`)
        }
        onlyFile = book.files[chapter - 1]?.md
      }
      const report = await translateBookDir(
        dir,
        to,
        httpTransport(llmConfigFromEnv()),
        { onlyFile, force: values.force ?? false },
      )
      console.log(JSON.stringify(report))
      console.log(
        `translate ${slug} -> ${to}: ${report.translated} translated, ${report.skippedCached} cached, ${report.manual} manual, ${report.failed.length} failed, ${report.calls} calls, ${report.promptTokens + report.completionTokens} tokens`,
      )
      return
    }
    if (sub === 'glossary') {
      if (!arg) fail('usage: translate glossary <slug> [--force]')
      const dir = join(root, arg)
      const bookFile = Bun.file(join(dir, 'book.json'))
      if (!(await bookFile.exists())) fail(`not extracted: ${dir}/book.json`)
      const draft = join(dir, 'glossary.draft.yaml')
      if ((await Bun.file(draft).exists()) && !values.force) {
        fail(`${draft} already exists; use --force to overwrite the draft`)
      }
      const book = (await bookFile.json()) as BookJson
      const texts: string[] = []
      for (const f of book.files) {
        texts.push(await Bun.file(join(dir, 'src', f.md)).text())
      }
      const yaml = proposeGlossary(texts)
      await Bun.write(draft, yaml)
      const count = yaml
        .split('\n')
        .filter((l) => l.trim() !== '' && !l.trim().startsWith('#')).length
      console.log(`glossary ${arg}: ${count} candidates -> ${draft}`)
      return
    }
    fail(USAGE)
  } catch (e) {
    if (e instanceof EpubError || e instanceof MdError) fail(e.message)
    throw e
  }
}
