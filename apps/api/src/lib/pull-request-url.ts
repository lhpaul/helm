import type { PrKey } from '../services/review-approval-store.js';

const PULL_REQUEST_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9]\d{0,9})\/?$/;

/**
 * Parses `https://github.com/<owner>/<repo>/pull/<number>` with an optional
 * trailing slash and nothing else: no query, fragment or extra segments (#174).
 */
export function parsePullRequestUrl(url: string): PrKey | null {
  const match = PULL_REQUEST_URL.exec(url);
  if (!match) return null;
  const [, owner, repo, number] = match as unknown as [string, string, string, string];
  const prNumber = Number(number);
  if (repo === '.' || repo === '..' || prNumber >= 2 ** 31) return null;
  return { owner, repo, prNumber };
}
