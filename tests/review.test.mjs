import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { orchestrate } from '../src/contracts.mjs';
import { frozen, submit } from '../src/mcp.mjs';
import { cliSettings, overlay, configFor } from '../src/config.mjs';
import { supervise } from '../src/review.mjs';
import { publish } from '../src/publish.mjs';

const makeFinding = identity => ({ identity, title:identity, description:'A failed save reports success.', category:'correctness',
  location:{file:'save.js',start_line:2,end_line:2}, severity:'high',confidence:0.9,policy_id:1,rule_id:'save',
  recommendation:'Handle the failure.',evidence:['The changed return value loses the error.'] });
const reference = { provider:'github', external_id:'1', commit_sha:'b'.repeat(40) };
const job = { review_job_id:11, output_schema_version:'1.0', correlation_key:'private-correlation-key',status:'in_progress' };
const policy = 'Use atomic saves.';
const schema = {type:'object',required:['findings','summary','review_run_id','merge_request','schema_version']};
function systemPrompt() {
  const q = String.fromCharCode(96);
  return Object.entries(reference).map(([k,v]) => q+'merge_request.'+k+q+': '+q+v+q).join('\n') +
    '\nRequired JSON Schema:\n'+q.repeat(3)+'json\n'+JSON.stringify(schema)+'\n'+q.repeat(3)+
    '\n## Part 2 — Review policies and trusted project context\n'+policy;
}
const reviewJob = { ...job, system_prompt:systemPrompt() };
const ev = { id:'1',head:reference.commit_sha,provider:'github',reference,metadata:{} };
const completed = { status:'completed',review_job_id:11,receipt:{ kind:'completed',review_job_id:11,receipt_id:randomUUID() }};
const roles = [];
async function role(name, input) {
  roles.push(name);
  if (name === 'reviewer1') return {findings:[makeFinding('failed save'),makeFinding('singleton')]};
  if (name === 'reviewer2') return {findings:[makeFinding('failed save')]};
  if (name === 'reviewer3') return {findings:[makeFinding('unfounded')]};
  if (input.task?.startsWith('Group')) return {groups:[{members:['1-1','2-1'],reason:'same cause'},
    {members:['1-2'],reason:'distinct'}, {members:['3-1'],reason:'distinct'}]};
  if (name === 'judge') return {accepted:[{members:['1-1','2-1'],finding:makeFinding('failed save')},
    {members:['1-2'],finding:makeFinding('singleton')}],rejected:[{members:['3-1'],reason:'not supported'}]};
  return {text:'Two issues',comments:input.findings.map(({id,title,description,recommendation})=>({id,title,description,recommendation}))};
}
test('duplicates, singletons and unsupported claims get explicit decisions', async () => {
  const result = await orchestrate({agent:role,policy,diff:'fixture',reference,job,schema});
  assert.equal(result.findings.length,2); assert.equal(result.summary.status,'changes_requested');
  assert.equal(new Set(result.findings.map(f=>f.fingerprint)).size,2);
  assert.deepEqual(new Set(roles),new Set(['reviewer1','reviewer2','reviewer3','orchestrator','judge']));
});
test('dropping any candidate stops the review', async () => {
  let groupCalls = 0;
  const agent = (name, input) => {
    if (input.task?.startsWith('Group')) {
      groupCalls++;
      return { groups: [] };
    }
    assert.match(name, /^reviewer/);
    return role(name, input);
  };
  await assert.rejects(orchestrate({agent,policy,diff:'',reference,job,schema}), /candidate grouping.*after correction/);
  assert.equal(groupCalls, 2);
});

