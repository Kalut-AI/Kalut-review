import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { ensure, findingLevels, ReviewError, release, roles } from './common.mjs';
import { agentSettings } from './harness.mjs';

// Only these machine codes may enter CI logs. Server messages can contain customer data.
const reviewErrorCodes = new Set([
  'review_policy_severity_mismatch', 'review_policy_not_assigned', 'review_rule_not_in_bundle', 'review_coverage_not_in_bundle',
  'review_attempt_mismatch', 'review_already_failed', 'review_already_cancelled', 'review_result_conflict',
  'review_run_mismatch', 'merge_request_mismatch', 'commit_sha_mismatch', 'schema_invalid', 'validation_error',
]);
function rejection(name, data) {
  const code = data?.error?.code ?? data?.code;
  if (code === 'plan_required') return new ReviewError(
    'CI reviews require an active Kalut subscription. Ask your company administrator to select or renew a plan in Settings → Billing. Existing reports remain available.', code);
  if (code === 'guidance_receipt_required') return new ReviewError(
    'This commit needs a current Kalut guidance receipt. Run kalut handoff for the task before retrying CI.', 'context_unavailable');
  if (code === 'seat_required') return new ReviewError(
    'Ask your company administrator to assign you a Kalut seat before starting review work.', code);
  const detail = reviewErrorCodes.has(code) ? ' (' + code + ')' : '';
  return new ReviewError('Kalut rejected ' + name + detail + '.', 'output_validation_failed');
}
export async function connect(url, token, {signal: connectionSignal} = {}) {
  ensure(token, 'Set KALUT_PROJECT_SECRET.');
  const client = new Client({ name: 'kalut-review', version: release });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { signal: connectionSignal, headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
  });
  try { await client.connect(transport, {signal: connectionSignal}); }
  catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  let progressSupported = false;
  let governanceSupported = false;
  return {
    get progressSupported() { return progressSupported; },
    get governanceSupported() { return governanceSupported; },
    async preparationFields(signal) {
      // Inspect the input contract without changing how the SDK handles
      // legacy text-only replies on subsequent tool calls.
      let cursor;
      let fields;
      for (let page = 0; page < 8; page++) {
        let result;
        try {
          result = await client.request({ method: 'tools/list', params: { cursor } },
            ListToolsResultSchema, { timeout: 30000, signal });
        } catch (error) {
          if (error.code === ErrorCode.MethodNotFound) return {};
          throw error;
        }
        governanceSupported ||= result.tools.some(item => item.name === 'check_guidance_receipt');
        progressSupported ||= result.tools.some(item => item.name === 'update_review_progress');
        const tool = result.tools.find(item => item.name === 'prepare_merge_request_review');
        if (tool) fields = tool.inputSchema.properties ?? {};
        if (!result.nextCursor) break;
        ensure(page < 7 && result.nextCursor !== cursor, 'Incomplete Kalut tool list.');
        cursor = result.nextCursor;
      }
      return fields ?? {};
    },
    async call(name, args = {}, { requireReview = false } = {}) {
      const params = { name, arguments: args };
      if (requireReview) params._meta = { 'kalut.ai/requireReview': true };
      const response = await client.callTool(params, undefined, { signal: connectionSignal, timeout: name === 'update_review_progress' ? 5000 : 30000 });
      let data = response.structuredContent;
      if (data == null) {
        const text = response.content.find(item => item.type === 'text')?.text;
        try { data = JSON.parse(text); }
        catch { throw rejection(name); }
      }
      if (response.isError || data?.error || data == null) throw rejection(name, data);
      return data;
    },
    close: () => client.close(),
  };
}

// Only the approved workflow and each worker's own prompt may cross the supervisor boundary.
// An advertised but invalid plan must never silently downgrade to prompt parsing.
export function frozen(job) {
  if (Object.hasOwn(job, 'execution_plan')) {
    const plan = job.execution_plan;
    const valid = value => typeof value === 'string' && value.trim().length > 0;
    const requirePlan = ok => ensure(ok, 'Invalid or unsupported review execution plan.', 'context_unavailable');
    requirePlan(plan?.version === 1 && valid(job.correlation_key) && valid(plan.master_prompt) &&
      valid(plan.policy) && plan.output_schema?.type === 'object' &&
      plan.execution?.parallel_reviewers === true && plan.execution.independent_contexts === true &&
      plan.execution.judge_required === true && Array.isArray(plan.agents) && plan.agents.length === roles.length &&
      !JSON.stringify(plan).includes(job.correlation_key));
    const policySeverities = plan.policy_severities;
    if (Object.hasOwn(plan, 'policy_severities')) {
      requirePlan(policySeverities && typeof policySeverities === 'object' && !Array.isArray(policySeverities));
      const entries = Object.entries(policySeverities);
      requirePlan(entries.length > 0 && entries.every(([id, level]) =>
        /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) &&
        (level === 'ai_decision' || findingLevels.includes(level))));
    }
    const prompts = new Map();
    const settings = {};
    for (const agent of plan.agents) {
      requirePlan(roles.includes(agent?.role) && valid(agent.prompt) && !prompts.has(agent.role));
      prompts.set(agent.role, agent.prompt);
      const selected = agentSettings(agent.role, agent);
      if (Object.keys(selected).length) settings[agent.role] = selected;
    }
    const ref = plan.merge_request;
    requirePlan(valid(ref?.provider) && valid(ref.external_id) && valid(ref.commit_sha));
    if (Object.hasOwn(plan, 'base_commit_sha')) {
      requirePlan(typeof plan.base_commit_sha === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(plan.base_commit_sha));
    }
    return { policy: plan.policy, policySeverities, schema: plan.output_schema, prompts, settings, master: plan.master_prompt,
      base: plan.base_commit_sha,
      reference: { provider: ref.provider, external_id: ref.external_id, commit_sha: ref.commit_sha } };
  }
  // Old Core jobs only expose the rendered prompt. Its lifecycle section contains a secret.
  const prompt = job.system_prompt || '';
  const schema = prompt.match(/Required JSON Schema:\s*[\x60]{3}json\s*([\s\S]*?)\n[\x60]{3}/);
  const start = prompt.indexOf('## Part 2 — Review policies and trusted project context');
  ensure(schema && start >= 0 && job.correlation_key, 'Unrecognized prepared review context.', 'context_unavailable');
  const policy = prompt.slice(start).replaceAll(job.correlation_key, '[redacted]');
  return { policy, schema: JSON.parse(schema[1]) };
}
export function receipt(response, jobID) {
  return response?.review_job_id === jobID && response.status === 'completed' &&
    [...(response.receipts || []), response.receipt].some(item => item?.kind === 'completed' &&
      item.review_job_id === jobID && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item.receipt_id));
}
export async function submit(mcp, job, result) {
  const id = job.review_job_id;
  const data = { review_result: result, correlation_key: job.correlation_key };
  for (let i = 0; i < 3; i++) {
    try {
      const response = await mcp.call('submit_merge_request_review', data);
      if (receipt(response, id)) return;
    } catch (error) {
      if (error instanceof ReviewError) throw error;
    }
    const saved = await mcp.call('get_review_status', { review_run_id: id });
    if (receipt(saved, id)) return;
    ensure(['in_progress','incomplete'].includes(saved.status), 'Kalut job ended before submission.');
  }
  throw new ReviewError('Could not confirm a completed Kalut receipt.');
}
