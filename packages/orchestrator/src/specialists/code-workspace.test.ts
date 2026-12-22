import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
  provisionCodeWorkspace,
  provisionReviewerWorkspace,
  openCodePR,
  pushReviewerPatches,
  fetchReviewBase,
  REVIEW_BASE_FETCH_DEPTHS,
  artifactsDirFor,
  artifactFileFor,
} from './code-workspace.js';
import { defaultRunGit, type RunGit, type RunGh } from './git-helpers.js';
import type { CodeRepo } from '@helm/shared';

// ── Helpers ───────────────────────────────────────────────────────────────────

const makeCodeRepo = (url = 'https://github.com/test-org/test-repo'): CodeRepo => ({
  url,
  default_branch: 'main',
  role: 'app',
});

// ── provisionCodeWorkspace ────────────────────────────────────────────────────

describe('provisionCodeWorkspace', () => {
  let clonedPath: string | undefined;

  afterEach(async () => {
    if (clonedPath) {
      await rm(clonedPath, { recursive: true, force: true }).catch(() => {});
      clonedPath = undefined;
    }
  });

  it('performs shallow clone and creates impl branch', async () => {
    const capturedArgs: string[][] = [];
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      capturedArgs.push([...args]);
      if (args[0] === 'clone') {
        // Simulate clone by creating a minimal .git directory
        const dest = args[args.length - 1]!;
        await mkdir(join(dest, '.git'), { recursive: true });
      }
      return { stdout: '' };
    });

    const result = await provisionCodeWorkspace(
      { externalId: 'HLM-42', codeRepo: makeCodeRepo(), githubToken: 'test-token' },
      runGit,
    );

    clonedPath = result.workspacePath;

    // Clone call uses --depth 1
    const cloneArgs = capturedArgs.find((a) => a[0] === 'clone');
    expect(cloneArgs).toBeDefined();
    expect(cloneArgs).toContain('--depth');
    expect(cloneArgs).toContain('1');

    // Clone URL must not appear in args in plain form (token embedded)
    const cloneUrl = cloneArgs?.find((a) => a.includes('x-access-token:'));
    expect(cloneUrl).toBeDefined();
    expect(cloneUrl).toContain('test-token');
    expect(cloneUrl).toContain('test-org/test-repo');

    // Checkout call creates the impl branch
    const checkoutArgs = capturedArgs.find((a) => a[0] === 'checkout');
    expect(checkoutArgs).toBeDefined();
    expect(checkoutArgs).toContain('-B');
    expect(checkoutArgs).toContain('helm/impl/HLM-42');

    // Token scrub: git remote set-url strips the authenticated URL from .git/config
    const setUrlArgs = capturedArgs.find((a) => a[0] === 'remote' && a[1] === 'set-url');
    expect(setUrlArgs).toBeDefined();
    expect(setUrlArgs).toContain('origin');
    // Plain URL (no token) — the agent cannot read the token from .git/config
    expect(setUrlArgs).toContain('https://github.com/test-org/test-repo');
    expect(setUrlArgs?.join(' ')).not.toContain('test-token');

    // Result has the correct branch name
    expect(result.branchName).toBe('helm/impl/HLM-42');
  });

  it('rejects SSH code repo URLs', async () => {
    const runGit: RunGit = vi.fn();
    const sshRepo = makeCodeRepo('git@github.com:test-org/test-repo');

    await expect(
      provisionCodeWorkspace(
        { externalId: 'HLM-42', codeRepo: sshRepo, githubToken: 'test-token' },
        runGit,
      ),
    ).rejects.toThrow('SSH code repo URLs are not supported');

    expect(runGit).not.toHaveBeenCalled();
  });

  it('rejects dot-prefixed externalIds', async () => {
    const runGit: RunGit = vi.fn();

    await expect(
      provisionCodeWorkspace(
        { externalId: '.hidden', codeRepo: makeCodeRepo(), githubToken: 'test-token' },
        runGit,
      ),
    ).rejects.toThrow('Invalid externalId');

    expect(runGit).not.toHaveBeenCalled();
  });

  it('rejects externalIds with slashes', async () => {
    const runGit: RunGit = vi.fn();

    await expect(
      provisionCodeWorkspace(
        { externalId: 'foo/bar', codeRepo: makeCodeRepo(), githubToken: 'test-token' },
        runGit,
      ),
    ).rejects.toThrow('Invalid externalId');
  });

  it('sanitizes token from clone error messages', async () => {
    const runGit: RunGit = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'fatal: could not read from remote repository x-access-token:tok-secret@github.com',
        ),
      );

    await expect(
      provisionCodeWorkspace(
        { externalId: 'HLM-42', codeRepo: makeCodeRepo(), githubToken: 'tok-secret' },
        runGit,
      ),
    ).rejects.toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('tok-secret') }),
    );
  });
});

