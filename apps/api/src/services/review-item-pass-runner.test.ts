import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ world: null as unknown }));
const mocks = vi.hoisted(() => ({
  runReviewItemPass: vi.fn(),
  dispatchStageHandler: vi.fn(),
  createRuntime: vi.fn(),
}));
vi.mock('./index.js', () => {
  const world = () => state.world as ReviewWorld;
  return {
    getItemStore: vi.fn(async () => world().itemStore),
    getJobStore: vi.fn(async () => world().jobStore),
    getProductRegistry: vi.fn(async () => world().products),
    getIssueTrackerAdapter: vi.fn(),
  };
});
vi.mock('./runtime-factory.js', () => ({ createRuntimeForProduct: mocks.createRuntime }));
vi.mock('@helm/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@helm/orchestrator')>()),
  runReviewItemPass: mocks.runReviewItemPass,
  dispatchStageHandler: mocks.dispatchStageHandler,
}));

import {
  createReviewWorld,
  EXTERNAL_ID,
  passResult,
  PR,
  reviewProduct,
  sha,
  type ReviewWorld,
} from '../test-support/review-item-harness.js';
import { runReviewPass } from './review-item-pass-runner.js';
import { ReviewItemService } from './review-items.js';

let world: ReviewWorld;

beforeEach(async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('GITHUB_TOKEN', 'test-token');
  mocks.dispatchStageHandler.mockReset();
  mocks.createRuntime.mockReset().mockReturnValue({ run: vi.fn() });
  world = await createReviewWorld();
  state.world = world;
});

afterEach(async () => {
  await world.cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('runReviewPass', () => {
  it('only ever runs the findings-only pass, on the exact range of the PR repo', async () => {
    mocks.runReviewItemPass.mockImplementation(async (params: { onReviewHead: OnHead }) => {
      await params.onReviewHead(sha('a'));
      return passResult({ pr: world.github.pull } as Parameters<typeof passResult>[0], 'escalated');
    });
    type OnHead = (head: string) => Promise<string>;
    const service = new ReviewItemService({
      github: world.github.client,
      approvals: world.approvals,
      runPass: runReviewPass,
      sleep: async () => {},
    });
    world.github.addLabel('writer');
    await service.handle(PR, { kind: 'label', senderLogin: 'writer' });
    await service.whenIdle();

    expect(mocks.runReviewItemPass).toHaveBeenCalledTimes(1);
    const params = mocks.runReviewItemPass.mock.calls[0]![0] as Record<string, unknown>;
    expect(params).toMatchObject({
      externalId: EXTERNAL_ID,
      codeRepo: reviewProduct.code_repos[1],
      branchName: 'fix/parser',
      prUrl: 'https://github.com/acme/tools/pull/7',
      target: { headSha: sha('a'), baseRef: 'main', baseSha: sha('0') },
      pr: { title: 'Fix the parser', body: 'Details' },
    });
    // Nothing that could remediate, push, move the item or write the ledger.
    for (const key of ['transition', 'onBeforeOwnPush', 'pushPatches', 'reviewLoopLedger']) {
      expect(params).not.toHaveProperty(key);
    }
    expect(mocks.dispatchStageHandler).not.toHaveBeenCalled();
    expect((await world.item())!.review.lastPass!.outcome).toBe('needs_fixes');
  });
});
