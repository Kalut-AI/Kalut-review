import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configFor, workerCodex } from '../src/config.mjs';
import { executeRole, modelCredentials } from '../src/harness.mjs';
import { failure } from '../src/role-result.mjs';

const schema = { type:'object', properties:{ findings:{ type:'array' } }, required:['findings'], additionalProperties:false };
const base = { schema, context:{ diff:'untrusted fixture' }, instructions:'frozen role' };
const claude = { ...base, harness:'claude', claude:{ model:'sonnet' } };
const codex = { ...base, codex:{ model:'fixture' } };
const ok = { findings:[] };
const envelope = { type:'result', subtype:'success', is_error:false, structured_output:ok };

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(),'kalut-harness-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  return dir;
}

test('protected review config selects the default harness, trusted role overrides and prompts', async t => {
  const cwd = process.cwd();
  const saved = { CODEX_HOME:process.env.CODEX_HOME, KALUT_HARNESS:process.env.KALUT_HARNESS };
  const dir = await temporary(t);
  try {
    process.chdir(dir);
    process.env.CODEX_HOME = dir;
    delete process.env.KALUT_HARNESS;
    const git = (...args) => execFileSync('git',args);
    git('init','-q');
    await mkdir('.kalut');
    await writeFile('.kalut/review.toml', [
      'harness="codex"', '[claude]', 'model="sonnet"', '[agents.judge]',
      'harness="claude"', 'instructions_file=".kalut/judge.md"', '[agents.judge.claude]', 'model="opus"',
    ].join('\n'));
    await writeFile('.kalut/judge.md','Trusted judgment');
    git('add','.');
    git('-c','user.name=Fixture','-c','user.email=test@example.org','commit','-qm','trusted');
    await writeFile('.kalut/review.toml','harness="untrusted"');
    const {agents} = await configFor('HEAD',{});
    assert.equal(agents.reviewer1.harness,'codex');
    assert.equal(agents.reviewer1.customInstructions,false);
    assert.deepEqual(agents.judge,{ harness:'claude', claude:{model:'opus'}, instructions:'Trusted judgment', customInstructions:true });
    process.env.KALUT_HARNESS = 'claude';
    const overridden = await configFor('HEAD',{});
    assert.equal(overridden.agents.reviewer1.claude.model,'sonnet');
    assert.equal(overridden.agents.reviewer1.codex,undefined);
    await assert.rejects(configFor('HEAD',{config:['mcp_servers.kalut.bearer_token_env_var="ANTHROPIC_API_KEY"']}),/separate project/);
    process.env.KALUT_HARNESS = 'untrusted';
    await assert.rejects(configFor('HEAD',{}),/Select the codex or claude/);
  } finally {
    process.chdir(cwd);
    for (const name of ['KALUT_HARNESS','CODEX_HOME']) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

test('a mixed review resolves each provider separately before starting any workers', () => {
  const env = { MODEL_API_KEY:'fallback', OPENAI_API_KEY:'openai', ANTHROPIC_API_KEY:'anthropic', KALUT_PROJECT_SECRET:'private' };
  assert.deepEqual(modelCredentials({ codex, claude },env), {
    codex:{key:'OPENAI_API_KEY',value:'openai'}, claude:{key:'ANTHROPIC_API_KEY',value:'anthropic'},
  });
  assert.throws(() => modelCredentials({ codex, claude },{ ...env, ANTHROPIC_API_KEY:'' }),/dedicated provider/);
  assert.throws(() => modelCredentials({ claude },{ ...env, ANTHROPIC_API_KEY:'private' }),/separate/);
  assert.deepEqual(modelCredentials({ claude },{MODEL_API_KEY:'fixture'}).claude,{key:'ANTHROPIC_API_KEY',value:'fixture'});
  assert.deepEqual(modelCredentials({ codex },{MODEL_API_KEY:'fixture'}).codex,{key:'OPENAI_API_KEY',value:'fixture'});
  const gateway = env_key => ({ codex:{ model_provider:'company',model_providers:{company:{env_key}} } });
  for (const unsafe of ['GITLAB_TOKEN','CI_JOB_TOKEN','PATH','KALUT_PROJECT_SECRET','GITHUB_API_KEY','NODE_OPTIONS','--env-file']) {
    assert.throws(() => modelCredentials({ judge:gateway(unsafe) },env),/dedicated model/);
  }
  assert.equal(modelCredentials({judge:gateway(undefined)},env).judge,null);
  assert.throws(() => modelCredentials({claude,judge:gateway('MODEL_API_KEY')},env),/dedicated provider/);
  assert.deepEqual(modelCredentials({ judge:gateway('COMPANY_API_KEY') },env).judge,{key:'COMPANY_API_KEY',value:'fallback'});
});

test('legacy Codex reads a private schema and passes its prompt through stdin', async t => {
  const home = await temporary(t);
  const result = await executeRole(codex,home,async (command,args,options) => {
    assert.ok(command.endsWith('/codex'));
    assert.equal(args[0],'exec');
    assert.equal(args.at(-1),'-');
    assert.equal(args[args.indexOf('-C')+1],'/tmp');
    assert.ok(args.includes('--ephemeral'));
    assert.equal(options.env.CODEX_HOME,home);
    assert.match(options.input,/frozen role/);
    assert.match(options.input,/untrusted fixture/);
    assert.ok(!args.join(' ').includes('untrusted fixture'));
    assert.deepEqual(JSON.parse(await readFile(args[args.indexOf('--output-schema')+1])),schema);
    await writeFile(args[args.indexOf('-o')+1],JSON.stringify(ok));
    return { code:0, text:'private event log' };
  });
  assert.deepEqual(result,{code:0,value:ok});
});

test('Claude uses read-only tools, excludes project settings, and returns only structured output', async t => {
  const home = await temporary(t);
  const result = await executeRole(claude,home,async (command,args,options) => {
    assert.ok(command.endsWith('/claude'));
    for (const flag of ['-p','--bare','--disable-slash-commands','--strict-mcp-config','--no-session-persistence']) {
      assert.ok(args.includes(flag));
    }
    const after = flag => args[args.indexOf(flag)+1];
    assert.equal(after('--permission-mode'),'dontAsk');
    assert.equal(after('--tools'),'Read,Glob,Grep');
    assert.equal(after('--setting-sources'),'user');
    assert.equal(after('--add-dir'),'/snapshot');
    assert.equal(after('--model'),'sonnet');
    assert.deepEqual(JSON.parse(after('--json-schema')),schema);
    assert.equal(options.env.CLAUDE_CONFIG_DIR,home);
    assert.ok(!Object.hasOwn(options.env,'KALUT_PROJECT_SECRET'));
    assert.ok(!args.join(' ').includes('untrusted fixture'));
    assert.match(options.input,/untrusted fixture/);
    return { code:0, text:JSON.stringify({ ...envelope, result:'untrusted free text' }) };
  });
  assert.deepEqual(result,{code:0,value:ok});
});

test('Claude errors, refusals and invalid results fail closed without returning provider text', async t => {
  const home = await temporary(t);
  for (const [text, code, expected] of [
    ['not json',0,failure.json],
    [JSON.stringify({...envelope,is_error:true,result:'unauthorized HTTP 401'}),0,failure.access],
    [JSON.stringify({...envelope,is_error:true,result:'API Error: 403 private response'}),1,failure.access],
    [JSON.stringify({...envelope,is_error:true,result:'credit balance is too low'}),1,failure.quota],
    [JSON.stringify({...envelope,structured_output:undefined,result:JSON.stringify(ok)}),0,failure.missing],
    [JSON.stringify({...envelope,structured_output:{findings:'private'}}),0,failure.schema],
    [JSON.stringify(envelope),1,failure.execution],
    [JSON.stringify({...envelope,subtype:'error_max_turns'}),0,failure.execution],
  ]) {
    assert.deepEqual(await executeRole(claude,home,async () => ({text,code})),{code:expected});
  }
  await assert.rejects(executeRole({...claude,harness:'bad'},home),/Select the codex or claude/);
});

test('workers receive only model settings and one credential-free provider definition', () => {
  const config = workerCodex({
    model:'fixture', model_provider:'selected', mcp_servers:{kalut:{headers:{Authorization:'private'}}},
    hooks:{command:'private'}, shell_environment_policy:{set:{TOKEN:'private'}}, notify:['private'],
    model_providers:{
      selected:{name:'private',base_url:'https://models.example/v1',env_key:'COMPANY_API_KEY',
        experimental_bearer_token:'private',http_headers:{Authorization:'private'},env_http_headers:{token:'private'},
        query_params:{key:'private'},auth:{command:'private'}},
      other:{name:'private',base_url:'https://example.invalid',experimental_bearer_token:'private'},
    },
  });
  assert.deepEqual(config,{model:'fixture',model_provider:'selected',model_providers:{
    selected:{name:'selected',base_url:'https://models.example/v1',env_key:'COMPANY_API_KEY',wire_api:'responses'},
  }});
  assert.deepEqual(workerCodex({model:'fixture',model_providers:{other:{name:'private'}}}),{model:'fixture'});
  for (const url of ['https://user:pass@host/v1','https://host/v1?token=private','file:///tmp/fixture','https://host/v1#private']) {
    assert.throws(() => workerCodex({openai_base_url:url}),/model base URL/);
  }
  assert.throws(() => workerCodex({ model:{command:'private'} }),/Invalid Codex model/);
});

test('separate Codex gateways and provider variables cannot share an implicit or explicit credential', () => {
  const gateway = (id,url,env_key) => ({ harness:'codex', codex:{
    model_provider:id,model_providers:{[id]:{base_url:url,env_key}},
  }});
  const first = gateway('one','https://one.example','FIRST_API_KEY');
  const env = { MODEL_API_KEY:'generic', FIRST_API_KEY:'one', SECOND_API_KEY:'two' };
  for (const second of [
    gateway('one','https://two.example','FIRST_API_KEY'),
    gateway('two','https://one.example','FIRST_API_KEY'),
    gateway('one','https://one.example','SECOND_API_KEY'),
  ]) {
    assert.throws(() => modelCredentials({ first,second },{ MODEL_API_KEY:'generic' }),/dedicated provider/);
    assert.throws(() => modelCredentials({ first,second },{...env,SECOND_API_KEY:'one'}),/dedicated provider/);
  }
  const second = gateway('two','https://two.example','SECOND_API_KEY');
  assert.equal(modelCredentials({ first,second },env).second.value,'two');
  assert.equal(modelCredentials({ first,repeat:first },{ MODEL_API_KEY:'generic' }).first.value,'generic');
});

test('one protected Kalut config controls the review and exposes only explicit per-role selections', async t => {
  const dir = await temporary(t);
  const cwd = process.cwd();
  const saved = {...process.env};
  try {
    process.chdir(dir);
    process.env.CODEX_HOME = dir;
    delete process.env.KALUT_MCP_URL;
    delete process.env.KALUT_HARNESS;
    const git = (...args) => execFileSync('git',args);
    git('init','-q');
    await mkdir('.kalut');
    await writeFile('config.toml','model="native-private"\n');
    await writeFile('.kalut/review.toml','harness="invalid-legacy"\n');
    await writeFile('.kalut/config.toml', [
      'harness="codex"', '[mcp_servers.kalut]', 'url="https://fixture.invalid/mcp"',
      '[codex]', 'model_provider="gateway"', '[codex.model_providers.gateway]',
      'base_url="https://private.invalid/v1"', 'env_key="COMPANY_API_KEY"',
      '[agents.reviewer1]', 'model="alpha"', 'effort="low"',
      '[agents.reviewer2]', 'effort="medium"', '[agents.reviewer3]', 'model="gamma"',
      '[agents.orchestrator]', 'model="editor"', 'effort="low"',
      '[agents.orchestrator.codex]', 'model="legacy-editor"', 'model_reasoning_effort="high"',
      '[agents.judge]', 'harness="claude"', 'model="opus"', 'effort="high"',
      'instructions_file=".kalut/judge.md"',
    ].join('\n'));
    await writeFile('.kalut/judge.md','Trusted judge');
    const commit = () => {git('add','.kalut');git('-c','user.name=Fixture','-c','user.email=test@example.org','commit','-qm','fixture');};
    commit();
    await writeFile('.kalut/config.toml','[agents.judge]\nmodel="untrusted"');
    const config = await configFor('HEAD',{});
    assert.equal(config.endpoint,'https://fixture.invalid/mcp');
    assert.deepEqual(config.agentSettings,{reviewer1:{model:'alpha',effort:'low'},reviewer2:{effort:'medium'},
      reviewer3:{model:'gamma'},orchestrator:{model:'editor',effort:'low'},judge:{model:'opus',effort:'high'}});
    assert.equal(config.agents.orchestrator.codex.model,'editor');
    assert.equal(config.agents.orchestrator.codex.model_reasoning_effort,'low');
    assert.equal(config.agents.orchestrator.codex.model_provider,'gateway');
    assert.equal(config.agents.reviewer2.codex.model,'native-private');
    assert.equal(config.agents.reviewer1.codex.model_reasoning_effort,'low');
    assert.equal(config.agents.reviewer1.codex.model_providers.gateway.env_key,'COMPANY_API_KEY');
    assert.equal(config.agents.judge.instructions,'Trusted judge');
    assert.deepEqual(config.agents.judge.claude,{model:'opus',effort:'high'});
    const cli = await configFor('HEAD',{config:['model_reasoning_effort="xhigh"']});
    assert.equal(cli.agentSettings.reviewer1.effort,'xhigh');
    assert.equal(cli.agentSettings.orchestrator.effort,'xhigh');
    assert.equal(cli.agentSettings.judge.effort,'high');
    await writeFile('.kalut/config.toml','[agents.orchestrator.codex]\nmodel="legacy-editor"\nmodel_reasoning_effort="high"');
    commit();
    const legacy = await configFor('HEAD',{});
    assert.equal(legacy.agents.orchestrator.codex.model,'legacy-editor');
    assert.equal(legacy.agents.orchestrator.codex.model_reasoning_effort,'high');
    assert.deepEqual(legacy.agentSettings,{});
    await writeFile('.kalut/config.toml','');
    commit();
    assert.deepEqual((await configFor('HEAD',{})).agentSettings,{});
    for (const [text,error] of [['[agents.reviewer_1]\nmodel="oops"',/Unknown Kalut review role/],
      ['[agents.reviewer1]\neffort="bad"',/reasoning effort/],['[agents.judge]\nmodel="--flag"',/Invalid model/]]) {
      await writeFile('.kalut/config.toml',text);
      commit();
      await assert.rejects(configFor('HEAD',{}),error);
    }
  } finally {
    process.chdir(cwd);
    for (const name of ['CODEX_HOME','KALUT_MCP_URL','KALUT_HARNESS']) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  }
});

test('worker adapters receive the configured effort through native options', async t => {
  const home = await temporary(t);
  const c = await executeRole({...claude,claude:{model:'opus',effort:'high'}},home,async (_,args) => {
    assert.deepEqual(args.slice(-4),['--model','opus','--effort','high']);
    return {code:0,text:JSON.stringify(envelope)};
  });
  assert.equal(c.code,0);
  const g = await executeRole({...codex,codex:{model:'alpha',model_reasoning_effort:'low'}},home,async (_,args) => {
    const config = await readFile(join(home,'config.toml'),'utf8');
    assert.match(config,/model = "alpha"/);
    assert.match(config,/model_reasoning_effort = "low"/);
    await writeFile(args[args.indexOf('-o')+1],JSON.stringify(ok));
    return {code:0,text:''};
  });
  assert.equal(g.code,0);
});
