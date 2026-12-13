# 0002 — DeepSeek default, no local models in production

Status: accepted (2026-10-26). Supersedes decision 6 ("processing on the PC") and section 4 (VRAM budget) of the plan.

Faku's call: no local models. All stages call the DeepSeek API. The key comes from the Windows environment
(`DEEPSEEK_API_KEY`), is read at runtime and never logged.

| stage      | model                                             | why                                                                                           |
| ---------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 1 discover | `deepseek-flash`, `reasoning_effort: high`, JSON  | proposes candidates; JSON output validated with TypeBox; invalid → retry split by scenes      |
| 2 resolve  | `deepseek-flash`, `reasoning_effort: low`, temp 0 | needs option probabilities for the margin rules; `logprobs` availability to be verified in F2 |
| 3 compress | `deepseek-flash`, `reasoning_effort: low`         | summaries                                                                                     |

Amendment (2026-11-14): the live model list (`GET /models`) now returns only `deepseek-flash` and `deepseek-v4-pro`;
`deepseek-reasoner` and `deepseek-chat` are gone. `deepseek-v4-pro` is not used: the house rule is `deepseek-flash`
until it is updated. The reasoner/chat split becomes a `reasoning_effort` split (`low` / `high` / `max`) on one model.
Plan decision 3 (stage 2 uses a different model than stage 1) is not met by model id any more; it is kept as
different effort and prompt, and F2 must show it holds in the metrics. Profiles live in `server/llm/profiles.ts`.

Consequences: no grammar-constrained decoding (GBNF), so the contract is enforced by validation + retry. No
determinism guarantee, so the stability metric keeps the plan's ±1 mention tolerance. The 6000-token context budget
is estimated locally and checked against `usage.prompt_tokens`.

Amendment (2026-11-15): stage 1 accepts any OpenAI-compatible endpoint (`POST {base}/chat/completions`), so F1 can be
exercised on a free model while DeepSeek has no balance. DeepSeek stays the production default. Selection is by env:
`MYBOOKS_LLM_PROVIDER` = `deepseek` (default) | `ollama-cloud` (`https://ollama.com/v1`, key in `OLLAMA_API_KEY`,
default model `deepseek-v4.1-flash`, picked from `GET /v1/models`; it is the same DeepSeek-V4.1-Flash that
production's `deepseek-flash` serves, so metrics are comparable; `gpt-oss:120b` etc. via `MYBOOKS_LLM_MODEL`) | `local` (llama-server at `http://127.0.0.1:8080/v1`,
no key). `MYBOOKS_LLM_BASE_URL`, `MYBOOKS_LLM_MODEL`, `MYBOOKS_LLM_KEY_ENV` (the **name** of the variable holding the
key, never its value), `MYBOOKS_LLM_EFFORT`, `MYBOOKS_LLM_JSON` and `MYBOOKS_LLM_MAX_TOKENS` override the preset.
`reasoning_effort` is sent only to providers flagged as supporting it (DeepSeek); `response_format: json_object` is
optional per provider. Fixtures record `provider` and `model` next to each response; replay never touches the network.
Fixtures from different providers are not comparable: the F1 metrics in `docs/eval/f1.md` name the provider and model
that produced them. The "local models" ban above stands for production; `local` exists for experiments.
