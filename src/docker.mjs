import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensure, run, validate, ReviewError } from './common.mjs';
import { RoleFailure } from './role-result.mjs';
import { modelCredentials } from './harness.mjs';

// Feed committed git objects directly into a Docker volume. This also works with a remote
// Docker daemon and never exposes the supervisor's files, socket or secrets to agents.
export async function archiveSnapshot(head, destination, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'kalut-review-git-'));
  try {
    const objects = (await run('git',['rev-parse','--path-format=absolute','--git-path','objects'])).text.trim();
    const format = (await run('git',['rev-parse','--show-object-format'])).text.trim();
    await run('git',['init','--bare','--quiet','--object-format=' + format,dir]);
    // Release archives may omit or substitute tracked files. Review the actual committed bytes.
    await writeFile(join(dir,'info','attributes'), '* -export-ignore -export-subst\n');
    const git = spawn('git', ['--git-dir',dir,'archive','--format=tar',head], {
      env:{ ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES:objects }, signal, stdio:['ignore','pipe','ignore'],
    });
    try {
      const [exit] = await Promise.all([once(git,'close'),pipeline(git.stdout,destination,{signal})]);
      ensure(exit[0] === 0, 'Could not archive the head checkout.');
    } finally { git.kill(); }
  } finally { await rm(dir,{recursive:true,force:true}); }
}
async function fillVolume(image, volume, head, signal) {
  const docker = spawn('docker', ['run','--rm','-i','--network=none','-v',volume + ':/snapshot',
    '--entrypoint','tar',image,'-x','--no-same-owner','-C','/snapshot'], { stdio: ['pipe','ignore','ignore'] });
  try {
    const [exit] = await Promise.all([once(docker,'close'),archiveSnapshot(head,docker.stdin,signal)]);
    ensure(exit[0] === 0, 'Could not stage the head checkout.');
  } finally { docker.kill(); }
}

export async function workers(image, head, agents, signal) {
  const credentials = modelCredentials(agents, process.env);
  const id = randomUUID();
  const volume = 'kalut-review-src-' + id;
  await run('docker', ['volume','create',volume]);
  const active = new Set();
  const clean = async () => {
    await Promise.all([...active].map(name => run('docker',['rm','-f',name],{allowFailure:true})));
    await run('docker',['volume','rm',volume],{allowFailure:true});
  };
  try { await fillVolume(image, volume, head, signal); } catch (error) { await clean(); throw error; }
  return {
    clean,
    async agent(role, context, schema) {
      const profile = agents[role];
      const credential = credentials[role];
      const env = credential ? { ...process.env, [credential.key]:credential.value } : process.env;
      const name = 'kalut-review-' + role + '-' + randomUUID();
      const args = ['run','--rm','--init','-i','--name',name,'--read-only','--cap-drop=ALL',
        '--security-opt=no-new-privileges','--user','1000:1000','--tmpfs','/tmp:rw,exec,nosuid,size=384m,mode=1777',
        '--mount','type=volume,src=' + volume + ',dst=/snapshot,readonly','--workdir','/tmp',
        ...(credential ? ['-e',credential.key] : []),
        '--entrypoint','node',image,'/opt/kalut-review/src/worker.mjs'];
      active.add(name);
      const timeout = AbortSignal.timeout(8 * 60 * 1000);
      try {
        const input = JSON.stringify({ ...profile, schema, context });
        const response = await run('docker',args,{ input, env, signal: AbortSignal.any([signal,timeout]), allowFailure:true });
        if (response.code !== 0) throw new RoleFailure(role, response.code);
        return validate(schema, JSON.parse(response.text), role);
      } catch (error) {
        if (signal.aborted || error instanceof RoleFailure) throw error;
        if (timeout.aborted) throw new ReviewError(role + ': worker timed out.', 'timed_out');
        throw new RoleFailure(role);
      } finally {
        await run('docker',['rm','-f',name],{allowFailure:true});
        active.delete(name);
      }
    },
  };
}
