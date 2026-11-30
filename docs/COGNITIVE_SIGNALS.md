# Cognitive signals (optional)

Emberpath can measure a few signals about how a model produced an answer: token log
probabilities and the entropy of the top alternatives, how stable the answer is across
repeated samples, and how much of a requested reasoning budget was used. They are meant for
an agent host (Ardent, for example) that wants evidence about its own model calls, and for
experiments that compare that evidence with the agent's self-assessment.

Everything here is off by default and opted into per request. A request without the opt-in
field is forwarded, answered, cached, traced and billed exactly as before.

## Request

Add `emberpath_telemetry` to the JSON body of a non-streaming `POST /v1/chat/completions`
or `POST /v1/completions` request:

```json
{
  "model": "local-model",
  "messages": [{ "role": "user", "content": "What is the capital of France?" }],
  "max_tokens": 64,
  "emberpath_telemetry": {
    "logprobs": true,
    "topLogprobs": 5,
    "stabilitySamples": 2,
    "reasoningBudget": true
  }
}
```

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `logprobs` | boolean | `false` | Ask the provider for token log probabilities and summarize them. |
| `topLogprobs` | integer 1–20 | `5` | Alternatives per token to ask for (legacy completions: at most 5). |
| `stabilitySamples` | integer 0–4 | `0` | Extra answers to draw from the same provider and compare. |
| `reasoningBudget` | boolean | `false` | Report reasoning tokens against the requested reasoning budget. |

Unknown keys or out-of-range values are refused with `400` before anything is sent upstream.
An object with every option off is removed and does nothing. The field itself is never
forwarded to a provider.

When `logprobs` is on and the provider can serve them, Emberpath adds `logprobs: true` and
`top_logprobs` (chat) or `logprobs: <n>` (legacy completions) to the upstream request and
removes the per-choice `logprobs` from the answer again. If the client already set
`logprobs` itself, its settings are used unchanged and the answer keeps them. A provider that
refuses the log probability request with `400` is asked once more without it (the trace
records a `telemetry.logprobs_rejected` event), so opting in never makes a working request
fail.

## Response

The JSON answer gains a top-level `emberpath_cognitive_signals` object, and the response
carries `x-emberpath-cognitive-signals: attached`. When the signals cannot be attached (a
streamed answer, another endpoint, or a failed answer), the header is
`x-emberpath-cognitive-signals: unavailable`, the answer is left untouched, and the reasons
are recorded on the trace.

```json
{
  "schema": "emberpath-cognitive-signals/1",
  "traceId": "…",
  "source": { "providerId": "…", "providerKind": "LLAMACPP", "model": "local-model" },
  "signals": {
    "tokenLogprobs": {
      "status": "available",
      "provenance": "observed",
      "source": { "providerId": "…", "providerKind": "LLAMACPP", "model": "local-model" },
      "value": {
        "tokenCount": 2,
        "meanLogprob": -0.281,
        "minLogprob": -0.511,
        "minMarginTokens": [{ "index": 0, "token": "Par", "logprob": -0.511, "margin": 0.693 }]
      }
    },
    "topKEntropy": {
      "status": "available",
      "provenance": "inferred",
      "source": { "…": "…" },
      "value": { "method": "renormalized-top-k", "topK": 2, "tokenCount": 2, "meanEntropyNats": 0.47, "meanCoveredProbability": 0.945 }
    },
    "stability": {
      "status": "available",
      "provenance": "observed",
      "source": { "…": "…" },
      "value": {
        "samplesRequested": 2,
        "samplesCompleted": 2,
        "comparedResponses": 3,
        "exactMatchRate": 0.333,
        "tokenSetSimilarity": 0.5,
        "agreement": 0.417,
        "usage": { "inputTokens": 14, "outputTokens": 6, "totalTokens": 20, "estimated": false }
      }
    },
    "reasoningBudget": {
      "status": "unavailable",
      "provenance": "observed",
      "source": { "…": "…" },
      "reason": "not_returned",
      "detail": "The provider reported no reasoning token count and returned no reasoning text"
    }
  }
}
```

Only the signals the request asked for appear. Each one is either `available` with a
`value`, or `unavailable` with a `reason` and a human-readable `detail`. An unavailable
signal never carries a value: Emberpath does not fill in what a provider did not return.

| `reason` | Meaning |
| --- | --- |
| `provider_unsupported` | The provider's adapter cannot return this signal (for example log probabilities from Anthropic or Codex), or relays its answer as a stream. |
| `endpoint_unsupported` | Signals are measured on chat and legacy completions only. |
| `streaming_unsupported` | The request asked for a streamed answer. |
| `provider_rejected` | The provider refused the log probability request. |
| `not_returned` | The provider answered but did not include the data. |
| `response_failed` | The answer was an error or not a JSON object. |
| `samples_failed` | Fewer than two answers were available to compare. |

### Provenance

Every signal names the provider and model that produced it (`source`) and one provenance
label:

- `observed`: computed exactly from values the provider returned for this request (token
  log probabilities and the margins between alternatives, reported reasoning tokens,
  agreement between answers the provider actually gave).
- `inferred`: an estimate with a named approximation. Top-k entropy is `inferred` because
  only the top alternatives are known: their probabilities are renormalized to sum to one,
  and `meanCoveredProbability` says how much of the distribution they covered. Reasoning
  tokens estimated from reasoning text length (`method: "estimated-from-reasoning-text"`)
  are `inferred`.
