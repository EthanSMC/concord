// Only a repository root can become a GitHub link. Reject credentials, paths to
// individual files, query strings and dot segments before any URL normalization.
export function githubRepoUrl(value: string | null | undefined): string | null {
  const match = value?.trim().match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+)\/([a-z0-9_.-]+)\/?$/i);
  if (!match) return null;
  const repo = match[2].replace(/\.git$/i, '');
  if (!repo || /^\.{1,2}$/.test(repo)) return null;
  return 'https://github.com/' + match[1] + '/' + repo;
}

// Preserve safe self-hosted repository addresses without publishing private
// local paths or embedded credentials from older Git configurations.
export function publicRepoUrl(value: string | null | undefined): string | null {
  const github = githubRepoUrl(value);
  if (github) return github;
  const url = value?.trim();
  if (!url || !/^(?:https:\/\/|ssh:\/\/git@|git@)[a-z0-9.-]+(?::\d+)?[/:][a-z0-9_./-]+$/i.test(url)) return null;
  if (/^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[/:]/i.test(url) || /\/\.{1,2}(?:\/|$)/.test(url)) return null;
  return url;
}
