import { runRole } from './role-result.mjs';
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { connect, frozen, receipt, submit } from './mcp.mjs';
import { workers } from './docker.mjs';
import { configFor } from './config.mjs';
import { agentSettings, codexSettings } from './harness.mjs';
import { event } from './event.mjs';
import { orchestrate } from './contracts.mjs';
import { publish } from './publish.mjs';
import { ensure, run, release, ReviewError, roles } from './common.mjs';

export const help = 'Kalut review ' + release + '\nUsage: kalut-review [--codex-config FILE] [-c key=value] [--image IMAGE] [--prepared FILE] [--no-comments]\nReview the current GitHub pull_request or GitLab merge_request_event using three isolated reviewers and a policy judge.\nExit 0: confirmed review; 1: operational failure; 2: changes requested.';

export function workerProfiles(profiles, bundle) {
  if (!bundle.prompts) return profiles;
  return Object.fromEntries(roles.map(role => {
    const profile = { ...profiles[role] };
    if (bundle.settings?.[role]) {
      const selected = agentSettings(role, bundle.settings[role], profile.harness);
      if (profile.harness === 'claude') {
        profile.claude = { ...profile.claude, ...selected };
      } else {
        profile.codex = { ...profile.codex, ...codexSettings(selected) };
      }
    }
    const instructions = profile.customInstructions ? profile.instructions : bundle.prompts.get(role);
    return [role, { ...profile, instructions: 'Workflow context for the supervisor:\n' + bundle.master +
      '\n\nExecute only your assigned role. Do not delegate or invoke lifecycle tools. Your assigned role: ' + role + '\n' + instructions }];
  }));
}

export async function supervise({ mcp, ev, prepared, review, signal, comments, selections = {} }) {
  await mcp.call('kalut_status');
  const metadata = Object.keys(selections).length ? { ...ev.metadata, agent_settings: selections } : ev.metadata;
  const job = prepared || await mcp.call('prepare_merge_request_review', metadata);
  const id = job.review_job_id;
  ensure(Number.isSafeInteger(id) && id > 0 && job.correlation_key, 'Invalid prepared Kalut job.');
  let submitted = false;
  let bound = !prepared;
  const status = () => mcp.call('get_review_status', { review_run_id: id });
  let result;
  try {
    if (job.status === 'completed') {
      const saved = await status();
      ensure(receipt(saved,id) && saved.submitted_result, 'Saved review has no matching completed receipt.');
      result = saved.submitted_result;
    } else {
      ensure(['in_progress','incomplete'].includes(job.status), 'Prepared job already ended.');
      const bundle = frozen(job);
      // Binding is independently checked by Kalut at submission. Check supplied attempts before spending model budget.
      ensure(bundle.reference
        ? bundle.reference.commit_sha === ev.head && bundle.reference.external_id === ev.id &&
          bundle.reference.provider === ev.provider
        : job.system_prompt.includes('merge_request.commit_sha' + '\x60: \x60' + ev.head + '\x60') &&
        job.system_prompt.includes('merge_request.external_id' + '\x60: \x60' + ev.id + '\x60') &&
        job.system_prompt.includes('merge_request.provider' + '\x60: \x60' + ev.provider + '\x60'),
        'Prepared job belongs to a different revision or request.', 'context_unavailable');
      bound = true;
      if (!prepared) {
        for (const [role, selected] of Object.entries(selections)) {
          ensure(Object.entries(selected).every(([key, value]) => bundle.settings?.[role]?.[key] === value),
            'Prepared review does not match the requested settings for ' + role + '.', 'context_unavailable');
        }
      }
      result = await review(job, bundle);
      signal.throwIfAborted();
      await submit(mcp, job, result);
    }
    submitted = true;
    ensure(result.merge_request?.commit_sha === ev.head && result.merge_request.external_id === ev.id &&
      result.merge_request.provider === ev.provider, 'Saved review belongs to a different request.');
    console.log('Confirmed completed Kalut job ' + id + ' for ' + ev.head + ' (' + result.findings.length + ' findings).');
    if (comments) await comments(ev, result);
    return result.summary.status === 'changes_requested' ? 2 : 0;
  } catch (error) {
    if (!submitted && bound && ['in_progress','incomplete'].includes(job.status)) {
      const saved = await status();
      if (saved.review_job_id === id && saved.status === 'in_progress') {
        const cancel = signal.aborted && signal.reason !== 'timeout';
        const args = { review_run_id: id, correlation_key: job.correlation_key };
        if (!cancel) args.reason = signal.reason === 'timeout' ? 'timed_out' : (error.reason || 'agent_error');
        await mcp.call(cancel ? 'cancel_review' : 'report_review_failure', args);
      }
    }
    throw error;
  }
}

export async function main(argv) {
  const {values} = parseArgs({ args:argv, options: {
    help:{type:'boolean',short:'h'}, 'no-comments':{type:'boolean'}, config:{type:'string',multiple:true,short:'c'},
    'codex-config':{type:'string'}, image:{type:'string'}, prepared:{type:'string'},
  }});
  if (values.help) {
    console.log(help + '\nSupply the immutable Docker image ID through --image or KALUT_WORKER_IMAGE. Select codex or claude with KALUT_HARNESS.');
    return 0;
  }
  const image = values.image || process.env.KALUT_WORKER_IMAGE;
  ensure(/^sha256:[0-9a-f]{64}$/.test(image || ''),
    'Supply the immutable headless worker image ID with --image or KALUT_WORKER_IMAGE.');
  const ev = event();
  const settings = await configFor(ev.base,values);
  const mcp = await connect(settings.endpoint,settings.token);
  const controller = new AbortController();
  const cancel = () => controller.abort('cancelled');
  process.once('SIGTERM',cancel); process.once('SIGINT',cancel);
  const timer = setTimeout(() => controller.abort('timeout'), 24 * 60000);
  try {
    const prepared = values.prepared && JSON.parse(await readFile(values.prepared,'utf8'));
    return await supervise({
      mcp, ev, prepared, selections:settings.agentSettings, signal:controller.signal, comments:values['no-comments'] ? null : publish,
      async review(job, bundle) {
        const diff = (await run('git',['diff','--no-ext-diff','--no-textconv','--no-color',ev.base + '...' + ev.head,'--'],
          { signal:controller.signal,limit:4 * 1024 * 1024 })).text;
        const workersApi = await workers(image,ev.head,workerProfiles(settings.agents, bundle),controller.signal);
        try {
          const agent = (...args) => runRole(workersApi.agent, controller.signal, args);
          return await orchestrate({ agent, policy:bundle.policy, schema:bundle.schema, diff, reference:ev.reference, job });
        } finally { await workersApi.clean(); }
      },
    });
  } finally {
    clearTimeout(timer); process.off('SIGTERM',cancel); process.off('SIGINT',cancel); await mcp.close();
  }
}
