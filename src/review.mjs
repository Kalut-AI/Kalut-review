import { login } from './login.mjs';
import { initAgent } from './init.mjs';
import { runGovernance } from './governance.mjs';
import { runPersonal } from './personal.mjs';
import { runRole } from './role-result.mjs';
import { parseArgs } from 'node:util';
import { readFile, mkdir, lstat, writeFile } from 'node:fs/promises';
import { checkHeadGuidance } from './ci-governance.mjs';
import { connect, frozen, receipt, submit } from './mcp.mjs';
import { workers } from './docker.mjs';
import { nativeWorkers as apiWorkers } from './native.mjs';
import { cliWorkers } from './cli-workers.mjs';
import { configFor, runtimeFor } from './config.mjs';
import { agentSettings, codexSettings } from './harness.mjs';
import { changedLocations, comparisonBase, event, pinnedDiff, policyPaths } from './event.mjs';
import { orchestrate } from './contracts.mjs';
import { publish } from './publish.mjs';
import { ensure, release, ReviewError, roles } from './common.mjs';

export const help = `Kalut review ${release}
Usage: kalut-review [review] [--runtime api|native|docker] [--no-comments]
       kalut-review init [--runtime api|native|docker]
       kalut init --project ID --client codex|claude|cursor|generic [--minimum-mode MODE]
       kalut login|logout
       kalut start --project ID [--client codex|claude|cursor|generic]
       kalut handoff --project ID [--task TASK_ID]
       kalut-review verify
       kalut-review --version
       kalut context|check --project ID [--area AREA] [--change-type TYPE] [--path FILE]... [--json]

Use init --project for agent guidance. Codex and Claude Code support hooks.
--minimum-mode sets a local hook floor (advisory, automatic, required or enforced).
For instruction-only clients run start before edits. Run handoff after the commit.
Run kalut login on macOS or Linux, or set KALUT_PERSONAL_TOKEN in a trusted environment.

Review a GitHub pull_request or GitLab merge_request_event. Run init on the target
branch, commit .kalut/config.toml, then use verify to check the committed settings.
api       Direct model requests with the pinned diff. No image or model CLI.
native    Local CLI processes. Requires an isolated, disposable runner.
docker    Containerized CLIs. Supply --image or KALUT_WORKER_IMAGE (sha256 ID).
Options: --codex-config FILE, -c key=value, --prepared FILE, --no-comments
Exit 0: completed; 1: operational failure; 2: changes requested.`;

async function init(options) {
  const runtime = runtimeFor(options, {runtime:'api'});
  await mkdir('.kalut', {recursive:true});
  ensure((await lstat('.kalut')).isDirectory(), 'Use a regular .kalut directory.');
  const config = `runtime = "${runtime}"
harness = "codex"

[mcp_servers.kalut]
url = "https://api.kalut.tech/mcp"
bearer_token_env_var = "KALUT_PROJECT_SECRET"
`;
  try {
    await writeFile('.kalut/config.toml', config, {flag:'wx'});
  } catch (error) {
    if (error.code === 'EEXIST') throw new ReviewError('Existing .kalut/config.toml left unchanged.');
    throw error;
  }
  console.log('Created .kalut/config.toml. Review and commit it to your protected target branch.');
  return 0;
}

