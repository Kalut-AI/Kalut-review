import { parseArgs, isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, readFile, mkdir, mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { ensure, run, ReviewError } from './common.mjs';
import { connect } from './mcp.mjs';

const safePath = s => typeof s === 'string' && s.length <= 200 && !/[\x00-\x1f\x7f\\:\uFFFD]/.test(s) &&
  s.split('/').every(p => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git');
const hash = value => createHash('sha256').update(value).digest('hex');
const git = async args => (await run('git', args, { signal: AbortSignal.timeout(5000), limit: 1024*1024 })).text;
const baseOK = base => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base ?? '');
const idOK = id => typeof id === 'string' && /^[a-zA-Z0-9_.-]{1,200}$/.test(id);

// Never accept a proposed endpoint, test catalog or access token from the checkout.
export async function taskArgs(values, base) {
  const project_id = Number(values.project);
  ensure(Number.isSafeInteger(project_id) && project_id > 0, 'Specify --project with a numeric project ID.');
  const task = { project_id, area:values.area, change_type:values['change-type'] };
  let paths = values.path ?? [];
  if (base) {
    ensure(baseOK(base), 'KALUT_TRUSTED_BASE must be a full reviewed commit ID.');
    ensure((await git(['rev-parse','--show-prefix'])).trim() === '', 'Run from the repository root.');
    try {
      const tracked = await git(['diff','--name-only','-z','--no-ext-diff','--no-renames',base,'--']);
      const added = await git(['ls-files','--others','--exclude-standard','-z']);
      paths = [...paths,...(tracked + added).split('\0').filter(Boolean)];
    } catch { return { ...task, path_scope:'omitted' }; }
  }
  paths = [...new Set(paths)].sort();
  return paths.length && paths.length <= 50 && paths.every(safePath)
    ? { ...task, paths, path_scope:'complete' } : { ...task, path_scope:'omitted' };
}

async function snapshot(files, target) {
  const digest = createHash('sha256');
  const root = await realpath('.');
  let size = 0;
  for (const file of files) {
    ensure(safePath(file), 'Invalid check input.');
    const path = resolve(root,file);
    const stat = await lstat(path);
    ensure(stat.isFile() && await realpath(path) === path && (size += stat.size) <= 8*1024*1024, 'Invalid check input.');
    const data = await readFile(path);
    digest.update(JSON.stringify([file,hash(data)]));
    if (target) {
      await mkdir(dirname(join(target,file)), { recursive:true });
      await writeFile(join(target,file),data,{ flag:'wx', mode:0o444 });
    }
  }
  return digest.digest('hex');
}

// Only immutable images from the protected catalog can run. Each case receives
// one JSON value on stdin. The host compares stdout with the protected expected value.
export async function isolated(entry, target, signal) {
  const name = 'kalut-check-' + crypto.randomUUID();
  const env = { PATH:process.env.PATH, HOME:process.env.HOME, SystemRoot:process.env.SystemRoot };
  const failures = [];
  try {
    for (const [i,item] of entry.cases.entries()) {
      const { text } = await run('docker', ['run','--name',name,'--rm','-i','--pull=never',
        '--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges',
        '--pids-limit=64','--cpus=1','--memory=256m','--user=65534:65534',
        '--mount','type=bind,src=' + target + ',dst=/inputs,readonly','-w','/inputs',entry.image],
        { input:JSON.stringify(item.input)+'\n', env, signal, limit:65536, killTree:true });
      const actual = JSON.parse(text);
      if (!isDeepStrictEqual(item.expected,actual)) failures.push({case:i+1,expected:item.expected,actual});
    }
    return failures;
  } catch (error) {
    await run('docker',['rm','-f',name],{env,signal:AbortSignal.timeout(3000)}).catch(() => {});
    throw error;
  }
}

export async function preflight(plan, base, current, execute = isolated) {
  let catalog;
  if (baseOK(base)) {
    try { catalog = JSON.parse(await git(['show',base + ':.kalut/checks.json'])); }
    catch { /* A missing catalog is an explicit gap. */ }
  }
  const start = Date.now();
  const results = [];
  const proofs = [];
  const seen = new Set();
  for (const check of plan.checks) {
    const { id, version, parameters } = check;
    ensure(idOK(id) && !seen.has(id) && Number.isSafeInteger(version) && version > 0, 'Invalid check reference.');
    seen.add(id);
    const row = { id, version, status:'not_checked', reason:'No matching trusted check', duration_ms:0 };
    results.push(row);
    const entry = catalog?.project_id === plan.project_id && Object.hasOwn(catalog.checks ?? {},id) && catalog.checks[id];
    if (!entry || entry.version !== version || !isDeepStrictEqual(parameters,{})) continue;
    if (entry.applicable === false) {
      row.status = 'not_applicable';
      row.reason = 'Excluded by the trusted catalog';
      continue;
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(entry.image) || !Array.isArray(entry.files) ||
        !entry.files.length || entry.files.length > 64 || !Array.isArray(entry.cases) ||
        !entry.cases.length || entry.cases.length > 30 ||
        !entry.cases.every(c => c && Object.hasOwn(c,'input') && Object.hasOwn(c,'expected'))) continue;
    const then = Date.now();
    const remaining = 180000 - (then - start);
    if (remaining < 1) { row.reason = 'Total time limit exceeded'; continue; }
    const dir = await mkdtemp(join(tmpdir(),'kalut-check-'));
    try {
      const inputs = join(dir,'inputs');
      await mkdir(inputs, { mode:0o755 });
      const evidence = await snapshot(entry.files,inputs);
      const failures = await execute(entry,inputs,AbortSignal.timeout(Math.min(60000,remaining)));
      Object.assign(row, { status:failures.length ? 'failed' : 'passed', failures, evidence, reason:undefined });
      proofs.push({row,files:entry.files,evidence});
    } catch {
      row.reason = 'Check inputs, isolated runtime or valid output unavailable. Check the image and retry.';
    } finally {
      row.duration_ms = Date.now() - then;
      await rm(dir,{recursive:true,force:true});
    }
  }
  let fresh = false;
  try { fresh = await current(); } catch { /* Lost access invalidates the result. */ }
  for (const {row,files,evidence} of proofs) {
    if (!fresh || await snapshot(files).catch(() => null) !== evidence) {
      Object.assign(row,{status:'not_checked', reason:'Inputs or task context changed. Run again.', failures:undefined,evidence:undefined});
    }
  }
  const incomplete = !fresh || plan.truncated || !!plan.missing_required?.length ||
    results.some(r => r.status === 'not_checked') || !results.some(r => r.status === 'passed');
  const code = results.some(r => r.status === 'failed') ? 1 : incomplete ? 2 : 0;
  return { project_id:plan.project_id, bundle_id:plan.bundle_id, results, missing_required:plan.missing_required, truncated:plan.truncated, code };
}

export function personalAccess(env) {
  const endpoint = new URL(env.KALUT_MCP_URL || 'https://api.kalut.tech/mcp');
  ensure(!endpoint.username && !endpoint.password && (endpoint.protocol === 'https:' ||
    (endpoint.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname))), 'Use a trusted HTTPS MCP endpoint.');
  const token = env.KALUT_PERSONAL_TOKEN;
  ensure(token && token !== env.KALUT_PROJECT_SECRET, 'Set KALUT_PERSONAL_TOKEN to a personal OAuth access token.');
  return { endpoint, token };
}

