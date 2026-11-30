import { getProviderAdapter } from '../providers/index.js';
import type { ProviderRuntime, RouteRequest } from '../providers/types.js';
import type { UsageSnapshot } from '../telemetry/tracing.js';
import { agreementScores, answerText, type Signal, type SignalSource, type StabilityValue, type SupplementalUsage } from '../telemetry/cognitive-signals.js';
import { getSemaphore } from './provider-guards.js';
import { deadlineReached } from './retry-budget.js';

interface SampleResult {
  text?: string;
  usage?: { snapshot: UsageSnapshot; estimated: boolean };
}

function sumUsage(results: SampleResult[]): SupplementalUsage {
  const total: SupplementalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: false };
  for (const result of results) {
    if (!result.usage) continue;
    const { snapshot, estimated } = result.usage;
    const input = snapshot.inputTokens ?? 0;
    const output = snapshot.outputTokens ?? 0;
    total.inputTokens += input;
    total.outputTokens += output;
    total.totalTokens += snapshot.totalTokens ?? input + output;
    total.estimated ||= estimated || snapshot.totalTokens === undefined;
  }
  return total;
}

/**
 * Draw `count` extra answers to the same request from the provider that answered it, and
 * score how well all answers agree. Samples take the provider's concurrency slots like any
 * request but never touch its circuit breaker or failover, and never change the answer the
 * client gets. A sample that fails or cannot start is counted, not retried.
 */
export async function runStabilitySamples(input: {
  route: RouteRequest;
  provider: ProviderRuntime;
  primaryText: string | undefined;
  count: number;
  deadlineMs: number;
  source: SignalSource;
  estimate: (responseBody: string) => UsageSnapshot;
}): Promise<{ signal: Signal<StabilityValue>; usage: SupplementalUsage }> {
  const adapter = getProviderAdapter(input.provider.kind);
  const semaphore = getSemaphore(input.provider);
  const sample = async (): Promise<SampleResult> => {
    if (input.route.signal?.aborted || deadlineReached(input.deadlineMs)) return {};
    try {
      await semaphore.acquire(input.route.signal);
    } catch {
      return {};
    }
    try {
      const execution = await adapter.execute(input.route, input.provider);
      const traced = execution.tracePromise ? await execution.tracePromise : undefined;
      const body = traced ? traced.responseBody ?? '' : await execution.response.text();
      const reported = execution.usage ?? traced?.usage;
      // A failed sample may still have cost tokens; bill what the provider reports, else an estimate.
      const usage = { snapshot: reported ?? input.estimate(body), estimated: reported === undefined };
      if (!execution.response.ok || traced?.errored) return { usage };
      let payload: unknown;
      try {
        payload = JSON.parse(body) as unknown;
      } catch {
        return { usage };
      }
      const text = answerText(payload);
      return text === undefined ? { usage } : { text, usage };
    } catch {
      return {};
    } finally {
      semaphore.release();
    }
  };

  const results = await Promise.all(Array.from({ length: input.count }, sample));
  const usage = sumUsage(results);
  const samples = results.flatMap((result) => (result.text !== undefined ? [result.text] : []));
  const answers = input.primaryText !== undefined ? [input.primaryText, ...samples] : samples;
  const scores = agreementScores(answers);
  if (!scores) {
    return {
      usage,
      signal: {
        status: 'unavailable',
        provenance: 'observed',
        source: input.source,
        reason: 'samples_failed',
        detail: `${samples.length} of ${input.count} extra samples returned an answer; at least two answers are needed`,
      },
    };
  }
  return {
    usage,
    signal: {
      status: 'available',
      provenance: 'observed',
      source: input.source,
      value: { samplesRequested: input.count, samplesCompleted: samples.length, comparedResponses: answers.length, ...scores, usage },
    },
  };
}
