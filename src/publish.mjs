import { ensure, findingLabels } from './common.mjs';

// Only a successful, current-head receipt reaches this publisher.
export async function publish(event, result, env = process.env, request = fetch) {
  const github = event.provider === 'github';
  const token = github ? env.GITHUB_TOKEN : env.GITLAB_TOKEN;
  ensure(token, 'Set the CI comment credential or use --no-comments.');
  const api = github ? (env.GITHUB_API_URL || 'https://api.github.com') + '/repos/' + env.GITHUB_REPOSITORY
    : env.CI_API_V4_URL + '/projects/' + encodeURIComponent(env.CI_MERGE_REQUEST_PROJECT_ID || env.CI_PROJECT_ID);
  const resource = github ? '/pulls/' + event.id : '/merge_requests/' + event.id;
  const notes = github ? '/issues/' + event.id + '/comments' : resource + '/notes';
  const headers = { 'Content-Type':'application/json', ...(github ? { Authorization:'Bearer ' + token } : {'PRIVATE-TOKEN':token}) };
  async function apiCall(path, method = 'GET', body) {
    const res = await request(path, { method, headers, redirect:'error', signal:AbortSignal.timeout(30000),
      body: body ? JSON.stringify({body}) : undefined });
    ensure(res.ok, 'Git host comment API returned HTTP ' + res.status + '. Rerun to publish the saved review.');
    return res.json();
  }
  const current = async () => {
    const mr = await apiCall(api + resource);
    ensure((github ? mr.head.sha : mr.sha) === event.head, 'Review was superseded by a new head commit.');
  };
  await current();
  const gitlabUser = github ? null : (await apiCall(env.CI_API_V4_URL + '/user')).id;
  const previous = new Map();
  for (let page = 1;;page++) {
    const rows = await apiCall(api + notes + '?per_page=100&page=' + page);
    for (const row of rows) {
      const ours = github ? row.user?.login === 'github-actions[bot]' : row.author?.id === gitlabUser;
      const match = ours && /^<!-- (?:kalut-review|kalutx):([a-f0-9]{64}) -->/.exec(row.body || '');
      if (match) previous.set(match[1], row);
    }
    if (rows.length < 100) break;
  }
  for (const f of result.findings) {
    const marker = '<!-- kalut-review:' + f.fingerprint + ' -->';
    const location = f.location ? f.location.file.replace(/^\/snapshot\//, '') + ':' + f.location.start_line : '';
    const safe = text => String(text).replaceAll('@','@\u200b');
    const rule = f.rule_id && /^KALUT-\d+-[A-F0-9]{16}$/.test(f.rule_id) ? 'Rule ' + f.rule_id : '';
    const origin = f.change_origin === 'pre_existing' ? 'Pre-existing' : f.change_origin === 'uncertain' ? 'Origin uncertain' : '';
    const body = [marker, '**' + safe(f.title) + '** (' + findingLabels[f.severity] + ')', [safe(location),rule,origin].filter(Boolean).join(' · '),
      safe(f.description), safe(f.recommendation), 'Reviewed commit ' + event.head].filter(Boolean).join('\n\n');
    const existing = previous.get(f.fingerprint);
    if (existing?.body === body) continue;
    await current();
    if (existing) {
      const path = github ? '/issues/comments/' + existing.id : notes + '/' + existing.id;
      await apiCall(api + path, github ? 'PATCH' : 'PUT', body);
    } else await apiCall(api + notes, 'POST', body);
  }
}
