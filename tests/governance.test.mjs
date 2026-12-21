import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { govern } from '../src/governance.mjs';
import { options } from '../src/init.mjs';

const bin = fileURLToPath(new URL('../bin/kalut-review.mjs',import.meta.url));
const git = (...args) => execFileSync('git',args,{encoding:'utf8'}).trim();
const commit = () => {
  git('-c','user.name=test','-c','user.email=test@example.org','commit','--allow-empty','-qm','commit');
  return git('rev-parse','HEAD');
};
const receipt = '4'.repeat(64);
const decision = x => x?.hookSpecificOutput?.permissionDecision;
const context = x => x?.hookSpecificOutput?.additionalContext;

function setup(t, mode='required') {
  const cwd = process.cwd();
  const home = mkdtempSync(join(tmpdir(),'kalut-agent-'));
  const repo = mkdtempSync(join(tmpdir(),'kalut-git-'));
  process.chdir(repo);
  t.after(()=>{
    process.chdir(cwd);
    for (const path of [home,repo]) rmSync(path,{recursive:true,force:true});
  });
  git('init','-q');
  commit();
  const calls = [];
  const behavior = {mode,bundle:'b_' + 'a'.repeat(64)};
  const io = {home,env:{KALUT_PERSONAL_TOKEN:'personal-secret'},open:async (url,token,{signal})=>{
    assert.equal(url,'https://api.kalut.tech/mcp');
    assert.equal(token,io.env.KALUT_PERSONAL_TOKEN);
    assert.ok(signal instanceof AbortSignal);
    if (behavior.offline) throw Error('network detail');
    return {
      async call(name,args) {
        calls.push({name,args});
        const common = {project_id:42,contract_version:1,bundle_id:behavior.bundle,missing_required:[]};
        switch(name) {
          case 'get_my_context':return {company_id:1,account_type:'user',user_id:behavior.actor ?? 1,tools:['get_task_context','get_governance_mode']};
          case 'get_governance_mode':return {project_id:42,mode:behavior.mode};
          case 'get_task_context':
            if (behavior.unavailable) throw Error('customer details');
            return {...common,task_id:args.task_id,receipt_id:receipt,mode:behavior.mode,
              expires_at:new Date(Date.now()+3600000).toISOString(),
              mandatory_rules:[{text:'Validate request IDs'}],
              lessons:[{action:'Handle failures',reason:'path_match',except:'tests'}],
              ...behavior.output};
          case 'get_verification_plan':
            if (behavior.expired || behavior.bundle !== args.bundle_id) throw Error('context_stale');
            return {...common,checks:[{id:'test',required:true,version:1}]};
          default:throw Error('unknown tool');
        }
      }, async close(){},
    };
  }};
  const hook = (event,input={},client='codex',minimum='advisory')=>govern('hook',
    options('hook',['--project','42','--client',client,'--event',event,'--minimum-mode',minimum]),
    {hook_event_name:event,session_id:'my-session',turn_id:'first-turn',
      ...(event === 'PreToolUse' ? {tool_name:'Bash'} : {}),...input},io);
  const start = ()=>govern('start',options('start',['--project','42']),null,io);
  const handoff = task=>govern('handoff',options('handoff',['--project','42',...(task?['--task',task]:[])]),null,io);
  const files = () => {
    const base = join(home,'.kalut-governance');
    return readdirSync(base).flatMap(name=>readdirSync(join(base,name)).map(file=>join(base,name,file)));
  };
  return {behavior,calls,io,files,hook,start,handoff};
}

test('each turn and subagent receives its own guidance without prompt, diff, path or token leakage', async t=>{
  const {hook,calls,files} = setup(t);
  const result = await hook('UserPromptSubmit',{prompt:'private prompt',transcript_path:'sensitive path'});
  assert.match(context(result),/Validate request IDs/);
  assert.match(context(result),/Handle failures/);
  assert.deepEqual(await hook('PreToolUse',{tool_input:{command:'secret command'}}),{});
  assert.deepEqual(await hook('PreToolUse',{tool_name:'apply_patch'}),{});
  assert.deepEqual(calls.map(c=>c.name),['get_my_context','get_governance_mode','get_task_context']);
  const task = calls.at(-1).args.task_id;
  assert.match(task,/^[a-f0-9]{64}$/);
  assert.deepEqual(calls.at(-1).args,{project_id:42,path_scope:'omitted',task_id:task,agent:'codex'});
  const other = await hook('SubagentStart',{agent_id:'subtask'});
  assert.notEqual(context(other),context(result));
  assert.deepEqual(await hook('PreToolUse',{agent_id:'subtask'}),{});
  await hook('UserPromptSubmit',{turn_id:'next'});
  assert.equal(new Set(calls.filter(c=>c.name === 'get_task_context').map(c=>c.args.task_id)).size,3);
  const state = files().map(file=>readFileSync(file,'utf8'));
  const wire = JSON.stringify([calls,state,result]);
  for (const secret of ['private prompt','secret command','sensitive path','personal-secret','my-session','first-turn'])
    assert(!wire.includes(secret));
  assert(!state.join('').includes('Validate request IDs'));
  assert(!JSON.stringify(result).includes(receipt));
  if (process.platform !== 'win32') for (const file of files()) assert.equal(statSync(file).mode & 0o077,0);
});

