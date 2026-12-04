import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

const directory = mkdtempSync(join(tmpdir(), 'emberpath-adaptive-history-'));
vi.stubEnv('DATABASE_URL', 'file:' + join(directory, 'fixture.db'));
vi.stubEnv('HIVE_HOME', directory);
const { ensureSqliteSchema } = await import('../../src/storage/schema.js');
await ensureSqliteSchema();
const { prisma } = await import('../../src/storage/client.js');
const { loadProviderStats } = await import('../../src/routing/adaptive.js');

afterAll(async () => {
  await prisma.$disconnect();
  globalThis.__hiveRouterPrisma = undefined;
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it('keeps a quiet provider represented behind more than 5,000 newer traces', async () => {
  const now = Date.now();
  for (const id of ['busy', 'quiet']) {
    await prisma.provider.create({ data: { id, slug: id, name: id, kind: 'OLLAMA', baseUrl: 'http://provider.example.com' } });
  }
  const fixture = { method: 'POST', path: '/v1/responses', endpointKind: 'v1.responses', routeKey: 'history', decisionJson: '{}' };
  for (let page = 0; page < 10; page++) {
    await prisma.trace.createMany({ data: Array.from({ length: 501 }, (_, n) => ({
      ...fixture, requestId: `busy-${page}-${n}`, providerId: 'busy', startedAt: new Date(now - 30_000), durationMs: 20,
    })) });
  }
  await prisma.trace.createMany({ data: Array.from({ length: 6 }, (_, n) => ({
    ...fixture, requestId: `quiet-${n}`, providerId: 'quiet', startedAt: new Date(now - 90_000), durationMs: 100, usageJson: '{"total_tokens":12}',
  })) });
  const stats = await loadProviderStats(60);
  expect(stats.get('busy')).toMatchObject({ samples: 5000, avgLatencyMs: 20 });
  expect(stats.get('quiet')).toMatchObject({ samples: 6, successRate: 1, avgLatencyMs: 100, avgTotalTokens: 12 });
});
