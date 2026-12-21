import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkHeadGuidance } from '../src/ci-governance.mjs';
import { supervise } from '../src/review.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const head = 'a'.repeat(40);
const good = {project_id:42,mode:'enforced',head_sha:head,verified:true,reason:'verified'};
const reply = check => ({call:async (name,args)=>{
  assert.equal(name,'check_guidance_receipt');
  assert.deepEqual(args,{head_sha:head});
  return check;
}});

test('CI requires an affirmative result bound to both the project and exact head',async () => {
  await checkHeadGuidance(reply(good),42,head);
  for(const change of [{mode:'unknown'},{verified:'true'},{verified:false},{head_sha:'b'.repeat(40)},
    {project_id:3},{reason:'secret'},{verified:false,reason:'unknown'}]){
    await assert.rejects(checkHeadGuidance(reply({...good,...change}),42,head),/Invalid guidance response/);
  }
  for(const reason of ['missing','expired','stale','scope_mismatch','revoked']){
    await assert.rejects(checkHeadGuidance(reply({...good,verified:false,reason}),42,head),/kalut handoff/);
  }
  const advisory = reply({...good,mode:'advisory',verified:false,reason:'missing'});
  await checkHeadGuidance(advisory,42,head);
  await checkHeadGuidance(reply({...good,mode:'required',verified:false,reason:'expired'}),42,head);
  process.env.KALUT_REQUIRE_GUIDANCE='true';
  try {
    await assert.rejects(checkHeadGuidance(advisory,42,head),/kalut handoff/);
    await assert.rejects(supervise({ev:{metadata:{}},mcp:{call:async()=>({})}}),/requires a Kalut Core/);
  } finally {delete process.env.KALUT_REQUIRE_GUIDANCE;}
});

test('fresh, saved and completed jobs all check the pinned diff before worker or publication',async t=>{
  const cwd=process.cwd();
  const temp=await mkdtemp(join(tmpdir(),'kalut-gate-'));
  t.after(async()=>{process.chdir(cwd);await rm(temp,{recursive:true,force:true});});
  process.chdir(temp);
  const git=(...args)=>execFileSync('git',['-c','user.name=Tests','-c','user.email=test@example.invalid','-c','commit.gpgSign=false',...args],{encoding:'utf8'}).trim();
  git('init','-q');git('commit','-qm','base','--allow-empty');
  const base=git('rev-parse','HEAD');
  await writeFile('file.txt','keep code local');
  git('add','file.txt');git('commit','-qm','change');
  const target=git('rev-parse','HEAD');
  await writeFile('file.txt','uncommitted');
  for (const prepared of [undefined,{status:'in_progress'},{status:'completed'}]){
    const events=[];
    const mcp={governanceSupported:true,
      async preparationFields(){return {changed_paths:{},base_commit_sha:{}};},
      async call(name,args){
        events.push(name);
        if(name==='kalut_status') return {project_id:42};
        assert.deepEqual(args,{head_sha:target,paths:['file.txt']});
        return {...good,head_sha:target,verified:false,reason:'missing'};
      }};
    await assert.rejects(supervise({ev:{base,head:target,metadata:{}},mcp,prepared,
      signal:new AbortController().signal,review:assert.fail,comments:assert.fail}),/kalut handoff/);
    assert.deepEqual(events,['kalut_status','check_guidance_receipt']);
  }
});