- `self-reported`: what the model said about itself. Emberpath produces none; the label is
  part of the schema so a consumer can keep model-stated confidence beside measured signals.

### The signals

- **`tokenLogprobs`** covers the first choice. `meanLogprob` is the mean log probability
  of the chosen tokens, `minLogprob` the lowest, and `minMarginTokens` the (at most five)
  positions where the best two alternatives were closest, smallest margin first. A margin
  near zero is a token the model nearly chose differently.
- **`topKEntropy`** is the mean, over tokens with two or more alternatives, of the entropy
  (in nats) of the renormalized top-k distribution.
- **`stability`** sends the same request (without any log probability request)
  `stabilitySamples` more times to the provider that answered, in parallel, through that
  provider's concurrency limit. Samples never fail over, never count against the provider's
  circuit breaker, stop once the request deadline has passed, and never change the answer
  the client receives. Over every pair of answers (the original included),
  `exactMatchRate` is the share of identical answers after whitespace normalization and
  `tokenSetSimilarity` the mean Jaccard similarity of their lowercased word sets; `agreement`
  is their mean. Sampling settings such as `temperature` are the client's: at temperature 0
  most providers agree with themselves by construction.
- **`reasoningBudget`** reports `reasoningTokens` from the response usage
  (`completion_tokens_details.reasoning_tokens`, `output_tokens_details.reasoning_tokens`
  or `reasoning_tokens`) beside the budget the request named (`reasoning.max_tokens` or
  `thinking.budget_tokens`), the requested effort (`reasoning_effort` or
  `reasoning.effort`), `utilization` (reasoning tokens divided by the budget) and
  `outputTokens`. It is a signal about the model's effort, separate from cost accounting.

### Billing and quotas

Stability samples cost tokens and are charged to the client key. The quota reservation for
a request with `stabilitySamples: n` is `n + 1` times the usual one, and the key is settled
with the answer's tokens plus the samples' tokens; the samples' cost is included in the
trace's spend when the provider declares prices. When any sample's usage is unknown, the
reservation is kept, as for any answer whose usage is estimated. The trace's own `usage`
stays the answer's; the samples' tokens are in `stability.value.usage`.

A telemetry request neither reads nor fills the [response cache](../README.md#response-cache-optional).

### On the trace

The trace of every request that opted in gets a `telemetry.cognitive_signals` event whose
data is the same envelope, with the token text left out of `minMarginTokens` so that a key
with metadata-only traces keeps them metadata-only. Streamed and other unmeasured requests
get the event too, with every requested signal marked unavailable.

## Forwarding from an agent host

An agent host that calls Emberpath on an agent's behalf can forward
`emberpath_cognitive_signals` as it is: the schema string versions the shape, the
provenance labels say how far to trust each value, and `traceId` links back to the
Emberpath trace. Consumers should key on `schema` and ignore signals they do not know.

## Provider support

| Provider kind | Log probabilities |
| --- | --- |
| `LLAMACPP`, `OPENAI_GENERIC`, `VLLM` | yes, when the server returns them |
| `OPENAI`, `OPENROUTER` | yes, when the model allows them (models that refuse them give `provider_rejected`) |
| `ANTHROPIC`, `OLLAMA`, `CODEX` | no (`provider_unsupported`) |

Stability and the reasoning budget work with any provider whose non-streaming answer
reaches Emberpath as a JSON chat or completion object. The reasoning budget is `observed`
when the provider's usage reports reasoning tokens, and `inferred` when only reasoning text
comes back (Anthropic thinking, Ollama `thinking`). An adapter that relays its answer as a
stream gives `provider_unsupported` for every signal.

The llama.cpp server returns OpenAI-format `logprobs` on `/v1/chat/completions` and
`/v1/completions` when asked, so a `LLAMACPP` provider gives the full set.

## Beyond log probabilities: what activation telemetry would need

Log probabilities are the only internal state an OpenAI-compatible server exposes. Signals
from inside the network (hidden-state activations, attention patterns, probe outputs) would
need work outside Emberpath. This section records what; none of it is built.

- **A server-side hook in llama.cpp.** The ggml graph evaluation callback
  (`cb_eval` in the context parameters, the mechanism behind the `llama-eval-callback`
  example and the control-vector and imatrix tools) can see every tensor as it is computed.
  A server extension would register a callback for a short allowlist of tensor names
  (for example the residual stream after selected layers) and reduce each to a small summary
  per generated token (norms, a projection onto a few stored probe directions), because full
  activations are megabytes per token.
- **A request and response contract.** A new opt-in request field naming the probes and
  layers, and a response field (or a side channel keyed by request ID) carrying the
  summaries. Probes must be versioned with the model file they were fitted on: an
  activation summary is meaningless for any other weights or quantization.
- **Cost and isolation.** The callback runs inside token generation, so it slows every
  request in the same batch; the server would need to run instrumented requests outside the
  shared batch or accept the slowdown, and cap the summary size.
- **Emberpath's side.** A provider capability flag saying the server supports the
  extension, an adapter that adds the request field only for such providers, an `observed`
  signal for the raw summaries and `inferred` for anything derived from a probe, and the
  same rule as today: no value when the server did not return one.
- **Trust.** Activation summaries can leak information about the prompt. They would follow
  the trace's body-capture policy, not the metadata-only path.
