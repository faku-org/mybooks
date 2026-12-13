// Token accounting for recording runs. Prices are USD per million tokens and
// come from the environment, never hardcoded: DeepSeek changes them.
//   DEEPSEEK_PRICE_IN, DEEPSEEK_PRICE_CACHED, DEEPSEEK_PRICE_OUT

import type { LlmUsage } from './types'

export function formatCost(u: LlmUsage): string {
  const base = `tokens: prompt=${u.promptTokens} (cache hit ${u.cacheHitTokens}) completion=${u.completionTokens} (reasoning ${u.reasoningTokens})`
  const pin = Number(Bun.env.DEEPSEEK_PRICE_IN)
  const pout = Number(Bun.env.DEEPSEEK_PRICE_OUT)
  if (!(pin > 0) || !(pout > 0))
    return `${base}; USD n/a (set DEEPSEEK_PRICE_*)`
  const pcached = Number(Bun.env.DEEPSEEK_PRICE_CACHED) || pin
  const usd =
    ((u.promptTokens - u.cacheHitTokens) * pin +
      u.cacheHitTokens * pcached +
      u.completionTokens * pout) /
    1_000_000
  return `${base}; USD ${usd.toFixed(4)}`
}
