// Check the envelope before the GitHub listener extracts the configuration.
import { readFileSync } from 'node:fs';

function decode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error('Invalid base64');
  }
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
}

try {
  const input = readFileSync(0, 'utf8');
  if (input.length > 65536) throw new Error('Oversized configuration');
  const files = decode(input);
  if (!Object.keys(files).every(key => ['.runner', '.credentials', '.credentials_rsaparams'].includes(key)) ||
      typeof files['.credentials'] !== 'string' || !files['.credentials']) {
    throw new Error('Unexpected path');
  }
  const config = decode(files['.runner']);
  const ephemeral = Object.keys(config).filter(key => key.toLowerCase() === 'ephemeral');
  // GitHub also serializes this .NET setting as the string "True".
  const flag = config[ephemeral[0]];
  if (ephemeral.length !== 1 || !(flag === true || (typeof flag === 'string' && /^true$/i.test(flag)))) {
    throw new Error('Persistent runner');
  }
} catch {
  // JSON parsing errors can contain fragments of the credential.
  console.error('Expected one ephemeral GitHub encoded_jit_config on stdin.');
  process.exitCode = 1;
}
