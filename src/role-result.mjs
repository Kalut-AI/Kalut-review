import { setTimeout as delay } from 'node:timers/promises';
import { ReviewError, validate } from './common.mjs';

// Keep model output, provider errors and the reviewed source inside the worker.
export const failure = {
  execution: 31, missing: 32, json: 33, schema: 34,
  quota: 35, access: 36, request: 37, throttled: 38, upstream: 39, stream: 40, context: 41,
};
const labels = new Map([
  [failure.quota, 'model provider quota or credits exhausted'],
  [failure.access, 'model provider denied access'],
  [failure.request, 'model provider rejected request or model'],
  [failure.throttled, 'model provider rate limited requests'],
  [failure.upstream, 'model provider server error'],
  [failure.stream, 'model response stream interrupted'],
  [failure.context, 'model context limit reached'],
  [failure.execution, 'model execution failed'],
  [failure.missing, 'missing model output'],
  [failure.json, 'invalid JSON'],
  [failure.schema, 'output failed schema validation'],
]);

// Inspect only Codex failure events. No text from these events leaves the container.
export function executionFailure(events) {
  for (const line of events.trim().split('\n').reverse()) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const message = event?.type === 'turn.failed' ? event.error?.message :
      event?.type === 'error' ? event.message : null;
    if (typeof message !== 'string') continue;
    const status = message.match(/(?:unexpected status|last status:|API Error:|HTTP(?: status)?)\s+(\d{3})\b/i)?.[1];
    if (status === '402' || /out of credits|insufficient (?:quota|credits)|usage limit|insufficient_quota/i.test(message)) return failure.quota;
    if (status === '401' || status === '403') return failure.access;
    if (status === '429' || /rate limit/i.test(message)) return failure.throttled;
    if (/context (?:window|length)|context_length_exceeded/i.test(message)) return failure.context;
    if (['400','404','413','422'].includes(status)) return failure.request;
    if (status?.startsWith('5')) return failure.upstream;
    if (/stream disconnected|connection (?:reset|closed)|error sending request/i.test(message)) return failure.stream;
  }
  return failure.execution;
}

export function decodeRole(raw, schema) {
  // Some gateways wrap the entire JSON document despite structured output.
  const text = raw.trim();
  const fenced = text.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  return validate(schema, JSON.parse(fenced ? fenced[1] : text), 'Role output');
}

export class RoleFailure extends ReviewError {
  constructor(role, code) {
    const invalid = code === failure.json || code === failure.schema;
    super(role + ': ' + (labels.get(code) || 'worker execution failed'),
      invalid ? 'output_validation_failed' : 'agent_error');
    this.retryable = ![failure.quota, failure.access, failure.request, failure.context].includes(code);
  }
}

export async function runRole(agent, signal, args, wait = delay, warn = console.warn) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await agent(...args);
    } catch (error) {
      if (!(error instanceof RoleFailure) || !error.retryable || signal.aborted || attempt >= 2) throw error;
      // The supervisor retries a malformed verdict once with specific
      // correction instructions. Do not retry the same invalid prompt here.
      if (args[0] === 'judge' && Array.isArray(args[1]?.required_ids) &&
          error.reason === 'output_validation_failed') throw error;
      warn('Kalut review: ' + error.publicMessage + '. Retrying this role only.');
      await wait(attempt === 0 ? 5000 : 15000, undefined, { signal });
    }
  }
}
