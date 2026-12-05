import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executionFailure, failure, RoleFailure } from '../src/role-result.mjs';
import { roles } from '../src/common.mjs';
import { frozen } from '../src/mcp.mjs';
import { supervise, workerProfiles } from '../src/review.mjs';

const ref = { provider: 'github', external_id: '31', commit_sha: 'b'.repeat(40) };
const plan = {
  version: 1, master_prompt: 'Use the assigned role only.', policy: 'Frozen policy',
  agents: roles.map(role => ({ role, prompt: 'Instructions for ' + role })),
  output_schema: { type: 'object' }, merge_request: ref,
  execution: { parallel_reviewers: true, independent_contexts: true, judge_required: true },
};
const prepared = { status: 'in_progress', review_job_id: 9, correlation_key: 'private-job-key',
  system_prompt: 'Never forward the private-job-key or parse this legacy prompt.', execution_plan: plan };

test('structured plans isolate instructions, preserve protected overrides and omit private lifecycle data', () => {
  const bundle = frozen(prepared);
  assert.deepEqual(bundle.reference, ref);
  const profiles = Object.fromEntries(roles.map(role => [role,
    { customInstructions: role === 'judge', instructions: 'protected', harness: 'codex' }]));
  const workers = workerProfiles(profiles, bundle);
  for (const role of roles) {
    assert.ok(workers[role].instructions.includes(plan.master_prompt));
    assert.ok(workers[role].instructions.includes(role === 'judge' ? 'protected' : 'Instructions for ' + role));
    for (const other of roles.filter(other => other !== role)) {
      assert.ok(!workers[role].instructions.includes('Instructions for ' + other));
    }
    assert.ok(!JSON.stringify(workers[role]).includes(prepared.correlation_key));
  }
});

test('an unsupported, partial or secret-bearing plan fails closed', () => {
  for (const patch of [{ version: 2 }, { execution: {} }, { output_schema: [] }, { policy: '' },
    { agents: plan.agents.slice(1) }, { agents: [...plan.agents.slice(1), plan.agents[1]] },
    { master_prompt: prepared.correlation_key }, { merge_request: {} }]) {
    assert.throws(() => frozen({ ...prepared, execution_plan: { ...plan, ...patch } }), /execution plan/);
  }
});

test('supervisor binds structured plan to the CI event before any worker or write', async () => {
  const ev = { head: ref.commit_sha, id: ref.external_id, provider: ref.provider };
  const calls = [];
  const mcp = { async call(name) { calls.push(name); return {}; } };
  for (const patch of [{ head: 'c'.repeat(40) }, { id: '2' }, { provider: 'gitlab' }]) {
    await assert.rejects(supervise({ mcp, ev: { ...ev, ...patch }, prepared,
      review: assert.fail, signal: new AbortController().signal }), /different revision/);
  }
  assert.deepEqual(calls, Array(3).fill('kalut_status'));
});

test('permanent Claude API errors do not spend the retry budget', () => {
  for (const [status, code] of [[401, failure.access], [403, failure.access], [400, failure.request]]) {
    const message = 'Failed to authenticate. API Error: ' + status + ' invalid fixture credential';
    const actual = executionFailure(JSON.stringify({ type: 'error', message }));
    assert.equal(actual, code);
    assert.equal(new RoleFailure('judge', actual).retryable, false);
  }
});
