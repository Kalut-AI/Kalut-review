import { mkdir } from 'node:fs/promises';
import { executeRole } from './harness.mjs';

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const profile = JSON.parse(Buffer.concat(chunks));
  const home = '/tmp/kalut-review';
  await mkdir(home, { mode: 0o700 });
  const result = await executeRole(profile, home);
  process.exitCode = result.code;
  if (!result.code) process.stdout.write(JSON.stringify(result.value));
}
main().catch(() => { process.stderr.write('Role execution failed.\n'); process.exitCode = 1; });
