import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, chmod, stat, writeFile, symlink, rm, mkdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/login.mjs';
import { personalAccess } from '../src/personal.mjs';

const posix = {skip:process.platform === 'win32'};
const secret = 'mock.access.'+'x'.repeat(50);
const hash = x=>createHash('sha256').update(x).digest('base64url');

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(),'kalut-oauth-test-'));
  const dir = join(home,'.kalut-oauth');
  t.after(()=>rm(home,{recursive:true,force:true}));
  const seen = {};
  const app = createServer(async (req,res)=>{
    let data = '';
    for await (const chunk of req) data += chunk;
    res.setHeader('content-type','application/json');
    if (req.headers.authorization) return res.writeHead(401).end();
    if (req.url === '/mcp/oauth/register') {
      const [redirect] = JSON.parse(data).redirect_uris;
      seen.redirect = redirect;
      if (seen.forward) return res.writeHead(307,{location:'/forwarded'}).end();
      return res.writeHead(201).end(JSON.stringify({redirect_uris:[redirect],client_id:'kalut-local-'+hash(redirect),
        scope:'kalut.read',token_endpoint_auth_method:'none'}));
    }
    if (req.url === '/mcp/oauth/token') {
      seen.exchange = Object.fromEntries(new URLSearchParams(data));
      return res.end(JSON.stringify({access_token:secret,scope:'kalut.read',expires_in:3600,token_type:'Bearer',...seen.response}));
    }
    seen.followed = true;
    res.writeHead(500).end();
  });
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  t.after(()=>{app.close();app.closeAllConnections();});
  const env = {KALUT_MCP_URL:'http://127.0.0.1:'+app.address().port+'/mcp'};
  const config = {home,env,timeout:5000,show:link=>{
    seen.auth = new URL(link);
    const state = seen.auth.searchParams.get('state');
    const address = seen.redirect;
    seen.browser = (async ()=>{
      const codes = [];
      for (const query of [
        '?state=bad&code=another-code-123456',
        '?state='+state+'&state='+state+'&code=another-code-123456',
        '?state='+state+'&code=test-authorization-code',
      ]) {
        const r = await fetch(address+query);
        codes.push(r.status);
        await r.text();
      }
      return codes;
    })();
  }};
  return {home,dir,config,env,seen};
}

test('browser consent uses exact loopback, PKCE and single-use state. Token is local and endpoint-bound',posix,async t=>{
  const {config,dir,home,env,seen} = await fixture(t);
  assert.equal(await login('login',[],config),0);
  assert.deepEqual(await seen.browser,[400,400,200]);
  const query = seen.auth.searchParams;
  assert.match(seen.redirect,/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.equal(query.get('redirect_uri'),seen.redirect);
  assert.equal(query.get('scope'),'kalut.read');
  assert.match(query.get('state'),/^[a-zA-Z0-9_-]{43}$/);
  assert.equal(query.get('code_challenge_method'),'S256');
  assert.equal(query.get('code_challenge'),hash(seen.exchange.code_verifier));
  assert.equal(seen.exchange.resource,env.KALUT_MCP_URL);
  assert.equal(seen.exchange.code,'test-authorization-code');
  assert.equal(seen.exchange.redirect_uri,seen.redirect);
  assert.equal(seen.exchange.client_id,query.get('client_id'));
  assert.equal(seen.exchange.grant_type,'authorization_code');
  const file = join(dir,(await readdir(dir))[0]);
  assert.equal((await stat(dir)).mode & 0o777,0o700);
  assert.equal((await stat(file)).mode & 0o777,0o600);
  assert.equal((await personalAccess(env,home)).token,secret);
  assert.equal((await personalAccess({...env,KALUT_PERSONAL_TOKEN:'priority'},home)).token,'priority');
  for (const flags of [{CI:'true'},{GITHUB_ACTIONS:'true'},{KALUT_PROJECT_SECRET:'ci'},{KALUT_MCP_URL:'https://example.org/mcp'}])
    await assert.rejects(personalAccess({...env,...flags},home),/personal OAuth/);
  await chmod(file,0o644);
  await assert.rejects(personalAccess(env,home),/private/);
  await chmod(file,0o600);
  await writeFile(file,JSON.stringify({...JSON.parse(await readFile(file)),until:Date.now()-10}));
  await assert.rejects(personalAccess(env,home),/login/);
  assert.equal(await login('logout',[],config),0);
  assert.deepEqual(await readdir(dir),[]);
  await assert.rejects(personalAccess(env,home),/login/);
  await symlink(join(home,'untrusted'),file);
  await assert.rejects(login('login',[],config),/private/);
  await assert.rejects(personalAccess(env,home),/private/);
});

test('login refuses redirects, malformed tokens, denial, stale callbacks and unsafe storage',posix,async t=>{
  const {config,seen,dir,home} = await fixture(t);
  seen.forward = true;
  await assert.rejects(login('login',[],config));
  assert(!seen.followed);
  seen.forward = false;
  seen.response = {scope:'write'};
  await assert.rejects(login('login',[],config),/Invalid personal token/);
  await seen.browser;
  let browser;
  await assert.rejects(login('login',[],{...config,show:url=>{
    browser = fetch(seen.redirect+'?state='+new URL(url).searchParams.get('state')+'&error=access_denied');
  }}),/declined/);
  await browser;
  await assert.rejects(login('login',[],{...config,show:()=>{},timeout:15}),/timed out/);
  assert.deepEqual(await readdir(dir),[]);
  await chmod(dir,0o755);
  await assert.rejects(login('login',[],config),/private/);
  await rm(dir,{recursive:true});
  await symlink(home,dir);
  await assert.rejects(login('login',[],config),/private/);
  await unlink(dir);
  await mkdir(join(home,'.git'));
  await assert.rejects(login('login',[],config),/private/);
});
