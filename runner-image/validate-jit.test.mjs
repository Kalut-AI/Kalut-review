import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const validator = fileURLToPath(new URL('validate-jit.mjs', import.meta.url));
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
const jit = (settings, other = {}) => encode({ '.runner': encode(settings), '.credentials': encode({ token: 'do-not-log' }), ...other });

for (const [name, input, expected] of [
  ['ephemeral JIT', jit({ ephemeral: true }), 0],
  ['GitHub runner settings', jit({ Ephemeral: true }, { '.credentials_rsaparams': encode({}) }), 0],
  ['serialized GitHub JIT flag', jit({ Ephemeral: 'True' }), 0],
  ['serialized persistent flag', jit({ Ephemeral: 'False' }), 1],
  ['array flag', jit({ Ephemeral: ['True'] }), 1],
  ['injected environment', jit({ Ephemeral: true }, { '.env': encode({}) }), 1],
  ['missing credential file', encode({ '.runner': encode({ Ephemeral: true }) }), 1],
  ['persistent runner', jit({ ephemeral: false }), 1],
  ['missing flag', jit({}), 1],
  ['ambiguous flags', jit({ ephemeral: true, Ephemeral: false }), 1],
  ['invalid path', jit({ ephemeral: true }, { '../file': 'x' }), 1],
  ['missing credentials', '', 1],
  ['malformed credentials', 'do-not-log', 1],
  ['oversized credentials', 'x'.repeat(65537), 1],
]) {
  test(name, () => {
    const result = spawnSync(process.execPath, [validator], { input, encoding: 'utf8' });
    assert.equal(result.status, expected);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, expected ? 'Expected one ephemeral GitHub encoded_jit_config on stdin.\n' : '');
  });
}
