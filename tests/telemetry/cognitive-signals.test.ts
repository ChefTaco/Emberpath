// The arithmetic and request rewriting behind emberpath-cognitive-signals/1.
import { describe, expect, it } from 'vitest';
import {
  agreementScores,
  answerText,
  logprobSignals,
  reasoningBudgetSignal,
  readTokenEntries,
  signalsForTrace,
  summarizeTokenLogprobs,
  summarizeTopKEntropy,
  takeTelemetryOptions,
  withLogprobsRequest,
  type CognitiveSignalsEnvelope,
} from '../../src/telemetry/cognitive-signals.js';
import type { RouteRequest } from '../../src/providers/types.js';

const source = { providerId: 'p1', providerKind: 'LLAMACPP', model: 'synthetic-model' };

function route(body: Record<string, unknown>, endpointKind: RouteRequest['endpointKind'] = 'v1.chat.completions'): RouteRequest {
  const text = JSON.stringify(body);
  return {
    requestId: 'r', method: 'POST', path: '/v1/chat/completions', queryString: '', endpointKind, routeKey: 'POST /v1/chat/completions',
    stream: body.stream === true, toolsRequested: false, jsonSchemaRequested: false, modalities: ['text'], headers: {},
    requestBodyText: text, requestBodyJson: body, bodyBuffer: new TextEncoder().encode(text),
  };
}

const chatPayload = {
  choices: [{
    message: { role: 'assistant', content: 'Paris' },
    logprobs: {
      content: [
        { token: 'Par', logprob: Math.log(0.5), top_logprobs: [{ token: 'Par', logprob: Math.log(0.5) }, { token: 'Lon', logprob: Math.log(0.5) }] },
        { token: 'is', logprob: Math.log(0.9), top_logprobs: [{ token: 'is', logprob: Math.log(0.9) }, { token: 'it', logprob: Math.log(0.05) }] },
      ],
    },
  }],
};

describe('telemetry options', () => {
  it('removes the field, fills defaults and leaves the rest of the body alone', () => {
    const parsed = takeTelemetryOptions(route({ model: 'm', messages: [], emberpath_telemetry: { logprobs: true } }));
    expect(parsed.kind).toBe('present');
    if (parsed.kind !== 'present') return;
    expect(parsed.plan).toEqual({ logprobs: true, topLogprobs: 5, stabilitySamples: 0, reasoningBudget: false });
    expect(JSON.parse(new TextDecoder().decode(parsed.route.bodyBuffer))).toEqual({ model: 'm', messages: [] });
  });

  it('rejects unknown keys and out-of-bounds sample counts', () => {
    expect(takeTelemetryOptions(route({ emberpath_telemetry: { activations: true } })).kind).toBe('invalid');
    expect(takeTelemetryOptions(route({ emberpath_telemetry: { stabilitySamples: 5 } })).kind).toBe('invalid');
    expect(takeTelemetryOptions(route({ emberpath_telemetry: { topLogprobs: 21 } })).kind).toBe('invalid');
    expect(takeTelemetryOptions(route({ emberpath_telemetry: 'yes' })).kind).toBe('invalid');
  });

  it('is absent without the field and plans nothing when every option is off', () => {
    expect(takeTelemetryOptions(route({ model: 'm' })).kind).toBe('absent');
    const empty = takeTelemetryOptions(route({ model: 'm', emberpath_telemetry: {} }));
    expect(empty).toMatchObject({ kind: 'present', plan: undefined });
  });
});

describe('log probability request', () => {
  const plan = { logprobs: true, topLogprobs: 8, stabilitySamples: 0, reasoningBudget: false };

  it('adds logprobs and top_logprobs to chat requests', () => {
    const prepared = withLogprobsRequest(route({ model: 'm' }), plan);
    expect(prepared.injected).toBe(true);
    expect(prepared.route.requestBodyJson).toEqual({ model: 'm', logprobs: true, top_logprobs: 8 });
  });

  it('caps legacy completions at five alternatives', () => {
    const prepared = withLogprobsRequest(route({ model: 'm', prompt: 'x' }, 'v1.completions'), plan);
    expect(prepared.route.requestBodyJson).toMatchObject({ logprobs: 5 });
  });

  it('leaves the client its own logprobs settings', () => {
    const prepared = withLogprobsRequest(route({ model: 'm', logprobs: true, top_logprobs: 2 }), plan);
    expect(prepared.injected).toBe(false);
    expect(prepared.route.requestBodyJson).toEqual({ model: 'm', logprobs: true, top_logprobs: 2 });
  });
});

