import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { orchestrate } from '../src/contracts.mjs';
import { executeRole } from '../src/harness.mjs';
import { executionFailure, failure, RoleFailure } from '../src/role-result.mjs';
import { roles } from '../src/common.mjs';
import { frozen } from '../src/mcp.mjs';
import { supervise, workerProfiles } from '../src/review.mjs';

const ref = { provider: 'github', external_id: '31', commit_sha: 'b'.repeat(40) };
const plan = {
  version: 1, master_prompt: 'Use the assigned role only.', policy: 'Frozen policy',
  agents: roles.map(role => ({ role, prompt: 'Instructions for ' + role })),
  output_schema: { type: 'object' }, merge_request: ref,
  execution: { parallel_reviewers: true, independent_contexts: true, judge_required: true },
};
const prepared = { status: 'in_progress', review_job_id: 9, correlation_key: 'private-job-key',
  system_prompt: 'Never forward the private-job-key or parse this legacy prompt.', execution_plan: plan };

test('structured plans isolate instructions, preserve protected overrides and omit private lifecycle data', () => {
  const bundle = frozen(prepared);
  assert.deepEqual(bundle.reference, ref);
  const profiles = Object.fromEntries(roles.map(role => [role,
    { customInstructions: role === 'judge', instructions: 'protected', harness: 'codex' }]));
  const workers = workerProfiles(profiles, bundle);
  for (const role of roles) {
    assert.ok(workers[role].instructions.includes(plan.master_prompt));
    assert.ok(workers[role].instructions.includes(role === 'judge' ? 'protected' : 'Instructions for ' + role));
    for (const other of roles.filter(other => other !== role)) {
      assert.ok(!workers[role].instructions.includes('Instructions for ' + other));
    }
    assert.ok(!JSON.stringify(workers[role]).includes(prepared.correlation_key));
  }
});

test('frozen policy levels validate identifiers and levels while preserving older plans', () => {
  const freeze = policy_severities => frozen({...prepared,execution_plan:{...plan,policy_severities}});
  const levels = {1:'suggestion',2:'low',3:'medium',4:'high',5:'critical',6:'ai_decision'};
  assert.deepEqual(freeze(levels).policySeverities, levels);
  assert.equal(frozen(prepared).policySeverities, undefined);
  for (const value of [null, [], {}, {'0':'low'}, {'01':'critical'}, {1:'xhigh'}, {1:'ai'}, {1:'suggestions'}]) {
    assert.throws(() => freeze(value), /execution plan/);
  }
});

test('an unsupported, partial or secret-bearing plan fails closed', () => {
  for (const patch of [{ version: 2 }, { execution: {} }, { output_schema: [] }, { policy: '' },
    { agents: plan.agents.slice(1) }, { agents: [...plan.agents.slice(1), plan.agents[1]] },
    { master_prompt: prepared.correlation_key }, { merge_request: {} }, {base_commit_sha:'main'},
    {base_commit_sha:'a'.repeat(8)}, {base_commit_sha:null}]) {
    assert.throws(() => frozen({ ...prepared, execution_plan: { ...plan, ...patch } }), /execution plan/);
  }
});

test('a previously prepared plan never renegotiates metadata or accepts a different merge base', async t => {
  const cwd = process.cwd(), dir = await mkdtemp(join(tmpdir(),'kalut-frozen-base-'));
  t.after(async () => { process.chdir(cwd); await rm(dir,{recursive:true,force:true}); });
  process.chdir(dir);
  const git = (...args) => execFileSync('git',args,{encoding:'utf8'}).trim();
  git('init','-q');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','base');
  const head = git('rev-parse','HEAD');
  const ev = {base:head,head,id:ref.external_id,provider:ref.provider};
  const calls = [];
  const mcp = {preparationFields:assert.fail, async call(name) { calls.push(name); return {}; }};
  const frozenPlan = {...plan,merge_request:{...ref,commit_sha:head},base_commit_sha:'a'.repeat(40)};
  for (const status of ['in_progress','completed']) {
    await assert.rejects(supervise({mcp,ev,prepared:{...prepared,status,execution_plan:frozenPlan},
      signal:new AbortController().signal,review:assert.fail,comments:assert.fail}), /different comparison base/);
  }
  assert.deepEqual(calls,['kalut_status','kalut_status']);
});

