import { describe, expect, it } from 'vitest';
import { redactHeaders, shouldCopyResponseHeader, shouldForwardClientHeader } from '../../src/security/headers.js';

describe('security/headers', () => {
  it.each(['X-Client-Secret', 'x-agent-token', 'X-Custom-Credential', 'x-password', 'api-key', 'x-goog-api-key'])('keeps %s out of providers and traces', (name) => {
    expect(shouldForwardClientHeader(name)).toBe(false);
    expect(redactHeaders({ [name]: 'dummy-sensitive-value' })).toEqual({ [name]: '[redacted]' });
  });

  it('redacts secrets before trace persistence', () => {
    expect(redactHeaders({
      authorization: 'Bearer client-secret',
      'x-api-key': 'sk-test',
      accept: 'application/json',
    })).toEqual({
      authorization: '[redacted]',
      'x-api-key': '[redacted]',
      accept: 'application/json',
    });
  });

  it('does not forward caller credentials or spoofable proxy headers upstream', () => {
    expect(shouldForwardClientHeader('authorization')).toBe(false);
    expect(shouldForwardClientHeader('cookie')).toBe(false);
    expect(shouldForwardClientHeader('x-forwarded-for')).toBe(false);
    expect(shouldForwardClientHeader('accept')).toBe(true);
  });

  it('keeps suite-internal execution and retry headers out of providers', () => {
    for (const name of ['x-hive-execution', 'X-Hive-Execution', 'x-hive-retry']) expect(shouldForwardClientHeader(name), name).toBe(false);
    expect(shouldForwardClientHeader('x-request-id')).toBe(true);
  });

  it('forwards only known client headers to providers by default', () => {
    for (const name of ['Accept', 'Content-Type', 'User-Agent', 'Idempotency-Key', 'traceparent', 'OpenAI-Beta', 'OpenAI-Organization', 'anthropic-version', 'anthropic-beta', 'HTTP-Referer', 'X-Title', 'x-stainless-lang', 'x-request-id', 'session_id', 'conversation_id', 'originator']) {
      expect(shouldForwardClientHeader(name), name).toBe(true);
    }
    // Headers a proxy or identity layer in front of the gateway adds, and anything unknown.
    for (const name of ['x-auth-request-user', 'x-authentik-username', 'x-internal-tenant', 'origin', 'referer', 'sec-fetch-site', 'x-custom']) {
      expect(shouldForwardClientHeader(name), name).toBe(false);
    }
  });

  it('forwards extra names the operator lists, but never a credential or proxy header', () => {
    const policy = { mode: 'allowlist' as const, extra: new Set(['x-custom', 'authorization', 'x-forwarded-for', 'x-hive-execution']) };
    expect(shouldForwardClientHeader('X-Custom', policy)).toBe(true);
    for (const name of ['authorization', 'x-forwarded-for', 'x-hive-execution', 'x-other']) expect(shouldForwardClientHeader(name, policy), name).toBe(false);
  });

  it('forwards everything but the never-forwarded headers in passthrough mode', () => {
    const policy = { mode: 'passthrough' as const };
    for (const name of ['x-custom', 'origin', 'x-auth-request-user']) expect(shouldForwardClientHeader(name, policy), name).toBe(true);
    for (const name of ['authorization', 'cookie', 'x-api-key', 'x-forwarded-for', 'host', 'x-hive-execution', 'x-hive-routing-trait', 'connection']) {
      expect(shouldForwardClientHeader(name, policy), name).toBe(false);
    }
  });

  it('does not relay upstream cookies to API clients', () => {
    expect(shouldCopyResponseHeader('set-cookie')).toBe(false);
    expect(shouldCopyResponseHeader('transfer-encoding')).toBe(false);
    expect(shouldCopyResponseHeader('content-type')).toBe(true);
  });
});
