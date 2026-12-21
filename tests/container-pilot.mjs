// A real Git checkout, MCP client, image-free requests or Docker workers.
// The two HTTP services are synthetic and never use production credentials.
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const image=process.argv[2];
const action = image === '--action';
const api = action || image === '--api';
const binary = process.argv[3];
const gitlab = process.env.KALUT_FIXTURE_HOST === 'gitlab';
const structured=process.env.KALUT_LEGACY_RESPONSE!=='1';
assert.ok(image);
const workspace=await mkdtemp(join(tmpdir(),'kalut-review-pilot-'));
const dir=join(workspace,'change');
await mkdir(dir);
const gateway=api ? '127.0.0.1' : execFileSync('docker',['network','inspect','bridge','--format','{{(index .IPAM.Config 0).Gateway}}'],{encoding:'utf8'}).trim();
const git=(...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8'}).trim();
let head, result, ancestor;
let groupingCalls = 0;
const finding = {
  identity:'output value', title:'Output value changed', description:'The consumer expects the original value.',
  category:'compatibility', severity:'medium', confidence:0.9, policy_id:1, rule_id:'KALUT-42-0123456789ABCDEF',
  location:{file:'file.txt',start_line:1,end_line:1}, recommendation:'Preserve the expected value.',
  evidence:['The fixture changes the only stored value.'],
};
const members = ['1-1','2-1','3-1'];
const models=[], tools=[], progress=[];
const server=createServer(async(req,res)=>{
  try {
    if(req.method!=='POST'){res.writeHead(405).end();return;}
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const msg=JSON.parse(Buffer.concat(chunks));
    const json=data=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
    if(req.url==='/mcp'){
      assert.equal(req.headers.authorization,'Bearer fixture-project');
      const rpc=result=>json({jsonrpc:'2.0',id:msg.id,result});
      if(msg.method==='initialize')return rpc({protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}});
      if(msg.method.startsWith('notifications/')){res.writeHead(202).end();return;}
      if(msg.method==='tools/list'){
        if (!msg.params.cursor) return rpc({tools:[],nextCursor:'next'});
        assert.equal(msg.params.cursor,'next');
        const properties = structured ? {base_commit_sha:{type:'string'},source_repository_url:{type:'string'},changed_paths:{type:'array'}} : {};
        const catalog = [{name:'prepare_merge_request_review',inputSchema:{type:'object',properties}}];
        if (structured) catalog.push({name:'update_review_progress',inputSchema:{type:'object'}},
          {name:'check_guidance_receipt',inputSchema:{type:'object'}});
        return rpc({tools:catalog});
      }
      const {name,arguments:args}=msg.params;tools.push(name);
      let data={};
      assert.ok(!JSON.stringify(args).includes('secret-only-in-diff'));
      if(name==='kalut_status') data={project_id:15,ready_policy_count:1};
      if (name === 'check_guidance_receipt') {
        assert.deepEqual(args, {head_sha:head, paths:git('diff','--name-only',ancestor,head).split('\n')});
        data={mode:'enforced',verified:true,reason:'verified',project_id:15,head_sha:head};
      }
      if (name === 'update_review_progress') {
        assert.equal(args.correlation_key, 'private-kalut-correlation');
        assert.equal(args.review_run_id, 17);
        assert.deepEqual(Object.keys(args).sort(), ['correlation_key','review_run_id','sequence','stage']);
        progress.push([args.sequence, args.stage]);
      }
      if(name==='prepare_merge_request_review'){
        assert.equal(args.commit_sha,head);
        assert.deepEqual(args.changed_paths, structured ? git('diff','--name-only',ancestor,head).split('\n') : undefined);
        assert.equal(args.base_commit_sha,structured ? ancestor : undefined);
        assert.equal(args.source_repository_url,structured && gitlab ? 'https://gitlab.example/contributor/project' : undefined);
        if (gitlab) {
          assert.equal(args.merge_request_url, 'https://gitlab.example/project/-/merge_requests/1');
          assert.equal(args.idempotency_key,'4:5:6');
        } else {
          assert.equal(args.owner_git_host,'github.com');
          assert.equal(args.owner_git_id,1234);
        }
        const q=String.fromCharCode(96);
        const values={provider:gitlab ? 'gitlab' : 'github',external_id:'1',commit_sha:head};
        data={review_job_id:17,status:'in_progress',correlation_key:'private-kalut-correlation',output_schema_version:'1.0',
          system_prompt:Object.entries(values).map(([k,v])=>q+'merge_request.'+k+q+': '+q+v+q).join('\n')+
            '\nRequired JSON Schema:\n'+q.repeat(3)+'json\n{"type":"object","required":["findings","summary"]}\n'+q.repeat(3)+
            '\n## Part 2 — Review policies and trusted project context\n## Applicable policies\n### 1. File format\n- **KALUT-42-0123456789ABCDEF** Team policy: handle errors. Project policy: preserve file format.'};
        if (structured) {
          data.execution_plan = {
            version:1, master_prompt:'Synthetic workflow instructions', merge_request:values,
            base_commit_sha:ancestor,
            agents:['reviewer1','reviewer2','reviewer3','orchestrator','judge'].map(role=>({role,prompt:'Assigned to '+role})),
            execution:{parallel_reviewers:true,independent_contexts:true,judge_required:true},
            policy:data.system_prompt.slice(data.system_prompt.indexOf('## Part 2')),
            output_schema:{type:'object',required:['findings','summary'],
              $defs:{FindingLocation:{type:'object',properties:{side:{type:'string'},old_file:{type:['string','null']}}}}},
          };
          data.system_prompt = 'Legacy rendering must not be parsed by this pilot.';
        }
      }else if(name==='submit_merge_request_review'){
        assert.equal(args.correlation_key,'private-kalut-correlation');result=args.review_result;
        assert.equal(result.findings[0].policy_id,42);
        assert.deepEqual(result.findings[0].location,structured ? {...finding.location,side:'head'} : finding.location);
        assert.equal(result.merge_request.base_commit_sha,undefined);
        data={review_job_id:17,status:'completed',receipt:{kind:'completed',review_job_id:17,receipt_id:'b3f8147b-e9eb-4bb4-9a01-bce94d29c302'}};
      }else if(name==='get_review_status')data={review_job_id:17,status:'in_progress'};
      return rpc({content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data});
    }
    if(req.url==='/v1/responses'){
      assert.equal(req.headers.authorization,'Bearer fixture-model');
      const prompt=JSON.stringify([msg.instructions,msg.input]);
      assert.ok(!prompt.includes('fixture-project'));
      assert.ok(!prompt.includes('unrelated-target-change'));
      if (api) {
        assert.equal(msg.tools, undefined);
        assert.equal(msg.store, false);
        if (msg.text.format.schema.properties.findings) assert.ok(prompt.includes('secret-only-in-diff'));
      }
      assert.ok(!prompt.includes('private-kalut-correlation'));
      if (structured) {
        assert.ok(prompt.includes('Synthetic workflow instructions'));
        assert.equal(prompt.match(/Assigned to /g)?.length,1);
      }
      assert.ok(prompt.includes('Team policy: handle errors.'));
      assert.ok(prompt.includes('Project policy: preserve file format.'));
      models.push(msg.model);
      const props=msg.text.format.schema.properties;
      if (props.groups || props.comments) assert.ok(!prompt.includes('secret-only-in-diff'));
      let output;
      if (props.findings) {
        output = { findings: [finding] };
      } else if (props.groups) {
        groupingCalls++;
        if (groupingCalls === 2) assert.ok(prompt.includes('missing_ids'));
        output = { groups: [{ members: groupingCalls === 1 ? members.slice(1) : members, reason: 'One root cause.' }] };
      } else if (props.accepted) {
        const { policy_id, ...judgedFinding } = finding;
        output = { accepted: [{ members, finding: judgedFinding }], rejected: [] };
      } else {
        assert.ok(prompt.includes('F1'));
        output = { text: 'One confirmed issue.', comments: [{ id: 'F1', title: finding.title,
          description: finding.description, recommendation: finding.recommendation }] };
      }
      const id='resp_'+models.length;
      if (api) return json({status:'completed',output:[{type:'message',status:'completed',role:'assistant',
        content:[{type:'output_text',text:JSON.stringify(output)}]}]});
      const events=[{type:'response.created',response:{id}},
        {type:'response.output_item.done',item:{id:'msg_'+models.length,type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(output)}]}},
        {type:'response.completed',response:{id,usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}];
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      return res.end(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''));
    }
    console.log('Unhandled fixture route:',req.url);res.writeHead(404).end();
  }catch(error){console.error('Fixture error:',error.message);res.writeHead(500).end();}
});
try{
  server.listen(0,api ? '127.0.0.1' : '0.0.0.0');await once(server,'listening');
  const port=server.address().port;
  git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
  await mkdir(join(dir,'.codex'));await mkdir(join(dir,'.kalut'));
  await writeFile(join(dir,'.codex/config.toml'),'model_provider="fixture"\nmodel="fixture-small"\n[model_providers.fixture]\nname="Fixture"\nbase_url="http://'+gateway+':'+port+'/v1"\nenv_key="MODEL_API_KEY"\nwire_api="responses"\n');
  await writeFile(join(dir,'.kalut/review.toml'),'[agents.judge.codex]\nmodel="fixture-judge"\n');
  await writeFile(join(dir,'file.txt'),'base\n');git('add','.');git('commit','-qm','base');ancestor=git('rev-parse','HEAD');
  await writeFile(join(dir,'file.txt'),'unrelated-target-change\n');git('commit','-qam','target');
  const base=git('rev-parse','HEAD');
  git('checkout','--quiet','--detach',ancestor);
  if (api) {
    await writeFile(join(dir,'.kalut/review.toml'),'runtime = "INVALID_HEAD"');
    await writeFile(join(dir,'.codex/config.toml'),'model_provider = "do-not-use"');
  }
  await writeFile(join(dir,'file.txt'),'secret-only-in-diff\n');git('commit','-qam','head');head=git('rev-parse','HEAD');
  const eventFile=join(dir,'event.json');
  await writeFile(eventFile,JSON.stringify({pull_request:{number:1,title:'Fixture',html_url:'https://github.com/example/repo/pull/1',user:{login:'fixture',id:1234},base:{sha:base,ref:'main'},head:{sha:head,ref:'branch'}}}));
  const cli=fileURLToPath(new URL('../bin/kalut-review.mjs',import.meta.url));
  const flags=api ? ['review','--runtime','api'] : ['--image',image];
  const mr = { GITHUB_ACTIONS:'false',CI_PIPELINE_SOURCE:'merge_request_event',CI_MERGE_REQUEST_IID:'1',
    CI_MERGE_REQUEST_TITLE:'Fixture',CI_MERGE_REQUEST_DIFF_BASE_SHA:ancestor,CI_COMMIT_SHA:head,
    CI_MERGE_REQUEST_SOURCE_PROJECT_URL:'https://gitlab.example/contributor/project',
    CI_MERGE_REQUEST_SOURCE_BRANCH_NAME:'branch',CI_MERGE_REQUEST_TARGET_BRANCH_NAME:'main',
    CI_MERGE_REQUEST_PROJECT_URL:'https://gitlab.example/project',CI_PROJECT_ID:'4',CI_PIPELINE_ID:'5',CI_JOB_ID:'6' };
  const args = action ? [fileURLToPath(new URL('../action/index.mjs', import.meta.url))]
    : [...(binary ? [] : [cli]), ...flags, '--no-comments'];
  const child=spawn(binary || process.execPath,args,{cwd:action ? workspace : dir,stdio:'inherit',env:{
    ...(action ? { GITHUB_WORKSPACE:workspace, KALUT_RUNTIME:'api' } : {}),
    PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, HOME:dir, USERPROFILE:dir, TEMP:tmpdir(), TMP:tmpdir(),
    CODEX_HOME:dir,GITHUB_ACTIONS:'true',GITHUB_SERVER_URL:'https://github.com',GITHUB_EVENT_PATH:eventFile,GITHUB_REPOSITORY:'example/repo',GITHUB_RUN_ID:'1',GITHUB_RUN_ATTEMPT:'1',
    ...(gitlab ? mr : {}),
    KALUT_MCP_URL:'http://127.0.0.1:'+port+'/mcp',KALUT_PROJECT_SECRET:'fixture-project',MODEL_API_KEY:'fixture-model'}});
  const [code]=await once(child,'exit');
  console.log('MCP calls:',tools,'Model calls:',models);
  assert.equal(code,0);assert.equal(result.merge_request.commit_sha,head);assert.equal(result.summary.status,'commented');
  assert.equal(result.findings.length,1);assert.match(result.findings[0].id,/^KX-[a-f0-9]{20}$/);
  assert.equal(groupingCalls,2);assert.equal(models.filter(m=>m==='fixture-judge').length,1);assert.equal(models.length,7);
  assert.equal(tools.filter(t=>t==='submit_merge_request_review').length,1);
  assert.equal(tools.includes('check_guidance_receipt'),structured);
  if (structured) assert.ok(tools.indexOf('check_guidance_receipt')<tools.indexOf('prepare_merge_request_review'));
  assert.deepEqual(progress, structured ? [[1,'reviewing'],[2,'validating'],[3,'ready_to_submit']] : []);
}finally{server.closeAllConnections();server.close();await rm(workspace,{recursive:true,force:true});}
