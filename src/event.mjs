import { readFileSync } from 'node:fs';
import { ensure, run } from './common.mjs';

const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

// Only forward a distinct, canonical repository URL from the CI event. Never
// use a checkout remote, which can contain credentials or a local mirror.
function forkRepository(candidate, request, provider) {
  if (typeof candidate !== 'string' || !candidate || candidate.length > 2048) return;
  const repo = URL.parse(candidate);
  const change = URL.parse(request);
  if (!repo || !change || repo.protocol !== 'https:' || repo.origin !== change.origin ||
      repo.origin + repo.pathname !== candidate || !/^[A-Za-z0-9.-]+$/.test(repo.hostname) ||
      !/^\/[\w.-]+(?:\/[\w.-]+)+$/.test(repo.pathname)) return;
  const parts = repo.pathname.slice(1).split('/');
  if (provider === 'github' && parts.length !== 2) return;
  const target = change.pathname.split(provider === 'github' ? '/pull/' : '/-/merge_requests/')[0];
  if (repo.pathname.toLowerCase() !== target.toLowerCase()) return repo.href;
}

export function event(env = process.env) {
  let base, head, provider, id, title, url, source, target, key, author, repository;
  const owner = {};
  if (env.GITHUB_ACTIONS === 'true') {
    const pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH)).pull_request;
    ensure(pr, 'Expected a pull_request event.');
    ({ number: id, title, html_url: url } = pr);
    base = pr.base.sha; head = pr.head.sha; source = pr.head.ref; target = pr.base.ref;
    repository = pr.head.repo?.html_url;
    author = pr.user.login; provider = 'github';
    // The workflow actor can differ from the author, especially on a rerun.
    if (Number.isSafeInteger(pr.user.id) && pr.user.id > 0) {
      const server = new URL(env.GITHUB_SERVER_URL || 'https://github.com');
      ensure(server.protocol === 'https:' && server.origin === new URL(url).origin,
        'GitHub server does not match the pull request host.');
      owner.owner_git_host = server.host;
      owner.owner_git_id = pr.user.id;
    }
    key = env.GITHUB_REPOSITORY + ':' + env.GITHUB_RUN_ID + ':' + env.GITHUB_RUN_ATTEMPT;
  } else {
    ensure(env.CI_PIPELINE_SOURCE === 'merge_request_event', 'Expected a GitHub PR or GitLab MR pipeline.');
    id = env.CI_MERGE_REQUEST_IID; title = env.CI_MERGE_REQUEST_TITLE;
    base = env.CI_MERGE_REQUEST_DIFF_BASE_SHA; head = env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA || env.CI_COMMIT_SHA;
    source = env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME; target = env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME;
    url = env.CI_MERGE_REQUEST_PROJECT_URL + '/-/merge_requests/' + id;
    repository = env.CI_MERGE_REQUEST_SOURCE_PROJECT_URL;
    provider = 'gitlab'; key = env.CI_PROJECT_ID + ':' + env.CI_PIPELINE_ID + ':' + env.CI_JOB_ID;
  }
  ensure(sha.test(base) && sha.test(head) && /^\d+$/.test(id) && url?.startsWith('https://'),
    'Invalid CI revision or merge request metadata.');
  return { base, head, provider, id: String(id), sourceRepository: forkRepository(repository, url, provider),
    reference: { provider, external_id: String(id), commit_sha: head },
    metadata: { merge_request_id: String(id), merge_request_title: title, merge_request_url: url,
      source_branch: source, target_branch: target, commit_sha: head, owner_username: author, ...owner, idempotency_key: key } };
}

// Keep the target revision for trusted configuration. A three-dot diff starts
// at the common ancestor, which may differ from that target.
export async function comparisonBase(ev, signal) {
  const { text } = await run('git', ['merge-base', ev.base, ev.head], { signal, limit: 128 });
  const base = text.trim();
  ensure(sha.test(base), 'Invalid Git comparison base.', 'context_unavailable');
  return base;
}

const diffOptions = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames'];
export async function pinnedDiff(base, head, signal) {
  const { text } = await run('git', [...diffOptions, base, head, '--'], { signal, limit: 4 * 1024 * 1024 });
  return text;
}

// Partial hints could silently exclude applicable path-scoped policies.
// Include both sides of renames. Keep large or nonportable sets unscoped.
export async function policyPaths(base, head, signal) {
  const { text } = await run('git', [...diffOptions, '--no-renames', '--name-only', '-z', base, head, '--'],
    { signal, limit: 4 * 1024 * 1024 });
  const paths = text.split('\0').filter(Boolean);
  if (!paths.length || paths.length > 50 || paths.some(path =>
    path.length > 200 || path.trim() !== path || /^.:\//u.test(path) || /[\p{Cc}\ufffd\\]/u.test(path))) return;
  return paths;
}

// File identities come from the same pinned trees as the diff, never a worker.
// NUL framing prevents tabs, spaces and newlines in paths from changing records.
export async function changedLocations(base, head, signal) {
  const { text } = await run('git', [...diffOptions, '--name-status', '-z', base, head, '--'],
    { signal, limit: 4 * 1024 * 1024 });
  const records = text.split('\0');
  const locations = new Map();
  for (let i = 0; i < records.length - 1;) {
    const status = records[i++];
    const file = records[i++];
    const next = status.startsWith('R') ? records[i++] : undefined;
    // Git paths are byte strings. Avoid mapping a lossy UTF-8 decode to a
    // different file, or sending a path outside the location schema's bounds.
    if (!file || file.includes('\uFFFD') || file.length > 1024 || next?.includes('\uFFFD')) continue;
    if (next) {
      locations.set(next, { side: 'head', old_file: file });
      locations.set(file, { side: 'base', old_file: file });
    } else if (status === 'D') locations.set(file, { side: 'base' });
    else if (status === 'A') locations.set(file, { side: 'head', old_file: null });
    else if (status === 'M') locations.set(file, { side: 'head' });
  }
  return locations;
}

export async function gitText(commit, path, optional = false) {
  ensure(!path.startsWith('/') && !path.split('/').some(part => !part || part === '..') && !path.includes(':'),
    'Configuration file must be a repository-relative path.');
  // git show reads the pinned blob without following a checkout symlink.
  const spec = commit + ':' + path;
  const tree = await run('git', ['ls-tree', '-z', commit, '--', ':(literal)' + path]);
  if (!tree.text && optional) return undefined;
  ensure(/^100(644|755) blob /.test(tree.text), 'Missing regular configuration file: ' + path);
  return (await run('git', ['show', spec], { limit: 1024 * 1024 })).text;
}
