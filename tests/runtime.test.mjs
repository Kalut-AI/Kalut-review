import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runtimeFor } from '../src/config.mjs';
import { release } from '../src/common.mjs';

const bin = fileURLToPath(new URL('../bin/kalut-review.mjs', import.meta.url));
test('legacy configs retain Docker, explicit runtimes never fall back silently', () => {
  assert.equal(runtimeFor({}, {}, {}), 'docker');
  assert.equal(runtimeFor({}, {runtime:'api'}, {}), 'api');
  assert.equal(runtimeFor({}, {runtime:'api'}, {KALUT_RUNTIME:'native'}), 'native');
  assert.equal(runtimeFor({runtime:'docker'}, {runtime:'native'}, {KALUT_RUNTIME:'api'}), 'docker');
  for (const runtime of ['auto', 'API', false, 1, '']) {
    assert.throws(() => runtimeFor({}, {runtime}, {}), /Select a runtime/);
  }
  assert.throws(() => runtimeFor({image:'unused'}, {runtime:'api'}, {}), /--image/);
});

test('init writes a safe example once, verify checks committed policy readiness without starting a review', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'kalut-init-'));
  t.after(() => rm(cwd, {recursive:true, force:true}));
  const env = { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, HOME:cwd, USERPROFILE:cwd,
    KALUT_PROJECT_SECRET:'private-fixture', OPENAI_API_KEY:'model-fixture' };
  const launch = async (...args) => {
    const child = spawn(process.execPath, [bin,...args], {cwd,env});
    let text = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { text += data; });
    const [code] = await once(child,'close');
    assert.doesNotMatch(text,/private-fixture|model-fixture/);
    return {code,text};
  };
  assert.equal((await launch('--version')).text.trim(),release);
  assert.equal((await launch('init')).code,0);
  const file = join(cwd,'.kalut','config.toml');
  const config = await readFile(file,'utf8');
  assert.match(config,/runtime = "api"/);
  assert.doesNotMatch(config,/private-fixture|model-fixture/);
  assert.equal((await launch('init','--runtime','native')).code,1);
  assert.equal(await readFile(file,'utf8'), config);
  const git = (...args) => execFileSync('git',args,{cwd});
  git('init','-q');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base');
  await writeFile(file, 'runtime = "invalid-working-tree"');
  let ready = 1;
  const calls = [];
  const server = createServer(async (req,res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks));
    if (req.headers.authorization !== 'Bearer private-fixture') return res.writeHead(401).end();
    if (msg.method.startsWith('notifications/')) return res.writeHead(202).end();
    const result = msg.method === 'initialize' ? {
      protocolVersion:msg.params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'},
    } : {content:[],structuredContent:{project_id:31,ready_policy_count:ready}};
    if (msg.method === 'tools/call') calls.push(msg.params.name);
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:msg.id,result}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  env.KALUT_MCP_URL = 'http://127.0.0.1:' + server.address().port + '/mcp';
  const ok = await launch('verify');
  assert.equal(ok.code,0,ok.text);
  assert.match(ok.text,/Project 31.*1 ready polic.*api/);
  const endpoint = env.KALUT_MCP_URL;
  env.KALUT_MCP_URL = 'http://insecure.example.invalid/mcp';
  assert.match((await launch('verify')).text,/HTTPS Kalut endpoint/);
  env.KALUT_MCP_URL = endpoint;
  const base = git('rev-parse', 'HEAD').toString().trim();
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qam','untrusted');
  assert.equal((await launch('verify')).code,1);
  Object.assign(env, {
    CI_PIPELINE_SOURCE:'merge_request_event', CI_MERGE_REQUEST_IID:'42',
    CI_MERGE_REQUEST_DIFF_BASE_SHA:base, CI_COMMIT_SHA:git('rev-parse', 'HEAD').toString().trim(),
    CI_MERGE_REQUEST_PROJECT_URL:'https://gitlab.example/repo',
  });
  assert.equal((await launch('verify')).code,0);
  ready = 0;
  assert.equal((await launch('verify')).code,1);
  assert.deepEqual(calls,['kalut_status','kalut_status','kalut_status']);
});
