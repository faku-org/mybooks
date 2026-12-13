// OpenAI-compatible chat completions client (DeepSeek, Ollama Cloud,
// llama-server, ...). The key is read from the env var the provider names, at
// call time, and is never logged or put in an error message.

import { PROFILES, resolveProvider, type Provider } from './profiles'
import {
  LlmError,
  type LlmClient,
  type LlmRequest,
  type LlmResponse,
} from './types'

const RETRYABLE = new Set([429, 500, 502, 503, 504])
const MAX_ATTEMPTS = 4
const TIMEOUT_MS = 10 * 60_000

interface ChatBody {
  model?: string
  choices?: { message?: { content?: string | null } }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_cache_hit_tokens?: number
    completion_tokens_details?: { reasoning_tokens?: number }
  }
  error?: { message?: string } | string
}

const errorDetail = (e: ChatBody['error']): string =>
  (typeof e === 'string' ? e : e?.message) ?? 'no detail'

/** The request body for a task on a provider; effort and JSON only if supported. */
export function buildBody(p: Provider, req: LlmRequest): string {
  const t = PROFILES[req.task]
  return JSON.stringify({
    model: p.model,
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: req.user },
    ],
    max_tokens: Math.min(t.maxTokens, p.maxTokens ?? t.maxTokens),
    ...(p.supportsEffort ? { reasoning_effort: t.effort } : {}),
    ...(p.supportsJson && t.json
      ? { response_format: { type: 'json_object' } }
      : {}),
  })
}

export class OpenAiCompatClient implements LlmClient {
  private readonly provider: Provider
  constructor(provider: Provider = resolveProvider()) {
    this.provider = provider
  }

  get label(): string {
    return `${this.provider.name}/${this.provider.model}`
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const p = this.provider
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (p.keyEnv) {
      const key = Bun.env[p.keyEnv]
      if (!key) throw new LlmError(`${p.keyEnv} is not set`)
      headers.Authorization = `Bearer ${key}`
    }
    const body = buildBody(p, req)

    let lastError: LlmError | null = null
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let res: Response
      try {
        res = await fetch(`${p.baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        })
      } catch (e) {
        lastError = new LlmError(`network: ${(e as Error).name}`)
        await backoff(attempt)
        continue
      }
      const json = (await res.json().catch(() => ({}))) as ChatBody
      if (!res.ok) {
        lastError = new LlmError(
          `${p.name} ${res.status}: ${errorDetail(json.error)}`,
          res.status,
        )
        if (!RETRYABLE.has(res.status)) throw lastError
        await backoff(attempt)
        continue
      }
      const content = json.choices?.[0]?.message?.content
      if (typeof content !== 'string' || content.length === 0) {
        throw new LlmError(`${p.name} returned an empty completion`, res.status)
      }
      const u = json.usage ?? {}
      return {
        content,
        provider: p.name,
        model: json.model ?? p.model,
        usage: {
          promptTokens: u.prompt_tokens ?? 0,
          completionTokens: u.completion_tokens ?? 0,
          reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
          cacheHitTokens: u.prompt_cache_hit_tokens ?? 0,
        },
      }
    }
    throw lastError ?? new LlmError(`${p.name} request failed`)
  }
}

const backoff = (attempt: number) => Bun.sleep(1000 * 2 ** (attempt - 1))
