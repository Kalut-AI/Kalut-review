import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { archiveSnapshot } from '../src/docker.mjs';
import { changedLocations, comparisonBase, event, pinnedDiff, policyPaths } from '../src/event.mjs';

test('snapshot includes export-ignored directories and preserves unsubstituted source',async () => {
  const cwd=process.cwd(), dir=await mkdtemp(join(tmpdir(),'kalut-review-snapshot-'));
  try {
    process.chdir(dir); execFileSync('git',['init','-q']); await mkdir('internal');
    await writeFile('internal/source.txt','$Format:%H$\n');
    await writeFile('.gitattributes','internal export-ignore\n*.txt export-subst\n');
    execFileSync('git',['add','.']);execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.org','commit','-qm','base']);
    const head=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
    await archiveSnapshot(head,createWriteStream(join(dir,'snapshot.tar')),new AbortController().signal);
    await mkdir('extracted'); execFileSync('tar',['-xf','snapshot.tar','-C','extracted']);
    assert.equal(await readFile('extracted/internal/source.txt','utf8'),'$Format:%H$\n');
  } finally {process.chdir(cwd);await rm(dir,{recursive:true,force:true});}
});
test('GitLab merged results use the MR head and base, independent of synthetic pipeline commit',()=>{
  const base='1'.repeat(40),head='2'.repeat(40);
  const gitlab=event({CI_PIPELINE_SOURCE:'merge_request_event',CI_MERGE_REQUEST_IID:'88',CI_MERGE_REQUEST_TITLE:'Change',
    CI_MERGE_REQUEST_DIFF_BASE_SHA:base,CI_MERGE_REQUEST_SOURCE_BRANCH_SHA:head,CI_COMMIT_SHA:'3'.repeat(40),
    CI_MERGE_REQUEST_PROJECT_URL:'https://gitlab.example/org/repo',CI_PROJECT_ID:'4',CI_PIPELINE_ID:'5',CI_JOB_ID:'6'});
  assert.equal(gitlab.base,base);assert.equal(gitlab.head,head);assert.equal(gitlab.reference.provider,'gitlab');
  assert.equal(gitlab.metadata.merge_request_url,'https://gitlab.example/org/repo/-/merge_requests/88');
});

test('GitHub binds preparation to the PR author and server, independent of the rerun actor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kalut-review-author-'));
  try {
    const path = join(dir, 'event.json');
    const env = { GITHUB_ACTIONS:'true', GITHUB_EVENT_PATH:path, GITHUB_ACTOR_ID:'222',
      GITHUB_SERVER_URL:'https://git.example:8443', GITHUB_REPOSITORY:'org/demo',
      GITHUB_RUN_ID:'110', GITHUB_RUN_ATTEMPT:'2' };
    const pr = { number:7, title:'Change', html_url:'https://git.example:8443/org/demo/pull/7',
      user:{ login:'author', id:111 }, base:{sha:'a'.repeat(40),ref:'main'}, head:{sha:'b'.repeat(40),ref:'feature',
        repo:{html_url:'https://git.example:8443/contributor/demo'}} };
    const save = () => writeFile(path, JSON.stringify({pull_request:pr, sender:{id:222}}));
    await save();
    const {metadata, reference} = event(env);
    assert.equal(event(env).sourceRepository,pr.head.repo.html_url);
    assert.ok(!('source_repository_url' in metadata || 'source_repository_url' in reference));
    assert.equal(metadata.owner_git_host, 'git.example:8443');
    assert.equal(metadata.owner_git_id, 111);
    assert.equal(metadata.owner_username, 'author');
    assert.ok(!('owner_git_id' in reference));
    assert.throws(() => event({...env,GITHUB_SERVER_URL:'https://github.com'}), /does not match/);
    for (const id of [undefined, -1, 0, Number.MAX_SAFE_INTEGER + 1]) {
      pr.user.id = id;
      await save();
      const {metadata} = event(env);
      assert.ok(!('owner_git_id' in metadata || 'owner_git_host' in metadata));
    }
  } finally { await rm(dir, {recursive:true,force:true}); }
});

test('fork metadata excludes credentials, foreign hosts, malformed paths and same-repository URLs', () => {
  const env = { CI_PIPELINE_SOURCE:'merge_request_event', CI_MERGE_REQUEST_IID:'4',
    CI_MERGE_REQUEST_DIFF_BASE_SHA:'a'.repeat(40), CI_COMMIT_SHA:'b'.repeat(40),
    CI_MERGE_REQUEST_PROJECT_URL:'https://gitlab.example/org/team/demo' };
  const source = url => event({...env, CI_MERGE_REQUEST_SOURCE_PROJECT_URL:url}).sourceRepository;
  const valid = 'https://gitlab.example/other/group/demo';
  assert.equal(source(valid), valid);
  for (const url of [undefined, env.CI_MERGE_REQUEST_PROJECT_URL, 'http://gitlab.example/org/demo',
    'https://gitlab.example.evil/org/demo', 'https://token@gitlab.example/org/demo', valid + '?token=secret',
    valid + '#fragment', valid + '/../other', valid + '%2Fother', 'malformed']) {
    assert.equal(source(url),undefined);
  }
});

test('the pinned comparison distinguishes added, deleted, renamed and modified files by exact path', async t => {
  const cwd = process.cwd(), dir = await mkdtemp(join(tmpdir(),'kalut-review-location-'));
  t.after(async () => { process.chdir(cwd); await rm(dir,{recursive:true,force:true}); });
  process.chdir(dir);
  const git = (...args) => execFileSync('git',args,{encoding:'utf8'}).trim();
  const commit = title => {
    git('add','-A');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm',title);
    return git('rev-parse','HEAD');
  };
  git('init','-q');
  await mkdir('one'); await mkdir('two');
  await writeFile('one/name.txt','first version\n');
  await writeFile('two/name.txt','obsolete\n');
  await writeFile('old path.txt','renamed file\n');
  const ancestor = commit('ancestor');
  await writeFile('unrelated.txt','target only\n');
  const target = commit('target');
  git('checkout','--quiet','--detach',ancestor);
  await writeFile('one/name.txt','second version\n');
  await rm('two/name.txt');
  await rename('old path.txt','new path.txt');
  await writeFile('added.txt','new addition\n');
  const head = commit('head');
  const base = await comparisonBase({base:target,head});
  assert.equal(base,ancestor);
  const diff = await pinnedDiff(base,head);
  assert.ok(!diff.includes('target only'));
  assert.ok(diff.includes('second version'));
  assert.deepEqual(await policyPaths(base,head),
    ['added.txt','new path.txt','old path.txt','one/name.txt','two/name.txt']);
  assert.deepEqual(await changedLocations(base,head),new Map([
    ['one/name.txt',{side:'head'}],['two/name.txt',{side:'base'}],
    ['new path.txt',{side:'head',old_file:'old path.txt'}],
    ['old path.txt',{side:'base',old_file:'old path.txt'}],
    ['added.txt',{side:'head',old_file:null}],
  ]));
  await writeFile(' leading space.txt','content');
  assert.equal(await policyPaths(base,commit('ambiguous path')), undefined);
  await rm(' leading space.txt');
  await Promise.all(Array.from({length:51}, (_,i) => writeFile('bulk'+i,'content')));
  assert.equal(await policyPaths(base,commit('large change')), undefined);
});
