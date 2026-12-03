// Identity administration through the console, for an operator who is an Oathweave user: Emberpath
// exchanges that person's token (RFC 8693) and calls Oathweave with the result, never with its own
// client token, and makes no call at all when the exchange is refused. An OS-mode operator's calls
// keep using the client token, with the operator named for Oathweave's audit trail.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { SignJWT } from 'jose';
import { loopbackTls } from '../fixtures/loopback-tls.js';

const clientSecret = 'synthetic-router-client-secret-0123456789';
const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';

/** The fake Oathweave: what it saw, and how it answers the next exchange. */
const seen = {
  tokenForms: [] as URLSearchParams[],
  api: [] as Array<{ method: string; url: string; headers: IncomingHttpHeaders }>,
  logouts: [] as string[],
};
let exchangeAnswer: { status: number; body: Record<string, unknown> } | 'issue' = 'issue';
const refusedTokens = new Set<string>();
let signIns = 0;
let delegated = 0;

const tls = loopbackTls();
const server: Server = createServer({ cert: tls.cert, key: tls.key }, (request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    const url = new URL(request.url ?? '/', 'https://127.0.0.1');
    const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(JSON.stringify(body));
    };
    const bearer = String(request.headers.authorization ?? '').replace(/^Bearer /u, '');
    if (url.pathname === '/api/v1/auth/login') return answer(200, { accessToken: 'synthetic-login-token', expiresIn: 900 });
    if (url.pathname === '/api/v1/oauth/authorize') {
      const redirect = new URL(url.searchParams.get('redirect_uri') ?? 'https://console.example.com/api/auth/oidc/callback');
      redirect.searchParams.set('code', 'synthetic-code');
      redirect.searchParams.set('state', url.searchParams.get('state') ?? '');
      return answer(302, {}, { location: redirect.toString() });
    }
    if (url.pathname === '/api/v1/oauth/token') {
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      seen.tokenForms.push(form);
      const grant = form.get('grant_type');
      if (grant === 'authorization_code') {
        signIns += 1;
        return answer(200, { access_token: `synthetic-person-access-${signIns}`, refresh_token: `synthetic-person-refresh-${signIns}`, token_type: 'Bearer', expires_in: 900 });
      }
      if (grant === 'refresh_token') return answer(200, { access_token: `refreshed-of-${form.get('refresh_token')}`, refresh_token: 'synthetic-rotated-refresh', token_type: 'Bearer', expires_in: 900 });
      if (grant === 'client_credentials') return answer(200, { access_token: 'synthetic-client-token', token_type: 'Bearer', expires_in: 300 });
      if (grant === EXCHANGE) {
        if (exchangeAnswer !== 'issue') return answer(exchangeAnswer.status, exchangeAnswer.body);
        delegated += 1;
        return answer(200, { access_token: `synthetic-delegated-token-${delegated}`, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', token_type: 'Bearer', expires_in: 300 });
      }
      return answer(400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname === '/api/v1/oauth/userinfo') return answer(200, { sub: 'person-subject', preferred_username: 'admin', name: 'Operator', roles: ['SUPER_ADMIN'], permissions: ['iam:users:read', 'iam:users:write'] });
    if (url.pathname === '/api/v1/auth/logout') {
      seen.logouts.push(bearer);
      return answer(200, { success: true });
    }
    seen.api.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers });
    if (refusedTokens.has(bearer)) return answer(401, { error: 'INVALID_TOKEN' });
    return answer(200, { ok: true, users: [], serviceAccounts: [], systemUsers: [] });
  });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;

const directory = mkdtempSync(join(tmpdir(), 'emberpath-operator-exchange-'));
const secret = randomBytes(48).toString('hex');
vi.stubEnv('DATABASE_URL', 'file:' + join(directory, 'router.db'));
vi.stubEnv('HIVE_HOME', directory);
vi.stubEnv('DATA_DIR', directory);
vi.stubEnv('TRACE_DIR', join(directory, 'traces'));
vi.stubEnv('HIVE_ROUTER_SECRET', secret);
vi.stubEnv('HIVE_ROUTER_ADMIN_USERS', 'admin');
vi.stubEnv('HIVE_ROUTER_AUTH_MODE', 'iam-oidc');
vi.stubEnv('EMBERPATH_PASSWORD_RELAY', 'true');
vi.stubEnv('HIVE_IAM_INTERNAL_URL', baseUrl);
vi.stubEnv('HIVEMEM_INTERNAL_URL', baseUrl);
vi.stubEnv('HIVE_ROUTER_IAM_CA_CERT_PATH', tls.caPath);
vi.stubEnv('HIVEMEM_CA_CERT_PATH', tls.caPath);
vi.stubEnv('HIVE_ROUTER_IAM_CLIENT_SECRET', clientSecret);
vi.stubEnv('HIVE_ROUTER_IAM_PROXY_SCOPES', 'iam:users:read iam:users:write iam:sa:read iam:sa:write');
vi.stubEnv('HIVE_ROUTER_MEMORY_PROXY_TOKEN', 'synthetic-memory-proxy-token');