test('supervisor binds structured plan to the CI event before any worker or write', async () => {
  const ev = { head: ref.commit_sha, id: ref.external_id, provider: ref.provider };
  const calls = [];
  const mcp = { async call(name) { calls.push(name); return {}; } };
  for (const patch of [{ head: 'c'.repeat(40) }, { id: '2' }, { provider: 'gitlab' }]) {
    await assert.rejects(supervise({ mcp, ev: { ...ev, ...patch }, prepared,
      review: assert.fail, signal: new AbortController().signal }), /different revision/);
  }
  assert.deepEqual(calls, Array(3).fill('kalut_status'));
});

test('permanent Claude API errors do not spend the retry budget', () => {
  for (const [status, code] of [[401, failure.access], [403, failure.access], [400, failure.request]]) {
    const message = 'Failed to authenticate. API Error: ' + status + ' invalid fixture credential';
    const actual = executionFailure(JSON.stringify({ type: 'error', message }));
    assert.equal(actual, code);
    assert.equal(new RoleFailure('judge', actual).retryable, false);
  }
});

test('each role receives only its frozen model and effort, retaining local provider routes', () => {
  const selections = {
    reviewer1: {model:'alpha',effort:'low'}, reviewer2: {model:'beta',effort:'medium'},
    reviewer3: {effort:'high'}, orchestrator: {model:'editor',effort:'low'}, judge: {model:'opus',effort:'max'},
  };
  const agents = plan.agents.map(agent => ({ ...agent, ...selections[agent.role] })).reverse();
  const bundle = frozen({...prepared, execution_plan:{...plan,agents}});
  const profiles = Object.fromEntries(roles.map(role => [role, role === 'judge'
    ? {harness:'claude',claude:{model:'sonnet'}}
    : {harness:'codex',codex:{model:'base',model_reasoning_effort:'medium',model_provider:'private'}}]));
  const workers = workerProfiles(profiles,bundle);
  assert.deepEqual(workers.judge.claude, selections.judge);
  for (const role of ['reviewer1','reviewer2','reviewer3','orchestrator']) {
    assert.deepEqual(workers[role].codex, {model:selections[role].model ?? 'base',
      model_reasoning_effort:selections[role].effort,model_provider:'private'});
  }
  assert.equal(profiles.orchestrator.codex.model, 'base');
  assert.equal(profiles.reviewer1.codex.model, 'base');
  assert.equal(profiles.judge.claude.model, 'sonnet');
});

