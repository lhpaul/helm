import { mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/index.js')>();
  return {
    ...real,
    getProductRegistry: vi.fn().mockResolvedValue([{ product: { slug: 'p', name: 'P' } }]),
    getItemStore: vi.fn().mockResolvedValue({
      get: vi.fn().mockResolvedValue({ externalId: 'LEA-1', productSlug: 'p' }),
    }),
  };
});

import { app } from '../app.js';
import { ReviewApprovalService } from '../services/review-approval.js';
import { fakeReviewGitHub } from '../test-support/fake-review-github.js';
import { TEST_API_TOKEN } from '../test-support/operator-token.js';

const authorization = `Bearer ${TEST_API_TOKEN}`;
const get = (path: string) => app.request(path, { headers: { authorization } });
let dataRoot: string;

beforeEach(async () => {
  dataRoot = join(tmpdir(), `helm-approvals-route-${randomUUID()}`);
  await mkdir(dataRoot, { recursive: true });
  process.env.HELM_DATA_DIR = dataRoot;
});

afterEach(async () => {
  delete process.env.HELM_DATA_DIR;
  await rm(dataRoot, { recursive: true, force: true });
});

async function seed(): Promise<void> {
  const github = fakeReviewGitHub();
  github.heads.set(7, 'sha-a');
  const service = new ReviewApprovalService({ dataRoot, github: github.client });
  const key = { owner: 'o', repo: 'r', prNumber: 7 };
  const generation = await service.queuePass(key, {
    productSlug: 'p',
    externalId: 'LEA-1',
    artifact: 'impl',
    specialistId: 'reviewer-fanout',
    head: 'sha-a',
    dedupeKey: 'sha-a#key',
  });
  await service.completePass(key, generation, { verdict: 'clean', reviewedSha: 'sha-a' });
  await service.whenIdle();
}

describe('GET /api/approvals/:owner/:repo/:number', () => {
  it('requires the operator token', async () => {
    expect((await app.request('/api/approvals/o/r/7')).status).toBe(401);
  });

  it.each(['/api/approvals/o/r/0', '/api/approvals/o/r/x', '/api/approvals/a.b/r/1'])(
    'rejects %s',
    async (path) => {
      expect((await get(path)).status).toBe(400);
    },
  );

  it('answers 404 without a record', async () => {
    expect((await get('/api/approvals/o/r/7')).status).toBe(404);
  });

  it('returns the record fields only', async () => {
    await seed();

    const res = await get('/api/approvals/O/R/7');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      state: 'success',
      reason: null,
      headSha: 'sha-a',
      reviewedSha: 'sha-a',
      generation: 1,
      updatedAt: expect.any(String),
    });
  });
});

describe('item view', () => {
  it("includes the approval records of the item's PRs", async () => {
    await seed();

    const res = await get('/api/products/p/items/LEA-1');

    expect(await res.json()).toMatchObject({
      externalId: 'LEA-1',
      approvals: [{ prNumber: 7, artifact: 'impl', state: 'success', reviewedSha: 'sha-a' }],
    });
  });
});
