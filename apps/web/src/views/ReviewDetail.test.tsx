import { fireEvent, render, screen, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ItemDetailState, ItemJob, ReviewItemData } from '../lib/api.js';
import { ReviewDetail } from './ReviewDetail.js';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const { mockGetItem, mockListJobs } = vi.hoisted(() => ({
  mockGetItem: vi.fn(),
  mockListJobs: vi.fn(),
}));

vi.mock('../lib/api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/api.js')>();
  return {
    ...real,
    api: { ...real.api, getItemForProduct: mockGetItem, listJobsForItem: mockListJobs },
  };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

const sha = (letter: string) => letter.repeat(40);
const AT = '2026-12-22T12:00:00.000Z';
const range = (head: string) => ({ baseRef: 'develop', baseSha: sha('0'), headSha: sha(head) });

const REVIEW: ReviewItemData = {
  owner: 'acme',
  repo: 'app',
  prNumber: 7,
  prUrl: 'https://github.com/acme/app/pull/7',
  status: 'active',
  queued: null,
  running: null,
  lastPass: {
    ...range('b'),
    jobId: 'job-2',
    startedAt: AT,
    completedAt: AT,
    outcome: 'superseded',
    reviewedSha: null,
  },
};

const ITEM: ItemDetailState = {
  externalId: 'pr.acme.app.7',
  productSlug: 'p',
  kind: 'review',
  review: REVIEW,
  currentStage: 'code-review',
  history: [],
  createdAt: AT,
  updatedAt: AT,
  approvals: [
    {
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      artifact: 'review',
      state: 'pending',
      reason: 'new_head',
      headSha: sha('b'),
      reviewedSha: null,
      generation: 2,
      mirrorPending: false,
    },
  ],
};

const job = (jobId: string, head: string, change: Partial<ItemJob>): ItemJob => ({
  jobId,
  status: 'done',
  targetRevision: sha(head),
  startedAt: AT,
  finishedAt: AT,
  ...change,
});
const verdict = (value: string) => ({ result: { approval: { verdict: value } } });

const ok = <T,>(data: T) => ({ ok: true as const, data });
const fail = (message: string) => ({
  ok: false as const,
  error: { type: 'network' as const, message },
});

function renderDetail() {
  render(
    <MemoryRouter initialEntries={['/products/p/reviews/pr.acme.app.7']}>
      <Routes>
        <Route path="/products/:slug/reviews/:externalId" element={<ReviewDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

const rowOf = (head: string) =>
  within(screen.getByRole('link', { name: head.repeat(7) }).closest('tr')!);

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('ReviewDetail', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockListJobs.mockResolvedValue(ok([]));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows the PR link, the approval state and the queued head', async () => {
    mockGetItem.mockResolvedValue(
      ok({ ...ITEM, review: { ...REVIEW, queued: { ...range('c'), requestedAt: AT } } }),
    );
    renderDetail();

    await vi.waitFor(() => {
      expect(screen.getByRole('heading', { name: 'acme/app#7' })).toBeInTheDocument();
      expect(screen.getByText('No passes yet.')).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: /View pull request on GitHub/ })).toHaveAttribute(
      'href',
      REVIEW.prUrl,
    );
    expect(screen.getByText('helm/review: pending')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'ccccccc' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Back to reviews/ })).toHaveAttribute(
      'href',
      '/products/p/reviews',
    );
  });

  it('summarizes every pass with its commit and result', async () => {
    mockGetItem.mockResolvedValue(ok(ITEM));
    mockListJobs.mockResolvedValue(
      ok([
        job('job-3', '3', { status: 'running', finishedAt: undefined }),
        // Only the item knows that this one was superseded.
        job('job-2', '2', verdict('missing_evidence')),
        job('job-1', '1', verdict('clean')),
        job('job-0', '4', verdict('needs_fixes')),
        job('job-x', '5', { status: 'error', ...verdict('reviewer_timeout') }),
        job('job-y', '6', { status: 'cancelled' }),
        job('job-z', '7', { status: 'running', abandoned: true }),
      ]),
    );
    renderDetail();

    await vi.waitFor(() => expect(screen.getByText('Running')).toBeInTheDocument());
    expect(rowOf('3').getByText('Running')).toBeInTheDocument();
    expect(rowOf('2').getByText('Superseded')).toBeInTheDocument();
    expect(rowOf('1').getByText('Clean')).toBeInTheDocument();
    expect(rowOf('4').getByText('Needs fixes')).toBeInTheDocument();
    expect(rowOf('5').getByText('No verdict')).toBeInTheDocument();
    expect(rowOf('6').getByText('Not started')).toBeInTheDocument();
    expect(rowOf('7').getByText('No verdict')).toBeInTheDocument();
  });

  it('does not say there are no passes when they could not be loaded', async () => {
    mockGetItem.mockResolvedValue(ok(ITEM));
    mockListJobs.mockResolvedValue(fail('Failed to list jobs'));
    renderDetail();

    await vi.waitFor(() => expect(screen.getByText(/Failed to list jobs/)).toBeInTheDocument());
    expect(screen.getByText('Passes not loaded.')).toBeInTheDocument();
    expect(screen.queryByText('No passes yet.')).not.toBeInTheDocument();
  });

  it('refuses a tracked item', async () => {
    mockGetItem.mockResolvedValue(ok({ ...ITEM, kind: undefined, review: undefined }));
    renderDetail();

    await vi.waitFor(() =>
      expect(screen.getByText('This item is not a review.')).toBeInTheDocument(),
    );
  });

  it('shows the error when the item cannot be loaded', async () => {
    mockGetItem.mockResolvedValue(fail('Item not found'));
    renderDetail();

    await vi.waitFor(() => expect(screen.getByText('Item not found')).toBeInTheDocument());
  });

  it('drops the previous data and loads at once when the route changes', async () => {
    mockGetItem.mockResolvedValue(ok(ITEM));
    render(
      <MemoryRouter initialEntries={['/products/p/reviews/pr.acme.app.7']}>
        <Link to="/products/p/reviews/pr.acme.app.8">next</Link>
        <Routes>
          <Route path="/products/:slug/reviews/:externalId" element={<ReviewDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    await vi.waitFor(() =>
      expect(screen.getByRole('heading', { name: 'acme/app#7' })).toBeInTheDocument(),
    );

    mockGetItem.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByRole('link', { name: 'next' }));

    expect(screen.queryByRole('heading', { name: 'acme/app#7' })).not.toBeInTheDocument();
    expect(mockGetItem).toHaveBeenLastCalledWith('p', 'pr.acme.app.8');
  });
});