test('only the stage with invalid IDs retries, and edited comments keep their public IDs', async () => {
  const corrections = [];
  let reviewers = 0;
  const agent = async (name, input, outputSchema) => {
    if (name.startsWith('reviewer')) {
      reviewers++;
      return role(name, input);
    }
    assert.deepEqual(outputSchema.$defs.responseId.enum, input.required_ids);
    const output = await role(name, input);
    if (input.correction) {
      corrections.push(input.correction);
      if (output.comments) {
        assert.deepEqual(input.required_ids, ['F1', 'F2']);
        output.comments.reverse();
        output.comments.forEach(comment => { comment.title = 'Edited ' + comment.title; });
      }
      return output;
    }
    if (output.groups) output.groups[0].members = ['1-1', '1-1', 'invented'];
    if (output.accepted) output.rejected[0].members = [];
    if (output.comments) output.comments.pop();
    return output;
  };
  const result = await orchestrate({agent,policy,diff:'',reference,job,schema});
  assert.equal(reviewers, 3);
  assert.deepEqual(corrections.map(c => [c.missing_ids, c.repeated_ids, c.unknown_id_count, c.empty_group_count]), [
    [['2-1'], ['1-1'], 1, 0], [['3-1'], [], 0, 1], [['F2'], [], 0, 0],
  ]);
  assert.deepEqual(result.findings.map(f => f.title), ['Edited failed save', 'Edited singleton']);
  for (const finding of result.findings) assert.equal(finding.id, 'KX-' + finding.fingerprint.slice(0, 20));
});

test('an empty review keeps the judge and skips empty grouping and editing calls', async () => {
  const calls = [];
  const agent = async (name, input, outputSchema) => {
    calls.push(name);
    if (name.startsWith('reviewer')) return { findings: [] };
    assert.deepEqual(input.required_ids, []);
    assert.equal(outputSchema.$defs.responseId.enum, undefined);
    assert.equal(input.correction, undefined);
    assert.equal(name, 'judge');
    assert.deepEqual(input.groups, []);
    return { accepted: [], rejected: [] };
  };
  const result = await orchestrate({agent, policy, diff:'', reference, job, schema});
  assert.equal(result.summary.status, 'approved');
  assert.deepEqual(calls, ['reviewer1', 'reviewer2', 'reviewer3', 'judge']);
  assert.equal(result.summary.text, 'No issues reported.');
  assert.deepEqual(result.findings, []);
});

test('a fully rejected group has no comment editing call', async () => {
  const agent = async (name, input) => {
    if (name === 'judge') return { accepted: [], rejected: [{ members: input.required_ids, reason: 'Unreachable.' }] };
    if (name === 'orchestrator') assert.ok(input.task.startsWith('Group'));
    return role(name, input);
  };
  const result = await orchestrate({ agent, policy, diff: '', reference, job, schema });
  assert.equal(result.summary.text, 'No issues reported.');
  assert.deepEqual(result.findings, []);
});
test('the supervisor binds a frozen rule to its policy ID and preserves general findings', async () => {
  const ruleId = 'KALUT-42-0123456789ABCDEF';
  const unrelated = 'KALUT-77-ABCDEF0123456789';
  const policy = `## Applicable policies\n### 1. Storage\n- **${ruleId}** Use atomic saves.\n\nAdditional execution rules:\n- **${unrelated}** Example only.`;
  const agent = async (name, input, schema) => {
    const response = await role(name, input);
    if (name === 'judge') {
      const fields = schema.properties.accepted.items.properties.finding.properties;
      assert.equal(fields.policy_id, undefined);
      assert.deepEqual(fields.rule_id.enum, [ruleId, null]);
      assert.deepEqual(input.allowed_rule_ids, [ruleId]);
      for (const item of response.accepted) delete item.finding.policy_id;
      response.accepted[0].finding.rule_id = ruleId;
      response.accepted[1].finding.rule_id = null;
    }
    return response;
  };
  const result = await orchestrate({agent, policy, diff:'', reference, job, schema});
  assert.equal(result.findings[0].policy_id, 42);
  assert.equal(result.findings[0].rule_id, ruleId);
  assert.equal(Object.hasOwn(result.findings[1], 'policy_id'), false);
  assert.equal(Object.hasOwn(result.findings[1], 'rule_id'), false);
});
const policyRules = ['KALUT-42-0123456789ABCDEF', 'KALUT-42-FEDCBA9876543210', 'KALUT-77-ABCDEF0123456789'];
const frozenPolicy = '## Applicable policies\n' + policyRules.map(rule => '- **' + rule + '** Check saves.').join('\n');

