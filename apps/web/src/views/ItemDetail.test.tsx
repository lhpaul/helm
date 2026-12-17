import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ItemApproval } from '../lib/api.js';
import { ItemDetail } from './ItemDetail.js';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const { mockGetItemForProduct } = vi.hoisted(() => ({ mockGetItemForProduct: vi.fn() }));

vi.mock('../lib/api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/api.js')>();
  return { ...real, api: { ...real.api, getItemForProduct: mockGetItemForProduct } };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

const SHA_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA_B = 'b1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

const APPROVAL: ItemApproval = {
  owner: 'acme',
  repo: 'app',
  prNumber: 7,
  artifact: 'impl',
  state: 'success',
  reason: null,
  headSha: SHA_A,
  reviewedSha: SHA_A,
  generation: 1,
  mirrorPending: false,
};

async function renderItem(approvals: ItemApproval[]) {
  mockGetItemForProduct.mockResolvedValue({
    ok: true,
    data: {
      externalId: 'issue_1',
      productSlug: 'p',
      currentStage: 'code-review',
      history: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      approvals,
    },
  });
  render(
    <MemoryRouter initialEntries={['/products/p/items/issue_1']}>
      <Routes>
        <Route path="/products/:slug/items/:externalId" element={<ItemDetail />} />
      </Routes>
    </MemoryRouter>,
  );
  await vi.waitFor(() => {
    expect(screen.getByRole('heading', { name: 'Review approval' })).toBeInTheDocument();
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('ItemDetail review approval panel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows the state and the short reviewed SHA linking to the commit', async () => {
    await renderItem([APPROVAL]);

    expect(screen.getByText('helm/review: success')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'acme/app#7' })).toHaveAttribute(
      'href',
      'https://github.com/acme/app/pull/7',
    );
    expect(screen.getByRole('link', { name: 'a1b2c3d' })).toHaveAttribute(
      'href',
      `https://github.com/acme/app/commit/${SHA_A}`,
    );
    expect(screen.queryByText(/current head/i)).not.toBeInTheDocument();
    expect(screen.queryByText('GitHub update pending')).not.toBeInTheDocument();
  });

  it('shows the failure reason, and the current head when it is not the reviewed one', async () => {
    await renderItem([
      { ...APPROVAL, state: 'failure', reason: 'escalated:no_progress', headSha: SHA_B },
    ]);

    expect(screen.getByText('helm/review: failure')).toBeInTheDocument();
    expect(screen.getByText('Escalated: no progress (ADR-036)')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'a1b2c3d' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'b1b2c3d' })).toBeInTheDocument();
  });

  it('shows an unlisted failure reason as is', async () => {
    await renderItem([{ ...APPROVAL, state: 'failure', reason: 'escalated:unknown' }]);

    expect(screen.getByText('escalated:unknown')).toBeInTheDocument();
  });

  it('shows a pending record without a reviewed commit or a failure reason', async () => {
    await renderItem([{ ...APPROVAL, state: 'pending', reason: 'new_head', reviewedSha: null }]);

    expect(screen.getByText('helm/review: pending')).toBeInTheDocument();
    expect(screen.getByText('No reviewed commit')).toBeInTheDocument();
    expect(screen.queryByText('new_head')).not.toBeInTheDocument();
  });

  it('says when a GitHub write is still pending', async () => {
    await renderItem([{ ...APPROVAL, mirrorPending: true }]);

    expect(screen.getByText('GitHub update pending')).toBeInTheDocument();
  });

  it('shows one entry per PR', async () => {
    await renderItem([
      APPROVAL,
      { ...APPROVAL, repo: 'knowledge', prNumber: 3, artifact: 'spec', state: 'pending' },
    ]);

    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('Implementation')).toBeInTheDocument();
    expect(screen.getByText('Spec')).toBeInTheDocument();
  });

  it('says that nothing is approved when there is no record', async () => {
    await renderItem([]);

    expect(screen.getByText(/no approval record/i)).toBeInTheDocument();
  });
});
