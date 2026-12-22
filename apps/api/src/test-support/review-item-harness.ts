/**
 * Review items (#174) against real stores and the real approval service. Only
 * GitHub, the pass itself and the clock are fakes. Test files mock
 * `services/index.js` so that its store accessors return `world`.
 */
import { mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReviewApproval, ReviewItemPassResult } from '@helm/orchestrator';
import type { Product } from '@helm/shared';
import {
  latestApplication,
  type LabelEvent,
  type PullRequestState,
  type ReviewItemGitHubClient,
} from '../services/github-review.js';
import { ItemStore } from '../services/item-store.js';
import { JobStore } from '../services/job-store.js';
import {
  installReviewApprovalService,
  ReviewApprovalService,
} from '../services/review-approval.js';
import {
  installReviewItemService,
  REVIEW_LABEL,
  reviewItemExternalId,
  ReviewItemService,
  type ReviewTrigger,
  type RunReviewPassInput,
} from '../services/review-items.js';
import type { ReviewItem } from '../services/types.js';
import { fakeReviewGitHub } from './fake-review-github.js';

export const HELM_LOGIN = 'helm-operator';
export const PR = { owner: 'acme', repo: 'tools', prNumber: 7 };
export const EXTERNAL_ID = reviewItemExternalId(PR);
const READY = 'tools#7';

/** `acme/tools` is deliberately not the primary repo. */
export const reviewProduct = {
  product: { slug: 'p', name: 'P' },
  issue_tracker: { provider: 'github_projects', org: 'acme', project_number: 1 },
  code_repos: [
    { url: 'https://github.com/acme/main-app', default_branch: 'main', role: 'app' },
    { url: 'https://github.com/Acme/Tools', default_branch: 'main', role: 'tools' },
  ],
  knowledge_repo: { url: 'https://github.com/acme/knowledge', default_branch: 'main' },
  specialists: { 'spec-writer': { runtime: 'claude_code', model: 'm' } },
  workflow: { readiness_gate: 'skip', final_stage: 'released' },
} as unknown as Product;

export const sha = (letter: string): string => letter.repeat(40);

type Read = 'pull' | 'events' | 'permission' | 'comments';

/** A PR with its label history, on top of the approval marker's fake. */
function fakePullRequest() {
  const base = fakeReviewGitHub({ login: HELM_LOGIN });
  const pull: PullRequestState = {
    prNumber: PR.prNumber,
    open: true,
    title: 'Fix the parser',
    body: 'Details',
    htmlUrl: 'https://github.com/acme/tools/pull/7',
    headRef: 'fix/parser',
    headSha: sha('a'),
    headRepo: 'acme/tools',
    baseRef: 'main',
    baseSha: sha('0'),
    baseRepo: 'acme/tools',
    labels: [],
    updatedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
  };
  const events: LabelEvent[] = [];
  const permissions = new Map<string, string>([['writer', 'write']]);
  const commentBodies: string[] = [];
  const failing = new Set<Read>();
  const permissionReads: string[] = [];
  let nextEventId = 100;
  base.heads.set(PR.prNumber, pull.headSha);

  const touch = () => {
    nextEventId += 1;
    pull.updatedAt = new Date(Date.UTC(2026, 0, 1) + nextEventId * 1000).toISOString();
  };
  const record = (action: LabelEvent['action'], actor: string) => {
    touch();
    events.push({ eventId: nextEventId, action, actor, createdAt: pull.updatedAt });
    return nextEventId;
  };
  const read = (kind: Read) => {
    if (failing.has(kind)) throw new Error(`${kind} unavailable`);
  };

  const world = {
    base,
    pull,
    events,
    permissions,
    commentBodies,
    failing,
    permissionReads,
    /** The events API lags: only the first `n` events show. */
    visibleEvents: Infinity,
    /** Runs right after Helm's own label call, before it reads the events. */
    afterHelmLabels: null as (() => void) | null,
    /** Seconds pass on GitHub's clock. */
    advance(seconds: number): void {
      nextEventId += seconds;
    },
    addLabel(actor: string): number {
      if (!pull.labels.includes(REVIEW_LABEL)) pull.labels.push(REVIEW_LABEL);
      return record('labeled', actor);
    },
    removeLabel(actor: string): void {
      pull.labels = pull.labels.filter((label) => label !== REVIEW_LABEL);
      record('unlabeled', actor);
    },
    push(head: string): void {
      touch();
      pull.headSha = head;
      base.heads.set(PR.prNumber, head);
    },
    /** `updated_at` in the payload of the last event of this kind. */
    announcedAt(kind: string): string {
      const action = kind === 'label' ? 'labeled' : kind;
      return events.filter((event) => event.action === action).at(-1)?.createdAt ?? pull.updatedAt;
    },
    ready: () => base.labels.has(READY),
    refusals: () => [...base.comments.keys()].filter((key) => key.includes('review-refused')),
  };

  const client: ReviewItemGitHubClient = {
    ...base.client,
    async addLabel(owner, repo, prNumber, label) {
      if (label !== REVIEW_LABEL) return base.client.addLabel(owner, repo, prNumber, label);
      if (failing.has('pull')) throw new Error('unavailable');
      base.calls.push('addLabel:helm:review');
      world.addLabel(HELM_LOGIN);
      world.afterHelmLabels?.();
    },
    async removeLabel(owner, repo, prNumber, label) {
      if (label !== REVIEW_LABEL) return base.client.removeLabel(owner, repo, prNumber, label);
      base.calls.push('removeLabel:helm:review');
      world.removeLabel(HELM_LOGIN);
    },
    async getPermission(_owner, _repo, login) {
      permissionReads.push(login);
      read('permission');
      return permissions.get(login) ?? 'read';
    },
    async getPullRequestState() {
      read('pull');
      return structuredClone(pull);
    },
    async listLabelEvents() {
      read('events');
      return structuredClone(events.slice(0, world.visibleEvents));
    },
    async latestLabelApplication() {
      read('events');
      return latestApplication(events.slice(0, world.visibleEvents));
    },
    async listIssueCommentBodies() {
      read('comments');
      return [...commentBodies];
    },
  };
  return Object.assign(world, { client });
}