test('Claude prompt IDs distinguish turns, and a missed start blocks the first supported tool for replanning',async t=>{
  const {hook,calls} = setup(t,'enforced');
  const turn = {turn_id:undefined,prompt_id:'prompt1'};
  await hook('UserPromptSubmit',turn,'claude');
  assert.deepEqual(await hook('PreToolUse',{...turn,tool_name:'Write'},'claude'),{});
  const next = {...turn,prompt_id:'prompt2'};
  const result = await hook('PreToolUse',{...next,tool_name:'mcp__fs__write'},'claude');
  assert.equal(decision(result),'deny');
  assert.match(context(result),/Validate request IDs/);
  assert.deepEqual(await hook('PreToolUse',{...next,tool_name:'Edit'},'claude'),{});
  assert.equal(calls.filter(c=>c.name === 'get_task_context').length,2);
});

test('advisory offers manual start, automatic warns on incomplete guidance, local floor can require context',async t=>{
  const {hook,calls,behavior} = setup(t,'advisory');
  assert.match(context(await hook('UserPromptSubmit')),/kalut start/);
  assert.deepEqual(await hook('PreToolUse'),{});
  assert.equal(calls.some(c=>c.name === 'get_task_context'),false);
  behavior.mode = 'automatic';
  behavior.unavailable = true;
  const warn = await hook('PreToolUse',{turn_id:'another'});
  assert.match(context(warn),/could not confirm/);
  assert.equal(decision(warn),undefined);
  assert(!JSON.stringify(warn).includes('customer details'));
  assert.equal(decision(await hook('PreToolUse',{},'codex','required')),'deny');
  behavior.mode = 'required';
  behavior.unavailable = false;
  for (const output of [{missing_required:['missing']},{receipt_id:null},{project_id:2},{expires_at:'2020-01-01T00:00:00Z'}]) {
    behavior.output = output;
    assert.equal(decision(await hook('PreToolUse',{turn_id:'blocked'})),'deny');
  }
  behavior.offline = true;
  assert.equal(decision(await hook('PreToolUse',{turn_id:'offline'})),'deny');
});

test('revalidates older guidance, renews expired context and stops the first tool after a policy change',async t=>{
  const {hook,calls,behavior,files} = setup(t);
  await hook('UserPromptSubmit');
  const file = files()[0];
  const age = values => writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file)),checked:0,...values}));
  age();
  assert.deepEqual(await hook('PreToolUse'),{});
  assert.equal(calls.at(-1).name,'get_verification_plan');
  age();
  behavior.bundle = 'b_'+'c'.repeat(64);
  assert.equal(decision(await hook('PreToolUse')),'deny');
  age({expires:1});
  assert.equal(decision(await hook('PreToolUse')),'deny');
  const tasks = calls.filter(c=>c.name === 'get_task_context').map(c=>c.args.task_id);
  assert.equal(tasks.length,3);
  assert.equal(new Set(tasks).size,1);
});

test('a renewed credential can only bind receipts belonging to its authenticated account',async t=>{
  const {io,start,handoff,behavior,calls} = setup(t);
  const first = await start();
  commit();
  io.env.KALUT_PERSONAL_TOKEN='other-person';
  behavior.actor=2;
  await assert.rejects(handoff(first.task_id),/No matching/);
  assert.equal(calls.at(-1).name,'get_my_context');
  io.env.KALUT_PERSONAL_TOKEN='renewed';
  behavior.actor=1;
  const linked=await handoff(first.task_id);
  assert.equal(linked.task_id,first.task_id);
});

test('parallel hooks share a single task receipt', async t=>{
  const {hook,calls} = setup(t);
  const first = await Promise.all([hook('PreToolUse'),hook('PreToolUse')]);
  assert.deepEqual(first.map(decision),['deny','deny']);
  assert.equal(calls.filter(c=>c.name === 'get_task_context').length,1);
});

