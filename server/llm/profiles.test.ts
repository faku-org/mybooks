import { expect, test } from 'bun:test'
import { buildBody } from './openai-compat'
import { resolveProvider } from './profiles'
import type { LlmRequest } from './types'

const req: LlmRequest = {
  task: 'discover',
  system: 's',
  user: 'u',
  key: 'k',
  inputHash: 'h',
}
const body = (env: Record<string, string>) =>
  JSON.parse(buildBody(resolveProvider(env), req)) as Record<string, unknown>

test('default is DeepSeek with effort and JSON mode', () => {
  const p = resolveProvider({})
  expect(p).toMatchObject({
    name: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    keyEnv: 'DEEPSEEK_API_KEY',
  })
  expect(body({})).toMatchObject({
    reasoning_effort: 'high',
    response_format: { type: 'json_object' },
    max_tokens: 32_000,
  })
})

test('ollama-cloud and local do not get reasoning_effort', () => {
  expect(body({ MYBOOKS_LLM_PROVIDER: 'ollama-cloud' })).not.toHaveProperty(
    'reasoning_effort',
  )
  const local = resolveProvider({ MYBOOKS_LLM_PROVIDER: 'local' })
  expect(local.keyEnv).toBeNull()
  expect(local.baseUrl).toBe('http://127.0.0.1:8080/v1')
  expect(body({ MYBOOKS_LLM_PROVIDER: 'local' }).max_tokens).toBe(8_000)
})

test('env overrides layer on the preset; the key variable is named, not held', () => {
  const p = resolveProvider({
    MYBOOKS_LLM_PROVIDER: 'ollama-cloud',
    MYBOOKS_LLM_BASE_URL: 'http://host:1/v1/',
    MYBOOKS_LLM_MODEL: 'm1',
    MYBOOKS_LLM_KEY_ENV: 'MY_KEY',
    MYBOOKS_LLM_EFFORT: '1',
    MYBOOKS_LLM_JSON: '0',
    MYBOOKS_LLM_MAX_TOKENS: '1000',
  })
  expect(p).toMatchObject({
    baseUrl: 'http://host:1/v1',
    model: 'm1',
    keyEnv: 'MY_KEY',
    supportsEffort: true,
    supportsJson: false,
    maxTokens: 1000,
  })
  const b = JSON.parse(buildBody(p, req)) as Record<string, unknown>
  expect(b).toHaveProperty('reasoning_effort')
  expect(b).not.toHaveProperty('response_format')
  expect(b.max_tokens).toBe(1000)
  // empty MYBOOKS_LLM_KEY_ENV means "no key"
  expect(resolveProvider({ MYBOOKS_LLM_KEY_ENV: '' }).keyEnv).toBeNull()
})

test('unknown provider is an error', () => {
  expect(() => resolveProvider({ MYBOOKS_LLM_PROVIDER: 'nope' })).toThrow(
    'unknown MYBOOKS_LLM_PROVIDER',
  )
})
