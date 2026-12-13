// The seam between pipeline stages and the model provider. Stages depend on
// `LlmClient`; tests and eval swap in a replay client (invariant 5).

import type { TaskName } from './profiles'

export interface LlmRequest {
  task: TaskName
  system: string
  user: string
  /** stable fixture label, e.g. "marianela/ch2/whole" */
  key: string
  /** hash of what the model sees minus volatile ids; stale fixtures fail replay */
  inputHash: string
}

export interface LlmUsage {
  promptTokens: number
  completionTokens: number
  reasoningTokens: number
  cacheHitTokens: number
}

export interface LlmResponse {
  content: string
  /** preset name: deepseek, ollama-cloud, local */
  provider: string
  model: string
  usage: LlmUsage
}

export interface LlmClient {
  complete(req: LlmRequest): Promise<LlmResponse>
}

export class LlmError extends Error {
  readonly status: number | null
  constructor(message: string, status: number | null = null) {
    super(message)
    this.status = status
  }
}