// ── artifact path helpers ─────────────────────────────────────────────────────

describe('artifactFileFor / artifactsDirFor', () => {
  it('builds a sibling path {workspacePath}-artifacts/<specialist-id>.md', () => {
    expect(artifactsDirFor('/tmp/helm-review-HLM-42-abc')).toBe(
      '/tmp/helm-review-HLM-42-abc-artifacts',
    );
    expect(artifactFileFor('/tmp/helm-review-HLM-42-abc', 'code-reviewer')).toBe(
      '/tmp/helm-review-HLM-42-abc-artifacts/code-reviewer.md',
    );
  });

  it('rejects a specialistId with path-traversal segments (block dot-segment inputs)', () => {
    for (const bad of ['../../../etc/passwd', '..', 'a/b', '.hidden']) {
      expect(() => artifactFileFor('/tmp/ws', bad)).toThrow('Invalid specialistId');
    }
  });
});

// ── provisionReviewerWorkspace ────────────────────────────────────────────────

describe('provisionReviewerWorkspace', () => {
  let clonedPath: string | undefined;

  afterEach(async () => {
    if (clonedPath) {
      await rm(clonedPath, { recursive: true, force: true }).catch(() => {});
      await rm(artifactsDirFor(clonedPath), { recursive: true, force: true }).catch(() => {});
      clonedPath = undefined;
    }
  });

  it('returns and pre-creates a sibling artifacts directory ({workspacePath}-artifacts)', async () => {
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'clone') {
        const dest = args[args.length - 1]!;
        await mkdir(join(dest, '.git'), { recursive: true });
      }
      return { stdout: '' };
    });

    const result = await provisionReviewerWorkspace(
      { externalId: 'HLM-42', codeRepo: makeCodeRepo(), githubToken: 'test-token' },
      runGit,
    );
    clonedPath = result.workspacePath;

    // Sibling of the clone, outside the git working tree by construction.
    expect(result.artifactsPath).toBe(`${result.workspacePath}-artifacts`);
    expect(result.artifactsPath).toBe(artifactsDirFor(result.workspacePath));
    // Pre-created so the agent's write always succeeds.
    await expect(access(result.artifactsPath)).resolves.toBeUndefined();
  });

  it('clones impl branch directly (--depth 1 --branch helm/impl/{externalId})', async () => {
    const capturedArgs: string[][] = [];
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      capturedArgs.push([...args]);
      if (args[0] === 'clone') {
        const dest = args[args.length - 1]!;
        await mkdir(join(dest, '.git'), { recursive: true });
      }
      return { stdout: '' };
    });

    const result = await provisionReviewerWorkspace(
      { externalId: 'HLM-42', codeRepo: makeCodeRepo(), githubToken: 'test-token' },
      runGit,
    );

    clonedPath = result.workspacePath;

    // Clone uses --depth 1 --branch helm/impl/{externalId}
    const cloneArgs = capturedArgs.find((a) => a[0] === 'clone');
    expect(cloneArgs).toBeDefined();
    expect(cloneArgs).toContain('--depth');
    expect(cloneArgs).toContain('1');
    expect(cloneArgs).toContain('--branch');
    expect(cloneArgs).toContain('helm/impl/HLM-42');

    // No checkout -B — impl branch is already set by the clone
    const checkoutArgs = capturedArgs.find((a) => a[0] === 'checkout');
    expect(checkoutArgs).toBeUndefined();

    // Token scrub: remote set-url resets origin to canonical (no token)
    const setUrlArgs = capturedArgs.find((a) => a[0] === 'remote' && a[1] === 'set-url');
    expect(setUrlArgs).toBeDefined();
    expect(setUrlArgs).toContain('origin');
    expect(setUrlArgs).toContain('https://github.com/test-org/test-repo');
    expect(setUrlArgs?.join(' ')).not.toContain('test-token');

    // Returns the correct branch name
    expect(result.branchName).toBe('helm/impl/HLM-42');
  });

  it('uses helm-review- prefix to distinguish from implementer workspaces', async () => {
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'clone') {
        const dest = args[args.length - 1]!;
        await mkdir(join(dest, '.git'), { recursive: true });
      }
      return { stdout: '' };
    });

    const result = await provisionReviewerWorkspace(
      { externalId: 'HLM-42', codeRepo: makeCodeRepo(), githubToken: 'test-token' },
      runGit,
    );

    clonedPath = result.workspacePath;
    expect(result.workspacePath).toContain('helm-review-');
    expect(result.workspacePath).not.toContain('helm-impl-');
  });

  it('cleans up the clone when the artifacts directory cannot be created', async () => {
    let clonedDest = '';
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'clone') {
        clonedDest = args[args.length - 1]!;
        await mkdir(join(clonedDest, '.git'), { recursive: true });
        // Sabotage: a FILE where the sibling artifacts dir should go, so the
        // provisioner's mkdir(artifactsPath) fails.
        await writeFile(artifactsDirFor(clonedDest), 'blocker');
      }
      return { stdout: '' };
    });

    await expect(
      provisionReviewerWorkspace(
        { externalId: 'HLM-42', codeRepo: makeCodeRepo(), githubToken: 'test-token' },
        runGit,
      ),
    ).rejects.toThrow('Failed to create artifacts directory');

    // The already-cloned workspace must not leak on disk.
    await expect(access(clonedDest)).rejects.toThrow();
    await rm(artifactsDirFor(clonedDest), { force: true }).catch(() => {});
  });

  it('rejects SSH code repo URLs', async () => {
    const runGit: RunGit = vi.fn();
    const sshRepo = makeCodeRepo('git@github.com:test-org/test-repo');

    await expect(
      provisionReviewerWorkspace(
        { externalId: 'HLM-42', codeRepo: sshRepo, githubToken: 'test-token' },
        runGit,
      ),
    ).rejects.toThrow('SSH code repo URLs are not supported');

    expect(runGit).not.toHaveBeenCalled();
  });

  it('rejects dot-prefixed externalIds', async () => {
    const runGit: RunGit = vi.fn();

    await expect(
      provisionReviewerWorkspace(
        { externalId: '.hidden', codeRepo: makeCodeRepo(), githubToken: 'test-token' },
        runGit,
      ),
    ).rejects.toThrow('Invalid externalId');

    expect(runGit).not.toHaveBeenCalled();
  });

  it('rejects externalIds with slashes', async () => {
    const runGit: RunGit = vi.fn();

    await expect(
      provisionReviewerWorkspace(
        { externalId: 'foo/bar', codeRepo: makeCodeRepo(), githubToken: 'test-token' },
        runGit,
      ),
    ).rejects.toThrow('Invalid externalId');
  });

  it('sanitizes token from clone error messages (e.g. impl branch not found)', async () => {
    const runGit: RunGit = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'fatal: Remote branch helm/impl/HLM-42 not found in upstream x-access-token:tok-secret@github.com',
        ),
      );

    await expect(
      provisionReviewerWorkspace(
        { externalId: 'HLM-42', codeRepo: makeCodeRepo(), githubToken: 'tok-secret' },
        runGit,
      ),
    ).rejects.toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('tok-secret') }),
    );
  });
});

