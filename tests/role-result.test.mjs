import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeRole, executionFailure, failure, RoleFailure, runRole } from '../src/role-result.mjs';
import { ReviewError } from '../src/common.mjs';

const schema = { type:'object', properties:{ findings:{type:'array'} }, required:['findings'], additionalProperties:false };
const json = '{"findings":[]}';
const fenced = '\x60\x60\x60json\n' + json + '\n\x60\x60\x60';

test('a single JSON document must still satisfy the role schema', () => {
  for (const raw of [json, fenced, fenced.replaceAll('\n', '\r\n')]) {
    assert.deepEqual(decodeRole(raw, schema), {findings:[]});
  }
  for (const raw of ['{}', json + json, 'comment\n' + fenced, fenced + '\ncomment', fenced.replace(json, '{}')]) {
    assert.throws(() => decodeRole(raw, schema));
  }
});

test('a transient failure retries only its role with the same inputs and bounded delays', async () => {
  const waits = [], messages = [], args = ['judge', { private:'private prompt' }, schema];
  let calls = 0;
  const agent = async (...received) => {
    assert.deepEqual(received, args);
    if (++calls < 3) throw new RoleFailure('judge', failure.schema);
    return 'complete';
  };
  const result = await runRole(agent, new AbortController().signal, args,
    async ms => waits.push(ms), message => messages.push(message));
  assert.equal(result, 'complete');
  assert.deepEqual(waits, [5000, 15000]);
  assert.equal(messages.length, 2);
  assert.ok(messages.every(m => m.includes('schema') && !m.includes('private')));
});

test('role failures stop on exhaustion, non-retryable errors and cancellation', async () => {
  for (const [error, calls] of [[new RoleFailure('reviewer1', failure.json), 3], [new ReviewError('timeout'), 1]]) {
    let count = 0;
    await assert.rejects(runRole(async () => { count++; throw error; },
      new AbortController().signal, [], async () => {}, () => {}), error);
    assert.equal(count, calls);
  }
  const controller = new AbortController();
  let count = 0;
  await assert.rejects(runRole(async () => {
    count++;
    throw new RoleFailure('reviewer2', failure.execution);
  }, controller.signal, [], async () => controller.abort(), () => {}), { name:'AbortError' });
  assert.equal(count, 1);
});

test('only failure events produce bounded provider diagnostics', async () => {
  const secret = 'private fixture';
  const event = (type, message) => JSON.stringify({type, error:{message}, message});
  for (const [message, code] of [
    ['unexpected status 402 Payment Required', failure.quota],
    ['unexpected status 401 Unauthorized', failure.access],
    ['unexpected status 400 Bad Request', failure.request],
    ['exceeded retry limit, last status: 429', failure.throttled],
    ['unexpected status 503', failure.upstream],
    ['stream disconnected before completion', failure.stream],
    ['out of room in the context window', failure.context],
  ]) {
    const result = executionFailure('invalid\n' + event('turn.failed', message + ': ' + secret));
    assert.equal(result, code);
    assert.ok(!new RoleFailure('judge', result).message.includes(secret));
  }
  assert.equal(executionFailure(event('item.completed', 'unexpected status 402')), failure.execution);
  let attempts = 0;
  await assert.rejects(runRole(async () => {
    attempts++;
    throw new RoleFailure('judge', failure.quota);
  }, new AbortController().signal, [], async () => {}, () => {}), /quota/);
  assert.equal(attempts, 1);
});