describe('logprob summaries', () => {
  it('computes mean logprob, minimum margin and renormalized top-k entropy', () => {
    const entries = readTokenEntries(chatPayload)!;
    const tokens = summarizeTokenLogprobs(entries)!;
    expect(tokens.tokenCount).toBe(2);
    expect(tokens.meanLogprob).toBeCloseTo((Math.log(0.5) + Math.log(0.9)) / 2, 10);
    expect(tokens.minLogprob).toBeCloseTo(Math.log(0.5), 10);
    expect(tokens.minMarginTokens[0]).toMatchObject({ index: 0, token: 'Par', margin: 0 });
    const entropy = summarizeTopKEntropy(entries)!;
    // Token 1: two equal alternatives, ln 2. Token 2: 0.9 and 0.05 renormalized.
    const p = 0.9 / 0.95;
    const q = 0.05 / 0.95;
    expect(entropy.meanEntropyNats).toBeCloseTo((Math.log(2) - p * Math.log(p) - q * Math.log(q)) / 2, 10);
    expect(entropy.meanCoveredProbability).toBeCloseTo((1 + 0.95) / 2, 10);
    expect(entropy).toMatchObject({ method: 'renormalized-top-k', topK: 2, tokenCount: 2 });
  });

  it('reads the legacy completions form', () => {
    const entries = readTokenEntries({ choices: [{ text: 'ab', logprobs: { tokens: ['a', 'b'], token_logprobs: [-0.1, -0.2], top_logprobs: [{ a: -0.1, c: -2 }, { b: -0.2 }] } }] })!;
    expect(entries).toHaveLength(2);
    expect(summarizeTopKEntropy(entries)!.tokenCount).toBe(1);
  });

  it('labels provenance and never fills in missing values', () => {
    const present = logprobSignals(source, chatPayload, undefined);
    expect(present.tokenLogprobs).toMatchObject({ status: 'available', provenance: 'observed', source });
    expect(present.topKEntropy).toMatchObject({ status: 'available', provenance: 'inferred', source });

    const missing = logprobSignals(source, { choices: [{ message: { content: 'x' } }] }, undefined);
    expect(missing.tokenLogprobs).toMatchObject({ status: 'unavailable', reason: 'not_returned' });
    expect(missing.tokenLogprobs).not.toHaveProperty('value');

    const onlyChosen = logprobSignals(source, { choices: [{ logprobs: { content: [{ token: 'x', logprob: -0.3, top_logprobs: [] }] } }] }, undefined);
    expect(onlyChosen.tokenLogprobs?.status).toBe('available');
    expect(onlyChosen.topKEntropy).toMatchObject({ status: 'unavailable', reason: 'not_returned' });
  });

  it('keeps token text out of the trace copy', () => {
    const envelope: CognitiveSignalsEnvelope = { schema: 'emberpath-cognitive-signals/1', traceId: 't', source, signals: logprobSignals(source, chatPayload, undefined) };
    const traced = signalsForTrace(envelope);
    expect(JSON.stringify(traced)).not.toContain('"Par"');
    expect(JSON.stringify(envelope)).toContain('"Par"');
  });
});

describe('agreement', () => {
  it('scores identical, different and partly overlapping answers', () => {
    expect(agreementScores(['Paris', ' Paris\n'])).toEqual({ exactMatchRate: 1, tokenSetSimilarity: 1, agreement: 1 });
    expect(agreementScores(['red', 'blue'])).toEqual({ exactMatchRate: 0, tokenSetSimilarity: 0, agreement: 0 });
    const partial = agreementScores(['the sky is blue', 'the sky is grey', 'the sky is blue'])!;
    expect(partial.exactMatchRate).toBeCloseTo(1 / 3, 10);
    expect(partial.tokenSetSimilarity).toBeCloseTo((0.6 + 0.6 + 1) / 3, 10);
    expect(agreementScores(['only one'])).toBeUndefined();
  });

  it('reads answer text from chat, tool calls and completions', () => {
    expect(answerText({ choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }] })).toBe('a\nb');
    expect(answerText({ choices: [{ message: { content: null, tool_calls: [{ function: { name: 'f' } }] } }] })).toContain('"name":"f"');
    expect(answerText({ choices: [{ text: 'done' }] })).toBe('done');
  });
});

describe('reasoning budget', () => {
  it('compares reported reasoning tokens with the requested budget', () => {
    const signal = reasoningBudgetSignal({ source, requestBody: { reasoning: { max_tokens: 200, effort: 'high' } }, payload: { usage: { completion_tokens_details: { reasoning_tokens: 50 } } }, usage: { outputTokens: 80 }, reasoningText: undefined });
    expect(signal).toMatchObject({ status: 'available', provenance: 'observed', value: { reasoningTokens: 50, budgetTokens: 200, budgetSource: 'reasoning.max_tokens', effort: 'high', utilization: 0.25, outputTokens: 80 } });
  });

  it('labels a text-length estimate as inferred and a missing count as unavailable', () => {
    expect(reasoningBudgetSignal({ source, requestBody: { thinking: { budget_tokens: 10 } }, payload: {}, usage: undefined, reasoningText: 'abcdefgh' }))
      .toMatchObject({ status: 'available', provenance: 'inferred', value: { reasoningTokens: 2, method: 'estimated-from-reasoning-text', budgetSource: 'thinking.budget_tokens', utilization: 0.2 } });
    expect(reasoningBudgetSignal({ source, requestBody: {}, payload: {}, usage: undefined, reasoningText: undefined }))
      .toMatchObject({ status: 'unavailable', reason: 'not_returned' });
  });
});