// ── openCodePR ────────────────────────────────────────────────────────────────

describe('openCodePR', () => {
  let workspacePath: string;

  beforeEach(async () => {
    workspacePath = join(tmpdir(), `test-ws-${randomUUID()}`);
    await mkdir(workspacePath, { recursive: true });
  });

  afterEach(async () => {
    await rm(workspacePath, { recursive: true, force: true }).catch(() => {});
  });

  const makeBaseOpts = () => ({
    externalId: 'HLM-42',
    codeRepo: makeCodeRepo(),
    workspacePath,
    githubToken: 'test-token',
    prTitle: 'feat: implement HLM-42',
    prBody: 'Implementation for HLM-42',
  });

  it('returns prUrl empty string when git status is clean (no changes)', async () => {
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return { stdout: '' }; // clean
      return { stdout: '' };
    });
    const runGh: RunGh = vi.fn();

    const result = await openCodePR(makeBaseOpts(), runGit, runGh);

    expect(result.prUrl).toBe('');
    expect(runGh).not.toHaveBeenCalled();
  });

  it('stages, commits, pushes, and creates PR when there are changes', async () => {
    const capturedGitArgs: string[][] = [];
    const capturedGhArgs: string[][] = [];

    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      capturedGitArgs.push([...args]);
      if (args[0] === 'status') return { stdout: 'M  src/file.ts\n' }; // dirty
      return { stdout: '' };
    });
    const runGh: RunGh = vi.fn().mockImplementation(async (args: string[]) => {
      capturedGhArgs.push([...args]);
      if (args[0] === 'pr' && args[1] === 'list') return { stdout: '[]' };
      if (args[0] === 'pr' && args[1] === 'create')
        return { stdout: 'https://github.com/test-org/test-repo/pull/1\n' };
      return { stdout: '' };
    });

    const result = await openCodePR(makeBaseOpts(), runGit, runGh);

    // Check all expected git calls occurred in order
    expect(capturedGitArgs.map((a) => a[0])).toEqual(
      expect.arrayContaining(['status', 'add', 'commit', 'push']),
    );
    // add -A
    const addArgs = capturedGitArgs.find((a) => a[0] === 'add');
    expect(addArgs).toContain('-A');
    // push force — uses authenticated URL directly (not origin, which is plain after provisioning)
    const pushArgs = capturedGitArgs.find((a) => a[0] === 'push');
    expect(pushArgs).toContain('--force');
    expect(pushArgs).toContain('helm/impl/HLM-42:helm/impl/HLM-42');
    const pushUrl = pushArgs?.find((a) => a.includes('x-access-token:'));
    expect(pushUrl).toBeDefined();
    expect(pushUrl).toContain('test-token');

    expect(result.prUrl).toBe('https://github.com/test-org/test-repo/pull/1');
  });

  it('returns existing PR URL when an open PR already exists (idempotent)', async () => {
    const existingUrl = 'https://github.com/test-org/test-repo/pull/5';
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return { stdout: 'M  src/file.ts\n' };
      return { stdout: '' };
    });
    const runGh: RunGh = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'pr' && args[1] === 'list')
        return { stdout: JSON.stringify([{ url: existingUrl }]) };
      return { stdout: '' };
    });

    const createSpy = vi.fn();
    const wrappedGh: RunGh = vi.fn().mockImplementation(async (args, opts) => {
      if (args[0] === 'pr' && args[1] === 'create') createSpy();
      return runGh(args, opts);
    });

    const result = await openCodePR(makeBaseOpts(), runGit, wrappedGh);

    expect(result.prUrl).toBe(existingUrl);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('rejects dot-prefixed externalIds', async () => {
    const runGit: RunGit = vi.fn();
    const runGh: RunGh = vi.fn();

    await expect(
      openCodePR({ ...makeBaseOpts(), externalId: '.hidden' }, runGit, runGh),
    ).rejects.toThrow('Invalid externalId');
  });

  it('sanitizes token from git error messages (openCodePR)', async () => {
    const sensitiveToken = 'ghp_super_secret_9x7y';
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return { stdout: 'M  file.ts\n' };
      if (args[0] === 'push')
        throw new Error(`fatal: push rejected, x-access-token:${sensitiveToken}@github.com`);
      return { stdout: '' };
    });
    const runGh: RunGh = vi.fn();

    let thrownError: Error | undefined;
    try {
      await openCodePR({ ...makeBaseOpts(), githubToken: sensitiveToken }, runGit, runGh);
    } catch (err) {
      thrownError = err as Error;
    }

    expect(thrownError).toBeDefined();
    expect(thrownError!.message).not.toContain(sensitiveToken);
    expect(thrownError!.message).toContain('***');
  });
});

