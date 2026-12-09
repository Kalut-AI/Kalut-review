import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { ensure, roles } from './common.mjs';
import { gitText } from './event.mjs';
import { agentSettings, codexSettings, harnessName, modelKey } from './harness.mjs';

function table(value) { return value && typeof value === 'object' && !Array.isArray(value); }
export function overlay(...layers) {
  const result = Object.create(null);
  for (const layer of layers) for (const [key, value] of Object.entries(layer || {})) {
    ensure(!['__proto__','constructor','prototype'].includes(key), 'Invalid configuration key.');
    result[key] = table(value) ? overlay(table(result[key]) ? result[key] : {}, value) : value;
  }
  return result;
}
export function cliSettings(values) {
  return overlay(...values.map(value => parse(value)));
}
function modelEndpoint(value) {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  ensure(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash,
    'Set a model base URL without inline credentials, parameters or fragments.');
  return url.href;
}

// The native file may hold unrelated credentials, hooks, tools and commands.
// Project only the model selection and the selected provider into the worker.
export function workerCodex(config) {
  const clean = {};
  for (const field of ['model','model_reasoning_effort','model_provider']) {
    if (config[field] === undefined) continue;
    ensure(typeof config[field] === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,199}$/.test(config[field]),
      'Invalid Codex model configuration.');
    clean[field] = config[field];
  }
  const id = clean.model_provider ?? 'openai';
  const provider = config.model_providers?.[id];
  if (provider) {
    const selected = { name:id, base_url:modelEndpoint(provider.base_url), wire_api:'responses' };
    ensure(!provider.wire_api || provider.wire_api === 'responses', 'Use the Codex Responses API.');
    if (provider.env_key !== undefined) {
      ensure(typeof provider.env_key === 'string' && provider.env_key, 'Invalid model credential name.');
      selected.env_key = provider.env_key;
    }
    clean.model_providers = { [id]:selected };
  } else if (config.openai_base_url !== undefined && id === 'openai') {
    clean.openai_base_url = modelEndpoint(config.openai_base_url);
  }
  return clean;
}

export function runtimeFor(options, review, env = process.env) {
  const runtime = options.runtime ?? (env.KALUT_RUNTIME || review.runtime) ?? 'docker';
  ensure(['api', 'native', 'docker'].includes(runtime), 'Select a runtime: api, native or docker.');
  ensure(!options.image || runtime === 'docker', '--image requires the docker runtime.');
  return runtime;
}

export async function configFor(base, options) {
  const file = await gitText(base, '.kalut/config.toml', true);
  const review = parse(file ?? await gitText(base, '.kalut/review.toml', true) ?? '');
  const runtime = runtimeFor(options, review);
  const projectConfig = parse(await gitText(base, '.codex/config.toml', true) ?? '');
  const homeFile = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
  // Portable jobs never inherit a developer's provider route or MCP endpoint.
  const home = runtime !== 'docker' ? '' : await readFile(homeFile, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  const native = overlay(parse(home), projectConfig,
    options['codex-config'] && parse(await readFile(options['codex-config'], 'utf8')));
  const settings = cliSettings(options.config || []);
  const mcp = overlay(native.mcp_servers?.kalut, review.codex?.mcp_servers?.kalut,
    review.mcp_servers?.kalut, settings.mcp_servers?.kalut);
  const projectKey = mcp.bearer_token_env_var || 'KALUT_PROJECT_SECRET';
  const defaultHarness = harnessName(process.env.KALUT_HARNESS || (review.harness ?? 'codex'));
  const agents = {};
  const selections = {};
  ensure(review.agents === undefined || table(review.agents), 'Expected an agents table in the Kalut config.');
  for (const role of Object.keys(review.agents ?? {})) {
    ensure(roles.includes(role), 'Unknown Kalut review role: ' + role);
    ensure(table(review.agents[role]), 'Expected a settings table for ' + role + '.');
  }
  for (const name of roles) {
    const role = review.agents?.[name] || {};
    const instructions = role.instructions_file ? await gitText(base, role.instructions_file)
      : await readFile(new URL('../agents/' + name + '.md', import.meta.url), 'utf8');
    const harness = harnessName(role.harness ?? defaultHarness);
    const profile = { harness, instructions, customInstructions:Boolean(role.instructions_file) };
    // Never forward implicit defaults, native profiles or provider configuration.
    const cli = harness === 'codex' ? settings : {};
    const selected = agentSettings(name, {
      model: role.model === undefined ? undefined : cli.model ?? role.model,
      effort: role.effort === undefined ? undefined : cli.model_reasoning_effort ?? role.effort,
    }, harness);
    if (Object.keys(selected).length) selections[name] = selected;
    if (harness === 'claude') {
      const model = selected.model ?? role.claude?.model ?? review.claude?.model;
      ensure(model === undefined || (typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,199}$/.test(model)),
        'Invalid Claude model name.');
      agents[name] = { ...profile, claude:{ model, ...selected } };
      continue;
    }
    const codex = overlay({ model: name === 'judge' ? 'gpt-5.4' : 'gpt-5.4-mini',
      model_reasoning_effort: name === 'judge' ? 'high' : 'medium' }, native, review.codex, role.codex, codexSettings(selected), settings);
    agents[name] = { ...profile, codex:workerCodex(codex) };
  }
  // Do not let a model key alias the project secret even under a custom name.
  for (const profile of Object.values(agents)) {
    const key = modelKey(profile);
    const projectSecret = process.env[projectKey];
    ensure(projectKey !== key && projectKey !== 'MODEL_API_KEY'
      && !(projectSecret && key && (process.env[key] || process.env.MODEL_API_KEY) === projectSecret),
      'Use separate project and model credentials.');
  }
  const endpoint = process.env.KALUT_MCP_URL || mcp.url || 'https://api.kalut.tech/mcp';
  if (runtime !== 'docker') {
    const url = typeof endpoint === 'string' && URL.canParse(endpoint) && new URL(endpoint);
    const loopback = url && url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
    ensure(url && (url.protocol === 'https:' || loopback) && !url.username && !url.password && !url.search && !url.hash,
      'Use an HTTPS Kalut endpoint without embedded credentials, parameters or fragments.');
  }
  const token = process.env[projectKey];
  return { runtime, agents, endpoint, token, agentSettings: selections };
}
