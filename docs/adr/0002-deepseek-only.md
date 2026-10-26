# 0002 — DeepSeek only, no local models

Status: accepted (2026-10-26). Supersedes decision 6 ("processing on the PC") and section 4 (VRAM budget) of the plan.

Faku's call: no local models. All stages call the DeepSeek API. The key comes from the Windows environment
(`DEEPSEEK_API_KEY`), is read at runtime and never logged.

| stage      | model                               | why                                                                                               |
| ---------- | ----------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1 discover | `deepseek-reasoner`                 | proposes candidates; JSON output validated with TypeBox; invalid → retry split by scenes          |
| 2 resolve  | `deepseek-chat`, temp 0, `logprobs` | needs option probabilities for the margin rules; a different model than stage 1 (plan decision 3) |
| 3 compress | `deepseek-chat`                     | summaries                                                                                         |

Consequences: no grammar-constrained decoding (GBNF), so the contract is enforced by validation + retry. No
determinism guarantee, so the stability metric keeps the plan's ±1 mention tolerance. The 6000-token context budget
is estimated locally and checked against `usage.prompt_tokens`.