async function verify(settings) {
  const client = await connect(settings.endpoint, settings.token);
  try {
    const status = await client.call('kalut_status');
    ensure(Number.isSafeInteger(status.project_id) && status.project_id > 0 &&
      Number.isSafeInteger(status.ready_policy_count) && status.ready_policy_count >= 0,
      'Kalut returned an invalid project status.');
    const count = status.ready_policy_count;
    console.log(`Project ${status.project_id}: ${count} ready ${count === 1 ? 'policy' : 'policies'}. Runtime: ${settings.runtime}.`);
    ensure(status.ready_policy_count > 0, 'Assign a policy and wait for it to be ready.');
    return 0;
  } finally { await client.close(); }
}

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
  // A saved preparation bypasses prepare, so verify permission before spending
  // model budget. Completed receipts only need the normal status read.
  const statusInfo = await mcp.call('kalut_status', {}, { requireReview: prepared?.status !== 'completed' });
  const metadata = { ...ev.metadata };
  if (Object.keys(selections).length) metadata.agent_settings = selections;
  // Discover the gate even when resuming a saved or completed job.
  const fields = (!prepared || 'governanceSupported' in mcp)
    ? await mcp.preparationFields?.(signal) ?? {} : {};
  if (!prepared) {
    if (Object.hasOwn(fields, 'base_commit_sha')) metadata.base_commit_sha = await comparisonBase(ev, signal);
    if (Object.hasOwn(fields, 'changed_paths')) {
      const paths = await policyPaths(metadata.base_commit_sha ?? await comparisonBase(ev, signal), ev.head, signal);
      if (paths) metadata.changed_paths = paths;
    }
    if (ev.sourceRepository && Object.hasOwn(fields, 'source_repository_url')) {
      metadata.source_repository_url = ev.sourceRepository;
    }
  }
  if (mcp.governanceSupported) {
    const paths = Object.hasOwn(fields, 'changed_paths') && !prepared
      ? metadata.changed_paths : await policyPaths(await comparisonBase(ev, signal), ev.head, signal);
    await checkHeadGuidance(mcp, statusInfo.project_id, ev.head, paths);
  } else {
    ensure(process.env.KALUT_REQUIRE_GUIDANCE !== 'true',
      'This trusted runner requires a Kalut Core with guidance receipts enabled.', 'context_unavailable');
  }
  const job = prepared || await mcp.call('prepare_merge_request_review', metadata);
  const id = job.review_job_id;
  ensure(Number.isSafeInteger(id) && id > 0 && job.correlation_key, 'Invalid prepared Kalut job.');
  let submitted = false;
  let bound = !prepared;
  const status = () => mcp.call('get_review_status', { review_run_id: id });
  let result;
  try {
    if (Object.hasOwn(job.execution_plan ?? {}, 'base_commit_sha')) {
      const actual = metadata.base_commit_sha ?? await comparisonBase(ev, signal);
      ensure(job.execution_plan.base_commit_sha === actual,
        'Prepared job belongs to a different comparison base.', 'context_unavailable');
    }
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
      // Saved attempts can already have a later sequence. Do not reset them.
      let sequence = 0;
      const progress = async stage => {
        signal.throwIfAborted();
        if (prepared || !mcp.progressSupported || job.status !== 'in_progress') return;
        try {
          await mcp.call('update_review_progress', {
            review_run_id: id, correlation_key: job.correlation_key, sequence: ++sequence, stage,
          });
        } catch (error) {
          if (['plan_required','seat_required'].includes(error.reason)) throw error;
          console.warn('Kalut review: progress update unavailable for ' + stage + '.');
        }
        signal.throwIfAborted();
      };
      await progress('reviewing');
      result = await review(job, bundle, progress);
      await progress('ready_to_submit');
      signal.throwIfAborted();
      await submit(mcp, job, result);
    }
    submitted = true;
    ensure(result?.review_run_id === id && Array.isArray(result.findings) &&
      ['approved','commented','changes_requested'].includes(result.summary?.status),
      'Invalid completed review result.');
    ensure(result.merge_request?.commit_sha === ev.head && result.merge_request.external_id === ev.id &&
      result.merge_request.provider === ev.provider, 'Saved review belongs to a different request.');
    console.log('Confirmed completed Kalut job ' + id + ' for ' + ev.head + ' (' + result.findings.length + ' findings).');
    if (comments) await comments(ev, result);
    return result.summary.status === 'changes_requested' ? 2 : 0;
  } catch (error) {
    if (error.reason === 'plan_required' || error.reason === 'seat_required') throw error;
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
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'review';
  if (['login','logout'].includes(command)) return login(command,argv.slice(1));
  if (['start','hook','handoff'].includes(command)) return runGovernance(command,argv.slice(1));
  if (command === 'init' && argv.some(arg => /^--(?:client|project|minimum-mode)(?:=|$)/.test(arg)))
    return initAgent(argv.slice(1));
  if (['context','check'].includes(command)) return runPersonal(command,argv.slice(1));
  ensure(['init','verify','review'].includes(command), 'Use init, verify or review. See --help.');
  const {values} = parseArgs({ args:argv[0] === command ? argv.slice(1) : argv, options: {
    runtime:{type:'string'}, version:{type:'boolean'},
    help:{type:'boolean',short:'h'}, 'no-comments':{type:'boolean'}, config:{type:'string',multiple:true,short:'c'},
    'codex-config':{type:'string'}, image:{type:'string'}, prepared:{type:'string'},
  }});
  if (values.help || values.version) {
    console.log(values.help ? help : release);
    return 0;
  }
  if (command === 'init') return init(values);
  if (command === 'verify') {
    // A PR may change the endpoint. Never send a credential to its proposed URL.
    const reviewEvent = ['pull_request', 'pull_request_target'].includes(process.env.GITHUB_EVENT_NAME)
      || process.env.CI_PIPELINE_SOURCE === 'merge_request_event';
    return verify(await configFor(reviewEvent ? event().base : 'HEAD', values));
  }
  if (values.runtime !== undefined) runtimeFor(values, {});
  const ev = event();
  const settings = await configFor(ev.base,values);
  const image = values.image || process.env.KALUT_WORKER_IMAGE;
  if (settings.runtime === 'docker') {
    ensure(/^sha256:[0-9a-f]{64}$/.test(image || ''),
      'Supply the immutable headless worker image ID with --image or KALUT_WORKER_IMAGE.');
  }
  const mcp = await connect(settings.endpoint,settings.token);
  const controller = new AbortController();
  const cancel = () => controller.abort('cancelled');
  process.once('SIGTERM',cancel); process.once('SIGINT',cancel);
  const timer = setTimeout(() => controller.abort('timeout'), 24 * 60000);
  try {
    const prepared = values.prepared && JSON.parse(await readFile(values.prepared,'utf8'));
    return await supervise({
      mcp, ev, prepared, selections:settings.agentSettings, signal:controller.signal, comments:values['no-comments'] ? null : publish,
      async review(job, bundle, progress) {
        const base = bundle.base ?? await comparisonBase(ev, controller.signal);
        const fields = bundle.schema.$defs?.FindingLocation?.properties;
        const [diff, locations] = await Promise.all([
          pinnedDiff(base, ev.head, controller.signal),
          bundle.base && fields?.side && fields.old_file ? changedLocations(base, ev.head, controller.signal) : undefined,
        ]);
        const profiles = workerProfiles(settings.agents, bundle);
        const workersApi = settings.runtime === 'api' ? await apiWorkers(profiles, controller.signal)
          : settings.runtime === 'native' ? await cliWorkers(profiles, controller.signal)
          : await workers(image, ev.head, profiles, controller.signal);
        try {
          const agent = async (...args) => {
            const [role, , schema] = args;
            const stage = role === 'orchestrator' ? (schema.properties.groups ? 'grouping' : 'editing') : role;
            const start = performance.now();
            const result = await runRole(workersApi.agent, controller.signal, args);
            console.log('Kalut stage ' + stage + ' completed in ' + Math.round(performance.now() - start) + ' ms.');
            return result;
          };
          return await orchestrate({ agent, progress, policy:bundle.policy, policySeverities:bundle.policySeverities, schema:bundle.schema, diff, locations, reference:ev.reference, job });
        } finally { await workersApi.clean(); }
      },
    });
  } finally {
    clearTimeout(timer); process.off('SIGTERM',cancel); process.off('SIGINT',cancel); await mcp.close();
  }
}
