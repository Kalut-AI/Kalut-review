import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../action/index.mjs', import.meta.url));
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
function run(env) {
  return spawnSync(process.execPath, [entry, '--version'], {
    encoding:'utf8', env:{ SystemRoot:process.env.SystemRoot, ...env },
  });
}

test('action prints the release version without credentials only on explicit request', () => {
  const result = run({ 'INPUT_VERSION-ONLY':'true' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), version);
  assert.notEqual(run({ KALUT_RUNTIME:'api' }).status, 0);
});

test('action rejects invalid runtimes and endpoints before using the workspace', () => {
  for (const runtime of ['docker','api --comments','']) {
    assert.match(run({ KALUT_RUNTIME:runtime }).stderr, /Select api or native/);
  }
  for (const url of ['http://example.org','https://user:private-value@example.org','https://example.org/?private-value']) {
    const result = run({ KALUT_RUNTIME:'api', KALUT_MCP_URL:url });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /HTTPS Kalut endpoint/);
    assert.doesNotMatch(result.stderr, /private-value/);
  }
});

test('action refuses a linked review checkout or linked Git directory', async t => {
  const parent = await mkdtemp(join(tmpdir(),'kalut-action-'));
  t.after(() => rm(parent,{recursive:true,force:true}));
  const env = { GITHUB_WORKSPACE:parent, KALUT_RUNTIME:'api' };
  const target = join(parent,'target');
  const change = join(parent,'change');
  await mkdir(join(target,'.git'),{recursive:true});
  await symlink(target, change, 'junction');
  assert.match(run(env).stderr, /Expected the prepared review repository/);
  await rm(change);
  await mkdir(change);
  await symlink(join(target,'.git'), join(change,'.git'), 'junction');
  assert.match(run(env).stderr, /Expected the prepared review repository/);
});

test('preinstalled workflow requires the matching release and never installs Kalut', async () => {
  const workflow = await readFile(new URL('../.github/workflows/kalut-review.yml', import.meta.url), 'utf8');
  const [standard, enterprise] = workflow.split(/\n  preinstalled:\s*\n/);
  assert.match(standard, /uses: \$\/action/);
  assert.doesNotMatch(workflow, /npm ci|npm install|setup-node@/);
  assert.ok(enterprise.includes('$(/usr/local/bin/kalut --version)" == \'' + version + '\''));
  assert.match(enterprise, /\/usr\/local\/bin\/kalut review --runtime api --no-comments/);
  assert.doesNotMatch(enterprise, /uses: \$\/action|curl |wget /);
});
