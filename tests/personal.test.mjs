import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { personal, taskArgs, preflight } from '../src/personal.mjs';

test('a personal check never uses a project credential or calls CI',async () => {
  const args = ['--project','42','--json'];
  const token = {KALUT_PERSONAL_TOKEN:'personal'};
  await assert.rejects(personal('check',args,{KALUT_PROJECT_SECRET:'ci'}),/personal OAuth/);
  await assert.rejects(personal('check',args,{...token,KALUT_MCP_URL:'http://example.com/mcp'}),/HTTPS/);
  const calls = [];
  const code = await personal('check',args,token,async (url,key) => ({
    async call(name,input) {
      assert.equal(key,'personal');
      assert.equal(input.project_id,42);
      calls.push(name);
      return {contract_version:1,project_id:42,bundle_id:'rev',checks:[]};
    }, close() {},
  }));
  assert.equal(code,2);
  assert.deepEqual(calls,['get_task_context','get_verification_plan','get_verification_plan']);
});

test('checks use the trusted base and invalidate results on scope or file changes',async t=>{
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(),'kalut-test-'));
  process.chdir(dir);
  t.after(()=>{process.chdir(cwd);rmSync(dir,{recursive:true,force:true});});
  const git = (...args) => execFileSync('git',args,{encoding:'utf8'}).trim();
  git('init','-q');
  mkdirSync('.kalut');
  const entry = {version:1,image:'sha256:'+'a'.repeat(64),files:['pricing.js'],
    cases:[{input:4999,expected:499},{input:5000,expected:0},{input:5001,expected:0}]};
  writeFileSync('.kalut/checks.json',JSON.stringify({project_id:42,checks:{price:entry}}));
  writeFileSync('pricing.js','test');
  writeFileSync('old','old');
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@example.org','commit','-qm','trusted');
  const base = git('rev-parse','HEAD');
  git('mv','old','new');
  writeFileSync('.kalut/checks.json','{}');
  writeFileSync('added','ok');
  assert.deepEqual((await taskArgs({project:42},base)).paths,['.kalut/checks.json','added','new','old']);
  assert.equal((await taskArgs({project:42,path:['../unsafe']},base)).path_scope,'omitted');
  assert.equal((await taskArgs({project:42,path:Array.from({length:51},(_,i)=>String(i))},base)).paths,undefined);
  const plan = {project_id:42,checks:[{id:'price',version:1,parameters:{}}]};
  const check = (execute,current=()=>true) => preflight(plan,base,current,execute);
  assert.equal((await check(async e=>{assert.deepEqual(e,entry); return [];})).code,0);
  assert.equal((await check(async ()=>[{case:2,expected:0,actual:499}])).code,1);
  assert.equal((await check(async ()=>{throw Error();})).code,2);
  assert.equal((await check(async ()=>[],()=>false)).code,2);
  assert.equal((await check(async ()=>{writeFileSync('pricing.js','changed');return [];})).code,2);
  renameSync('pricing.js','removed');
  assert.equal((await check(async ()=>[])).code,2);
});