async function reviewLevels(policySeverities, decisions, secondRule = policyRules[1]) {
  let edited;
  const agent = async (name, input, output) => {
    assert.deepEqual(input.policy_severities, policySeverities);
    const response = await role(name, input);
    if (name === 'judge') {
      for (const [index, {finding}] of response.accepted.entries()) {
        delete finding.policy_id;
        finding.rule_id = index === 0 ? policyRules[0] : secondRule;
        finding.severity = index === 0 ? 'high' : 'low';
      }
      if (decisions) {
        assert.match(input.task, /one shared severity/);
        response.policy_decisions = decisions;
      } else {
        assert.equal(output.properties.policy_decisions, undefined);
      }
    }
    if (response.comments) edited = input.findings.map(f => f.severity);
    return response;
  };
  const result = await orchestrate({agent,policy:frozenPolicy,policySeverities,diff:'',reference,job,schema});
  assert.deepEqual(edited, result.findings.map(f => f.severity));
  assert.equal(Object.hasOwn(result, 'policy_decisions'), false);
  return result;
}

test('every fixed policy level overrides conflicting agent labels before editing and computing risk', async () => {
  for (const level of ['suggestion', 'low', 'medium', 'high', 'critical']) {
    const result = await reviewLevels({42:level});
    assert.deepEqual(result.findings.map(f => f.severity), [level,level]);
    assert.equal(result.summary.risk_level, level === 'suggestion' ? 'low' : level);
    assert.equal(result.summary.status, ['high','critical'].includes(level) ? 'changes_requested' : 'commented');
  }
  const general = await reviewLevels({42:'suggestion'}, undefined, null);
  assert.deepEqual(general.findings.map(f => f.severity), ['suggestion','low']);
});

test('one AI decision covers every accepted rule of a policy and is scoped to this review', async () => {
  for (const level of ['suggestion','low','medium','high','critical']) {
    const result = await reviewLevels({42:'ai_decision'}, [{policy_id:42,severity:level}]);
    assert.deepEqual(result.findings.map(f => f.severity), [level,level]);
  }
  const result = await reviewLevels({42:'ai_decision',77:'ai_decision'},
    [{policy_id:42,severity:'suggestion'},{policy_id:77,severity:'critical'}],policyRules[2]);
  assert.deepEqual(result.findings.map(f => f.severity), ['suggestion','critical']);
  assert.equal(result.summary.status, 'changes_requested');
});