// ── pushReviewerPatches ───────────────────────────────────────────────────────

describe('pushReviewerPatches', () => {
  let workspacePath: string;

  beforeEach(async () => {
    workspacePath = join(tmpdir(), `test-review-ws-${randomUUID()}`);
    await mkdir(workspacePath, { recursive: true });
  });

  afterEach(async () => {
    await rm(workspacePath, { recursive: true, force: true }).catch(() => {});
  });

  const makeBaseOpts = () => ({
    externalId: 'HLM-42',
    codeRepo: makeCodeRepo(),
    workspacePath,
    githubToken: 'test-token',
  });

  it('returns { pushed: false } when workspace is clean (no changes)', async () => {
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return { stdout: '' }; // clean
      return { stdout: '' };
    });

    const result = await pushReviewerPatches(makeBaseOpts(), runGit);

    expect(result).toEqual({ pushed: false });
    // Only status was called — no add/commit/push
    // mock.calls is [[args, opts], ...] so calls[i][0] is the args array
    const calls = (runGit as ReturnType<typeof vi.fn>).mock.calls as [string[], unknown][];
    const nonStatusCalls = calls.filter(([args]) => args[0] !== 'status');
    expect(nonStatusCalls).toHaveLength(0);
  });

  it('stages, commits, and pushes when workspace has changes; returns pushed+SHA', async () => {
    const capturedArgs: string[][] = [];
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      capturedArgs.push([...args]);
      if (args[0] === 'status') return { stdout: 'M  src/fix.ts\n' }; // dirty
      if (args[0] === 'rev-parse') return { stdout: 'abc123\n' };
      return { stdout: '' };
    });

    const result = await pushReviewerPatches(makeBaseOpts(), runGit);

    expect(result).toEqual({ pushed: true, commitSha: 'abc123' });

    // add -A called
    const addArgs = capturedArgs.find((a) => a[0] === 'add');
    expect(addArgs).toContain('-A');

    // commit with correct message
    const commitArgs = capturedArgs.find((a) => a[0] === 'commit');
    expect(commitArgs).toBeDefined();
    expect(commitArgs!.join(' ')).toContain('apply code-reviewer patches for HLM-42');

    // push with refspec and NO --force
    const pushArgs = capturedArgs.find((a) => a[0] === 'push');
    expect(pushArgs).toBeDefined();
    expect(pushArgs!.join(' ')).toContain('helm/impl/HLM-42:helm/impl/HLM-42');
    expect(pushArgs).not.toContain('--force');
  });

  it('pushes to the explicit branchName when provided', async () => {
    const capturedArgs: string[][] = [];
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      capturedArgs.push([...args]);
      if (args[0] === 'status') return { stdout: 'M  src/fix.ts\n' };
      if (args[0] === 'rev-parse') return { stdout: 'abc123\n' };
      return { stdout: '' };
    });

    await pushReviewerPatches({ ...makeBaseOpts(), branchName: 'helm/spec/HLM-42' }, runGit);

    const pushArgs = capturedArgs.find((a) => a[0] === 'push');
    expect(pushArgs).toBeDefined();
    expect(pushArgs!.join(' ')).toContain('helm/spec/HLM-42:helm/spec/HLM-42');
    expect(pushArgs!.join(' ')).not.toContain('helm/impl/HLM-42:helm/impl/HLM-42');
  });

  it('uses a custom commitMessage when provided', async () => {
    const capturedArgs: string[][] = [];
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      capturedArgs.push([...args]);
      if (args[0] === 'status') return { stdout: 'M  src/fix.ts\n' };
      if (args[0] === 'rev-parse') return { stdout: 'abc123\n' };
      return { stdout: '' };
    });

    await pushReviewerPatches(
      { ...makeBaseOpts(), commitMessage: 'chore(remediation): apply fixes for HLM-42' },
      runGit,
    );

    const commitArgs = capturedArgs.find((a) => a[0] === 'commit');
    expect(commitArgs).toBeDefined();
    expect(commitArgs!.join(' ')).toContain('chore(remediation): apply fixes for HLM-42');
    expect(commitArgs!.join(' ')).not.toContain('code-reviewer');
  });

  it('push uses authenticated URL (x-access-token) and NOT --force', async () => {
    const capturedArgs: string[][] = [];
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      capturedArgs.push([...args]);
      if (args[0] === 'status') return { stdout: 'M  src/fix.ts\n' };
      if (args[0] === 'rev-parse') return { stdout: 'deadbeef\n' };
      return { stdout: '' };
    });

    await pushReviewerPatches(makeBaseOpts(), runGit);

    const pushArgs = capturedArgs.find((a) => a[0] === 'push');
    expect(pushArgs).toBeDefined();
    const pushUrl = pushArgs!.find((a) => a.includes('x-access-token:'));
    expect(pushUrl).toBeDefined();
    expect(pushUrl).toContain('test-token');
    expect(pushUrl).toContain('test-org/test-repo');
    expect(pushArgs).not.toContain('--force');
  });

  it('sanitizes token from push error messages', async () => {
    const sensitiveToken = 'ghp_reviewer_secret_9x7y';
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return { stdout: 'M  src/fix.ts\n' };
      if (args[0] === 'rev-parse') return { stdout: 'abc123\n' };
      if (args[0] === 'push')
        throw new Error(`fatal: push rejected, x-access-token:${sensitiveToken}@github.com`);
      return { stdout: '' };
    });

    let thrownError: Error | undefined;
    try {
      await pushReviewerPatches({ ...makeBaseOpts(), githubToken: sensitiveToken }, runGit);
    } catch (err) {
      thrownError = err as Error;
    }

    expect(thrownError).toBeDefined();
    expect(thrownError!.message).not.toContain(sensitiveToken);
    expect(thrownError!.message).toContain('***');
  });

  it('rejects dot-prefixed externalIds immediately (no git calls)', async () => {
    const runGit: RunGit = vi.fn();

    await expect(
      pushReviewerPatches({ ...makeBaseOpts(), externalId: '.hidden' }, runGit),
    ).rejects.toThrow('Invalid externalId');

    expect(runGit).not.toHaveBeenCalled();
  });

  it('rejects externalIds with slashes immediately (no git calls)', async () => {
    const runGit: RunGit = vi.fn();

    await expect(
      pushReviewerPatches({ ...makeBaseOpts(), externalId: 'foo/bar' }, runGit),
    ).rejects.toThrow('Invalid externalId');

    expect(runGit).not.toHaveBeenCalled();
  });

  it('rejects unparseable codeRepo.url with a clear error message', async () => {
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return { stdout: 'M  src/fix.ts\n' };
      return { stdout: '' };
    });

    await expect(
      pushReviewerPatches({ ...makeBaseOpts(), codeRepo: makeCodeRepo('not-a-valid-url') }, runGit),
    ).rejects.toThrow('[code-workspace]');
  });

  it('sanitizes token from git status error messages', async () => {
    const sensitiveToken = 'ghp_status_secret';
    const runGit: RunGit = vi
      .fn()
      .mockRejectedValue(
        new Error(`fatal: not a git repository x-access-token:${sensitiveToken}@github.com`),
      );

    let thrownError: Error | undefined;
    try {
      await pushReviewerPatches({ ...makeBaseOpts(), githubToken: sensitiveToken }, runGit);
    } catch (err) {
      thrownError = err as Error;
    }

    expect(thrownError).toBeDefined();
    expect(thrownError!.message).not.toContain(sensitiveToken);
    expect(thrownError!.message).toContain('[code-workspace]');
  });

  it('sanitizes token from git add error messages', async () => {
    const sensitiveToken = 'ghp_add_secret';
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return { stdout: 'M  src/fix.ts\n' };
      throw new Error(`fatal: add failed x-access-token:${sensitiveToken}@github.com`);
    });

    let thrownError: Error | undefined;
    try {
      await pushReviewerPatches({ ...makeBaseOpts(), githubToken: sensitiveToken }, runGit);
    } catch (err) {
      thrownError = err as Error;
    }

    expect(thrownError).toBeDefined();
    expect(thrownError!.message).not.toContain(sensitiveToken);
    expect(thrownError!.message).toContain('[code-workspace]');
  });

  it('sanitizes token from git commit error messages', async () => {
    const sensitiveToken = 'ghp_commit_secret';
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return { stdout: 'M  src/fix.ts\n' };
      if (args[0] === 'add') return { stdout: '' };
      throw new Error(`fatal: commit failed x-access-token:${sensitiveToken}@github.com`);
    });

    let thrownError: Error | undefined;
    try {
      await pushReviewerPatches({ ...makeBaseOpts(), githubToken: sensitiveToken }, runGit);
    } catch (err) {
      thrownError = err as Error;
    }

    expect(thrownError).toBeDefined();
    expect(thrownError!.message).not.toContain(sensitiveToken);
    expect(thrownError!.message).toContain('[code-workspace]');
  });

  it('sanitizes token from git rev-parse error messages', async () => {
    const sensitiveToken = 'ghp_revparse_secret';
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return { stdout: 'M  src/fix.ts\n' };
      if (args[0] === 'add') return { stdout: '' };
      if (args[0] === 'commit') return { stdout: '' };
      throw new Error(`fatal: rev-parse error x-access-token:${sensitiveToken}@github.com`);
    });

    let thrownError: Error | undefined;
    try {
      await pushReviewerPatches({ ...makeBaseOpts(), githubToken: sensitiveToken }, runGit);
    } catch (err) {
      thrownError = err as Error;
    }

    expect(thrownError).toBeDefined();
    expect(thrownError!.message).not.toContain(sensitiveToken);
    expect(thrownError!.message).toContain('[code-workspace]');
  });
});

