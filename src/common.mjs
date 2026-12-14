import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import formats from 'ajv-formats';

export const release = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
export const findingLabels = {
  suggestion:'Suggestions', low:'Low', medium:'Medium', high:'High', critical:'Critical',
};
export const findingLevels = Object.keys(findingLabels);
export const roles = ['reviewer1', 'reviewer2', 'reviewer3', 'orchestrator', 'judge'];
export const validator = formats(new Ajv({ strict: false }));
export class ReviewError extends Error {
  constructor(message, reason = 'agent_error') {
    super(message);
    this.publicMessage = message;
    this.reason = reason;
  }
}
export function ensure(ok, message, reason) {
  if (!ok) throw new ReviewError(message, reason);
}
export function run(program, args, { input, env, signal, cwd, killTree = false, limit = 16 * 1024 * 1024, allowFailure = false } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const windows = process.platform === 'win32';
    const child = spawn(program, args, {
      env, cwd, detached:killTree && !windows, windowsHide:true, stdio:['pipe', 'pipe', 'ignore'],
    });
    const chunks = [];
    let size = 0;
    let interrupted = false;
    let stopping = false;
    // A launcher can leave descendants holding the pipe after its own exit.
    function stop() {
      if (stopping) return;
      stopping = true;
      if (killTree && child.pid) {
        if (windows && child.exitCode === null && child.signalCode === null) {
          spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
            ['/PID', String(child.pid), '/T', '/F'], {stdio:'ignore', windowsHide:true, timeout:3000, env, cwd});
        } else if (!windows) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The group may already have exited. */ }
        }
      }
      child.kill('SIGKILL');
      child.stdin.destroy();
      child.stdout.destroy();
    }
    function abort() { interrupted = true; stop(); }
    signal?.addEventListener('abort', abort, {once:true});
    child.on('error', () => { interrupted = true; });
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else stop();
    });
    child.on('close', code => {
      signal?.removeEventListener('abort', abort);
      if (interrupted) return reject(new ReviewError(program + ' could not start or was interrupted.'));
      if (size > limit) return reject(new ReviewError(program + ' exceeded the output size limit.'));
      if (code !== 0 && !allowFailure) return reject(new ReviewError(program + ' exited unsuccessfully.'));
      resolve({ code, text: Buffer.concat(chunks).toString() });
    });
    child.stdin.end(input);
  });
}
export function validate(schema, data, label) {
  ensure(validator.validate(schema, data), label + ' failed schema validation.', 'output_validation_failed');
  return data;
}
