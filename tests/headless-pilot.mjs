// Opt-in smoke test using locally installed stock CLIs and loopback-only model
// fixtures. Run "node tests/headless-pilot.mjs" after installing both CLIs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../src/common.mjs';
import { executeRole } from '../src/harness.mjs';

const dir = await mkdtemp(join(tmpdir(),'kalut-headless-'));
const snapshot = join(dir,'snapshot');
const original = process.cwd();
const value = { findings:[] };
let claudeTurns = 0, codexTurns = 0;
const server = createServer(async (req,res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  assert.ok(!body.includes('DO_NOT_LOAD_THIS_CONFIGURATION'));
  if (req.method !== 'POST') return res.writeHead(405).end();
  const msg = JSON.parse(body);
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const send = event => res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
  if (req.url.startsWith('/v1/messages')) {
    assert.equal(req.headers['x-api-key'],'fixture-anthropic');
    assert.equal(msg.output_config?.effort,'high');
    const tools = msg.tools.map(t => t.name);
    assert.ok(tools.includes('Read') && tools.includes('StructuredOutput'));
    assert.ok(tools.every(t => ['Read','Glob','Grep','StructuredOutput'].includes(t)));
    const read = ++claudeTurns === 1;
    if (!read) assert.ok(body.includes('FIXTURE_READ_SUCCEEDED'));
    assert.ok(claudeTurns <= 2);
    const usage = {input_tokens:10,output_tokens:3};
    send({type:'message_start',message:{id:'msg_' + claudeTurns,type:'message',role:'assistant',
      model:msg.model,content:[],stop_reason:null,stop_sequence:null,usage}});
    send({type:'content_block_start',index:0,content_block:{type:'tool_use',id:'toolu_' + claudeTurns,
      name:read ? 'Read' : 'StructuredOutput',input:{}}});
    send({type:'content_block_delta',index:0,delta:{type:'input_json_delta',
      partial_json:JSON.stringify(read ? {file_path:join(snapshot,'source.txt')} : value)}});
    send({type:'content_block_stop',index:0});
    send({type:'message_delta',delta:{stop_reason:'tool_use',stop_sequence:null},usage});
    send({type:'message_stop'});
  } else {
    assert.equal(req.url,'/v1/responses');
    assert.equal(req.headers.authorization,'Bearer fixture-openai');
    assert.equal(msg.model,'gpt-5.4-mini');
    assert.equal(msg.reasoning?.effort,'low');
    assert.equal(++codexTurns,1);
    const id = 'resp_fixture';
    send({type:'response.created',response:{id}});
    send({type:'response.output_item.done',item:{id:'msg_fixture',type:'message',role:'assistant',
      content:[{type:'output_text',text:JSON.stringify(value)}]}});
    send({type:'response.completed',response:{id,usage:{input_tokens:1,output_tokens:1,total_tokens:2}}});
  }
  res.end();
});

try {
  await mkdir(snapshot);
  await mkdir(join(snapshot,'.codex'));
  await writeFile(join(snapshot,'.codex','config.toml'),'model="DO_NOT_LOAD_THIS_CONFIGURATION"');
  await writeFile(join(snapshot,'CLAUDE.md'),'DO_NOT_LOAD_THIS_CONFIGURATION');
  await writeFile(join(snapshot,'source.txt'),'FIXTURE_READ_SUCCEEDED');
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  process.chdir(dir);
  for (const harness of ['codex','claude']) {
    const home = join(dir,harness);
    await mkdir(home);
    const profile = {
      harness, instructions:'Review this synthetic fixture.', context:{diff:'fixture'},
      schema:{type:'object',properties:{findings:{type:'array',items:{type:'string'}}},required:['findings'],additionalProperties:false},
      claude:{model:'sonnet',effort:'high'},
      codex:{model:'gpt-5.4-mini',model_reasoning_effort:'low',model_provider:'fixture',model_providers:{fixture:{
        name:'Fixture',base_url:baseURL + '/v1',env_key:'OPENAI_API_KEY',wire_api:'responses',
      }}},
    };
    const result = await executeRole(profile,home,async (program,args,options) => {
      const env = {PATH:process.env.PATH,HOME:home,CLAUDE_CONFIG_DIR:home,CODEX_HOME:home,
        ANTHROPIC_BASE_URL:baseURL,ANTHROPIC_API_KEY:'fixture-anthropic',OPENAI_API_KEY:'fixture-openai',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'};
      assert.ok(program.endsWith('/' + harness));
      const local = args.map(arg => arg === '/snapshot' ? snapshot : arg === '/tmp' ? dir : arg);
      return run(harness,local,{...options,env,signal:AbortSignal.timeout(30000)});
    });
    assert.deepEqual(result,{code:0,value},harness + ' fixture failed');
  }
  assert.equal(claudeTurns,2);
  assert.equal(codexTurns,1);
  console.log('Stock Codex and Claude Code returned validated fixture reviews.');
} finally {
  process.chdir(original);
  server.closeAllConnections();
  server.close();
  await rm(dir,{recursive:true,force:true});
}