// ── pushReviewerPatches — source/artifact exclusion (real git) ─────────────────
//
// These exercise the ADR-025 short-circuit against a REAL git repo, because the
// exclusion behaviour lives in git's pathspecs, not in our wiring. A real clone
// would push to a remote, so runGitNoPush delegates everything to real git
// except `push`, which it stubs.

describe('pushReviewerPatches — source/artifact exclusion (real git)', () => {
  let repo: string;

  const git = (args: string[]) => defaultRunGit(args, { cwd: repo });

  // Real git for everything except the network push.
  const runGitNoPush: RunGit = async (args, opts) => {
    if (args[0] === 'push') return { stdout: '' };
    return defaultRunGit(args, opts);
  };

  const opts = () => ({
    externalId: 'HLM-42',
    codeRepo: makeCodeRepo(),
    workspacePath: repo,
    githubToken: 'test-token',
  });

  /** Files in the tip commit (empty when HEAD is the initial commit). */
  const filesInHead = async (): Promise<string> => {
    const out = await git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']);
    return out.stdout;
  };

  beforeEach(async () => {
    repo = join(tmpdir(), `test-push-real-${randomUUID()}`);
    await mkdir(repo, { recursive: true });
    await git(['init', '-q']);
    await git(['config', 'user.email', 'helm-bot@example.com']);
    await git(['config', 'user.name', 'helm-bot']);
    await git(['config', 'commit.gpgsign', 'false']);
    await writeFile(join(repo, 'README.md'), 'init\n');
    await git(['add', 'README.md']);
    await git(['commit', '-q', '-m', 'init']);
    await git(['checkout', '-q', '-B', 'helm/impl/HLM-42']);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true }).catch(() => {});
  });

  it('no source changes + leaked review.md in workspace root → pushed:false, no commit', async () => {
    // Legacy/leaked scratch artifact, no source edits.
    await writeFile(join(repo, 'review.md'), '# Code Review: HLM-42\n\n## Status\nAPPROVED');

    const result = await pushReviewerPatches(opts(), runGitNoPush);

    expect(result).toEqual({ pushed: false });
    // HEAD still the initial commit — nothing was committed.
    const count = await git(['rev-list', '--count', 'HEAD']);
    expect(count.stdout.trim()).toBe('1');
    // The artifact is left untouched in the workspace (untracked).
    const status = await git(['status', '--porcelain']);
    expect(status.stdout).toContain('review.md');
  });

  it('source change + leaked review.md → commits source ONLY, excludes the artifact', async () => {
    await writeFile(join(repo, 'src.ts'), 'export const x = 1;\n');
    await writeFile(join(repo, 'review.md'), '# Code Review: HLM-42'); // leaked alongside real fix

    const result = await pushReviewerPatches(opts(), runGitNoPush);

    expect(result.pushed).toBe(true);
    expect(result.commitSha).toMatch(/^[0-9a-f]{7,40}$/);

    const committed = await filesInHead();
    expect(committed).toContain('src.ts');
    expect(committed).not.toContain('review.md');

    // review.md is still present but uncommitted (untracked).
    const status = await git(['status', '--porcelain']);
    expect(status.stdout).toContain('review.md');
  });

  it('leaked _helm-artifacts/ directory is excluded from the commit', async () => {
    await writeFile(join(repo, 'src.ts'), 'export const y = 2;\n');
    await mkdir(join(repo, '_helm-artifacts'), { recursive: true });
    await writeFile(join(repo, '_helm-artifacts', 'code-reviewer.md'), '# leaked');

    const result = await pushReviewerPatches(opts(), runGitNoPush);

    expect(result.pushed).toBe(true);
    const committed = await filesInHead();
    expect(committed).toContain('src.ts');
    expect(committed).not.toContain('_helm-artifacts');
  });

  it('no source changes AND no artifact → pushed:false', async () => {
    const result = await pushReviewerPatches(opts(), runGitNoPush);
    expect(result).toEqual({ pushed: false });
  });

  it('a TRACKED review.md edit is real source and IS committed (only untracked leaks excluded)', async () => {
    // The repo legitimately tracks a file named review.md.
    await writeFile(join(repo, 'review.md'), '# project review doc\n');
    await git(['add', 'review.md']);
    await git(['commit', '-q', '-m', 'add tracked review.md']);

    // The agent edits that tracked file — a genuine source change, not a leak.
    await writeFile(join(repo, 'review.md'), '# project review doc\n\nupdated\n');

    const result = await pushReviewerPatches(opts(), runGitNoPush);

    expect(result.pushed).toBe(true);
    const committed = await filesInHead();
    expect(committed).toContain('review.md');
  });
});

