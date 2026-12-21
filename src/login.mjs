import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensure, ReviewError } from './common.mjs';

const hash = value => createHash('sha256').update(value).digest('base64url');
const random = () => randomBytes(32).toString('base64url');
const tokenOK = token => typeof token === 'string' && /^[A-Za-z0-9_.~-]{20,8192}$/.test(token);
const local = env => process.platform !== 'win32' &&
  !['CI','GITHUB_ACTIONS','GITLAB_CI','GITHUB_EVENT_NAME','CI_PIPELINE_SOURCE','JENKINS_URL','TF_BUILD',
    'BUILDKITE','TEAMCITY_VERSION','BITBUCKET_BUILD_NUMBER','CIRCLECI','KALUT_PROJECT_SECRET'].some(key=>env[key]);
const unsafe = 'Use a private user directory outside Git repositories for kalut login.';
const missing = 'Run kalut login or set KALUT_PERSONAL_TOKEN to a personal OAuth access token.';

export function personalEndpoint(env) {
  const url = new URL(env.KALUT_MCP_URL || 'https://api.kalut.tech/mcp');
  ensure(!url.username && !url.password && !url.search && !url.hash && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))), 'Use a trusted HTTPS MCP endpoint.');
  return url;
}

async function stat(path) {
  try { return await lstat(path); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}

async function location(endpoint,home,create) {
  ensure(endpoint.href === endpoint.origin + '/mcp', 'Use the canonical /mcp endpoint for personal login.');
  const root = await realpath(home);
  const info = await lstat(home);
  ensure(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o022),unsafe);
  const dir = join(root,'.kalut-oauth');
  for (let path = root; ; path = dirname(path)) {
    const parent = await lstat(path);
    ensure((parent.uid === process.getuid() || parent.uid === 0) &&
      (!(parent.mode & 0o022) || (parent.mode & 0o1000)) && !(await stat(join(path,'.git'))),unsafe);
    if (path === dirname(path)) break;
  }
  if (create) {
    try { await mkdir(dir,{mode:0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const folder = await stat(dir);
  if (!folder) return;
  ensure(folder.isDirectory() && folder.uid === process.getuid() && !(folder.mode & 0o077) &&
    !(await stat(join(dir,'.git'))),unsafe);
  const file = join(dir,hash(endpoint.href)+'.json');
  const entry = await stat(file);
  ensure(!entry || safeFile(entry),unsafe);
  return file;
}

const safeFile = meta => meta.isFile() && meta.nlink === 1 && meta.uid === process.getuid() &&
  !(meta.mode & 0o077) && meta.size <= 16384;

export async function cachedToken(endpoint,env,home=homedir()) {
  if (!local(env)) return;
  const file = await location(endpoint,home,false);
  if (!file) return;
  let handle;
  try {
    handle = await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    ensure(safeFile(await handle.stat()),unsafe);
    const data = JSON.parse(await handle.readFile('utf8'));
    ensure(data.endpoint === endpoint.href && tokenOK(data.token) && Number.isSafeInteger(data.until) &&
      data.until > Date.now() && data.until <= Date.now()+3600000,missing);
    return data.token;
  } catch (e) {
    if (e.code !== 'ENOENT') throw new ReviewError(missing);
  } finally { await handle?.close(); }
}

async function request(url,body,status) {
  const response = await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:body instanceof URLSearchParams ? {} : {'content-type':'application/json'},body});
  const error = 'Kalut personal authorization failed. Check your server and try again.';
  ensure(response.status === status && response.headers.get('content-type')?.startsWith('application/json'),error);
  const chunks = [];
  let n = 0;
  for await (const chunk of response.body) {
    ensure((n+=chunk.length)<=16384,error);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function authorize(endpoint,show,timeout) {
  const verifier = random();
  const state = random();
  let redirect, resolve, consumed = false;
  const pending = new Promise(done=>{resolve=done;});
  const app = createServer({requestTimeout:10000,headersTimeout:5000},(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Type','text/plain; charset=utf-8');
    if (consumed || !redirect || req.method !== 'GET' || req.headers.host !== redirect.host ||
        !req.url.startsWith('/callback?') || req.url.length > 1024) return res.writeHead(400).end('Invalid return address.');
    const q = new URLSearchParams(req.url.slice('/callback?'.length));
    const code = q.get('code');
    if (q.size !== 2 || q.get('state') !== state ||
        !(q.get('error') === 'access_denied' || /^[a-zA-Z0-9._~-]{16,512}$/.test(code ?? '')))
      return res.writeHead(400).end('Invalid authorization response.');
    consumed = true;
    res.setHeader('Connection','close');
    res.end(code ? 'Return to your terminal to confirm Kalut login.' : 'Authorization declined.');
    resolve(code);
  });
  let timer;
  try {
    await new Promise((done,fail)=>app.once('error',fail).listen(0,'127.0.0.1',done));
    redirect = new URL('http://127.0.0.1:' + app.address().port + '/callback');
    const registration = await request(endpoint.href+'/oauth/register',
      JSON.stringify({redirect_uris:[redirect.href],token_endpoint_auth_method:'none'}),201);
    ensure(registration?.client_id === 'kalut-local-'+hash(redirect.href) &&
      registration.token_endpoint_auth_method === 'none' && registration.scope === 'kalut.read' &&
      registration.redirect_uris?.length === 1 && registration.redirect_uris[0] === redirect.href,
    'Invalid personal client registration.');
    const params = {client_id:registration.client_id,redirect_uri:redirect.href,resource:endpoint.href};
    const url = new URL(endpoint.href+'/oauth/authorize');
    url.search = new URLSearchParams({...params,state,scope:'kalut.read',response_type:'code',
      code_challenge:hash(verifier),code_challenge_method:'S256'});
    timer = setTimeout(()=>resolve(false),timeout);
    show(url.href);
    const code = await pending;
    ensure(code,code === false ? 'Login timed out. Run kalut login again.' : 'Login declined.');
    const now = Date.now();
    const data = await request(endpoint.href+'/oauth/token',new URLSearchParams({...params,
      grant_type:'authorization_code',code,code_verifier:verifier}),200);
    ensure(tokenOK(data?.access_token) && data.token_type === 'Bearer' && data.scope === 'kalut.read' &&
      Number.isSafeInteger(data.expires_in) && data.expires_in > 0 && data.expires_in <= 3600,
    'Invalid personal token response.');
    return {endpoint:endpoint.href,token:data.access_token,until:now+1000*data.expires_in};
  } finally {
    clearTimeout(timer);
    app.close();
    app.closeAllConnections();
  }
}

export async function login(command,args,{env=process.env,home=homedir(),timeout=300000,
  show=url=>console.log('Open this link on this computer and approve the request in your signed-in Kalut browser.\n'+url)}={}) {
  ensure(args.length === 0,'Use kalut login or kalut logout without arguments.');
  ensure(local(env),'Local credential storage is unavailable on Windows, in CI or with KALUT_PROJECT_SECRET. Set KALUT_PERSONAL_TOKEN instead.');
  const endpoint = personalEndpoint(env);
  const file = await location(endpoint,home,command === 'login');
  if (command === 'logout') {
    if (file) await unlink(file).catch(e=>{if(e.code !== 'ENOENT') throw e;});
    console.log('Removed the local Kalut login. Existing tokens remain valid until expiry.');
  } else {
    const data = await authorize(endpoint,show,timeout).catch(error=>{
      if (error instanceof ReviewError) throw error;
      throw new ReviewError('OAuth login could not finish. Check your Kalut server and loopback access.');
    });
    const tmp = file+'.'+random();
    const handle = await open(tmp,'wx',0o600);
    try {
      try { await handle.writeFile(JSON.stringify(data)); } finally { await handle.close(); }
      ensure(await location(endpoint,home,false) === file,unsafe);
      await rename(tmp,file);
    } finally { await unlink(tmp).catch(()=>{}); }
    console.log('Signed in to Kalut until '+new Date(data.until).toISOString()+'. Run kalut login again after expiry.');
  }
  if (env.KALUT_PERSONAL_TOKEN) console.log('KALUT_PERSONAL_TOKEN still overrides the local login.');
  return 0;
}
