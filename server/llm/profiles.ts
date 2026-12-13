// Two layers (ADR 0002):
//  - provider: where requests go (any OpenAI-compatible endpoint), picked by
//    MYBOOKS_LLM_PROVIDER; DeepSeek is the production default.
//  - task profile: what each pipeline stage asks for (effort, budget, JSON).
//
// Env overrides, applied on top of the preset:
//   MYBOOKS_LLM_PROVIDER      deepseek | ollama-cloud | local   (default deepseek)
//   MYBOOKS_LLM_BASE_URL      e.g. https://api.deepseek.com
//   MYBOOKS_LLM_MODEL         model id as the endpoint lists it (GET {base}/models)
//   MYBOOKS_LLM_KEY_ENV       NAME of the variable that holds the key ("" = no key)
//   MYBOOKS_LLM_EFFORT        1/0: send `reasoning_effort`
//   MYBOOKS_LLM_JSON          1/0: send `response_format: json_object`
//   MYBOOKS_LLM_MAX_TOKENS    completion cap (small local contexts need less)

export interface TaskProfile {
  /** `reasoning_effort`, sent only when the provider supports it */
  effort: 'low' | 'high' | 'max'
  maxTokens: number
  /** ask for `response_format: json_object`, only when the provider supports it */
  json: boolean
}

export const PROFILES = {
  /** stage 1: proposes candidates and facts, reasoning on */
  discover: { effort: 'high', maxTokens: 32_000, json: true },
} as const satisfies Record<string, TaskProfile>

export type TaskName = keyof typeof PROFILES

export interface Provider {
  name: string
  /** without a trailing slash; requests go to `${baseUrl}/chat/completions` */
  baseUrl: string
  model: string
  /** name of the env var holding the key; null = the endpoint needs none */
  keyEnv: string | null
  supportsEffort: boolean
  supportsJson: boolean
  maxTokens: number | null
}

// Model ids checked against each endpoint's GET /models on 2026-11-14/15.
export const PRESETS = {
  deepseek: {
    name: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    keyEnv: 'DEEPSEEK_API_KEY',
    supportsEffort: true,
    supportsJson: true,
    maxTokens: null,
  },
  'ollama-cloud': {
    name: 'ollama-cloud',
    baseUrl: 'https://ollama.com/v1',
    // DeepSeek-V4.1-Flash, same model as production's deepseek-flash
    model: 'deepseek-v4.1-flash',
    keyEnv: 'OLLAMA_API_KEY',
    supportsEffort: false,
    supportsJson: true,
    maxTokens: 16_000,
  },
  // llama-server (llama.cpp); the model id is whatever the server loaded
  local: {
    name: 'local',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'local',
    keyEnv: null,
    supportsEffort: false,
    supportsJson: true,
    maxTokens: 8_000,
  },
} as const satisfies Record<string, Provider>

type Env = Record<string, string | undefined>

const flag = (v: string | undefined): boolean | undefined =>
  v === undefined || v === '' ? undefined : v === '1' || v === 'true'

export function resolveProvider(env: Env = Bun.env): Provider {
  const id = env.MYBOOKS_LLM_PROVIDER || 'deepseek'
  const preset = (PRESETS as Record<string, Provider>)[id]
  if (!preset) {
    throw new Error(
      `unknown MYBOOKS_LLM_PROVIDER "${id}" (${Object.keys(PRESETS).join(', ')})`,
    )
  }
  const keyEnv =
    env.MYBOOKS_LLM_KEY_ENV === undefined
      ? preset.keyEnv
      : env.MYBOOKS_LLM_KEY_ENV || null
  const maxTokens = Number(env.MYBOOKS_LLM_MAX_TOKENS)
  return {
    name: preset.name,
    baseUrl: (env.MYBOOKS_LLM_BASE_URL || preset.baseUrl).replace(/\/+$/, ''),
    model: env.MYBOOKS_LLM_MODEL || preset.model,
    keyEnv,
    supportsEffort: flag(env.MYBOOKS_LLM_EFFORT) ?? preset.supportsEffort,
    supportsJson: flag(env.MYBOOKS_LLM_JSON) ?? preset.supportsJson,
    maxTokens: maxTokens > 0 ? maxTokens : preset.maxTokens,
  }
}