describe('pushReviewerPatches — own-push announcement (#175)', () => {
  const opts = () => ({
    externalId: 'HLM-42',
    codeRepo: makeCodeRepo(),
    workspacePath: tmpdir(),
    githubToken: 'test-token',
  });

  const recordingGit = (order: string[]): RunGit => {
    let committed = false;
    return vi.fn().mockImplementation(async (args: string[]) => {
      order.push(args[0]!);
      if (args[0] === 'status') return { stdout: 'M  src/fix.ts\n' };
      if (args[0] === 'commit') committed = true;
      if (args[0] === 'rev-parse') return { stdout: committed ? 'newsha\n' : 'tipsha\n' };
      return { stdout: '' };
    });
  };

  it('runs after the commit and before git push, with the new and previous tips', async () => {
    const order: string[] = [];
    const onBeforeOwnPush = vi.fn(async (sha: string, before: string) => {
      await Promise.resolve();
      order.push(`hook:${sha}:${before}`);
    });

    await pushReviewerPatches({ ...opts(), onBeforeOwnPush }, recordingGit(order));

    expect(order.slice(order.indexOf('commit'))).toEqual([
      'commit',
      'rev-parse',
      'hook:newsha:tipsha',
      'push',
    ]);
  });

  it('adds no git call when the callback is absent', async () => {
    const order: string[] = [];

    await pushReviewerPatches(opts(), recordingGit(order));

    expect(order).toEqual(['status', 'add', 'commit', 'rev-parse', 'push']);
  });

  it('still pushes when the callback rejects', async () => {
    const order: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await pushReviewerPatches(
      { ...opts(), onBeforeOwnPush: () => Promise.reject(new Error('record failed')) },
      recordingGit(order),
    );

    expect(order).toContain('push');
    error.mockRestore();
  });
});

