import { fireEvent, render, screen, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewSummary } from '../lib/api.js';
import { Reviews } from './Reviews.js';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const { mockListReviews, mockListProducts } = vi.hoisted(() => ({
  mockListReviews: vi.fn(),
  mockListProducts: vi.fn(),
}));

vi.mock('../lib/api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/api.js')>();
  return {
    ...real,
    api: { ...real.api, listReviewsForProduct: mockListReviews, listProducts: mockListProducts },
  };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

const SHA_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA_B = 'b1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

const REVIEW: ReviewSummary = {
  externalId: 'pr.acme.app.7',
  owner: 'acme',
  repo: 'app',
  prNumber: 7,
  prUrl: 'https://github.com/acme/app/pull/7',
  status: 'active',
  lastReviewedSha: SHA_A,
  outcome: 'needs_fixes',
  queuedHead: null,
  runningHead: null,
  usage: {
    sessions: 4,
    costUsd: { total: 0, sessionsWithCost: 0 },
    estimatedCostUsd: { total: 1.5, sessionsEstimated: 3 },
  },
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const ok = <T,>(data: T) => ({ ok: true as const, data });

function renderReviews() {
  render(
    <MemoryRouter initialEntries={['/products/p/reviews']}>
      <Routes>
        <Route path="/products/:slug/reviews" element={<Reviews />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function renderRow(review: ReviewSummary) {
  mockListReviews.mockResolvedValue(ok([review]));
  renderReviews();
  return within(
    (await vi.waitFor(() => screen.getByRole('link', { name: 'acme/app#7' }))).closest('tr')!,
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Reviews', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockListProducts.mockResolvedValue(ok([]));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('lists a review with its PR link, last reviewed SHA, outcome and usage', async () => {
    const row = await renderRow(REVIEW);

    expect(mockListReviews).toHaveBeenCalledWith('p');
    expect(row.getByRole('link', { name: 'acme/app#7' })).toHaveAttribute(
      'href',
      '/products/p/reviews/pr.acme.app.7',
    );
    expect(row.getByRole('link', { name: 'Open acme/app#7 on GitHub' })).toHaveAttribute(
      'href',
      REVIEW.prUrl,
    );
    expect(row.getByRole('link', { name: 'a1b2c3d' })).toHaveAttribute(
      'href',
      `https://github.com/acme/app/commit/${SHA_A}`,
    );
    expect(row.getByText('Active')).toBeInTheDocument();
    expect(row.getByText('Needs fixes')).toBeInTheDocument();
    expect(row.getByText('4 sessions')).toBeInTheDocument();
    expect(row.getByText('$1.50 estimated (3 of 4)')).toBeInTheDocument();
  });

  it('shows running and queued heads before the first result', async () => {
    const row = await renderRow({
      ...REVIEW,
      lastReviewedSha: null,
      outcome: null,
      runningHead: SHA_A,
      queuedHead: SHA_B,
    });

    expect(row.getByText('No completed pass')).toBeInTheDocument();
    expect(row.getByText(/Reviewing/)).toHaveTextContent('Reviewing a1b2c3d');
    expect(row.getByText(/Queued/)).toHaveTextContent('Queued b1b2c3d');
  });

  it('never shows an unknown cost as zero', async () => {
    const row = await renderRow({
      ...REVIEW,
      usage: {
        sessions: 1,
        costUsd: { total: 0, sessionsWithCost: 0 },
        estimatedCostUsd: { total: 0, sessionsEstimated: 0 },
      },
    });

    expect(row.getByText('1 session')).toBeInTheDocument();
    expect(row.getByText('cost unknown')).toBeInTheDocument();
    expect(row.queryByText(/\$0/)).not.toBeInTheDocument();
  });

  it('marks its tab as current and links back to the board', async () => {
    await renderRow(REVIEW);

    expect(screen.getByRole('link', { name: 'Reviews' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Board' })).toHaveAttribute('href', '/products/p');
  });

  it('explains how to request a review when there are none', async () => {
    mockListReviews.mockResolvedValue(ok([]));
    renderReviews();

    await vi.waitFor(() => expect(screen.getByText(/No reviews yet/)).toBeInTheDocument());
  });

  it('shows a load error instead of an empty list', async () => {
    mockListReviews.mockResolvedValue({
      ok: false,
      error: { type: 'http', status: 404, message: 'Product not found: p' },
    });
    renderReviews();

    await vi.waitFor(() => expect(screen.getByText(/Product not found: p/)).toBeInTheDocument());
    expect(screen.queryByText(/No reviews yet/)).not.toBeInTheDocument();
  });

  it('drops the previous data and loads at once when the route changes', async () => {
    mockListReviews.mockResolvedValue(ok([REVIEW]));
    render(
      <MemoryRouter initialEntries={['/products/p/reviews']}>
        <Link to="/products/q/reviews">next</Link>
        <Routes>
          <Route path="/products/:slug/reviews" element={<Reviews />} />
        </Routes>
      </MemoryRouter>,
    );
    await vi.waitFor(() =>
      expect(screen.getByRole('link', { name: 'acme/app#7' })).toBeInTheDocument(),
    );

    mockListReviews.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByRole('link', { name: 'next' }));

    expect(screen.queryByRole('link', { name: 'acme/app#7' })).not.toBeInTheDocument();
    expect(mockListReviews).toHaveBeenLastCalledWith('q');
  });
});
