/** Why a relayed stream was cut: the client stopped taking data, or the stream outlived its limit. */
export type StreamCutReason = 'client_stalled' | 'stream_lifetime';

export class StreamCutError extends Error {
  constructor(readonly reason: StreamCutReason, limitMs: number) {
    super(reason === 'client_stalled' ? `Client took no data for ${limitMs} ms` : `Stream ran longer than ${limitMs} ms`);
    this.name = 'StreamCutError';
  }
}

export interface ClientStreamLimits {
  /** Longest the client may leave a relayed chunk untaken, in milliseconds; 0 means no limit. */
  stallTimeoutMs: number;
  /** Longest a relayed stream may run, in milliseconds; 0 means no limit. */
  maxLifetimeMs: number;
}

/**
 * Relay a stream to the client under the limits above. The provider's own timeout only
 * watches the provider (it pauses while the client is not reading), so a client that opens a
 * stream and stops reading would otherwise keep its provider slot for as long as it likes.
 * The stall timer runs only while a chunk is waiting for the client, never while the provider
 * is generating. A cut fails the client's stream and cancels the source, which releases the
 * provider slot and settles the trace.
 */
export function withClientStreamLimits(
  source: ReadableStream<Uint8Array>,
  limits: ClientStreamLimits,
  onCut?: (reason: StreamCutReason) => void,
): ReadableStream<Uint8Array> {
  if (limits.stallTimeoutMs <= 0 && limits.maxLifetimeMs <= 0) return source;
  const reader = source.getReader();
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  let client!: ReadableStreamDefaultController<Uint8Array>;
  const stopStallTimer = (): void => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = undefined;
  };
  const finish = (): void => {
    ended = true;
    stopStallTimer();
    if (lifetimeTimer) clearTimeout(lifetimeTimer);
    lifetimeTimer = undefined;
  };
  const cut = (reason: StreamCutReason, limitMs: number): void => {
    if (ended) return;
    finish();
    const error = new StreamCutError(reason, limitMs);
    try {
      client.error(error);
    } catch { /* already closed */ }
    void reader.cancel(error).catch(() => undefined);
    onCut?.(reason);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      client = controller;
      if (limits.maxLifetimeMs > 0) {
        lifetimeTimer = setTimeout(() => cut('stream_lifetime', limits.maxLifetimeMs), limits.maxLifetimeMs);
        lifetimeTimer.unref?.();
      }
    },
    async pull(controller) {
      // The client asked for more: it is reading.
      stopStallTimer();
      try {
        const { done, value } = await reader.read();
        if (ended) return;
        if (done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(value);
        if (limits.stallTimeoutMs > 0) {
          stallTimer = setTimeout(() => cut('client_stalled', limits.stallTimeoutMs), limits.stallTimeoutMs);
          stallTimer.unref?.();
        }
      } catch (error) {
        if (ended) return;
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}
