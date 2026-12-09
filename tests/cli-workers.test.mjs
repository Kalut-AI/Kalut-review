import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { cliWorkers } from '../src/cli-workers.mjs';
import { RoleFailure } from '../src/role-result.mjs';

const env = {
  KALUT_ISOLATED_RUNNER:'1', KALUT_CODEX_BIN:process.execPath, KALUT_CLAUDE_BIN:process.execPath,
  OPENAI_API_KEY:'codex-only', ANTHROPIC_API_KEY:'claude-only',
  KALUT_PROJECT_SECRET:'private-project', GITHUB_TOKEN:'private-git', GITLAB_TOKEN:'private-git',
  PATH:'untrusted-path', NODE_OPTIONS:'untrusted', CODEX_HOME:'untrusted', CLAUDE_CONFIG_DIR:'untrusted',
};
const codex = { harness:'codex', instructions:'Use the policy.', codex:{
  model:'gpt-5.4-mini', model_reasoning_effort:'low', mcp_servers:{ unexpected:{command:'untrusted'} },
} };
const claude = { harness:'claude', instructions:'Judge.', claude:{model:'sonnet',effort:'medium'} };
const schema = { type:'object', properties:{ok:{type:'boolean'}}, required:['ok'], additionalProperties:false };
const context = {diff:'untrusted-PR-data', policy:'company-policy'};
const signal = new AbortController().signal;
const output = {ok:true};
function completed(...items) {
  return {code:0, text:[...items.map(item => ({type:'item.completed',item})),
    {type:'turn.completed'}].map(e => JSON.stringify(e)).join('\n')};
}
const response = completed({type:'agent_message',text:JSON.stringify(output)});

test('native runtime requires a disposable runner and explicit trusted executables', async () => {
  const agents = { reviewer1:codex, judge:claude };
  for (const [override,pattern] of [
    [{KALUT_ISOLATED_RUNNER:''},/KALUT_ISOLATED_RUNNER/],
    [{KALUT_CODEX_BIN:'codex'},/KALUT_CODEX_BIN/],
    [{KALUT_CLAUDE_BIN:''},/KALUT_CLAUDE_BIN/],
    [{KALUT_CLAUDE_BIN:join(process.execPath, 'missing')},/KALUT_CLAUDE_BIN/],
    [{OPENAI_API_KEY:env.KALUT_PROJECT_SECRET},/separate/],
  ]) await assert.rejects(cliWorkers(agents, signal, {env:{...env,...override}}), pattern);
  const profile = {...codex, codex:{...codex.codex, openai_base_url:'http://models.example.com/v1'}};
  await assert.rejects(cliWorkers({reviewer1:profile}, signal, {env}), /HTTPS/);
});

test('each CLI invocation gets private storage and only its own provider credential', async () => {
  const invocations = [];
  const workers = await cliWorkers({reviewer1:codex,judge:claude}, signal, {env,
    async execute(path, args, options) {
      const isCodex = args[0] === 'exec';
      const config = isCodex ? parse(await readFile(join(options.cwd, 'config.toml'), 'utf8')) : null;
      invocations.push({path,args,options,config});
      return isCodex ? response : { code:0,text:JSON.stringify({
        type:'result',subtype:'success',is_error:false,structured_output:output,
      }) };
    },
  });
  await assert.rejects(workers.agent('invalid', context, schema), /Unknown/);
  const results = await Promise.all(['reviewer1','judge','reviewer1'].map(role => workers.agent(role, context, schema)));
  assert.deepEqual(results, [output,output,output]);
  assert.equal(new Set(invocations.map(c => c.options.cwd)).size, 3);
  for (const {path,args,options,config} of invocations) {
    assert.equal(path,await realpath(process.execPath));
    const {env:child,cwd,input} = options;
    assert.equal(child.HOME,cwd);
    assert.equal(child.TMPDIR,cwd);
    assert.ok(input.includes(context.diff));
    assert.ok(!args.join(' ').includes(context.diff));
    assert.doesNotMatch(JSON.stringify({config,args,child,input}),/private-project|private-git|untrusted-path/);
    assert.equal(child.NODE_OPTIONS,undefined);
    assert.equal(options.signal.aborted,false);
    assert.equal(options.killTree,true);
    assert.ok(options.limit <= 4 * 1024 * 1024);
    if (config) {
      assert.equal(child.CODEX_HOME,cwd);
      assert.equal(child.OPENAI_API_KEY,env.OPENAI_API_KEY);
      assert.equal(child.ANTHROPIC_API_KEY,undefined);
      assert.equal(config.model_providers.kalut_native.env_key,'OPENAI_API_KEY');
      assert.equal(config.model_providers.kalut_native.base_url,'https://api.openai.com/v1');
      assert.equal(config.approval_policy,'never');
      assert.equal(config.web_search,'disabled');
      assert.deepEqual(Object.keys(config.mcp_servers),[]);
      for (const key of ['shell_tool','multi_agent','hooks','plugins','view_image','unified_exec']) {
        assert.equal(config.features[key],false);
      }
      assert.equal(args[args.indexOf('--sandbox')+1],'read-only');
      assert.ok(args.includes('--ignore-rules'));
      assert.ok(args.includes('--ephemeral'));
    } else {
      assert.equal(child.CLAUDE_CONFIG_DIR,cwd);
      assert.equal(child.ANTHROPIC_API_KEY,env.ANTHROPIC_API_KEY);
      assert.equal(child.OPENAI_API_KEY,undefined);
      for (const flag of ['--bare','--strict-mcp-config','--disable-slash-commands','--no-session-persistence']) {
        assert.ok(args.includes(flag));
      }
      assert.equal(args[args.indexOf('--tools')+1],'');
      assert.equal(args[args.indexOf('--permission-mode')+1],'dontAsk');
      assert.equal(args[args.indexOf('--effort')+1],'medium');
    }
    await assert.rejects(access(cwd),{code:'ENOENT'});
  }
  await workers.clean();
  await assert.rejects(workers.agent('judge',context,schema),{name:'AbortError'});
});

