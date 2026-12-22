import { describe, expect, it } from 'vitest';
import { parsePullRequestUrl } from './pull-request-url.js';

const base = 'https://github.com/acme/tools';

describe('parsePullRequestUrl', () => {
  it.each([
    [`${base}/pull/7`, { owner: 'acme', repo: 'tools', prNumber: 7 }],
    [`${base}/pull/7/`, { owner: 'acme', repo: 'tools', prNumber: 7 }],
    [
      'https://github.com/A-b/x.y_z/pull/2147483647',
      { owner: 'A-b', repo: 'x.y_z', prNumber: 2147483647 },
    ],
  ])('accepts %s', (url, expected) => {
    expect(parsePullRequestUrl(url)).toEqual(expected);
  });

  it.each([
    ['another host', 'https://gitlab.com/acme/tools/pull/7'],
    ['a look-alike host', 'https://github.com.evil.io/acme/tools/pull/7'],
    ['credentials', 'https://github.com@evil.io/acme/tools/pull/7'],
    ['http', 'http://github.com/acme/tools/pull/7'],
    ['extra segments', `${base}/pull/7/files`],
    ['two trailing slashes', `${base}/pull/7//`],
    ['a query', `${base}/pull/7?x=1`],
    ['a fragment', `${base}/pull/7#x`],
    ['issues', `${base}/issues/7`],
    ['zero', `${base}/pull/0`],
    ['a leading zero', `${base}/pull/07`],
    ['2^31', `${base}/pull/2147483648`],
    ['a huge number', `${base}/pull/99999999999999`],
    ['an owner with a dot', 'https://github.com/ac.me/tools/pull/7'],
    ['a long owner', `https://github.com/${'a'.repeat(40)}/tools/pull/7`],
    ['a long repo', `https://github.com/acme/${'a'.repeat(101)}/pull/7`],
    ['an encoded repo', 'https://github.com/acme/to%2Fols/pull/7'],
    ['repo .', 'https://github.com/acme/./pull/7'],
    ['repo ..', 'https://github.com/acme/../pull/7'],
    ['a newline', `${base}/pull/7\n`],
    ['surrounding spaces', ` ${base}/pull/7`],
  ])('rejects %s', (_name, url) => {
    expect(parsePullRequestUrl(url)).toBeNull();
  });
});