export async function personal(command, args, env = process.env, open = connect) {
  const {values} = parseArgs({args,options:{ project:{type:'string'},area:{type:'string'},
    'change-type':{type:'string'},path:{type:'string',multiple:true},json:{type:'boolean'} }});
  const base = env.KALUT_TRUSTED_BASE;
  const task = await taskArgs(values,base);
  const {endpoint,token} = personalAccess(env);
  const client = await open(endpoint.href,token);
  try {
    const context = await client.call('get_task_context',task);
    const matches = reply => reply?.contract_version === 1 && reply.project_id === task.project_id &&
      typeof reply.bundle_id === 'string' && reply.bundle_id.length && reply.bundle_id === context.bundle_id;
    ensure(matches(context), 'Invalid task context.');
    if (command === 'context') {
      console.log(JSON.stringify(context,null,values.json ? 0 : 2));
      return 0;
    }
    const getPlan = () => client.call('get_verification_plan',{ ...task,bundle_id:context.bundle_id });
    const plan = await getPlan();
    ensure(matches(plan) && Array.isArray(plan.checks) && plan.checks.length <= 500, 'Invalid verification plan.');
    const result = await preflight(plan,base,async () => isDeepStrictEqual(await taskArgs(values,base),task) &&
      isDeepStrictEqual(await getPlan(),plan));
    if (values.json) console.log(JSON.stringify(result));
    else {
      for (const row of result.results) console.log(row.id,'v'+row.version,row.status,row.duration_ms+'ms',
        row.reason ?? row.evidence, row.failures?.length ? JSON.stringify(row.failures) : '');
      if (result.code === 2) console.log('Incomplete verification. Check the trusted base, project scope and available checks.');
    }
    return result.code;
  } finally { await client.close(); }
}

export async function runPersonal(command,args) {
  try { return await personal(command,args); }
  catch (error) {
    const message = error instanceof ReviewError ? error.publicMessage : 'Check your arguments, access and MCP connection.';
    if (args.includes('--json')) console.log(JSON.stringify({code:3,error:message}));
    else console.error(message);
    return 3;
  }
}
