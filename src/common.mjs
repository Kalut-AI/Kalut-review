import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import formats from 'ajv-formats';

export const release = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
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
export function run(program, args, { input, env, signal, cwd, killSignal, limit = 16 * 1024 * 1024, allowFailure = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env, signal, cwd, killSignal, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    let size = 0;
    let interrupted = false;
    child.on('error', () => { interrupted = true; });
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else child.kill('SIGKILL');
    });
    child.on('close', code => {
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