const { ensureSqliteSchema } = await import('../../src/storage/schema.js');
await ensureSqliteSchema();
const { prisma } = await import('../../src/storage/client.js');
const { createAdminApp } = await import('../../src/admin/app.js');
const app = createAdminApp();

const jsonRequest = (cookie: string, body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { cookie, 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});
/** The session cookie a response sets (re-authentication first clears the old one). */
const cookieOf = (response: Response) => response.headers.getSetCookie().map((value) => value.split(';')[0]!).filter((value) => value.length > 'hive_router_admin='.length).at(-1) ?? '';
const exchanges = () => seen.tokenForms.filter((form) => form.get('grant_type') === EXCHANGE);
const clientTokenRequests = () => seen.tokenForms.filter((form) => form.get('grant_type') === 'client_credentials');
const bearerOf = (entry: { headers: IncomingHttpHeaders }) => String(entry.headers.authorization);
const reset = () => { seen.tokenForms.length = 0; seen.api.length = 0; seen.logouts.length = 0; };

let cookie = '';

beforeAll(async () => {
  const signIn = await app.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'synthetic-password' }) });
  expect(signIn.status).toBe(200);
  cookie = cookieOf(signIn);
});
afterAll(async () => {
  vi.useRealTimers();
  server.close();
  await prisma.$disconnect();
  globalThis.__hiveRouterPrisma = undefined;
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
  tls.cleanup();
});

