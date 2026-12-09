// LLM client: one OpenAI-compatible transport for every stage (ADR 0005).
// No DeepSeek: the default endpoint is a local llama.cpp server. Tests inject
// a fake transport (fixtures), they never call the network.

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LlmUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface LlmRequest {
  messages: ChatMessage[]
  temperature?: number
  /** ask the server for a JSON object response when supported */
  json?: boolean
}

export interface ChatResult {
  content: string
  usage?: LlmUsage
}

export type LlmTransport = (req: LlmRequest) => Promise<ChatResult>

export interface LlmConfig {
  baseUrl: string
  model: string
  apiKey?: string
}

export class LlmError extends Error {}

const DEFAULT_BASE_URL = 'http://127.0.0.1:8080/v1'

/** Env config. Deliberately ignores DEEPSEEK_API_KEY (ADR 0005). */
export function llmConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): LlmConfig {
  const baseUrl = (env.MYBOOKS_LLM_BASE_URL ?? DEFAULT_BASE_URL).replace(
    /\/+$/,
    '',
  )
  const apiKey = env.MYBOOKS_LLM_API_KEY
  return {
    baseUrl,
    model: env.MYBOOKS_LLM_MODEL ?? 'local',
    ...(apiKey ? { apiKey } : {}),
  }
}

/** Rough local token estimate for context budgets (chars / 4). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s
}

type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{
  ok: boolean
  status: number
  text(): Promise<string>
}>

/** POST {baseUrl}/chat/completions, OpenAI-compatible (llama.cpp server). */
export function httpTransport(
  cfg: LlmConfig,
  fetchImpl: FetchLike = fetch as FetchLike,
): LlmTransport {
  return async (req) => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`
    const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: cfg.model,
        messages: req.messages,
        temperature: req.temperature ?? 0,
        stream: false,
        ...(req.json ? { response_format: { type: 'json_object' } } : {}),
      }),
    })
    const raw = await res.text()
    if (!res.ok) {
      throw new LlmError(
        `LLM HTTP ${res.status} from ${cfg.baseUrl}: ${truncate(raw, 300)}`,
      )
    }
    let data: {
      choices?: {
        message?: { content?: string | { type: string; text?: string }[] }
      }[]
      usage?: {
        prompt_tokens?: number
        completion_tokens?: number
        total_tokens?: number
      }
    }
    try {
      data = JSON.parse(raw) as typeof data
    } catch {
      throw new LlmError(`LLM returned non-JSON: ${truncate(raw, 300)}`)
    }
    const content = data.choices?.[0]?.message?.content
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((p) => p.text ?? '').join('')
          : ''
    if (!text) throw new LlmError('LLM returned empty content')
    const u = data.usage
    return {
      content: text,
      ...(u
        ? {
            usage: {
              promptTokens: u.prompt_tokens ?? 0,
              completionTokens: u.completion_tokens ?? 0,
              totalTokens:
                u.total_tokens ??
                (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
            },
          }
        : {}),
    }
  }
}

export async function chat(t: LlmTransport, req: LlmRequest): Promise<string> {
  return (await t(req)).content
}

/** Chat and parse a JSON object/array out of the reply (fences tolerated). */
export async function chatJson<T>(
  t: LlmTransport,
  req: LlmRequest,
): Promise<T> {
  const content = await chat(t, { ...req, json: true })
  const stripped = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  try {
    return JSON.parse(stripped) as T
  } catch {
    throw new LlmError(
      `model did not return valid JSON: ${truncate(content, 300)}`,
    )
  }
}

export interface RecordingTransport {
  transport: LlmTransport
  calls: LlmRequest[]
}

/** Test double: records requests, answers from a fixture handler. */
export function recordingTransport(
  handler: (
    req: LlmRequest,
  ) => string | ChatResult | Promise<string | ChatResult>,
): RecordingTransport {
  const calls: LlmRequest[] = []
  const transport: LlmTransport = async (req) => {
    calls.push(req)
    const out = await handler(req)
    return typeof out === 'string' ? { content: out } : out
  }
  return { transport, calls }
}
