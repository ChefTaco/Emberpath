// Optional cognitive telemetry through the real API app, against fake providers.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const directory = mkdtempSync(join(tmpdir(), 'emberpath-cognitive-'));
vi.stubEnv('DATABASE_URL', 'file:' + join(directory, 'router.db'));
vi.stubEnv('HIVE_HOME', directory);
vi.stubEnv('DATA_DIR', directory);
vi.stubEnv('TRACE_DIR', join(directory, 'traces'));
vi.stubEnv('HIVE_ROUTER_SECRET', randomBytes(48).toString('hex'));

const { ensureSqliteSchema } = await import('../../src/storage/schema.js');
await ensureSqliteSchema();
const { prisma } = await import('../../src/storage/client.js');
const { bootstrapStorage } = await import('../../src/storage/bootstrap.js');
const { buildProviderCreateData } = await import('../../src/providers/runtime.js');
const { hashValue } = await import('../../src/security/crypto.js');
const { createApiApp } = await import('../../src/api/app.js');
const { ProviderKind } = await import('../../src/generated/prisma/client.js');
const { resetProviderCircuit } = await import('../../src/api/provider-guards.js');
const { quotaLedger } = await import('../../src/security/quota.js');

const LOCAL = 'https://local-model.example/v1/chat/completions';
const ANTHROPIC = 'https://anthropic.example/v1/messages';
const clientKey = 'ep-signals-000000000000000000000001';
let keyId = '';
const providerIds: Record<string, string> = {};

interface Call { url: string; body: Record<string, unknown> }
let calls: Call[] = [];
/** Answers the fake local model gives, in order; the last one repeats. */
let answers: string[] = [];
let rejectLogprobs = false;
let failSamples = false;

const app = createApiApp();
const chat = (payload: Record<string, unknown> = {}) => app.request('/v1/chat/completions', {
  method: 'POST',
  headers: { authorization: `Bearer ${clientKey}`, 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'synthetic-model', max_tokens: 16, messages: [{ role: 'user', content: 'capital of France?' }], ...payload }),
});

function localAnswer(body: Record<string, unknown>, index: number): Response {
  if (rejectLogprobs && body.logprobs !== undefined) return Response.json({ error: { message: 'logprobs are not supported for this model' } }, { status: 400 });
  if (failSamples && index > 0) return Response.json({ error: { message: 'overloaded' } }, { status: 503 });
  const content = answers[Math.min(index, answers.length - 1)] ?? 'Paris';
  const choice: Record<string, unknown> = { index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' };
  if (body.logprobs === true) {
    choice.logprobs = { content: [
      { token: 'Par', logprob: Math.log(0.6), top_logprobs: [{ token: 'Par', logprob: Math.log(0.6) }, { token: 'Lyon', logprob: Math.log(0.3) }] },
      { token: 'is', logprob: Math.log(0.95), top_logprobs: [{ token: 'is', logprob: Math.log(0.95) }, { token: 'ise', logprob: Math.log(0.04) }] },
    ] };
  }
  return Response.json({
    id: `chatcmpl-${index}`,
    object: 'chat.completion',
    choices: [choice],
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, completion_tokens_details: { reasoning_tokens: 2 } },
  });
}

async function enableOnly(slug: string): Promise<void> {
  await prisma.provider.updateMany({ data: { enabled: false } });
  await prisma.provider.update({ where: { id: providerIds[slug]! }, data: { enabled: true } });
}

async function latestTrace() {
  return prisma.trace.findFirstOrThrow({ orderBy: { startedAt: 'desc' }, include: { events: true } });
}

beforeAll(async () => {
  await bootstrapStorage();
  await prisma.provider.updateMany({ data: { enabled: false } });
  providerIds.local = (await prisma.provider.create({ data: buildProviderCreateData({
    slug: 'local', name: 'local', kind: ProviderKind.LLAMACPP, baseUrl: 'https://local-model.example/v1', maxRetries: 0, priority: 10,
  }) })).id;
  providerIds.claude = (await prisma.provider.create({ data: buildProviderCreateData({
    slug: 'claude', name: 'claude', kind: ProviderKind.ANTHROPIC, baseUrl: 'https://anthropic.example', maxRetries: 0, priority: 20,
  }) })).id;
  keyId = (await prisma.clientApiKey.create({ data: { name: 'signals', keyPrefix: clientKey.slice(0, 8), keyHash: hashValue(clientKey), metadataJson: JSON.stringify({ quota: { dailyTokens: 1_000_000 } }) } })).id;
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== LOCAL && url !== ANTHROPIC) return realFetch(input, init);
    const body = JSON.parse(Buffer.from(init.body as Uint8Array).toString('utf8')) as Record<string, unknown>;
    const index = calls.filter((call) => call.url === url).length;
    calls.push({ url, body });
    if (url === ANTHROPIC) {
      if (body.stream === true) {
        return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'Paris' }], stop_reason: 'end_turn', usage: { input_tokens: 7, output_tokens: 3 } });
    }
    if (body.stream === true) {
      return new Response('data: {"choices":[{"delta":{"content":"Paris"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }
    return localAnswer(body, index);
  });
});

