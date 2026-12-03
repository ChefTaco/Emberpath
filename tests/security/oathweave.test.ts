import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Hono } from 'hono';
import { OATHWEAVE_JWKS_MAX_BYTES } from '@hivemagnus/hive-common/oathweave';
import { createOathweaveVerifier } from '../../src/security/admin-identity.js';
import { requireAdminAuth } from '../../src/security/admin-auth.js';
import { prisma } from '../../src/storage/client.js';
import type { AppVariables } from '../../src/types/app.js';

describe('Oathweave resource authentication', () => {
  let keys: Awaited<ReturnType<typeof generateKeyPair>>;
  const config = {
    issuer: 'https://identity.example.com',
    jwksUrl: 'https://identity.example.com/jwks',
    userinfoUrl: 'https://identity.example.com/userinfo',
    audience: 'emberpath',
  };
  beforeAll(async () => {
    keys = await generateKeyPair('RS256');
  });
  async function fixture(
    audience: string | string[] = 'emberpath',
    permissions = ['router:providers:read'],
    lifetime = '5m',
  ) {
    return new SignJWT({
      actorType: 'USER',
      sessionId: 'fake-session',
      clientId: 'hivexui-emberpath',
      permissions,
      roles: ['SUPER_ADMIN'],
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(config.issuer)
      .setSubject('fake-user')
      .setAudience(audience)
      .setIssuedAt()
      .setJti('fake-jti')
      .setExpirationTime(lifetime)
      .sign(keys.privateKey);
  }
  async function verifier(response: Response) {
    const request = vi.fn<typeof fetch>().mockResolvedValue(response);
    const verify = createOathweaveVerifier(config, {
      keys: createLocalJWKSet({
        keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'test' }],
      }),
      fetch: request,
    });
    return { verify, request };
  }
  it('retains exact permissions without promoting identity roles', async () => {
    const { verify } = await verifier(
      Response.json({ sub: 'fake-user', name: 'Test User' }),
    );
    const result = await verify(await fixture());
    expect(result.permissions).toEqual(['router:providers:read']);
    expect(result.authenticatedAt).toBeUndefined();
  });
  it('rejects another resource before sending the bearer anywhere', async () => {
    const { verify, request } = await verifier(
      Response.json({ sub: 'fake-user' }),
    );
    await expect(verify(await fixture('hivemem'))).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
  it('rejects revoked sessions, identity mismatch and offline identity services', async () => {
    for (const response of [
      new Response('', { status: 401 }),
      Response.json({ sub: 'other-user' }),
      new Response('', { status: 503 }),
    ]) {
      const { verify } = await verifier(response);
      await expect(verify(await fixture())).rejects.toThrow();
    }
  });
  it('rejects multi-resource audiences and excessive token lifetimes before online validation', async () => {
    const { verify, request } = await verifier(
      Response.json({ sub: 'fake-user' }),
    );
    await expect(
      verify(await fixture(['emberpath', 'hivemem'])),
    ).rejects.toThrow();
    await expect(
      verify(await fixture('emberpath', [], '1h')),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
  it('does not allow cleartext identity endpoints', () => {
    expect(() =>
      createOathweaveVerifier({
        ...config,
        jwksUrl: 'http://identity.example.com/jwks',
      }),
    ).toThrow();
  });

  describe('the key set fetched from OATHWEAVE_JWKS_URL', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    async function keySet() {
      return { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'test', alg: 'RS256', use: 'sig' }] };
    }
    /** The identity service: `jwks()` answers the key set, userinfo confirms the session. */
    function identityService(jwks: () => Response) {
      return vi.fn<typeof fetch>(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === config.jwksUrl) return jwks();
        if (url === config.userinfoUrl) return Response.json({ sub: 'fake-user', name: 'Test User' });
        throw new Error('Unexpected outbound request to ' + url);
      });
    }
    /** Key-set answers that must never be trusted: a valid set that is too large, and three that are no key set. */
    async function refusedAnswers(): Promise<Array<[string, () => Response]>> {
      const oversized = JSON.stringify({ ...(await keySet()), padding: 'x'.repeat(OATHWEAVE_JWKS_MAX_BYTES) });
      return [
        ['oversized', () => new Response(oversized, { headers: { 'content-type': 'application/json' } })],
        ['not JSON', () => new Response('<html>Bad gateway</html>', { headers: { 'content-type': 'text/html' } })],
        ['keys that are no list', () => Response.json({ keys: 'none' })],
        ['a list of non-keys', () => Response.json({ keys: ['not-a-key'] })],
      ];
    }

    it('verifies a token against a key set of ordinary size', async () => {
      const jwks = await keySet();
      const request = identityService(() => Response.json(jwks));
      const result = await createOathweaveVerifier(config, { fetch: request })(await fixture());
      expect(result).toMatchObject({ subject: 'fake-user', sessionId: 'fake-session' });
    });

    it('refuses the token as keys unavailable when the answer is oversized or no key set', async () => {
      for (const [name, answer] of await refusedAnswers()) {
        const request = identityService(answer);
        const failure = await createOathweaveVerifier(config, { fetch: request })(await fixture()).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure, name).toMatchObject({ name: 'OathweaveError', reason: 'jwks_unavailable', status: 503 });
        // The bearer was not sent on to the session check.
        expect(request.mock.calls.map(([input]) => String(input)), name).toEqual([config.jwksUrl]);
      }
    });

    it('answers 401 on the admin API while the key set is refused, and serves the request once it is valid', async () => {
      vi.stubEnv('OATHWEAVE_ISSUER', config.issuer);
      vi.stubEnv('OATHWEAVE_JWKS_URL', config.jwksUrl);
      vi.stubEnv('OATHWEAVE_USERINFO_URL', config.userinfoUrl);
      vi.stubEnv('EMBERPATH_OATHWEAVE_IDENTITIES_JSON', JSON.stringify([{ issuer: config.issuer, subject: 'fake-user', localId: 'existing-user' }]));
      vi.spyOn(prisma.adminUser, 'findUnique').mockResolvedValue({
        id: 'existing-user', username: 'existing-operator', displayName: 'Existing operator',
        passwordHash: '!externally-managed', createdAt: new Date(), updatedAt: new Date(),
      });
      const jwks = await keySet();
      let answer: () => Response = () => Response.json(jwks);
      vi.spyOn(globalThis, 'fetch').mockImplementation(identityService(() => answer()));
      const app = new Hono<{ Variables: AppVariables }>();
      app.get('/api/test', requireAdminAuth, (c) => c.json({ id: c.get('adminUser')?.id }));
      const headers = { Authorization: 'Bearer ' + (await fixture()) };

      for (const [name, refused] of await refusedAnswers()) {
        answer = refused;
        const response = await app.request('/api/test', { headers });
        expect(response.status, name).toBe(401);
        expect(await response.json(), name).toEqual({ error: 'Unauthorized' });
      }
      answer = () => Response.json(jwks);
      const response = await app.request('/api/test', { headers });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: 'existing-user' });
    });
  });
});