test('handoff refuses missing or ambiguous receipts and binds a prior task to the new HEAD only', async t=>{
  const {calls,start,handoff,behavior} = setup(t,'advisory');
  await assert.rejects(handoff(),/No matching/);
  const one = await start();
  await assert.rejects(handoff(one.task_id),/No matching/);
  await start();
  const head = commit();
  await assert.rejects(handoff(),/Multiple active/);
  behavior.expired = true;
  await assert.rejects(handoff(one.task_id),/context_stale/);
  behavior.expired = false;
  const answer = await handoff(one.task_id);
  assert.equal(answer.head_sha,head);
  assert(!JSON.stringify(answer).includes(receipt));
  assert.deepEqual(calls.at(-1),{name:'get_verification_plan',args:{project_id:42,
    path_scope:'omitted',task_id:one.task_id,bundle_id:behavior.bundle,receipt_id:receipt,head_sha:head}});
  await assert.rejects(handoff(one.task_id),/No matching/);
  assert.equal((await handoff()).head_sha,head);
});

test('hook CLI emits explicit denial on malformed input or project credentials without leaking details',()=>{
  for (const input of ['invalid marker',JSON.stringify({hook_event_name:'PreToolUse',session_id:'secret',tool_name:'Write'})]) {
    const result = execFileSync(process.execPath,[bin,'hook','--project','42','--client','claude','--event','PreToolUse'],
      {env:{PATH:process.env.PATH,KALUT_PROJECT_SECRET:'ci-credential'},input,encoding:'utf8'});
    assert.equal(decision(JSON.parse(result)),'deny');
    assert.doesNotMatch(result,/invalid marker|ci-credential|secret/);
  }
});

test('old clients without turn IDs cannot retain authorization after a failed prompt refresh', async t=>{
  const {hook,behavior} = setup(t);
  const event = {turn_id:undefined};
  await hook('UserPromptSubmit',event,'claude');
  assert.deepEqual(await hook('PreToolUse',event,'claude'),{});
  behavior.offline = true;
  await hook('UserPromptSubmit',event,'claude');
  assert.equal(decision(await hook('PreToolUse',event,'claude')),'deny');
});

test('standalone CLI delivers MCP guidance on stdin and binds via personal OAuth after committing',async t=>{
  const {createServer} = await import('node:http');
  const {run} = await import('../src/common.mjs');
  const {io} = setup(t);
  const seen = [];
  const rpc = createServer(async (req,res)=>{
    if (req.method !== 'POST') return res.writeHead(405).end();
    let raw = '';
    for await(const chunk of req) raw += chunk;
    const {method,id,params} = JSON.parse(raw);
    if (!id && id !== 0) return res.writeHead(202).end();
    if (req.headers.authorization !== 'Bearer personal-secret') return res.writeHead(401).end();
    const init = {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
    const data = {project_id:42,contract_version:1,bundle_id:'b_' + 'a'.repeat(64),missing_required:[]};
    const args = params.arguments;
    const replies = {
      get_my_context:{company_id:1,account_type:'company',user_id:null,tools:['get_governance_mode','get_task_context','get_verification_plan']},
      get_governance_mode:{mode:'enforced',project_id:42},
      get_task_context:{...data,mode:'enforced',receipt_id:receipt,task_id:args?.task_id,
        expires_at:new Date(Date.now()+3600000).toISOString(),mandatory_rules:[{text:'Boundary tests'}],lessons:[]},
      get_verification_plan:{...data,checks:[]},
    };
    if (method === 'tools/call') seen.push(params);
    const result = method === 'initialize' ? init : {content:[],structuredContent:replies[params.name]};
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}));
  });
  await new Promise(resolve=>rpc.listen(0,'127.0.0.1',resolve));
  t.after(()=>rpc.close());
  const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,HOME:io.home,USERPROFILE:io.home,
    ...io.env,KALUT_MCP_URL:'http://127.0.0.1:' + rpc.address().port + '/mcp'};
  const cli = async (args,input) => JSON.parse((await run(process.execPath,[bin,...args,'--project','42'],
    {env,input:JSON.stringify(input),signal:AbortSignal.timeout(15000)})).text);
  const hook = event => cli(['hook','--client','codex','--event',event],
    {hook_event_name:event,session_id:'local',turn_id:'turn',tool_name:'apply_patch',prompt:'private task'});
  assert.match(context(await hook('UserPromptSubmit')),/Boundary tests/);
  assert.deepEqual(await hook('PreToolUse'),{});
  const head = commit();
  const handoff = await cli(['handoff']);
  assert.equal(handoff.head_sha,head);
  assert.equal(seen.at(-1).arguments.head_sha,head);
  assert.equal(seen.at(-1).arguments.receipt_id,receipt);
  assert.equal(seen.at(-1).arguments.task_id,seen[2].arguments.task_id);
  assert(!JSON.stringify(seen).includes('private task'));
});