test('native Codex honors a trusted gateway without inheriting unrelated configuration', async () => {
  const profile = {...codex, codex:{ ...codex.codex, model_provider:'internal', model_providers:{
    internal:{name:'internal',base_url:'https://models.example.com/v1',env_key:'TEAM_API_KEY'},
    unused:{name:'unused',base_url:'https://other.example.com/v1',env_key:'OTHER_API_KEY'},
  }}};
  let sent;
  const workers = await cliWorkers({reviewer1:profile},signal,{env:{...env,TEAM_API_KEY:'team-only'},
    async execute(_program,_args,options) {
      sent = {env:options.env,config:parse(await readFile(join(options.cwd,'config.toml'),'utf8'))};
      return response;
    },
  });
  await workers.agent('reviewer1',context,schema);
  await workers.clean();
  assert.equal(sent.env.TEAM_API_KEY,'team-only');
  assert.equal(sent.env.OPENAI_API_KEY,undefined);
  assert.equal(sent.config.model_provider,'internal');
  assert.deepEqual(Object.keys(sent.config.model_providers),['internal']);
});

test('native worker rejects incomplete, tool-using, malformed and out-of-schema output without leaking it', async () => {
  const marker = 'sensitive-fixture';
  for (const result of [
    {code:0,text:'invalid ' + marker}, {code:1,text:marker},
    {code:0,text:'{"type":"turn.failed"}'}, completed({type:'agent_message',text:'{}'}),
    completed({type:'command_execution'}, {type:'agent_message',text:JSON.stringify(output)}),
    completed({type:'agent_message',text:JSON.stringify(output)}, {type:'agent_message',text:marker}),
    null,
  ]) {
    const workers = await cliWorkers({reviewer1:codex},signal,{env,execute:async () => {
      if (!result) throw Error(marker);
      return result;
    }});
    await assert.rejects(workers.agent('reviewer1',context,schema), error =>
      error instanceof RoleFailure && !error.message.includes(marker));
    await workers.clean();
  }
});

test('cancellation stops the in-flight process and cleans its private directory',async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const workers = await cliWorkers({judge:claude},controller.signal,{env,
    execute:(_path,_args,{cwd,signal}) => new Promise((_resolve,reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {once:true});
      started.resolve(cwd);
    }),
  });
  const pending = workers.agent('judge',context,schema);
  const dir = await started.promise;
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  await workers.clean();
  await assert.rejects(access(dir),{code:'ENOENT'});
});

test('cancelling a native process also stops children holding its output pipe', { timeout:15000 }, async t => {
  const { run } = await import('../src/common.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { setTimeout:wait } = await import('node:timers/promises');
  const dir = await mkdtemp(join(tmpdir(),'kalut-tree-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const controller = new AbortController();
  const child = "require('node:fs').writeFileSync('ready',''); setTimeout(() => require('node:fs').writeFileSync('late',''),1200)";
  const parent = "require('node:child_process').spawn(process.execPath,['-e',process.argv[1]],{stdio:'inherit'})";
  const task = run(process.execPath,['-e',parent,child],{cwd:dir,killTree:true,signal:controller.signal});
  const stopped = assert.rejects(task,/interrupted/);
  try {
    for (let i=0; i<150; i++) {
      if (await access(join(dir,'ready')).then(()=>true,()=>false)) break;
      await wait(40);
    }
    await access(join(dir,'ready'));
  } finally { controller.abort(); }
  await stopped;
  await wait(1350);
  await assert.rejects(access(join(dir,'late')),{code:'ENOENT'});
});