type PassStep = (input: RunReviewPassInput) => Promise<ReviewItemPassResult>;

export function passResult(
  input: RunReviewPassInput,
  verdict: ReviewApproval['verdict'] = 'clean',
): ReviewItemPassResult {
  const head = input.pr.headSha;
  const outcome =
    verdict === 'clean' ? 'clean' : verdict === 'escalated' ? 'needs_fixes' : 'unavailable';
  return {
    outcome,
    targetHeadSha: head,
    reviewedSha: head,
    blockingFindings: [],
    unavailableReasons: [],
    humanRequired: false,
    knowledgeUnavailable: false,
    summaryPosted: true,
    costUsd: 0,
    durationMs: 1,
    approval: { verdict, reviewedSha: head } as ReviewApproval,
  };
}

export type ReviewWorld = Awaited<ReturnType<typeof createReviewWorld>>;

export async function createReviewWorld() {
  const dataRoot = join(tmpdir(), `helm-review-items-${randomUUID()}`);
  await mkdir(dataRoot, { recursive: true });
  const itemStore = new ItemStore(join(dataRoot, 'items'), 'p');
  const jobStore = new JobStore(join(dataRoot, 'jobs'));
  const github = fakePullRequest();
  const passes: RunReviewPassInput[] = [];
  const steps: PassStep[] = [];
  let skew = 0;
  const now = () => Date.now() + skew;

  const approvals = new ReviewApprovalService({
    dataRoot,
    github: github.client,
    sleep: async () => {},
  });
  const newService = () =>
    new ReviewItemService({
      github: github.client,
      approvals,
      now,
      sleep: async () => {},
      runPass: async (input) => {
        passes.push(input);
        const head = await input.onReviewHead(input.pr.headSha);
        if (head === 'held') return passResult(input, 'held');
        return (steps.shift() ?? (async (it) => passResult(it)))(input);
      },
    });
  let service = newService();
  installReviewApprovalService(approvals);
  installReviewItemService(service);

  let delivery = 0;
  const world = {
    dataRoot,
    itemStore,
    jobStore,
    github,
    approvals,
    passes,
    products: [reviewProduct],
    get service() {
      return service;
    },
    advance(ms: number) {
      skew += ms;
    },
    /** A new process: everything in memory is gone. */
    restart() {
      service = newService();
      installReviewItemService(service);
    },
    /** What the next passes return; clean when nothing is queued here. */
    next(...more: PassStep[]) {
      steps.push(...more);
    },
    /** The next pass stays inside its job until `release` is called. */
    hold(verdict: ReviewApproval['verdict'] = 'clean') {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      steps.push(async (input) => {
        await gate;
        return passResult(input, verdict);
      });
      return release;
    },
    async idle() {
      await service.whenIdle();
      await approvals.whenIdle();
    },
    /** Resolves once a held pass is inside `runPass`. */
    async running(count: number) {
      while (passes.length < count) await new Promise((resolve) => setTimeout(resolve, 1));
    },
    handle: (trigger: ReviewTrigger) =>
      service.handle(PR, {
        updatedAt: github.announcedAt(trigger.kind),
        ...trigger,
      } as ReviewTrigger),
    labeled(senderLogin = 'writer') {
      delivery += 1;
      return world.handle({ kind: 'label', senderLogin, deliveryId: `d-${delivery}` });
    },
    async item(): Promise<ReviewItem | null> {
      return (await itemStore.get(EXTERNAL_ID)) as ReviewItem | null;
    },
    async cleanup() {
      installReviewItemService(null);
      installReviewApprovalService(null);
      await world.idle();
      await rm(dataRoot, { recursive: true, force: true });
    },
  };
  return world;
}