test('the judge may only decide exactly once for AI policies with accepted findings', async () => {
  const settings = {42:'ai_decision',77:'ai_decision'};
  const choice = {policy_id:42,severity:'low'};
  await assert.rejects(reviewLevels(settings, []), /Missing frozen or AI policy severity/);
  await assert.rejects(reviewLevels(settings, [choice,choice]), /duplicate AI policy decision/);
  await assert.rejects(reviewLevels(settings, [choice,{...choice,policy_id:77}]), /no accepted finding/);
  const noFindings = await orchestrate({policy:frozenPolicy,policySeverities:settings,diff:'',reference,job,schema,
    agent:async (name) => name === 'judge' ? {accepted:[],rejected:[],policy_decisions:[]} : {findings:[]}});
  assert.equal(noFindings.summary.status, 'approved');
});
test('prepared secrets excluded and ambiguous writes resolved from a receipt', async () => {
  assert.equal(frozen({...reviewJob,system_prompt:job.correlation_key+'\n'+systemPrompt()}).policy.includes(job.correlation_key),false);
  const calls=[];
  await submit({async call(name) { calls.push(name); if(calls.length===1) throw Error('connection reset'); return completed; }},job,{});
  assert.deepEqual(calls,['submit_merge_request_review','get_review_status']);
});
test('worker failure is terminal, cancellation is separate, mismatched supplied attempts are untouched', async () => {
  for(const mode of ['error','cancel','mismatch']) {
    const calls=[]; const controller=new AbortController();
    if(mode==='cancel') controller.abort('cancelled');
    const mcp={async call(name) {calls.push(name); return name==='get_review_status'?{status:'in_progress',review_job_id:11}:reviewJob;}};
    await assert.rejects(supervise({mcp,ev:mode==='mismatch'?{...ev,id:'9'}:ev,prepared:reviewJob,
      review(){throw Error('role failed');},signal:controller.signal}));
    assert.equal(calls.at(-1),{error:'report_review_failure',cancel:'cancel_review',mismatch:'kalut_status'}[mode]);
  }
});
test('company config is loaded from protected base, CLI overrides role, private MCP stays outside workers', async () => {
  const cwd=process.cwd(), dir=await mkdtemp(join(tmpdir(),'kalut-review-config-'));
  const originalHome=process.env.CODEX_HOME;
  try {
    process.chdir(dir); process.env.CODEX_HOME=dir;
    execFileSync('git',['init','-q']); await mkdir('.kalut'); await mkdir('.codex');
    await writeFile('.codex/config.toml','model_provider="company"\n[model_providers.company]\nbase_url="https://example.invalid/v1"\n[mcp_servers.kalut]\nurl="https://kalut.example/mcp"\n');
    await writeFile('.kalut/review.toml','[agents.judge]\ninstructions_file=".kalut/judge.md"\n[agents.judge.codex]\nmodel="judge"\nmodel_reasoning_effort="high"\n');
    await writeFile('.kalut/judge.md','trusted prompt'); execFileSync('git',['add','.']);
    execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','base']);
    await writeFile('.kalut/judge.md','changed in branch');
    const settings=await configFor('HEAD',{config:['model_reasoning_effort="low"']});
    assert.equal(settings.agents.judge.instructions,'trusted prompt'); assert.equal(settings.agents.judge.codex.model,'judge');
    assert.equal(settings.agents.judge.codex.model_reasoning_effort,'low');
    assert.equal(settings.agents.judge.codex.model_providers.company.base_url,'https://example.invalid/v1');
    assert.equal(settings.agents.judge.codex.mcp_servers,undefined);
    assert.equal(settings.endpoint,'https://kalut.example/mcp');
    assert.equal(overlay({a:{b:1}},cliSettings(['a.c=2'])).a.b,1);
  } finally { process.chdir(cwd); if(originalHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=originalHome;await rm(dir,{recursive:true,force:true}); }
});
test('repeat publication and stale events do not create duplicate comments', async () => {
  const result=await orchestrate({agent:role,policy,diff:'',reference,job,schema});
  Object.assign(result.findings[0], { rule_id:'KALUT-12-0123456789ABCDEF', change_origin:'pre_existing' });
  result.findings[1].severity = 'suggestion';
  const notes=[]; let head=ev.head;
  const req=async(url,options) => {
    let data;
    if(url.includes('/pulls/')) data={head:{sha:head}};
    else if(options.method==='POST') { data={...JSON.parse(options.body),id:notes.length+1,user:{login:'github-actions[bot]'}};notes.push(data); }
    else data=notes;
    return {ok:true,json:async()=>data};
  };
  const env={GITHUB_REPOSITORY:'owner/repo',GITHUB_TOKEN:'test'};
  await publish(ev,result,env,req);await publish(ev,result,env,req);assert.equal(notes.length,2);
  assert.ok(notes[0].body.includes('(High)'));
  assert.ok(notes[1].body.includes('(Suggestions)'));
  assert.match(notes[0].body, /save.js:2 · Rule KALUT-12-0123456789ABCDEF · Pre-existing/);
  head='a'.repeat(40);await assert.rejects(publish(ev,result,env,req),/superseded/);assert.equal(notes.length,2);
});
test('standalone CLI has no interactive command passthrough or implicit image downloads', () => {
  const bin=fileURLToPath(new URL('../bin/kalut-review.mjs',import.meta.url));
  const launch=args=>spawnSync(process.execPath,[bin,...args],{ encoding:'utf8',env:{PATH:process.env.PATH} });
  const help=launch(['--help']);
  assert.equal(help.status,0);
  assert.match(help.stdout,/KALUT_WORKER_IMAGE/);
  assert.equal(launch(['app']).status,1);
  assert.match(launch([]).stderr,/Expected a GitHub PR or GitLab MR/);
  assert.match(launch(['--runtime','auto']).stderr,/Select a runtime/);
});

test('completed receipts cannot approve a mismatched or unfinished saved review', async () => {
  const saved = {review_run_id:11,merge_request:reference,findings:[],summary:{status:'changes_requested'}};
  const replay = (patch, comments) => supervise({
    mcp:{async call() {return {...completed,submitted_result:{...saved,...patch}};}},
    ev, prepared:{...reviewJob,status:'completed'}, signal:new AbortController().signal,
    review:assert.fail,comments,
  });
  for (const patch of [{review_run_id:12},{findings:{}},{summary:{status:'pending'}},{summary:null}]) {
    await assert.rejects(replay(patch,assert.fail), /Invalid completed review result/);
  }
  assert.equal(await replay({}),2);
});
