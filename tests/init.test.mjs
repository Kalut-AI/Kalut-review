import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initAgent } from '../src/init.mjs';

function checkout(t) {
  const base = process.cwd();
  const dir = mkdtempSync(join(tmpdir(),'kalut-init-'));
  process.chdir(dir);
  t.after(()=>{process.chdir(base);rmSync(dir,{recursive:true,force:true});});
  execFileSync('git',['init','-q']);
}
const init = (client,id='42',extra=[]) => initAgent(['--client',client,'--project',id,...extra]);
const read = path => readFileSync(path,'utf8');

for (const client of ['claude','codex']) test(client + ' setup preserves existing hooks, guides and project review configuration', async t=>{
  checkout(t);
  const guide = client === 'codex' ? 'AGENTS.md' : 'CLAUDE.md';
  const path = client === 'codex' ? '.codex/hooks.json' : '.claude/settings.json';
  mkdirSync('.' + client);
  mkdirSync('.kalut');
  writeFileSync('.kalut/config.toml','existing');
  writeFileSync(guide,'# Important\nKeep this file.\n');
  const original = { matcher:'Edit',hooks:[{type:'command',command:'lint'}] };
  writeFileSync(path,JSON.stringify({extra:true,hooks:{PreToolUse:[original]}}));
  const run = () => init(client,'42',['--minimum-mode','required']);
  assert.equal(await run(),0);
  const first = [read(path),read(guide)];
  assert.match(first[1],/^# Important\nKeep this file\.\n/);
  assert.match(first[1],/kalut handoff --project 42 --task TASK_ID/);
  const {hooks,extra} = JSON.parse(first[0]);
  assert.deepEqual(hooks.PreToolUse[0],original);
  assert.equal(extra,true);
  for (const name of ['UserPromptSubmit','SubagentStart','PreToolUse']) {
    const handler = hooks[name].at(-1).hooks[0];
    assert.equal(handler.command,'kalut hook --project 42 --client ' + client + ' --event ' + name + ' --minimum-mode required');
    assert.equal(handler.type,'command');
    if (client === 'codex') assert.equal(handler.additionalContextLimit,32768);
    if (client === 'claude' && name === 'PreToolUse') assert.equal(handler.onFailure,'block');
  }
  assert.equal(await run(),0);
  assert.deepEqual([read(path),read(guide)],first);
  await assert.rejects(init(client,'43'));
  await assert.rejects(init(client,'42',['--minimum-mode','automatic']));
  assert.deepEqual([read(path),read(guide)],first);
  assert.equal(read('.kalut/config.toml'),'existing');
});

test('instruction-only clients get a manual workflow, without network access or hook claims',async t=>{
  checkout(t);
  await init('generic');
  await init('cursor');
  assert.match(read('AGENTS.md'),/kalut start --project 42 --client generic/);
  assert.match(read('.cursor/rules/kalut.mdc'),/^---\n.*\nalwaysApply: true\n---[\s\S]+--client cursor/);
  await assert.rejects(init('generic','42',['--minimum-mode','enforced']));
  await assert.rejects(init('other'));
  await assert.rejects(init('codex','42; echo unsafe'));
  assert.equal(existsSync('.codex'),false);
  assert.equal(existsSync('.claude'),false);
});

test('init refuses redirected, disabled and invalid config before writing any instructions',async t=>{
  checkout(t);
  mkdirSync('other');
  symlinkSync(join(process.cwd(),'other'),'.codex','junction');
  await assert.rejects(init('codex'),/regular configuration directory/);
  assert.equal(existsSync('other/hooks.json'),false);
  assert.equal(existsSync('AGENTS.md'),false);
  mkdirSync('.claude');
  for (const data of ['malformed','{"disableAllHooks":true}','{"hooks":{"PreToolUse":"abc"}}']) {
    writeFileSync('.claude/settings.json',data);
    await assert.rejects(init('claude'));
    assert.equal(read('.claude/settings.json'),data);
    assert.equal(existsSync('CLAUDE.md'),false);
  }
});
