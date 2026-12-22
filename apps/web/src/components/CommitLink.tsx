export function CommitLink({ owner, repo, sha }: { owner: string; repo: string; sha: string }) {
  return (
    <a
      href={`https://github.com/${owner}/${repo}/commit/${sha}`}
      target="_blank"
      rel="noreferrer"
      className="font-mono text-indigo-600 hover:text-indigo-800"
    >
      {sha.slice(0, 7)}
    </a>
  );
}
