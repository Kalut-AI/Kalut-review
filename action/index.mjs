import { lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

// The reusable workflow prepares a Git object store with an empty working tree.
// Never accept a customer-controlled working directory or extra CLI arguments.
async function reviewArgs() {
  const { GITHUB_WORKSPACE: workspace, KALUT_RUNTIME: runtime, KALUT_MCP_URL: endpoint } = process.env;
  if (!['api', 'native'].includes(runtime)) throw new Error('Select api or native.');
  if (endpoint) {
    const url = URL.canParse(endpoint) && new URL(endpoint);
    const loopback = url && url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
    if (!url || (!endpoint.startsWith('https://') && !loopback) || url.username || url.password || url.search || url.hash) {
      throw new Error('Use an HTTPS Kalut endpoint without embedded credentials, parameters or fragments.');
    }
  }
  if (!workspace || !isAbsolute(workspace)) throw new Error('Missing GitHub workspace.');
  const change = join(workspace, 'change');
  if (!(await lstat(change)).isDirectory() || !(await lstat(join(change, '.git'))).isDirectory()) {
    throw new Error('Expected the prepared review repository in change/.git.');
  }
  process.chdir(change);
  return ['review', '--runtime', runtime, '--no-comments'];
}

const args = process.env['INPUT_VERSION-ONLY'] === 'true' ? ['--version'] : await reviewArgs();
process.argv = [process.execPath, process.argv[1], ...args];
await import('./review.mjs');
