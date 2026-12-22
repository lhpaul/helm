import type { CodeRepo, Product } from '@helm/shared';
import { parseGitHubRepoUrl } from './github-pr.js';
import { getProductRegistry } from './index.js';

export type ProductRepoMatch =
  | { kind: 'found'; product: Product; codeRepo: CodeRepo }
  | { kind: 'none' }
  /** Two products list the repo: a configuration error, never guessed. */
  | { kind: 'ambiguous'; slugs: string[] };

/** The product's `code_repos` entry for a repo, matched case-insensitively. */
export function findCodeRepo(product: Product, owner: string, repo: string): CodeRepo | undefined {
  return product.code_repos.find((entry) => {
    try {
      const parsed = parseGitHubRepoUrl(entry.url);
      return (
        parsed.owner.toLowerCase() === owner.toLowerCase() &&
        parsed.repo.toLowerCase() === repo.toLowerCase()
      );
    } catch {
      return false;
    }
  });
}

/** Resolves the registered product whose `code_repos` contains the repo (#174). */
export async function findProductByCodeRepo(
  owner: string,
  repo: string,
): Promise<ProductRepoMatch> {
  const matches = (await getProductRegistry()).flatMap((product) => {
    const codeRepo = findCodeRepo(product, owner, repo);
    return codeRepo ? [{ product, codeRepo }] : [];
  });
  if (matches.length > 1) {
    return { kind: 'ambiguous', slugs: matches.map(({ product }) => product.product.slug) };
  }
  return matches[0] ? { kind: 'found', ...matches[0] } : { kind: 'none' };
}
