// `mybooks translate extract|render` (docs/translation.md). Own arg parsing so
// server/cli.ts only needs one intercept block.
//   translate extract <epub> [--slug s] [--force] [--root dir]
//   translate render <slug> [--lang src] [--root dir]

import { parseArgs } from 'node:util'
import { join } from 'node:path'
import { EpubError } from '../ingest/epub'
import { extractEpub, writeExtract } from './extract'
import { MdError } from './markdown'
import { renderDir } from './render'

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
    fail(
      'usage: translate extract <epub> | translate render <slug> [--lang src]',
    )
  } catch (e) {
    if (e instanceof EpubError || e instanceof MdError) fail(e.message)
    throw e
  }
}