beforeEach(async () => {
  calls = [];
  answers = ['Paris'];
  rejectLogprobs = false;
  failSamples = false;
  await enableOnly('local');
  for (const id of Object.values(providerIds)) resetProviderCircuit(id);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await prisma.$disconnect();
  globalThis.__hiveRouterPrisma = undefined;
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe('cognitive telemetry', () => {
  it('changes nothing when not requested', async () => {
    const response = await chat();
    expect(response.status).toBe(200);
    expect(response.headers.get('x-emberpath-cognitive-signals')).toBeNull();
    const body = await response.json() as Record<string, unknown>;
    expect(body).not.toHaveProperty('emberpath_cognitive_signals');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).not.toHaveProperty('logprobs');
    expect(calls[0]!.body).not.toHaveProperty('emberpath_telemetry');
    const trace = await latestTrace();
    expect(trace.events.map((event) => event.type)).not.toContain('telemetry.cognitive_signals');
  });

  it('measures logprobs from a llama.cpp-style provider and returns labelled signals', async () => {
    const response = await chat({ emberpath_telemetry: { logprobs: true, topLogprobs: 2 } });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-emberpath-cognitive-signals')).toBe('attached');
    expect(calls[0]!.body).toMatchObject({ logprobs: true, top_logprobs: 2 });
    expect(calls[0]!.body).not.toHaveProperty('emberpath_telemetry');

    const body = await response.json() as { choices: Array<Record<string, unknown>>; emberpath_cognitive_signals: Record<string, any> };
    // Emberpath asked for the logprobs, so the client's answer does not carry them.
    expect(body.choices[0]).not.toHaveProperty('logprobs');
    const envelope = body.emberpath_cognitive_signals;
    const trace = await latestTrace();
    const source = { providerId: providerIds.local, providerKind: 'LLAMACPP', model: 'synthetic-model' };
    expect(envelope).toMatchObject({ schema: 'emberpath-cognitive-signals/1', traceId: trace.id, source });
    expect(envelope.signals.tokenLogprobs).toMatchObject({ status: 'available', provenance: 'observed', source });
    expect(envelope.signals.tokenLogprobs.value.meanLogprob).toBeCloseTo((Math.log(0.6) + Math.log(0.95)) / 2, 10);
    expect(envelope.signals.tokenLogprobs.value.minMarginTokens[0]).toMatchObject({ index: 0, token: 'Par' });
    expect(envelope.signals.topKEntropy).toMatchObject({ status: 'available', provenance: 'inferred', value: { topK: 2, tokenCount: 2 } });
    expect(envelope.signals).not.toHaveProperty('stability');

    const event = trace.events.find((item) => item.type === 'telemetry.cognitive_signals');
    expect(event).toBeDefined();
    const traced = JSON.parse(event!.dataJson!) as Record<string, any>;
    expect(traced.signals.tokenLogprobs.value.meanLogprob).toBeCloseTo(envelope.signals.tokenLogprobs.value.meanLogprob, 10);
    expect(traced.signals.tokenLogprobs.value.minMarginTokens[0]).not.toHaveProperty('token');
  });

  it('keeps logprobs in the answer when the client asked for them itself', async () => {
    const response = await chat({ logprobs: true, top_logprobs: 2, emberpath_telemetry: { logprobs: true } });
    const body = await response.json() as { choices: Array<Record<string, unknown>>; emberpath_cognitive_signals: Record<string, any> };
    expect(body.choices[0]).toHaveProperty('logprobs');
    expect(body.emberpath_cognitive_signals.signals.tokenLogprobs.status).toBe('available');
  });

  it('marks logprobs unavailable on a provider that cannot give them', async () => {
    await enableOnly('claude');
    const response = await chat({ emberpath_telemetry: { logprobs: true, reasoningBudget: true } });
    expect(response.status).toBe(200);
    expect(calls[0]!.body).not.toHaveProperty('logprobs');
    const envelope = (await response.json() as { emberpath_cognitive_signals: Record<string, any> }).emberpath_cognitive_signals;
    expect(envelope.source.providerKind).toBe('ANTHROPIC');
    expect(envelope.signals.tokenLogprobs).toMatchObject({ status: 'unavailable', provenance: 'observed', reason: 'provider_unsupported' });
    expect(envelope.signals.topKEntropy).toMatchObject({ status: 'unavailable', provenance: 'inferred', reason: 'provider_unsupported' });
    expect(envelope.signals.tokenLogprobs).not.toHaveProperty('value');
    expect(envelope.signals.reasoningBudget).toMatchObject({ status: 'unavailable', reason: 'not_returned' });
  });

  it('repeats the request without logprobs when the provider refuses them', async () => {
    rejectLogprobs = true;
    const response = await chat({ emberpath_telemetry: { logprobs: true } });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).not.toHaveProperty('logprobs');
    const envelope = (await response.json() as { emberpath_cognitive_signals: Record<string, any> }).emberpath_cognitive_signals;
    expect(envelope.signals.tokenLogprobs).toMatchObject({ status: 'unavailable', reason: 'provider_rejected' });
    const trace = await latestTrace();
    expect(trace.events.map((event) => event.type)).toContain('telemetry.logprobs_rejected');
  });

  it('records signals as unavailable on streamed answers and leaves the stream alone', async () => {
    const response = await chat({ stream: true, emberpath_telemetry: { logprobs: true, stabilitySamples: 2 } });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-emberpath-cognitive-signals')).toBe('unavailable');
    expect(await response.text()).toContain('[DONE]');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).not.toHaveProperty('logprobs');
    await vi.waitFor(async () => {
      const trace = await latestTrace();
      const event = trace.events.find((item) => item.type === 'telemetry.cognitive_signals');
      expect(JSON.parse(event!.dataJson!)).toMatchObject({ signals: { tokenLogprobs: { reason: 'streaming_unsupported' }, stability: { reason: 'streaming_unsupported' } } });
    });
  });

  it('draws bounded stability samples from the same provider and bills them to the key', async () => {
    answers = ['Paris', 'Paris', 'Paris is the capital'];
    const before = quotaLedger().usage(keyId).dayTokens;
    const response = await chat({ emberpath_telemetry: { stabilitySamples: 2 } });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.body.logprobs === undefined && call.body.emberpath_telemetry === undefined)).toBe(true);
    const envelope = (await response.json() as { emberpath_cognitive_signals: Record<string, any> }).emberpath_cognitive_signals;
    expect(envelope.signals.stability).toMatchObject({
      status: 'available',
      provenance: 'observed',
      value: { samplesRequested: 2, samplesCompleted: 2, comparedResponses: 3, usage: { inputTokens: 14, outputTokens: 6, totalTokens: 20, estimated: false } },
    });
    const value = envelope.signals.stability.value;
    expect(value.exactMatchRate).toBeCloseTo(1 / 3, 10);
    expect(value.tokenSetSimilarity).toBeCloseTo((1 + 0.25 + 0.25) / 3, 10);
    expect(value.agreement).toBeCloseTo((value.exactMatchRate + value.tokenSetSimilarity) / 2, 10);
    // The answer (10 tokens) and both samples (20 tokens) are charged.
    expect(quotaLedger().usage(keyId).dayTokens - before).toBe(30);
    const trace = await latestTrace();
    expect(JSON.parse(trace.usageJson ?? '{}')).toMatchObject({ totalTokens: 10 });
  });

  it('refuses more samples than the bound and unknown options', async () => {
    const tooMany = await chat({ emberpath_telemetry: { stabilitySamples: 5 } });
    expect(tooMany.status).toBe(400);
    expect(await tooMany.text()).toContain('emberpath_telemetry');
    expect((await chat({ emberpath_telemetry: { activations: true } })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('reports failed samples without changing the answer', async () => {
    failSamples = true;
    const response = await chat({ emberpath_telemetry: { stabilitySamples: 2 } });
    expect(response.status).toBe(200);
    const body = await response.json() as { choices: Array<{ message: { content: string } }>; emberpath_cognitive_signals: Record<string, any> };
    expect(body.choices[0]!.message.content).toBe('Paris');
    expect(body.emberpath_cognitive_signals.signals.stability).toMatchObject({ status: 'unavailable', reason: 'samples_failed' });
  });

  it('reports reasoning tokens against the requested budget', async () => {
    const response = await chat({ reasoning: { max_tokens: 8 }, emberpath_telemetry: { reasoningBudget: true } });
    const envelope = (await response.json() as { emberpath_cognitive_signals: Record<string, any> }).emberpath_cognitive_signals;
    expect(envelope.signals.reasoningBudget).toMatchObject({ status: 'available', provenance: 'observed', value: { reasoningTokens: 2, budgetTokens: 8, budgetSource: 'reasoning.max_tokens', utilization: 0.25, outputTokens: 3 } });
    expect(envelope.signals).not.toHaveProperty('tokenLogprobs');
  });

  it('strips an empty options object and adds nothing', async () => {
    const response = await chat({ emberpath_telemetry: {} });
    expect(response.headers.get('x-emberpath-cognitive-signals')).toBeNull();
    expect(await response.json()).not.toHaveProperty('emberpath_cognitive_signals');
    expect(calls[0]!.body).not.toHaveProperty('emberpath_telemetry');
  });
});
