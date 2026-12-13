# 0005 — No DeepSeek: local OpenAI-compatible endpoint

Status: accepted (2026-12-09, Faku). Supersedes [0002](0002-deepseek-only.md).

All stages call one OpenAI-compatible endpoint configured by
`MYBOOKS_LLM_BASE_URL` (default `http://127.0.0.1:8080/v1`, a local
llama.cpp server), `MYBOOKS_LLM_MODEL` and optional `MYBOOKS_LLM_API_KEY`.
`DEEPSEEK_API_KEY` is never read and no DeepSeek endpoint is ever called.

Consequences:

- Stage 2 scores come from the model's JSON contract (per-option scores),
  not from API `logprobs`; the margin / no-merge rules still run in code on
  those scores.
- No GBNF grammar unless the local server offers constrained decoding;
  contracts are enforced by validation + the span verifier, invalid output
  is retried and then dropped, never written unverified.
- Tests never call the network: transports are injected and answers come
  from fixtures (`server/llm/client.ts`, `recordingTransport`).