// ── fetchReviewBase (#174) ────────────────────────────────────────────────────

describe('fetchReviewBase', () => {
  const BASE = 'b'.repeat(40);
  const HEAD = 'a'.repeat(40);
  const TOKEN = 'ghp_secret_token';

  it('fetches base and head without writing FETCH_HEAD and stops at the first merge base', async () => {
    const calls: string[][] = [];
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      calls.push([...args]);
      return { stdout: args[0] === 'merge-base' ? `${BASE}\n` : '' };
    });

    await fetchReviewBase(
      {
        workspacePath: '/ws',
        codeRepo: makeCodeRepo(),
        githubToken: TOKEN,
        baseSha: BASE,
        headSha: HEAD,
      },
      runGit,
    );

    expect(calls).toEqual([
      [
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        `--depth=${REVIEW_BASE_FETCH_DEPTHS[0]}`,
        `https://x-access-token:${TOKEN}@github.com/test-org/test-repo`,
        BASE,
        HEAD,
      ],
      ['merge-base', BASE, HEAD],
    ]);
  });

  it('deepens until a merge base exists', async () => {
    let mergeBaseCalls = 0;
    const depths: string[] = [];
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'fetch') depths.push(args[3]!);
      if (args[0] === 'merge-base') {
        mergeBaseCalls += 1;
        if (mergeBaseCalls < 2) throw new Error('no merge base');
        return { stdout: `${BASE}\n` };
      }
      return { stdout: '' };
    });

    await fetchReviewBase(
      {
        workspacePath: '/ws',
        codeRepo: makeCodeRepo(),
        githubToken: TOKEN,
        baseSha: BASE,
        headSha: HEAD,
      },
      runGit,
    );
    expect(depths).toEqual(REVIEW_BASE_FETCH_DEPTHS.slice(0, 2).map((d) => `--depth=${d}`));
  });

  it('throws when no merge base exists within the deepest fetch', async () => {
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args[0] === 'merge-base') throw new Error('no merge base');
      return { stdout: '' };
    });

    await expect(
      fetchReviewBase(
        {
          workspacePath: '/ws',
          codeRepo: makeCodeRepo(),
          githubToken: TOKEN,
          baseSha: BASE,
          headSha: HEAD,
        },
        runGit,
      ),
    ).rejects.toThrow(/No merge base/);
    expect(runGit).toHaveBeenCalledTimes(REVIEW_BASE_FETCH_DEPTHS.length * 2);
  });

  it('sanitizes the token from a failed fetch', async () => {
    const runGit: RunGit = vi
      .fn()
      .mockRejectedValue(
        new Error(
          `fatal: unable to access https://x-access-token:${TOKEN}@github.com/test-org/test-repo`,
        ),
      );

    const err = await fetchReviewBase(
      {
        workspacePath: '/ws',
        codeRepo: makeCodeRepo(),
        githubToken: TOKEN,
        baseSha: BASE,
        headSha: HEAD,
      },
      runGit,
    ).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it('bounds a stalled fetch and reports it as a base-fetch failure', async () => {
    const runGit: RunGit = vi
      .fn()
      .mockImplementation((_args: string[], opts: { timeoutMs?: number }) => {
        expect(opts.timeoutMs).toBe(20);
        return new Promise(() => {});
      });

    await expect(
      fetchReviewBase(
        {
          workspacePath: '/ws',
          codeRepo: makeCodeRepo(),
          githubToken: TOKEN,
          baseSha: BASE,
          headSha: HEAD,
        },
        runGit,
        20,
      ),
    ).rejects.toThrow(/Failed to fetch the PR base .*timed out/);
  });

  it('rejects malformed SHAs before running git', async () => {
    const runGit: RunGit = vi.fn();
    await expect(
      fetchReviewBase(
        {
          workspacePath: '/ws',
          codeRepo: makeCodeRepo(),
          githubToken: TOKEN,
          baseSha: 'main',
          headSha: HEAD,
        },
        runGit,
      ),
    ).rejects.toThrow(/full base and head SHAs/);
    expect(runGit).not.toHaveBeenCalled();
  });
});

