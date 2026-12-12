import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RecordingClient, ReplayClient } from './fixtures'
import type { LlmClient, LlmRequest } from './types'

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

const req: LlmRequest = {
  task: 'discover',
  system: 's',
  user: 'u',
  key: 'book/ch1/whole',
  inputHash: 'h1',
}
const inner: LlmClient = {
  async complete() {
    return {
      content: '{"candidates":[],"facts":[]}',
      provider: 'p',
      model: 'm',
      usage: {
        promptTokens: 1,
        completionTokens: 2,
        reasoningTokens: 0,
        cacheHitTokens: 0,
      },
    }
  },
}

test('what is recorded is replayed, never re-requested', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mybooks-fx-'))
  dirs.push(dir)
  const rec = await new RecordingClient(inner, dir).complete(req)
  const rep = await new ReplayClient(dir).complete(req)
  expect(rep).toEqual(rec)
})

test('replay fails on a missing or stale fixture', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mybooks-fx-'))
  dirs.push(dir)
  await expect(new ReplayClient(dir).complete(req)).rejects.toThrow(
    'no fixture',
  )
  await new RecordingClient(inner, dir).complete(req)
  await expect(
    new ReplayClient(dir).complete({ ...req, inputHash: 'h2' }),
  ).rejects.toThrow('stale')
})
