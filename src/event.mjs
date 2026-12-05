import { readFileSync } from 'node:fs';
import { ensure, run } from './common.mjs';

const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
export function event(env = process.env) {
  let base, head, provider, id, title, url, source, target, key, author;
  const owner = {};
  if (env.GITHUB_ACTIONS === 'true') {
    const pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH)).pull_request;
    ensure(pr, 'Expected a pull_request event.');
    ({ number: id, title, html_url: url } = pr);
    base = pr.base.sha; head = pr.head.sha; source = pr.head.ref; target = pr.base.ref;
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
    provider = 'gitlab'; key = env.CI_PROJECT_ID + ':' + env.CI_PIPELINE_ID + ':' + env.CI_JOB_ID;
  }
  ensure(sha.test(base) && sha.test(head) && /^\d+$/.test(id) && url?.startsWith('https://'),
    'Invalid CI revision or merge request metadata.');
  return { base, head, provider, id: String(id), reference: { provider, external_id: String(id), commit_sha: head },
    metadata: { merge_request_id: String(id), merge_request_title: title, merge_request_url: url,
      source_branch: source, target_branch: target, commit_sha: head, owner_username: author, ...owner, idempotency_key: key } };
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