describe('an operator signed in through Oathweave', () => {
  it('keeps the Oathweave session of the sign-in on the server, not in the cookie', async () => {
    // Only the password sign-in's own session is ended; the one opened with Emberpath's client stays.
    await vi.waitFor(() => expect(seen.logouts).toEqual(['synthetic-login-token']));
    const session = Buffer.from(cookie.split('=')[1]!.split('.')[1]!, 'base64url').toString('utf8');
    expect(session).not.toContain('synthetic-person');
    expect(JSON.parse(session)).toMatchObject({ authMode: 'iam-oidc', iamSub: 'person-subject' });
  });

  it('exchanges the person\'s token and calls Oathweave with the result, never with the client token', async () => {
    reset();
    const read = await app.request('/api/iam/users?limit=5', { headers: { cookie, 'x-hive-operator': JSON.stringify({ id: 'forged', authMode: 'os' }) } });
    expect(read.status).toBe(200);
    const write = await app.request('/api/iam/users', jsonRequest(cookie, { username: 'new-user' }));
    expect(write.status).toBe(200);

    expect(exchanges()).toHaveLength(1);
    expect(Object.fromEntries(exchanges()[0]!)).toEqual({
      grant_type: EXCHANGE,
      client_id: 'hive-router',
      client_secret: clientSecret,
      subject_token: 'synthetic-person-refresh-1',
      subject_token_type: 'urn:ietf:params:oauth:token-type:refresh_token',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      audience: 'oathweave',
      scope: 'iam:users:read iam:users:write iam:sa:read iam:sa:write',
    });
    expect(seen.api.map((entry) => `${entry.method} ${entry.url}`)).toEqual(['GET /api/v1/users?limit=5', 'POST /api/v1/users']);
    for (const entry of seen.api) {
      expect(bearerOf(entry)).toBe('Bearer synthetic-delegated-token-1');
      // The person is in the token; nothing the browser or Emberpath says about them is sent.
      expect(entry.headers['x-hive-operator']).toBeUndefined();
      expect(entry.headers.cookie).toBeUndefined();
    }
    expect(clientTokenRequests()).toHaveLength(0);
  });

  it('uses the exchanged token for actor lifecycle writes too', async () => {
    const user = await prisma.adminUser.findUniqueOrThrow({ where: { username: 'admin' } });
    await prisma.actorEnrollment.create({ data: { actorId: 'agent-1', ownerId: user.id, requestHash: 'synthetic', requestJson: '{}', iamId: 'sa-1', memoryId: 'agent-1', status: 'active' } });
    reset();
    const response = await app.request('/api/hive/actors/agent-1/disable', jsonRequest(cookie, {}));
    expect(response.status).toBeLessThan(500);
    const disable = seen.api.find((entry) => entry.method === 'PATCH' && entry.url === '/api/v1/service-accounts/sa-1');
    expect(disable, JSON.stringify(seen.api.map((entry) => `${entry.method} ${entry.url}`))).toBeDefined();
    expect(bearerOf(disable!)).toBe('Bearer synthetic-delegated-token-1');
    expect(disable!.headers['x-hive-operator']).toBeUndefined();
    // Every write went out as the person; the client token only read.
    for (const entry of seen.api.filter((call) => call.url.startsWith('/api/v1/') && bearerOf(call) === 'Bearer synthetic-client-token')) expect(entry.method).toBe('GET');
  });

  it('fails closed when Oathweave refuses the exchange: nothing is sent, least of all with the client token', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Oathweave stops accepting the token in hand (as when it ends the session); Emberpath drops it.
    refusedTokens.add('synthetic-delegated-token-1');
    expect((await app.request('/api/iam/users', { headers: { cookie } })).status).toBe(401);
    exchangeAnswer = { status: 400, body: { error: 'unauthorized_client', error_description: 'Client is not authorized for token exchange' } };
    reset();

    for (const request of [{ headers: { cookie } }, jsonRequest(cookie, { username: 'new-user' })]) {
      const response = await app.request('/api/iam/users', request);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: 'IAM_OPERATOR_TOKEN_REFUSED', reason: 'unauthorized_client' });
    }
    const lifecycle = await app.request('/api/hive/actors/agent-1/rotate', jsonRequest(cookie, {}));
    expect(lifecycle.status).toBeGreaterThanOrEqual(400);

    // One exchange was tried; the refusal is remembered for a moment instead of asked per request.
    expect(exchanges()).toHaveLength(1);
    expect(seen.api.filter((entry) => entry.method !== 'GET')).toEqual([]);
    expect(seen.api.filter((entry) => entry.url.startsWith('/api/v1/users'))).toEqual([]);
    expect(seen.api.filter((entry) => bearerOf(entry) !== 'Bearer synthetic-client-token')).toEqual([]);
  });

  it('asks for a new sign-in when Oathweave no longer accepts the person\'s token, and holds it no longer', async () => {
    vi.setSystemTime(Date.now() + 6_000);
    exchangeAnswer = { status: 400, body: { error: 'invalid_request', error_description: 'subject_token is invalid, expired or revoked' } };
    reset();
    const first = await app.request('/api/iam/users', jsonRequest(cookie, { username: 'new-user' }));
    expect(first.status).toBe(403);
    expect(await first.json()).toMatchObject({ error: 'STEP_UP_REQUIRED', reason: 'IAM_SESSION_REQUIRED' });
    // The subject is gone: later requests do not even ask Oathweave.
    vi.setSystemTime(Date.now() + 6_000);
    exchangeAnswer = 'issue';
    const second = await app.request('/api/iam/users', { headers: { cookie } });
    expect(second.status).toBe(403);
    expect(await second.json()).toMatchObject({ error: 'STEP_UP_REQUIRED', reason: 'IAM_SESSION_REQUIRED' });
    expect(exchanges()).toHaveLength(1);
    expect(seen.api).toEqual([]);
    expect(clientTokenRequests()).toHaveLength(0);
  });

  it('works again after the operator signs in again, with the new Oathweave session', async () => {
    reset();
    const again = await app.request('/api/auth/reauthenticate', jsonRequest(cookie, { password: 'synthetic-password' }));
    expect(again.status).toBe(200);
    cookie = cookieOf(again);
    const write = await app.request('/api/iam/users', jsonRequest(cookie, { username: 'new-user' }));
    expect(write.status).toBe(200);
    expect(exchanges().map((form) => form.get('subject_token'))).toEqual(['synthetic-person-refresh-2']);
    expect(bearerOf(seen.api.at(-1)!)).toBe('Bearer synthetic-delegated-token-2');
  });

  it('ends the Oathweave session when the operator signs out', async () => {
    reset();
    expect((await app.request('/api/auth/logout', jsonRequest(cookie, {}))).status).toBe(200);
    await vi.waitFor(() => expect(seen.logouts).toHaveLength(1));
    expect(seen.logouts[0]).toMatch(/^synthetic-person-access-2$|^refreshed-of-synthetic-person-refresh-2$/);
    // The admin session is over, and so is what it held.
    expect((await app.request('/api/iam/users', { headers: { cookie } })).status).toBe(401);
    expect(exchanges()).toHaveLength(0);
  });
});

describe('an operator signed in with an OS account', () => {
  it('uses the client token and names the operator for the audit trail, without any exchange', async () => {
    const user = await prisma.adminUser.findUniqueOrThrow({ where: { username: 'admin' } });
    await prisma.adminSession.create({ data: { sessionId: 'os-session', userId: user.id, expiresAt: new Date(Date.now() + 600_000) } });
    const osCookie = 'hive_router_admin=' + await new SignJWT({ sid: 'os-session', username: 'admin', roles: ['router-admin'], permissions: ['*'], authMode: 'os' })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(user.id).setIssuedAt().setExpirationTime('10m').sign(new TextEncoder().encode(secret));
    reset();
    const write = await app.request('/api/iam/users', jsonRequest(osCookie, { username: 'new-user' }, { 'x-hive-operator': JSON.stringify({ id: 'forged', authMode: 'iam-oidc', iamSubject: 'someone-else' }) }));
    expect(write.status).toBe(200);
    expect(exchanges()).toHaveLength(0);
    const call = seen.api.at(-1)!;
    expect(bearerOf(call)).toBe('Bearer synthetic-client-token');
    const operator = JSON.parse(String(call.headers['x-hive-operator'])) as Record<string, unknown>;
    expect(operator).toMatchObject({ id: user.id, sessionId: 'os-session', authMode: 'os' });
    expect(operator['iamSubject']).toBeUndefined();
  });
});
