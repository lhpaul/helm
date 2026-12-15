/**
 * Approval records (#175): one JSON file per PR, the source of truth the commit
 * status and the label mirror. Single writer (this process), like JobStore.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from '@helm/storage';
import type { CommitStatusState } from './github-review.js';

export type PrKey = { owner: string; repo: string; prNumber: number };

export type ApprovalArtifact = 'impl' | 'spec' | 'plan' | 'review';

export type OwnPush = {
  before: string;
  sha: string;
  /** Its `synchronize` webhook already arrived. */
  consumed: boolean;
};

export type ApprovalPass = {
  generation: number;
  /** Head the pass was queued for. */
  queuedHead: string;
  queuedAt: string;
  startedAt: string | null;
  deadlineAt: string | null;
  jobId: string | null;
  specialistId: string;
  dedupeKey: string;
  /** The record's `lifecycle` when the pass was queued. */
  lifecycle: number;
  /** Set once the pass reviewed a head that is neither queued nor its own. */
  unbound: boolean;
  ownPushes: OwnPush[];
  /** A result, abandonment or interruption took this generation's slot. */
  closed: boolean;
};

export type StatusTarget = { sha: string; state: CommitStatusState; reason: string | null };

export type MirrorAttempt = { ok: boolean; attempts: number; nextAttemptAt: string | null };

export type ApprovalMirror = {
  status?: StatusTarget & MirrorAttempt & { generation: number; lifecycle: number };
  label?: MirrorAttempt & { applied: boolean; generation: number; lifecycle: number };
  /** The "Approval" line of the review summary comment. */
  summary?: MirrorAttempt & { line: string };
  /** A reconcile is owed. Set in the same write as every record mutation. */
  dirty: boolean;
};

export type SupersededResult = {
  generation: number;
  result: string;
  reviewedSha: string | null;
  at: string;
};

export type ApprovalRecord = PrKey & {
  productSlug: string;
  externalId: string;
  artifact: ApprovalArtifact;
  headSha: string;
  lifecycle: number;
  lifecycleStart: { before: string; after: string } | null;
  handledDeliveries: string[];
  generation: number;
  state: 'pending' | 'success' | 'failure';
  reason: string | null;
  reviewedSha: string | null;
  pass: ApprovalPass | null;
  /** `null` when no status may be written (`head_unverified`). */
  statusTarget: StatusTarget | null;
  mirror: ApprovalMirror;
  superseded: SupersededResult[];
  foreignLabelComment: number | null;
  /** Consecutive passes Helm queued for heads it pushed and never reviewed. */
  autoRequeues: number;
  /** Bumped by every record mutation; mirror bookkeeping leaves it alone. */
  revision: number;
  updatedAt: string;
};

export const SUPERSEDED_CAP = 20;
export const HANDLED_DELIVERIES_CAP = 100;

const OWNER_REGEX = /^[a-z0-9-]{1,39}$/;
const REPO_REGEX = /^[a-z0-9._-]{1,100}$/;

/** Lowercases and validates a PR key; `null` when it cannot name a record. */
export function normalizePrKey(input: {
  owner: string;
  repo: string;
  prNumber: number;
}): PrKey | null {
  const owner = input.owner.toLowerCase();
  const repo = input.repo.toLowerCase();
  if (!OWNER_REGEX.test(owner)) return null;
  if (!REPO_REGEX.test(repo) || repo === '.' || repo === '..') return null;
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0) return null;
  return { owner, repo, prNumber: input.prNumber };
}

export function appendSuperseded(record: ApprovalRecord, entry: SupersededResult): void {
  record.superseded = [...record.superseded, entry].slice(-SUPERSEDED_CAP);
}

export class ReviewApprovalStore {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly dir: string) {}

  private requireKey(pr: PrKey): PrKey {
    const key = normalizePrKey(pr);
    if (!key) throw new Error('Unsafe approval record key');
    return key;
  }

  private path(key: PrKey): string {
    return join(this.dir, key.owner, key.repo, `${key.prNumber}.json`);
  }

  async get(pr: PrKey): Promise<ApprovalRecord | null> {
    return readJson<ApprovalRecord>(this.path(this.requireKey(pr)));
  }

  /**
   * Read-modify-write, one at a time per PR. `mutate` edits the record in place
   * or returns a new one; returning `null` writes nothing.
   */
  async update<T>(
    pr: PrKey,
    mutate: (record: ApprovalRecord | null) => { record: ApprovalRecord | null; value: T },
  ): Promise<T> {
    const key = this.requireKey(pr);
    const path = this.path(key);
    const id = `${key.owner}/${key.repo}#${key.prNumber}`;
    const task = async (): Promise<T> => {
      const { record, value } = mutate(await readJson<ApprovalRecord>(path));
      if (record) await writeJsonAtomic(path, record);
      return value;
    };
    const run = (this.queues.get(id) ?? Promise.resolve()).then(task, task);
    const tail = run.catch(() => undefined);
    this.queues.set(id, tail);
    void tail.then(() => {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    });
    return run;
  }

  async list(): Promise<ApprovalRecord[]> {
    const records: ApprovalRecord[] = [];
    for (const owner of await readdirSafe(this.dir)) {
      for (const repo of await readdirSafe(join(this.dir, owner))) {
        for (const file of await readdirSafe(join(this.dir, owner, repo))) {
          const match = /^([1-9]\d*)\.json$/.exec(file);
          const key = match && normalizePrKey({ owner, repo, prNumber: Number(match[1]) });
          if (!key) continue;
          try {
            const record = await readJson<ApprovalRecord>(this.path(key));
            if (record) records.push(record);
          } catch (err) {
            // One corrupt file must not stop the sweep for every other PR.
            console.error(
              `[review-approval-store] unreadable record ${owner}/${repo}#${key.prNumber}:`,
              err instanceof Error ? err.name : 'Error',
            );
          }
        }
      }
    }
    return records;
  }

  async listForItem(productSlug: string, externalId: string): Promise<ApprovalRecord[]> {
    return (await this.list()).filter(
      (record) => record.productSlug === productSlug && record.externalId === externalId,
    );
  }
}

async function readdirSafe(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw err;
  }
}

export function approvalsDir(dataRoot: string): string {
  return join(dataRoot, 'review-approvals');
}