test('grouping and editing both dispatch the frozen orchestrator settings to Codex', async t => {
  const home = await mkdtemp(join(tmpdir(),'kalut-orchestrator-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  const agents = plan.agents.map(a => a.role === 'orchestrator' ? {...a,model:'editor',effort:'low'} : a);
  const bundle = frozen({...prepared,execution_plan:{...plan,agents}});
  const profiles = Object.fromEntries(roles.map(role => [role,{harness:'codex',codex:{model:'base'}}]));
  const workers = workerProfiles(profiles,bundle);
  const stages = [];
  const comment = { title:'Check count', description:'All records are counted.', recommendation:'Filter before counting.' };
  const finding = { ...comment, identity:'count', category:'correctness', severity:'medium', confidence:0.91,
    policy_id:null, rule_id:null, evidence:['A closed record increases the open count.'],
    location:{file:'counts.js',start_line:1,end_line:1} };
  const agent = async (role,context,schema) => {
    if (role.startsWith('reviewer')) return {findings:role === 'reviewer1' ? [finding] : []};
    if (role === 'judge') return {accepted:[{members:context.required_ids,finding}],rejected:[]};
    const result = await executeRole({...workers[role],context,schema},home,async (_,args) => {
      const config = parse(await readFile(join(home,'config.toml'),'utf8'));
      stages.push([schema.properties.groups ? 'grouping' : 'editing',config.model,config.model_reasoning_effort]);
      const output = schema.properties.groups ? {groups:[{members:context.required_ids,reason:'Single issue.'}]} :
        {text:'A count includes closed records.',comments:[{...comment,id:context.required_ids[0]}]};
      await writeFile(args[args.indexOf('-o')+1],JSON.stringify(output));
      return {code:0,text:''};
    });
    assert.equal(result.code,0);
    return result.value;
  };
  await orchestrate({agent,policy:bundle.policy,diff:'',reference:ref,job:prepared,schema:bundle.schema});
  assert.deepEqual(stages,[['grouping','editor','low'],['editing','editor','low']]);
});

test('invalid worker settings fail before executing a role', () => {
  const modify = (role, patch) => frozen({...prepared, execution_plan:{...plan,
    agents:plan.agents.map(a => a.role === role ? {...a,...patch} : a)}});
  for (const patch of [{model:''},{model:'--flag'},{model:'a'.repeat(201)},{model:42},{model:'two words'},
    {effort:'extreme'},{effort:null},{effort:['medium']}]) {
    assert.throws(() => modify('reviewer2',patch), {reason:'context_unavailable'});
  }
  assert.throws(() => modify('orchestrator',{model:'--flag'}), {reason:'context_unavailable'});
  const profiles = Object.fromEntries(roles.map(role => [role,{harness:'claude',claude:{}}]));
  assert.deepEqual(workerProfiles(profiles,modify('orchestrator',{model:'sonnet',effort:'medium'})).orchestrator.claude,
    {model:'sonnet',effort:'medium'});
  assert.throws(() => workerProfiles(profiles,modify('judge',{effort:'minimal'})), /reasoning effort/);
});

test('supervisor transmits role selections and catches changed or missing settings before workers start', async () => {
  const ev = { head:ref.commit_sha, id:ref.external_id, provider:ref.provider, metadata:{commit_sha:ref.commit_sha} };
  const selections = {reviewer1:{model:'alpha',effort:'medium'}, orchestrator:{model:'editor',effort:'low'}, judge:{model:'opus'}};
  for (const altered of [false,'changed','missing']) {
    const calls = [];
    const mcp = {async call(name,args) {
      calls.push(name);
      if (name === 'prepare_merge_request_review') {
        assert.deepEqual(args,{...ev.metadata,agent_settings:selections});
        return {...prepared,execution_plan:{...plan,agents:plan.agents.map(a => {
          if (altered && a.role === 'orchestrator') return altered === 'missing' ? a : {...a,model:'different'};
          return {...a,...selections[a.role]};
        })}};
      }
      if (name === 'get_review_status') return {review_job_id:prepared.review_job_id,status:'in_progress'};
      if (name === 'submit_merge_request_review') return {review_job_id:prepared.review_job_id,status:'completed',
        receipt:{kind:'completed',review_job_id:prepared.review_job_id,receipt_id:'abcdef01-0000-0000-0000-abcdef012345'}};
      return {};
    }};
    let started = false;
    const result = supervise({mcp,ev,selections,signal:new AbortController().signal,review:async (_,bundle) => {
      started = true;
      assert.deepEqual(bundle.settings,selections);
      return {review_run_id:prepared.review_job_id,merge_request:ref,findings:[],summary:{status:'commented'}};
    }});
    if (altered) {
      await assert.rejects(result,/requested settings/);
      assert.equal(started,false);
      assert.equal(calls.at(-1),'report_review_failure');
    } else {
      assert.equal(await result,0);
      assert.equal(calls.at(-1),'submit_merge_request_review');
    }
  }
});
