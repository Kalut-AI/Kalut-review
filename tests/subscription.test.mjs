import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { connect } from '../src/mcp.mjs';
import { supervise } from '../src/review.mjs';

// Exercise the real SDK transport. Only the fixed client explanation is safe
// to put in build logs, even when the server supplies a detailed message.
test('CI checks a subscription before new and saved work while completed reports stay readable', async t => {
  const calls = [];
  let code = 'plan_required';
  const reference = { provider: 'github', external_id: '1', commit_sha: 'a'.repeat(40) };
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks));
    const reply = result => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    };
    if (msg.method === 'initialize') return reply({ protocolVersion: msg.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
    if (msg.method.startsWith('notifications/')) return res.writeHead(202).end();
    if (msg.method === 'tools/list') return reply({tools:[{name:'get_review_status',inputSchema:{type:'object'}}]});
    const { name, _meta } = msg.params;
    calls.push(name);
    const blocked = _meta?.['kalut.ai/requireReview'] === true;
    const data = blocked ? { code, message: 'private-provider-details' } :
      name === 'get_review_status' ? {
        review_job_id: 11, status: 'completed', receipt: {
          kind: 'completed', review_job_id: 11, receipt_id: '9a45447a-b57c-4413-b55a-7c59704426c8' },
        submitted_result: { review_run_id: 11, merge_request: reference, findings: [], summary: { status: 'approved' } },
      } : { project_id: 1 };
    reply({ isError: blocked, content: [{ type: 'text', text: JSON.stringify(data) }] });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const mcp = await connect('http://127.0.0.1:' + server.address().port + '/mcp', 'fixture-project');
  t.after(() => mcp.close());
  const run = status => supervise({
    mcp, prepared: status && { review_job_id: 11, correlation_key: 'synthetic', status },
    ev: { id: '1', head: reference.commit_sha, provider: 'github', metadata: {} },
    review: assert.fail, signal: new AbortController().signal,
  });
  for (const status of [undefined, 'in_progress', 'incomplete']) {
    await assert.rejects(run(status), err => err.reason === code && /active Kalut subscription/.test(err.publicMessage)
      && !err.publicMessage.includes('private-provider-details'));
  }
  code = 'seat_required';
  await assert.rejects(run('in_progress'), err => err.reason === code && /Kalut seat/.test(err.publicMessage));
  assert.deepEqual(calls, Array(4).fill('kalut_status'));
  assert.equal(await run('completed'), 0);
  assert.deepEqual(calls.slice(4), ['kalut_status', 'get_review_status']);
});
