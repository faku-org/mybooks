// Record / replay for LLM responses. Tests and eval replay; only
// scripts/record-fixtures.ts records (invariant 5: tests never call out).

import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import {
  LlmError,
  type LlmClient,
  type LlmRequest,
  type LlmResponse,
} from './types'

export const FIXTURE_DIR = 'fixtures/llm'

const Fixture = Type.Object({
  key: Type.String(),
  task: Type.String(),
  inputHash: Type.String(),
  recordedAt: Type.String(),
  response: Type.Object({
    content: Type.String(),
    provider: Type.String(),
    model: Type.String(),
    usage: Type.Object({
      promptTokens: Type.Number(),
      completionTokens: Type.Number(),
      reasoningTokens: Type.Number(),
      cacheHitTokens: Type.Number(),
    }),
  }),
})
export type Fixture = Static<typeof Fixture>

const fixturePath = (dir: string, key: string) => join(dir, `${key}.json`)

export async function sha256(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export class ReplayClient implements LlmClient {
  private readonly dir: string
  constructor(dir: string = FIXTURE_DIR) {
    this.dir = dir
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const file = Bun.file(fixturePath(this.dir, req.key))
    if (!(await file.exists())) {
      throw new LlmError(`no fixture for "${req.key}" (run record-fixtures)`)
    }
    const raw: unknown = await file.json()
    if (!Value.Check(Fixture, raw)) {
      throw new LlmError(`fixture "${req.key}" is malformed`)
    }
    if (raw.inputHash !== req.inputHash) {
      throw new LlmError(
        `fixture "${req.key}" is stale: prompt or chapter text changed`,
      )
    }
    return raw.response
  }
}

export class RecordingClient implements LlmClient {
  private readonly inner: LlmClient
  private readonly dir: string
  constructor(inner: LlmClient, dir: string = FIXTURE_DIR) {
    this.inner = inner
    this.dir = dir
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const response = await this.inner.complete(req)
    const fixture: Fixture = {
      key: req.key,
      task: req.task,
      inputHash: req.inputHash,
      recordedAt: new Date().toISOString(),
      response,
    }
    const path = fixturePath(this.dir, req.key)
    await mkdir(join(path, '..'), { recursive: true })
    await Bun.write(path, `${JSON.stringify(fixture, null, 2)}\n`)
    return response
  }
}
