import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendSuperseded,
  normalizePrKey,
  ReviewApprovalStore,
  SUPERSEDED_CAP,
  type ApprovalRecord,
} from './review-approval-store.js';
import { ReviewApprovalService } from './review-approval.js';
import { fakeReviewGitHub } from '../test-support/fake-review-github.js';

const key = { owner: 'o', repo: 'r', prNumber: 7 };
let dir: string;

beforeEach(async () => {
  dir = join(tmpdir(), `helm-approval-store-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function record(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    ...key,
    productSlug: 'p',
    externalId: 'LEA-1',
    artifact: 'impl',
    headSha: 'a',
    lifecycle: 0,
    lifecycleStart: null,
    handledDeliveries: [],
    generation: 0,
    state: 'pending',
    reason: null,
    reviewedSha: null,
    pass: null,
    statusTarget: null,
    mirror: { dirty: false },
    superseded: [],
    foreignLabelComment: null,
    autoRequeues: 0,
    revision: 0,
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

describe('ReviewApprovalStore', () => {
  it.each([
    [{ owner: '..', repo: 'r', prNumber: 1 }],
    [{ owner: 'a/b', repo: 'r', prNumber: 1 }],
    [{ owner: 'o', repo: '..', prNumber: 1 }],
    [{ owner: 'o', repo: '.', prNumber: 1 }],
    [{ owner: 'o', repo: 'a/b', prNumber: 1 }],
    [{ owner: 'o', repo: 'r', prNumber: 0 }],
    [{ owner: 'o', repo: 'r', prNumber: 1.5 }],
  ])('rejects the unsafe key %j', async (unsafe) => {
    expect(normalizePrKey(unsafe)).toBeNull();
    await expect(new ReviewApprovalStore(dir).get(unsafe)).rejects.toThrow('Unsafe');
  });

  it('lowercases owner and repo, writing one file per PR and no temp files', async () => {
    const store = new ReviewApprovalStore(dir);
    await store.update({ owner: 'O', repo: 'R', prNumber: 7 }, () => ({
      record: record(),
      value: undefined,
    }));

    expect(await readdir(join(dir, 'o', 'r'))).toEqual(['7.json']);
    expect((await store.get(key))?.externalId).toBe('LEA-1');
  });

  it('serialises concurrent mutations of one record', async () => {
    const store = new ReviewApprovalStore(dir);
    await Promise.all(
      Array.from({ length: 25 }, () =>
        store.update(key, (current) => {
          const next = current ?? record();
          next.generation += 1;
          return { record: next, value: undefined };
        }),
      ),
    );

    expect((await store.get(key))?.generation).toBe(25);
  });

  it('keeps only the last superseded results', () => {
    const target = record();
    for (let generation = 1; generation <= SUPERSEDED_CAP + 5; generation += 1) {
      appendSuperseded(target, {
        generation,
        result: 'clean',
        reviewedSha: null,
        at: new Date(0).toISOString(),
      });
    }

    expect(target.superseded).toHaveLength(SUPERSEDED_CAP);
    expect(target.superseded[0]?.generation).toBe(6);
  });

  it('lists records per item and skips an unreadable file', async () => {
    const store = new ReviewApprovalStore(dir);
    await store.update(key, () => ({ record: record(), value: undefined }));
    await writeFile(join(dir, 'o', 'r', '8.json'), 'not json');

    expect(await store.listForItem('p', 'LEA-1')).toHaveLength(1);
    expect(await store.listForItem('p', 'LEA-2')).toEqual([]);
  });

  it('gives a generation one result: the first one', async () => {
    const github = fakeReviewGitHub();
    github.heads.set(7, 'a');
    const service = new ReviewApprovalService({ dataRoot: dir, github: github.client });
    const generation = await service.queuePass(key, {
      productSlug: 'p',
      externalId: 'LEA-1',
      artifact: 'impl',
      specialistId: 'reviewer-fanout',
      head: 'a',
      dedupeKey: 'a#0#sync',
    });

    await service.completePass(key, generation, { verdict: 'needs_fixes', reviewedSha: 'a' });
    const late = await service.completePass(key, generation, {
      verdict: 'clean',
      reviewedSha: 'a',
    });
    await service.whenIdle();

    expect(late).toEqual({ kind: 'superseded' });
    const stored = await service.getApproval(key);
    expect(stored).toMatchObject({ state: 'failure', reason: 'needs_fixes' });
    expect(stored?.superseded.map((entry) => entry.result)).toEqual(['clean']);
  });
});
