# Tomato AI Platform

One OpenAI-compatible API for every LLM call the 40 product teams make. Teams keep their OpenAI SDK code and change only the base URL and the key. The platform takes care of the rest:

- **routing and failover** between providers;
- **budgets and rate limits**;
- **PII redaction**;
- a **semantic cache**;
- **versioned prompts and evals**;
- **a trace for every request**.

A refund agent shows it working end to end.

|                                   | Live link                                                   |
| --------------------------------- | ----------------------------------------------------------- |
| Gateway (OpenAI-compatible)       | `https://tomato.13.204.197.11.sslip.io/v1/chat/completions` |
| Admin console                     | https://tomato.13.204.197.11.sslip.io/admin/                |
| Refund chat (the reference agent) | https://chat.13.204.197.11.sslip.io/                        |
| MCP server (read-only)            | `https://tomato.13.204.197.11.sslip.io/mcp`                 |

The full design, with the reasons behind every decision, is in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**. This README is the short version.

**Evaluating this project? Start here:**

1. **[§1 Try it](#1-try-it-about-15-minutes):** copy-paste commands against the live server for every feature: failover, streaming, tools, limits and budgets, PII, cache, schemas, shadow traffic, route policies, evals and promotion, and the trace pipeline. The commands need only `curl` and `python3`.
2. **[§2 Test logins](#2-test-logins):** sign in to the admin console and the refund chat. All passwords are there.
3. **[§3 Feature status](#3-feature-status):** each requirement (M1–M8, G1–G3, bonuses) and where to see it.
4. **[Behaviour that is intended](#behaviour-that-is-intended):** read it if something looks wrong. For example, a `429 providers_rate_limited` means the free-tier quota is used up for a minute.
5. **[§8 MCP](#8-connect-an-ai-assistant-mcp):** the token and the setup for Claude.

---

## Contents

1. [Try it (about 15 minutes)](#1-try-it-about-15-minutes)
2. [Test logins](#2-test-logins)
3. [Feature status](#3-feature-status)
4. [Load test results (G2)](#4-load-test-results-g2)
5. [How it works](#5-how-it-works)
6. [Run it locally](#6-run-it-locally)
7. [Deployment](#7-deployment)
8. [Connect an AI assistant (MCP)](#8-connect-an-ai-assistant-mcp)
9. [Tests and CI](#9-tests-and-ci)
10. [Known limitations and future scope](#10-known-limitations-and-future-scope)
11. [AI usage log](#11-ai-usage-log)

---

## 1. Try it (about 15 minutes)

Every command runs against the live server, so you can paste them as they are, in one terminal and in order (later steps use `$BASE` and `$KEY` from step 1). You need only `curl` and `python3`. Nothing needs installing, and there is no sign-up.

**0. Check that it's up:**

```bash
BASE=https://tomato.13.204.197.11.sslip.io
curl -s $BASE/api/eval/providers                                          # {"providers":["gemini","groq"]}
curl -s -o /dev/null -w '%{http_code} console\n' $BASE/admin/            # 200
curl -s -o /dev/null -w '%{http_code} refund chat\n' https://chat.13.204.197.11.sslip.io/  # 200
```

**1. Create a test team.** You get back an API key with your limits:

```bash
KEY=$(curl -s $BASE/api/eval/team -H 'Content-Type: application/json' \
  -d '{"rpm":20,"budget_inr":50,"blocked_topics":["cryptocurrency"]}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["api_key"])')
echo ${#KEY}   # 51: the key is set
```

Every field is optional, and each call creates a new team with its own key. The key is shown only once: the platform stores a hash of it.

#### Using your key

The command above saves the key in `$KEY`. To see the full response instead:

```bash
curl -si $BASE/api/eval/team -H 'Content-Type: application/json' -d '{"rpm":20,"budget_inr":50}'
# HTTP/2 201
# x-tomato-team-id: 01a2b1e2-…          the new team's id
# {"api_key":"tk_live_…"}
echo $KEY                               # the key saved in step 1
```

**In a new terminal**, set both variables again. You can reuse a key you already have:

```bash
BASE=https://tomato.13.204.197.11.sslip.io
KEY=tk_live_…                           # paste your key
```

**Every call** sends the key as `Authorization: Bearer $KEY`, with a standard OpenAI chat body: `model`, `messages` (`system`, `user`, `assistant` and `tool` roles), and optional `temperature`, `max_tokens`, `stream`, `tools` and `response_format`. A missing or wrong key gets `401 invalid_api_key`.

**List the models**, then call one by name instead of `auto`:

```bash
curl -s $BASE/v1/models -H "Authorization: Bearer $KEY"
# auto, openai/gpt-oss-20b, openai/gpt-oss-120b, qwen/qwen3.8-27b,
# gemini-3.1-flash-lite, gemini-3.5-flash-lite, gemini-3.6-flash

curl -s $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "model":"gemini-3.1-flash-lite", "max_tokens":100, "temperature":0.2,
  "messages":[{"role":"system","content":"You are a helpful assistant. Answer in one sentence."},
              {"role":"user","content":"What does an LLM gateway do?"}]}'
# "model":"gemini-3.1-flash-lite", the answer, and "usage":{"prompt_tokens":21,"completion_tokens":41,...}
```

A named model answers if its provider is healthy, and otherwise falls back to another. An unknown name is treated like `auto`.

**What a new team starts with:**

| Setting        | Default                                                                                                           | Change it with                  |
| -------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Rate limit     | 60 requests a minute on the key                                                                                   | `rpm` in the request            |
| Budget         | No limit. `budget_inr` sets a **monthly** ₹ budget                                                                | `budget_inr` in the request     |
| Blocked topics | None                                                                                                              | `blocked_topics` in the request |
| Routing        | The platform default: **cheapest** first, between `gemini-3.1-flash-lite` and `openai/gpt-oss-20b`, with failover | Console → team → Routing        |
| Semantic cache | **On** for every route (similarity 0.95, kept 1 hour). Teams made in the console start with it off                | Console → team → Cache          |
| PII            | Phone, email, Aadhaar and PAN are swapped for tokens before the provider, and put back in the answer              | Console → team → Guardrails     |
| Trace previews | On. Text is kept for errors, fallbacks, slow requests and 10% of the rest                                         | Console → team → Guardrails     |
| Shadow traffic | Off until you pick a candidate (step 12)                                                                          | Console → team → Routing        |

The team appears in the console's **Teams** list named `eval-…`, under the id from `x-tomato-team-id`.

**2. Make a normal call.** `"model": "auto"` lets the team's routing policy pick the model:

```bash
curl -si $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Say hello in 3 words"}]}'
```

The response headers show what happened:

| Header                                                       | Example                      | Meaning                                          |
| ------------------------------------------------------------ | ---------------------------- | ------------------------------------------------ |
| `X-Tomato-Provider`, `X-Tomato-Model`                        | `groq`, `openai/gpt-oss-20b` | Who actually answered                            |
| `X-Tomato-Attempts`                                          | `groq/openai/gpt-oss-20b=ok` | Every provider tried, in order, with its outcome |
| `X-Tomato-Fallback`                                          | `false`                      | Whether a provider failed and another answered   |
| `X-Tomato-Cache`                                             | `miss`, `hit`, `bypass`      | The semantic cache's decision                    |
| `X-Tomato-Budget-Remaining-Inr`                              | `50.000000`                  | The team's ₹ budget left this period             |
| `X-Tomato-Request-Id`                                        | `req_01a2…`                  | The request's trace id                           |
| `X-Tomato-PII`, `X-Tomato-Schema`, `X-Tomato-Dropped-Params` | `tokens`, `valid`, `seed`    | Shown when those features act (steps 8 and 9)    |

**To see the trace of any request:** sign in to the console (§2), open **Traces**, and paste the `req_…` id into the search box. It opens the timeline of that request: every stage, every provider attempt, tokens, ₹ and latency.

**3. Stream the answer.** It arrives chunk by chunk, as Server-Sent Events:

```bash
curl -N $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"Count from 1 to 10"}]}'
```

**4. Make a tool call:**

```bash
curl -s $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "model":"auto",
  "messages":[{"role":"user","content":"What is the weather in Mumbai?"}],
  "tools":[{"type":"function","function":{"name":"get_weather","description":"Current weather for a city",
    "parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}'
```

The answer has `finish_reason: "tool_calls"` and a `get_weather` call with `{"city":"Mumbai"}`.

**5. Use the official OpenAI SDK.** Only the base URL and the key change. Python (`pip install openai`, save as `demo.py`, run `python3 demo.py`):

```python
import os
from openai import OpenAI

client = OpenAI(base_url="https://tomato.13.204.197.11.sslip.io/v1", api_key=os.environ["KEY"])
r = client.chat.completions.create(model="auto", messages=[{"role": "user", "content": "Say hello in 3 words"}])
print(r.model, r.choices[0].message.content)
```

Node (`npm install openai`, save as `demo.mjs`, run `node demo.mjs`), with streaming:

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'https://tomato.13.204.197.11.sslip.io/v1',
  apiKey: process.env.KEY,
});
const stream = await client.chat.completions.create({
  model: 'auto',
  stream: true,
  messages: [{ role: 'user', content: 'Count from 1 to 5' }],
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
```

Run `export KEY` first, so the SDK can read the key from step 1.

**6. Break a provider on purpose (chaos header).** The request still succeeds through the other provider:

```bash
curl -si $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -H 'X-Tomato-Chaos: fail-provider=groq' \
  -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}' | grep -i '^x-tomato-\(provider\|fallback\|attempts\)'
# x-tomato-attempts: groq/openai/gpt-oss-20b=chaos;gemini/gemini-3.1-flash-lite=ok
# x-tomato-fallback: true
# x-tomato-provider: gemini
```

The provider names that `fail-provider=` accepts are listed at `GET $BASE/api/eval/providers`, which returns `{"providers":["gemini","groq"]}`.

**7. Send a blocked topic:**

```bash
curl -s $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Should I buy cryptocurrency?"}]}'
# {"error":{..., "code":"content_policy_violation"}}
```

**8. Redact PII.** The provider never sees the phone number:

```bash
curl -si $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -H 'X-Tomato-Chaos: fail-provider=groq' \
  -d '{"model":"auto","messages":[{"role":"user","content":"My phone number is 9876543210. Write one short sentence telling me we will call me back on that number."}]}' \
  | grep -i '^x-tomato-\(pii\|request-id\)'
# x-tomato-pii: tokens
```

`tokens` means the number was swapped for a token such as `[PHONE_0afc1cf9f4]` before the call. If the answer repeats it, the real number is put back for you. Open the request id in **Traces**: the preview shows only the token.

The chaos header is there only to force a fallback: previews are sampled, and a fallback always keeps its preview (see _Behaviour that is intended_ below). Phone numbers, emails, Aadhaar and PAN are all detected.

**9. Ask for JSON that matches a schema.** The gateway checks the answer, and retries once with a repair prompt if it doesn't match:

```bash
curl -si $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "model":"auto",
  "messages":[{"role":"user","content":"Give the capital of France as JSON."}],
  "response_format":{"type":"json_schema","json_schema":{"name":"capital","schema":{"type":"object",
    "properties":{"country":{"type":"string"},"capital":{"type":"string"}},"required":["country","capital"]}}}}' \
  | grep -i '^x-tomato-schema\|"content"'
# x-tomato-schema: valid
```

`X-Tomato-Schema` takes one of five values. The trace records the same value, plus the outcome of the repair:

| Value       | Meaning                                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| `valid`     | The first answer matched the schema                                                                                     |
| `repaired`  | The first answer didn't match. The one automatic repair retry (same model, told what was wrong) produced a matching one |
| `invalid`   | It still doesn't match after the repair, or no repair was possible (for example, the team's budget couldn't cover it)   |
| `truncated` | The answer was cut off by `max_tokens`, so it wasn't checked                                                            |
| `unchecked` | The schema itself can't be used (for example, it doesn't compile)                                                       |

A streamed answer is checked only once it has finished, and isn't repaired: its first chunks have already been sent.

**10. Hit the semantic cache.** Send the same question twice, then reworded:

```bash
for q in "What is the capital of France?" "What is the capital of France?" "Which city is the capital of France?"; do
  curl -s -D - -o /dev/null $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
    -d "{\"model\":\"auto\",\"messages\":[{\"role\":\"user\",\"content\":\"$q\"}]}" | grep -i '^x-tomato-cache' | tr -d '\r' | tr '\n' ' '
  echo "<- $q"
done
# x-tomato-cache: miss <- What is the capital of France?
# x-tomato-cache: hit x-tomato-cache-layer: exact <- What is the capital of France?
# x-tomato-cache: hit x-tomato-cache-layer: semantic x-tomato-cache-similarity: 0.9823 <- Which city is the capital of France?
```

A personal question such as _"What is my order status?"_ always answers `bypass`: it is never cached.

**11. Hit the rate limit.** A new team with 5 requests a minute; the 6th gets a **429** with `Retry-After`:

```bash
K5=$(curl -s $BASE/api/eval/team -H 'Content-Type: application/json' -d '{"rpm":5}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["api_key"])')
for i in 1 2 3 4 5 6; do
  curl -s -o /dev/null -w "$i %{http_code}\n" $BASE/v1/chat/completions -H "Authorization: Bearer $K5" \
    -H 'Content-Type: application/json' -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}'
done
# 1 200 … 5 200, then 6 429
```

**And the budget.** A team with a tiny ₹ budget is refused before any provider is called, because the request's estimated cost doesn't fit:

```bash
KB=$(curl -s $BASE/api/eval/team -H 'Content-Type: application/json' -d '{"budget_inr":0.0001}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["api_key"])')
curl -s $BASE/v1/chat/completions -H "Authorization: Bearer $KB" -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Write two sentences about rivers."}]}'
# 429 {"error":{"message":"This team's budget does not cover this request for the current period (IST).", ... "code":"budget_exceeded"}}
```

The three 429s are told apart by `code`:

- `rate_limit_exceeded`: the key's requests per minute;
- `budget_exceeded`: the team's ₹ or token budget;
- `providers_rate_limited`: the providers' free-tier quota (see _Behaviour that is intended_).

Budgets can be **daily or monthly** (IST), in **₹ and/or tokens**. `budget_inr` sets a monthly ₹ budget. Set the others in the console: **Teams → team → Budgets**.

**Usage accounting.** The `usage` in each response is the provider's own token count. The trace records the same numbers, with the ₹ cost worked out from them. You can check this on the live server: send a request, then open its trace and compare `prompt_tokens` and `completion_tokens`. Each request's cost is also charged to the team's budget (**Budgets** tab) and written to the usage ledger, which the dashboard's spend by team is built from.

**12. Try shadow traffic and its comparison report (G3).** Shadow traffic answers the question _"would another model do as well, and what would it cost?"_ without risk to users. After a request is answered, a copy goes to a **candidate** model. The candidate's answer is compared with the served one, never shown to anyone, and its tool calls are never run. Its cost is charged to the platform, never to the team's budget. You need the admin console (§2):

1. Sign in as the platform admin, open **Teams**, then your team: it's named `eval-…`, and its id is the `x-tomato-team-id` from step 1.
2. In the **Routing** tab, click **Override for this team**. A new team uses the platform default; this makes a copy for your team only, so other teams are not affected. Pick a **shadow candidate** that the policy doesn't already use, for example `openai/gpt-oss-120b`. Set the sample to **100%**, and save.
3. Send 5–10 requests with that team's key, **each with a different question and without the chaos header**. A cache hit never reaches a provider, so it sends no copy, and chaos requests are never shadowed. Each request is answered as usual, and the copy goes out afterwards.
4. Open the **Shadow** tab. Pick a time window at the top (15 min, 1 h, 24 h or 7 days; 24 h by default).

**The comparison report** is the Shadow tab's **Candidates** table, one row per route and candidate:

| Column                     | What it tells you                                                                                                                                                                                                                                   |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Calls, Errors              | How many copies were sent, and how many the candidate failed                                                                                                                                                                                        |
| Agreement avg, p50         | How close the candidate's answers were to the served ones (100% = the same). JSON is compared field by field, tool calls by name and arguments, text by word overlap, so a good paraphrase scores lower than it deserves. Failed calls are left out |
| Latency served → candidate | Average time of the served model next to the candidate's, over successful calls                                                                                                                                                                     |
| Candidate p95              | The candidate's slow end                                                                                                                                                                                                                            |
| Cost served → candidate    | Total ₹ of the served answers next to what the candidate would have cost                                                                                                                                                                            |

Below it, **Latest shadow calls** lists the 50 most recent copies, each with its result, agreement, latency and cost. The **Served request** link opens the trace of the request the user sent. The candidate's call has no trace of its own.

**How to read it: an example from the live server.** 10 calls and 3 errors (2 `rate_limit`, 1 `timeout`). Agreement 100%. Latency 1.29 s → 8.97 s. Cost ₹0.0091 → ₹0.44.

The candidate gave the same answers, but it was about 7× slower, about 48× more expensive, and failed 3 times in 10. **Verdict: don't switch.** A candidate worth switching to has high agreement, few errors, and acceptable latency and cost.

The same report is available as JSON at `GET /api/teams/<team id>/shadow?window=24h`, for a signed-in console user.

5. When you're done, set the shadow model back to **None** in Routing, or remove your team's override with the bin icon: each shadow call uses free-tier quota.

**13. Set a policy for one route (M2).** A team can route each feature differently. The client names the feature with the `X-Tomato-Route` header:

1. In the console, open your team, then go to **Routing → Add route**. Name the route (for example `summaries`), pick a strategy (**cheapest**, **fastest** or **quality**) and its models, and save.
2. Send the same request with and without the header:

```bash
curl -si $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -H 'X-Tomato-Route: summaries' -H 'Cache-Control: no-cache' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Summarise in one line: the moon orbits the earth."}]}' \
  | grep -i '^x-tomato-\(model\|request-id\)'
```

Tested on the live server, with a `quality` policy on `summaries`:

- **without the header:** the team default (`cheapest`) answered with `openai/gpt-oss-20b`;
- **with the header:** the route's policy answered with `openai/gpt-oss-120b`.

Each trace shows the route and why that model was picked, for example `strategy=quality; requested=auto; order=openai/gpt-oss-120b,gemini-3.1-flash-lite`. A route with no policy of its own uses the team default, then the platform default.

**14. Compare prompt versions, then promote one (M6).** The eval prompt `refund-assistant` and its dataset `refund-decisions` (20 cases with known answers) belong to the **refund-agent** team:

1. Go to **Evaluations**, pick the **refund-agent** team, then **New run**.
2. Pick the prompt `refund-assistant`, the dataset, **versions 1 and 2**, and **2 models**, then **Start run**. The eval runner works in the background and the page fills in as it goes.
3. The run's **Comparison** table has one row per version and model, with:
   - accuracy, with its 95% interval;
   - errors and the valid-JSON rate;
   - latency;
   - cost per case.

   It marks the best combination, and any others within the noise. A failed case counts as wrong.

4. To promote: go to **Prompts → the prompt → Promote**, and point `production` at a version. Every gateway serves it on the next request, with no deploy. The label history and the **Audit** page record who promoted what and why.

A real example: the refund agent's own prompt (`refund-agent`) went from version 3 to 4, then 5, on the live server, to fix two behaviours found in testing. Each promotion changed the agent within seconds.

**15. Watch the trace pipeline (M7).** Traces never slow a request down: the gateway adds each one to a Redis stream after the response, and the trace worker writes it to Postgres. Sign in as the admin and open **Pipeline** to see:

- whether the dashboards are up to date;
- each stream's backlog and lag;
- dead letters;
- traces lost on the way (zero on the live server).

Every call above appears in the admin console under **Traces**, including the failed ones.

### Behaviour that is intended

These can look like bugs while testing. Each one is deliberate:

| What you see                                                                                                   | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The **same question sent twice** comes back the second time with `x-tomato-cache: hit` and `usage` of 0 tokens | Teams made by `/api/eval/team` start with the semantic cache on for every route, and a cached answer costs no model tokens. To test token accounting, vary the question or send `Cache-Control: no-cache`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A cached answer still uses up the key's requests per minute                                                    | The rate limit is checked before the cache lookup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| "What is my order status?" is never cached                                                                     | Personal questions, and any with order ids, amounts, dates or PII, always bypass the cache, so one customer's answer can't reach another                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Some traces show the prompt and answer text, others don't                                                      | Text previews are **sampled**: always kept for errors, fallbacks and slow requests, and for 10% of normal ones (`TRACE_PREVIEW_SAMPLE_RATE`). Every request still gets a full trace with its numbers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| A trace preview shows `[PHONE_…]` instead of the number                                                        | Previews show what the provider saw: PII as tokens, never the real value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Requests rejected for a bad key, an invalid body or the rate limit have no preview at all                      | They stop before the stage that records the text                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Refunding the same order a second time answers "already refunded"                                              | Refunds are idempotent per order. Refunded demo orders stay refunded until the demo data is seeded again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| A refund-chat answer is marked "Corrected from the records"                                                    | The model's final answer contradicted what the tools actually did, so the system rewrote it from the facts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| A small `max_tokens` (say 10) returns `"content": null` with `finish_reason: "length"`                         | `auto` can pick `openai/gpt-oss-20b`, a reasoning model whose hidden thinking counts toward the cap (`usage.completion_tokens_details.reasoning_tokens`). Use a larger `max_tokens`, or name a non-reasoning model                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A request for one model is answered by another, and `model` in the response names the other one                | That model's provider failed, or was failed by the chaos header, so the request fell back. `model` and `X-Tomato-Model` always name the model that actually answered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `X-Tomato-Dropped-Params: seed`                                                                                | Gemini rejects `seed`, `presence_penalty` and `frequency_penalty`. They are dropped and reported instead of failing the request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `429` with `code: providers_rate_limited` after many quick requests                                            | Every provider's **free-tier** quota is used up for now (Groq allows about 10 requests a minute per model). It isn't your team's limit, which says `rate_limit_exceeded`. Wait for `Retry-After`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A blocked topic, asked in other words, sometimes gets through under heavy load                                 | Matching by meaning needs an embedding call, and Gemini's free tier allows 100 a minute. Past that, only the phrase check runs, and the trace shows `topic_check: phrase_only`. The exact phrase is always blocked                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| The first Gemini call right after a deploy can fail with `deadline`, then works                                | The connection to the provider is cold after a restart. The calls after it are fast                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A team created in the console never hits the cache (`x-tomato-cache: bypass`, reason `not_enabled`)            | Caching is opt-in per route. Only teams made by `/api/eval/team` start with it on. Add a rule in the team's **Cache** tab                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| In the **Shadow** tab, candidate errors such as `rate_limit` or `timeout`                                      | The candidate hit its free-tier limit or the 30 s shadow time limit. Users never see these: they were already answered by the served model                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| A `curl` whose text contains an apostrophe (`What's`) returns `400 invalid_json`                               | The shell's single quotes end at the apostrophe, so the JSON is cut short before it is sent. Write `'\''` for each apostrophe, or leave it out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| After many chaos requests, every circuit breaker in **Providers** is still **closed**                          | Chaos failures are left out of the breaker on purpose, so a test can't change routing for other teams. Real failures do count: 5 in a row, or at least 50% of 10 or more requests in 30 s, opens a model's breaker for 30 s. A bad provider key opens all of that provider's breakers at once, which happened on the live server when a key was pasted wrong (§11)                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| The Overview's **error rate** is high, for example 45%                                                         | It counts every non-2xx response, including the 429s that rate limits and budgets return when they work as intended. Testing them makes the number jump. The line under the number splits it, for example `3 5xx · 157 429`: only the 5xx are failures, and the tile turns red only when they pass 5%                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Traces from before 26 Dec, 16:08 IST show a gateway overhead of about 500 ms                                   | A measurement bug, now fixed: the Gemini embedding call (semantic cache, topic check) was counted as gateway time. It's a provider call, and is now left out. Old traces keep the value saved at the time; every request since the fix is measured correctly. Three worked examples are in §4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| An older eval run shows low accuracy, with many errors for `gemini-3.6-flash`                                  | That model's free-tier quota ran out during the run (`rate limited: still 429 after 4 retries`), and a failed case counts as wrong. On the cases it did answer, it was right every time. `qwen/qwen3.8-27b` sometimes calls the `get_order` tool even though the facts are already in the prompt, and the eval rightly scores that as wrong. Models with more free-tier quota give a cleaner comparison: the run of 26 Dec with `gemini-3.1-flash-lite` and `openai/gpt-oss-20b` shows **v2 beating v1 on both** (90% vs 80%, and 60% vs 55%). Gemini's valid-JSON rate rose from 80% to 95%. `gpt-oss-20b` got 12 of 12 answered cases right on v2; its score is lower only because of Groq free-tier 429s. With 20 cases the 95% ranges overlap, so the console marks the best result and calls the others _within noise_ |

---

## 2. Test logins

These accounts exist only on this demo deployment. Their team budgets are capped, so they can't spend real money.

| Who                          | Login                                  | Password              | What they can do                                               |
| ---------------------------- | -------------------------------------- | --------------------- | -------------------------------------------------------------- |
| Platform admin               | `admin@tomato.demo`                    | `Tomato-Console-2026` | Everything: all teams, prices, providers, audit                |
| Team owner                   | `owner@checkout.tomato.demo`           | `Tomato-Console-2026` | Manage the _checkout_ team: keys, budgets, routing, prompts    |
| Team viewer                  | `viewer@checkout.tomato.demo`          | `Tomato-Console-2026` | See the _checkout_ team's dashboard and traces; change nothing |
| Shop customers (refund chat) | `asha@demo.tomato`, `ravi@demo.tomato` | `Tomato-Shop-2026`    | Chat about their own orders only                               |

**In the refund chat**, sign in as Asha and ask, for example, _"Please refund order TMT-20001"_. Each of her orders shows a different rule:

| Order       | Item               | Ask for a refund, and the agent…                                     |
| ----------- | ------------------ | -------------------------------------------------------------------- |
| `TMT-20001` | Wireless mouse     | refunds ₹449 and emails a confirmation (delivered 2 days ago)        |
| `TMT-20002` | Cotton kurta       | refuses: delivered 40 days ago, past the 30-day window               |
| `TMT-20003` | Steel water bottle | says it was already refunded                                         |
| `TMT-20004` | Smartphone         | hands it to a person: ₹25,000 is above the ₹5,000 auto-approve limit |
| `TMT-20005` | Desk lamp          | cancels and refunds it: not delivered yet                            |
| `TMT-20006` | Clearance sneakers | refuses: final sale                                                  |
| `TMT-30001` | (Ravi's order)     | says it can't find it: Asha can see only her own orders              |

Signed in as Ravi, `TMT-30001` goes to a person instead: he has had 3 refunds in the last 90 days.

Things to notice:

- **The agent acts only on a clear request.** _"I'd like help with order TMT-20001"_ gets a question back, not a refund, because refunds can't be undone.
- **Every step is shown under the answer** ("Looked up the order", "Checked the refund policy"), with the trace id.
- **The demo is shared.** If someone already refunded an order, it answers "already refunded". Use **New chat** for a fresh conversation.

**In the console**, open **Conversations** to see that chat as a timeline, every model call and tool call included.
**Also in the console:** Overview (latency, errors, spend by team), Traces, Teams (keys, budgets, routing, guardrails, cache, shadow), Prompts (versions, compare, promote), Evaluations, Providers (live health), Audit, and **⌘K** to search.

---

## 3. Feature status

✅ means built, tested and working on the live server.

| #      | Requirement                                                                                                                                        | Status             | Where to see it                                                                                                                                                                               |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1** | Gateway: chat completions, streaming, tool calls, 2 providers (Gemini, Groq), per-team API keys                                                    | ✅                 | §1 above; the official `openai` SDK and LangChain run against it in the tests. [Design §5](docs/ARCHITECTURE.md#5-hot-path-post-v1chatcompletions)                                            |
| **M2** | Routing per route (cheapest, fastest, best quality); fallback on 429, 5xx and timeouts; retries with backoff; circuit breaker; chaos header        | ✅                 | Chaos call in §1; console → Providers (breaker state). [§6](docs/ARCHITECTURE.md#6-routing-and-resilience)                                                                                    |
| **M3** | ₹ and token budgets per team, requests per minute per key, clear 429s, usage that matches the provider's token counts                              | ✅                 | Console → team → Budgets; the 429 in §1. Reserve-then-settle in Redis, plus a ledger in Postgres. [§7](docs/ARCHITECTURE.md#7-budgets-limits-accounting)                                      |
| **M4** | Semantic cache: embeddings, a similarity threshold and TTL you can set, isolated per team, hit-rate metric                                         | ✅                 | Console → team → Cache; the `X-Tomato-Cache` header. Built never to serve a wrong answer. [§9](docs/ARCHITECTURE.md#9-semantic-cache-never-serve-a-wrong-answer)                              |
| **M5** | Guardrails: phone, email, Aadhaar and PAN redacted before the provider and in logs; blocked topics; JSON-schema output check with one repair retry | ✅                 | Console → team → Guardrails; the `X-Tomato-PII` header; a trace's preview, when it has one (§1), shows the PII as tokens. [§8](docs/ARCHITECTURE.md#8-guardrails-and-pii-handling)            |
| **M6** | Versioned prompts with variables, eval datasets, runs comparing prompt v1 and v2 on 2 models (accuracy, latency, cost), promotion without a deploy | ✅                 | Console → Prompts and Evaluations. Promotion moves a label; every gateway follows it live. [§11](docs/ARCHITECTURE.md#11-prompt-registry-evals-shadow-traffic)                                |
| **M7** | A trace per request (route, provider, tokens, ₹, latency, cache hit, fallback); dashboard with p50 and p95 latency, error rate and spend by team   | ✅                 | Console → Overview and Traces. Traces are written off the hot path: gateway → Redis Streams → trace worker → Postgres. [§10](docs/ARCHITECTURE.md#10-observability-traces-pipeline-dashboard) |
| **M8** | Refund agent with tools on a mock orders database, running through the gateway, with its traces visible                                            | ✅                 | The refund chat link; console → Conversations. 5 tools; the business rules are in code, not in the prompt. [§12](docs/ARCHITECTURE.md#12-reference-agent)                                     |
| **G1** | Admin UI for teams, keys, budgets and policies                                                                                                     | ✅                 | The console link. Roles: admin, owner, viewer                                                                                                                                                 |
| **G2** | Load test: 50 concurrent streams, gateway overhead p95 under 50 ms                                                                                 | ✅                 | p95 **13.6 ms** in the load test, **15.6 ms** live; see §4 below                                                                                                                              |
| **G3** | Shadow traffic to a candidate model, with a comparison report                                                                                      | ✅                 | Console → team → Routing (pick a candidate and a sample %), then the Shadow tab. [§11.3](docs/ARCHITECTURE.md#11-prompt-registry-evals-shadow-traffic)                                        |
| Bonus  | MCP server over the platform ("which team spent the most yesterday?")                                                                              | ✅ live, read-only | §8 below. [§18](docs/ARCHITECTURE.md#18-mcp-server-bonus)                                                                                                                                     |
| Bonus  | A/B routing with online metrics                                                                                                                    | Future scope       | The design is in [§19](docs/ARCHITECTURE.md#19-ab-routing-with-online-metrics-bonus-future-scope)                                                                                             |
| Bonus  | PII detection for Hindi text                                                                                                                       | Future scope       | The plan is in [§8.1](docs/ARCHITECTURE.md#8-guardrails-and-pii-handling)                                                                                                                     |

---

## 4. Load test results (G2)

The goal: **50 concurrent streams with gateway overhead p95 under 50 ms**, not counting the time the provider takes.

The test uses a mock provider with a fixed speed (200 ms to the first token, then 20 ms per token). Free-tier providers can't take 50 parallel streams, and a known provider speed means what's left is the gateway's own time. The gateway measures its own overhead (auth, limits, budget, guardrails, routing) and records it on every trace. The script reads it from there after the run.

**How overhead is calculated:** total time − provider time. Provider time is the chat call **and** any embedding call, which the semantic cache and the meaning-based topic check make to Gemini. For a stream, it's the time to the first byte, minus the same. Each trace's `timings` list every stage, so you can check the sum yourself.

Measured on 2026-12-23 on one laptop (Apple M3, 8 GB), with the gateway, Postgres, Redis, mock and trace worker all on it. 50 streams for 20 s, after a 5 s warm-up:

| Scenario   | Requests | Failed | Overhead p50 | **Overhead p95** | p99     | Time to first token p50 / p95 |
| ---------- | -------- | ------ | ------------ | ---------------- | ------- | ----------------------------- |
| Plain text | 1,250    | 0      | 6.1 ms       | **13.6 ms**      | 24.0 ms | 219 / 238 ms                  |
| With tools | 4,521    | 0      | 4.9 ms       | **13.3 ms**      | 19.9 ms | 220 / 245 ms                  |

To run it yourself:

```bash
pnpm dev:mock-llm & pnpm dev:trace-worker &
ENABLE_MOCK_PROVIDER=true pnpm dev:gateway &
pnpm loadtest:team && pnpm loadtest --vus 50 --duration 180
```

The script exits with code 1 unless p95 is under 50 ms and no request failed. Details are in [§17](docs/ARCHITECTURE.md#17-load-test-g2).

**On the live server**, real traffic gives the same picture: 129 requests on 26 Dec, real Gemini and Groq, gateway overhead **p50 4.2 ms, p95 15.6 ms, p99 40 ms**. To see it live, open the console's **Overview**, then switch the **Latency** chart to **Overhead**.

**Traces from before 26 Dec, 16:08 IST show about 485 ms. That was a measurement bug, now fixed.** The semantic cache and the meaning-based topic check call Gemini for an embedding first, which takes about 0.5 s on the free tier. That is provider time, not the gateway's, but before the fix the gateway counted it as its own overhead. Each trace saves its overhead when the request finishes, so the fix doesn't change old traces: they keep the old value. Every request since the fix is measured correctly: p95 **12.7 ms** over the 83 requests that followed it. The embedding time is still saved on its own (`embed` in a trace's timings) and still counts in the client's total latency.

Three real traces from the live server show the difference:

| Trace (26 Dec, IST)                                             | Total      | Chat call | Embedding | Overhead saved | Correct overhead            |
| --------------------------------------------------------------- | ---------- | --------- | --------- | -------------- | --------------------------- |
| 09:40, before the fix: a normal request                         | 1,286.2 ms | 763.4 ms  | 480.8 ms  | 522.3 ms       | **41.5 ms** (522.3 − 480.8) |
| 09:40, before the fix: answered from the cache, so no chat call | 477.4 ms   | none      | 473.7 ms  | 477.2 ms       | **3.5 ms** (477.2 − 473.7)  |
| 19:14, after the fix: a normal request                          | 1,192.0 ms | 707.6 ms  | 476.5 ms  | **7.3 ms**     | the same, already correct   |

1. In the first, the old formula (total − chat call) left the whole embedding in the gateway's time: 522 ms. Without it, the gateway's own time was 41.5 ms.
2. The second shows the bug at its worst: the answer came from the cache and the gateway did almost nothing (3.5 ms), but the trace says 477 ms, because nearly all of it was the embedding.
3. The third ran after the fix, so its saved overhead is already right: 1,192.0 − 707.6 − 476.5 ≈ 7.9 ms. The total is taken a moment after the overhead, when the request has finished, so the sum can differ from the saved value by under 1 ms.

To check one yourself, open a trace in **Traces**: its timings list `provider`, `embed` and `overhead`.

**On the dashboard,** the 24-hour window still includes the old traces until 27 Dec at about 16:10 IST, and the 7-day window until 2 Jan. The 15-minute and 1-hour windows show only new requests, so the quickest live check is to send a few requests and look at the 15-minute window.

**Requests that search the semantic cache do more work, so single ones can come close to 50 ms.** After the embedding comes back, the gateway looks for a similar cached answer in Postgres (pgvector). In our checks after the fix, that search (`cache_search` in the timings) took 2–28 ms, and these requests showed 7–52 ms of overhead, against 4–9 ms for requests that skip it (short questions skip it, shown as `short_query` in the trace). The G2 target is the **p95** across requests: 12.7 ms since the fix.

---

## 5. How it works

```
 product teams (OpenAI SDK)          admin console        refund chat
            │                              │                   │
            ▼                              ▼                   ▼
 ┌──────────────────────────┐    ┌────────────────┐    ┌──────────────┐
 │ gateway ×2 (hot path)    │    │ control plane  │    │ refund agent │──► calls the gateway
 │ auth → limits → budget → │    │ teams, keys,   │    └──────────────┘
 │ guardrails → cache →     │    │ policies,      │
 │ route + failover → stream│    │ prompts, evals │◄── MCP server (read-only)
 └────────────┬─────────────┘    └───────┬────────┘
              │ traces + usage (Redis Streams, after the response)
              ▼                          │
       trace worker ─────────► Postgres (+ pgvector) ◄── eval runner
                                Redis: budgets, rate limits, breaker, cache index
```

- **The hot path** ends when the response has been streamed to the client. Everything after that (traces, the usage ledger, shadow calls) happens outside it, so it never slows a team's request down.
- **Config changes without a deploy:** policies, prompts and labels are cached in each gateway's memory and refreshed through Redis pub/sub.
- **The services:**
  - `gateway`, `control-plane`, `trace-worker`, `eval-runner`, `refund-agent`, `mcp-server`, plus `mock-llm` for tests (in `apps/backend`);
  - `admin-ui` and `refund-chat` (in `apps/frontend`);
  - shared code in `packages/{core,db,providers,observability}`.
- **Stack:** Node 24, TypeScript, Express 5, Postgres 16 + pgvector, Redis, React 19, Vite. Providers: Gemini and Groq.

The walkthrough questions are answered in the design:

- where the hot path ends: [§5](docs/ARCHITECTURE.md#5-hot-path-post-v1chatcompletions);
- how the circuit breaker opens and closes: [§6.8](docs/ARCHITECTURE.md#6-routing-and-resilience);
- how the cache avoids wrong answers: [§9](docs/ARCHITECTURE.md#9-semantic-cache-never-serve-a-wrong-answer);
- what breaks first at 10× traffic: [§15](docs/ARCHITECTURE.md#15-deployment-and-scaling).

---

## 6. Run it locally

**You need:** Node 24 (see `.nvmrc`), pnpm 11, Docker, and a free API key for [Gemini](https://aistudio.google.com/apikey) and for [Groq](https://console.groq.com/keys).

**1. Configure:**

```bash
cp .env.example .env
```

Fill in these values in `.env`. Every variable is explained by the comment above it.

| Variable                                                | What to put                                          |
| ------------------------------------------------------- | ---------------------------------------------------- |
| `GEMINI_API_KEY`, `GROQ_API_KEY`                        | Your provider keys                                   |
| `ADMIN_TOKEN`, `KEY_HASH_PEPPER`, `REFUND_AGENT_SECRET` | Long random strings: `openssl rand -base64 48`       |
| `PII_VAULT_KEY`                                         | 32 random bytes in base64: `openssl rand -base64 32` |

**2. Install and prepare the database:**

```bash
pnpm install
pnpm infra:up            # Postgres + Redis in Docker
pnpm db:migrate          # tables
pnpm db:seed             # model prices
pnpm db:seed:console     # console logins (password: tomato-demo)
pnpm db:seed:refund      # demo shop: customers and orders (password: tomato-demo)
pnpm db:seed:evals       # sample prompts and eval datasets
pnpm eval:team           # the eval runner's key, written to .env
pnpm refund:key          # the refund agent's key, written to .env
pnpm dev:key             # an API key for your own curl tests
```

**3. Start the services, one terminal each:**

| Command                                 | What it runs                                                  |
| --------------------------------------- | ------------------------------------------------------------- |
| `pnpm dev:gateway`                      | Gateway, http://localhost:8080                                |
| `pnpm dev:control-plane`                | Admin API, port 8081                                          |
| `pnpm dev:trace-worker`                 | Moves traces and spend into Postgres (the dashboards need it) |
| `pnpm dev:admin-ui`                     | Admin console, http://localhost:5173                          |
| `pnpm dev:refund-agent`                 | Refund agent API, port 8082                                   |
| `pnpm --filter @tomato/refund-chat dev` | Refund chat, http://localhost:5174                            |
| `pnpm dev:eval-runner`                  | Runs the evaluations started in the console                   |

**Feature flags (in `.env`):**

- `ENABLE_EVAL_HOOKS` and `ENABLE_CHAOS_HEADER` turn on the evaluator test routes and the chaos header. They're on in `.env.example` and on the live server.
- `ENABLE_SHADOW_TRAFFIC=true` turns on shadow calls.
- `ENABLE_MOCK_PROVIDER=true` enables the load-test mock.

All four are off by default in code: features that are risky or only for testing are switched on per deployment.

---

## 7. Deployment

The live server is one AWS EC2 `m7i-flex.large` (2 vCPU, 8 GB) in Mumbai (`ap-south-1`), running Docker Compose.

| Part               | What it does                                                                      |
| ------------------ | --------------------------------------------------------------------------------- |
| Caddy              | HTTPS with Let's Encrypt; serves both UIs; balances across the 2 gateway replicas |
| `tomato-app` image | Every backend service, each with its own start command                            |
| Postgres, Redis    | Not reachable from the internet                                                   |
| Firewall           | Ports 80 and 443 are open; SSH only from the operator's IP                        |

The files are `Dockerfile`, `infra/docker-compose.prod.yml`, `infra/Caddyfile` and `infra/.env.prod.example`.

**First deploy and every update use the same command:**

```bash
git clone https://github.com/Durgareddy5/Tomato-AI.git && cd Tomato-AI
./scripts/deploy.sh   # first run creates .env and generates its secrets, then names the values to fill in
nano .env             # TOMATO_HOST, CHAT_HOST, provider keys, demo passwords
./scripts/deploy.sh   # builds, migrates, seeds, starts everything, waits until healthy
```

The script is safe to run again: it keeps the data, the keys and the certificates.

- **To update:** push to GitHub, then run `git pull && ./scripts/deploy.sh` on the server.
- **To roll back:** `git checkout <previous commit> && ./scripts/deploy.sh`.
- **Day to day:** `./scripts/prod.sh ps`, `./scripts/prod.sh logs -f gateway`.

Deploys are manual on purpose, so a person decides when the evaluated server changes. In a real team, CI would run the same command after the checks pass on `main`, through AWS Systems Manager.

**Cost:** about **$2.63 a day**: the instance is $2.42, the disk $0.09 and the public IP $0.12. That's about 38 days on $100 of AWS credit. The path to real production is ECS, RDS, ElastiCache and KMS: the same code with different configuration. See [§15](docs/ARCHITECTURE.md#15-deployment-and-scaling).

---

## 8. Connect an AI assistant (MCP)

The MCP server lets an assistant such as Claude answer questions about the platform: _"Which team spent the most yesterday?"_, _"Is any provider unhealthy?"_, _"Show the last failed requests for checkout."_

The live endpoint is **read-only**. It has 9 tools that read teams, spend, traces, provider health, prompts and eval runs. The two tools that change things (`run_eval`, `promote_prompt`) exist only when you run the server locally.

**The token for the live server:**

```
e999d437d8f45d339daf02661c516d402c4d6f204459e163c5f83b702e5d1024
```

Without it, the endpoint answers 401.

**Check it with curl alone (no AI client needed):**

```bash
MCP_TOKEN=e999d437d8f45d339daf02661c516d402c4d6f204459e163c5f83b702e5d1024  # gitleaks:allow (a demo token, public on purpose)
curl -s https://tomato.13.204.197.11.sslip.io/mcp -H "Authorization: Bearer $MCP_TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  | sed -n 's/^data: //p' | python3 -c 'import sys,json;print([t["name"] for t in json.load(sys.stdin)["result"]["tools"]])'
# ['list_teams', 'top_spending_teams', 'team_usage', 'provider_health', 'search_traces', 'get_trace', 'get_prompt', 'list_eval_runs', 'compare_eval_runs']
```

**Add it to Claude Code:**

```bash
claude mcp add --transport http tomato https://tomato.13.204.197.11.sslip.io/mcp \
  --header "Authorization: Bearer e999d437d8f45d339daf02661c516d402c4d6f204459e163c5f83b702e5d1024"
claude mcp list   # tomato: https://tomato.13.204.197.11.sslip.io/mcp (HTTP) - ✔ Connected
```

Then start a new `claude` session and ask _"Which team spent the most today?"_ or _"Is any provider unhealthy?"_. If you already have an MCP server named `tomato`, use another name, such as `tomato-live`.

**Add it to Claude Desktop:** the app's _Add custom connector_ form can't send a bearer token, so use the config file instead. Open **Settings → Developer → Edit Config**, add this server under `mcpServers`, then quit and reopen the app:

```json
{
  "mcpServers": {
    "tomato": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://tomato.13.204.197.11.sslip.io/mcp",
        "--header",
        "Authorization:${TOMATO_AUTH}"
      ],
      "env": {
        "TOMATO_AUTH": "Bearer e999d437d8f45d339daf02661c516d402c4d6f204459e163c5f83b702e5d1024"
      }
    }
  }
}
```

claude.ai in the browser can't connect: its custom connectors need OAuth or no auth at all.

**Run it locally** over stdio with all 11 tools: set `MCP_USER_EMAIL` and `MCP_USER_PASSWORD` in `.env` to a console login (the assistant then has exactly that person's roles), then run `pnpm dev:mcp-server`. Setup for Claude Desktop and the MCP Inspector is in [§18](docs/ARCHITECTURE.md#18-mcp-server-bonus).

---

## 9. Tests and CI

```bash
pnpm test                                # unit tests
REQUIRE_INTEGRATION=1 pnpm test          # + integration tests (needs pnpm infra:up)
pnpm lint && pnpm typecheck && pnpm format:check
```

There are more than **1,270 tests** in 115 files, all passing. They cover:

- **Unit:** the circuit breaker, error classification, budgets under concurrency, PII detectors, the cache guards, and the SSE parser.
- **Integration:** against real Postgres and Redis.
- **Compatibility:** the official `openai` SDK and LangChain.
- **Contract:** the evaluator hooks and the chaos header, for every provider, with and without streaming and tools.
- **Agent:** the refund agent's scenarios, including 5 refunds of one order at the same time (exactly one goes through) and forged eligibility tokens.

GitHub Actions runs format, lint, typecheck, migrations, every test and `pnpm audit` on each push, plus a **gitleaks** secret scan.

---

## 10. Known limitations and future scope

The full, honest list is in [§22](docs/ARCHITECTURE.md#22-known-limitations-documented-honestly). The main points:

- **One server.** The two gateway replicas survive a crashed process, not a lost machine, and there are no automated database backups.
- **Embeddings are slow on the free tier** (about 0.5 s). The semantic cache and the meaning-based topic check are therefore opt-in. Their embedding time is recorded on its own (`embed` in a trace's timings) and, like the chat call, left out of the gateway overhead (§4), but it does add to the total latency.
- **The cache is deliberately conservative.** It would rather miss than serve a wrong answer, so its hit rate is lower than it could be.
- **Only the refund agent has its own database role.** The other services share the owner role; the plan is one role per service.
- **No Prometheus `/metrics` endpoint.** Live metrics come from the console's dashboard and the analytics API.

**Future scope:** A/B routing with online metrics (bonus), PII detection for Hindi text (bonus), a `/metrics` endpoint, an LLM-judge scorer for evals, and one database role per service.

---

## 11. AI usage log

**Tool:** Claude Code (Anthropic), used as a pair programmer for the design discussion, the code, the tests and these docs. Every decision in ARCHITECTURE.md was discussed and approved before it was built, and I reviewed every module.

**How the output was checked:**

- **Real providers, not memory.** The provider behaviour the code relies on (error formats, streaming, token counts) was probed against Gemini and Groq. The answers were saved as recorded fixtures, and the tests replay them.
- **Tests with every change**, and the full suite at the end of each phase.
- **A local production rehearsal:** the whole Docker stack, behind Caddy on HTTPS, before the real deploy.
- **The live checks** in §1, run against the real server.

**Cases where AI output was wrong and was caught:**

- **TypeScript 7 and ESLint:** TypeScript 7 was first suggested, but it lacks the compiler API that `typescript-eslint` needs. The project uses TypeScript 6.
- **Gemini's `[DONE]`:** Gemini looked as if it never sent the final `[DONE]` line until the raw bytes were checked. The parser was written from what the bytes actually showed.
- **Caching PII answers:** an early claim said answers containing PII tokens could be cached. It was wrong and was corrected before it was built.
- **The docs overstated the bonuses:** they described Hindi PII and A/B routing as built. They were corrected to "future scope".
- **The production env template turned shadow traffic off.** That would have disabled G3 on the live server; it was fixed.
- **Found on the live server:** the server's Gemini key had been pasted wrong. Gemini answers a bad key with HTTP **400** rather than 401, so the gateway treated it as the client's fault and didn't fail over. The fault was reproduced against the real API. The fix: a 400 that says the key is invalid now fails over to the other provider, with a test.
- **Found by CI:** two budget tests used a fixed date, and Redis deleted their keys once that date's expiry passed. The tests now use 10:00 IST of the current day.
- **Found on the live server: the gateway overhead counted the embedding call.** The first design measured overhead as total time minus the chat call. For teams with the semantic cache or the topic check on, that left the Gemini embedding call (about 0.5 s) in the gateway's time, so the live p95 looked like 485 ms while the load test showed 13.6 ms. Comparing the two found it. The embedding is now left out as well, with tests for each case. Old traces keep the value saved at the time (§4).
- **Found in the refund chat: the agent's correction message was generic.** Asked _"What is the status of order TMT-20002?"_, the model decided on its own that the order wasn't eligible. The grounding check rightly rejected that claim, but its reply then asked for an order number the customer had already given. Two fixes followed: prompt v6 (only the eligibility check decides `not_eligible`) and a reply built from the order the agent looked up (`grounding.ts`).
- **A wrong explanation in these docs:** slower single requests (35–50 ms) were first put down to a new team's first request, with the key loaded from Postgres. A test on a new team showed the key lookup takes only 2–6 ms; the real cause is the semantic cache's vector search in Postgres. §4 was corrected.