describe('provisionReviewerWorkspace cloneTimeoutMs (#174)', () => {
  it('fails provisioning on a stalled clone and removes the workspace', async () => {
    let dest = '';
    const runGit: RunGit = vi
      .fn()
      .mockImplementation(async (args: string[], opts: { timeoutMs?: number }) => {
        dest = args[args.length - 1]!;
        expect(opts.timeoutMs).toBe(20);
        return new Promise(() => {});
      });

    await expect(
      provisionReviewerWorkspace(
        {
          externalId: 'pr.o.r.1',
          codeRepo: makeCodeRepo(),
          githubToken: 'tok',
          branchName: 'fix/x',
          cloneTimeoutMs: 20,
        },
        runGit,
      ),
    ).rejects.toThrow(/Failed to clone review branch 'fix\/x'.*timed out/);
    await expect(access(dest)).rejects.toThrow();
  });

  it('without the option, calls the clone exactly as before (no timeout)', async () => {
    const runGit: RunGit = vi.fn().mockImplementation(async (args: string[], opts: object) => {
      if (args[0] === 'clone') {
        expect(opts).toEqual({ cwd: tmpdir() });
        throw new Error('stop here');
      }
      return { stdout: '' };
    });
    await expect(
      provisionReviewerWorkspace(
        { externalId: 'HLM-1', codeRepo: makeCodeRepo(), githubToken: 'tok' },
        runGit,
      ),
    ).rejects.toThrow(/Failed to clone/);
  });
});
