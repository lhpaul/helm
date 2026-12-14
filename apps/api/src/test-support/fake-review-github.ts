import type { ReviewGitHubClient } from '../services/github-review.js';

type FailableCall = 'status' | 'addLabel' | 'removeLabel' | 'comment' | 'head' | 'find';

/** In-memory GitHub for the approval marker: state, call log, scripted faults. */
export function fakeReviewGitHub(options: { login?: string } = {}) {
  const calls: string[] = [];
  const statuses = new Map<string, { state: string; description: string }>();
  const labels = new Set<string>();
  const comments = new Map<string, string>();
  const heads = new Map<number, string>();
  const openPrs = new Map<string, { prNumber: number; headSha: string }>();
  const failures = new Map<FailableCall, number>();
  const gates = new Map<FailableCall, Promise<void>>();

  async function step(kind: FailableCall, label: string): Promise<void> {
    calls.push(label);
    const gate = gates.get(kind);
    if (gate) {
      gates.delete(kind);
      await gate;
    }
    const left = failures.get(kind) ?? 0;
    if (left > 0) {
      failures.set(kind, left - 1);
      throw new Error(`${kind} unavailable`);
    }
  }

  const client: ReviewGitHubClient = {
    async setCommitStatus({ sha, state, description }) {
      await step('status', `status:${state}:${sha}`);
      statuses.set(sha, { state, description });
    },
    async addLabel(_owner, repo, prNumber) {
      await step('addLabel', `addLabel:${repo}#${prNumber}`);
      labels.add(`${repo}#${prNumber}`);
    },
    async removeLabel(_owner, repo, prNumber) {
      await step('removeLabel', `removeLabel:${repo}#${prNumber}`);
      labels.delete(`${repo}#${prNumber}`);
    },
    async helmLogin() {
      return options.login ?? 'helm-operator';
    },
    async upsertMarkerComment({ repo, prNumber, marker, render }) {
      await step('comment', `comment:${repo}#${prNumber}`);
      const key = `${repo}#${prNumber}:${marker}`;
      const next = render(comments.get(key) ?? null);
      if (next !== null) comments.set(key, next);
      return 1;
    },
    async getPullRequestHead(_owner, _repo, prNumber) {
      await step('head', `head:${prNumber}`);
      const head = heads.get(prNumber);
      if (!head) throw new Error('unknown pull request');
      return head;
    },
    async findOpenPullRequest(_owner, _repo, branch) {
      await step('find', `find:${branch}`);
      return openPrs.get(branch) ?? null;
    },
  };

  return {
    client,
    calls,
    statuses,
    labels,
    comments,
    heads,
    openPrs,
    /** Makes the next `times` calls of one kind fail. */
    fail(kind: FailableCall, times = 1): void {
      failures.set(kind, times);
    },
    /** Holds the next call of one kind until the returned function is called. */
    block(kind: FailableCall): () => void {
      let release!: () => void;
      gates.set(kind, new Promise<void>((resolve) => (release = resolve)));
      return release;
    },
  };
}

export type FakeReviewGitHub = ReturnType<typeof fakeReviewGitHub>;
