import { createHash } from 'node:crypto';
import { ensure } from './common.mjs';

const text = { type: 'string' };
const list = items => ({ type: 'array', items });
const object = properties => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const origin = {
  change_origin: { type: 'string', enum: ['introduced', 'pre_existing', 'uncertain'] },
  origin_evidence: list(text),
};
const descriptors = {
  issue_type: { max: 100, hint: 'Use a lowercase snake_case code matching ^[a-z][a-z0-9_]*$.' },
  root_cause: { max: 1000, hint: 'Describe the underlying cause in plain language.' },
  practice: { max: 300, hint: 'Give one short, reusable prevention practice.' },
};
const coverage = object({
  reviewed: list(object({ area: text })),
  not_reviewed: list(object({ area: text, reason: text })),
});
const positive = object({
  category: text, title: text, observation: text, confidence: { type: 'number' },
  location: object({ file: text, start_line: { type: 'integer' }, end_line: { type: 'integer' } }),
  evidence: list(text), ...origin,
});

// A retry can carry an older frozen contract with the same version number.
// Build strict role schemas locally. Never pass the prepared payload to a role.
export function growthFields(schema) {
  const item = schema.properties?.findings?.items;
  const fields = (item?.$ref === '#/$defs/StructuredFinding'
    ? schema.$defs?.StructuredFinding : item)?.properties ?? {};
  const finding = {};
  const limits = {};
  if (fields.change_origin && fields.origin_evidence) Object.assign(finding, origin);
  for (const [key, { max, hint }] of Object.entries(descriptors)) {
    if (!fields[key]) continue;
    const bound = fields[key].maxLength;
    limits[key] = Number.isSafeInteger(bound) && bound > 0 ? Math.min(bound, max) : max;
    // Keep provider schemas portable. Validate the actual bounds in the
    // supervisor before editing instead of forwarding arbitrary constraints.
    finding[key] = { type: 'string', description: hint + ' Maximum ' + limits[key] + ' characters.' };
  }
  const report = {};
  if (schema.properties?.coverage) report.coverage = coverage;
  if (schema.properties?.positive_observations) report.positive_observations = list(positive);
  return { finding, report, limits };
}

const nonblank = value => Boolean(value.trim());
const invalid = 'output_validation_failed';

export function checkVerdictFormat(verdict, limits, rules) {
  for (const { finding } of verdict.accepted) {
    for (const [key, max] of Object.entries(limits)) {
      const value = finding[key];
      ensure(nonblank(value) && [...value].length <= max, 'Invalid growth descriptor ' + key + '.', invalid);
    }
    if (limits.issue_type) {
      ensure(/^[a-z][a-z0-9_]*$/.test(finding.issue_type), 'Invalid issue_type descriptor.', invalid);
    }
  }
  if (!verdict.coverage) return;
  const areas = new Set();
  const seen = new Set();
  for (const [kind, entries] of Object.entries(verdict.coverage)) {
    for (const entry of entries) {
      const key = entry.area.trim().toLowerCase().replace(/\s+/g, ' ');
      ensure(key && !areas.has(key) && (kind === 'reviewed' || nonblank(entry.reason)),
        'Coverage needs distinct named areas and reasons for unchecked areas.', invalid);
      areas.add(key);
      const id = entry.rule_id;
      if (id == null) continue;
      ensure(rules?.has(id) && !seen.has(id), 'Unknown or duplicate coverage rule.', invalid);
      seen.add(id);
    }
  }
}

// A worker may echo its container mount. Keep persisted references and
// fingerprints portable and reject paths that leave the checkout.
export function relativeLocation(location) {
  const file = location.file.replace(/^\/snapshot\//, '').replace(/^\.\//, '');
  ensure(file.trim() && !/^(?:[A-Za-z]:|\/)/.test(file) &&
    !/[\u0000-\u001f\u007f\\]/.test(file) && !file.split('/').some(item => ['', '.', '..'].includes(item)),
    'Expected a repository-relative file path.', invalid);
  return { ...location, file };
}

export function checkAttribution(item) {
  if (item.change_origin === 'introduced') {
    ensure(item.origin_evidence.some(nonblank), 'Introduced change needs origin evidence.', invalid);
  }
}

// Only the judge can promote a reviewer's supporting evidence. Candidate IDs
// are run-local and must never replace the supervisor's public fingerprint.
export function verifiedEvidence(decision, byId) {
  if (!decision.supporting_evidence) return decision.finding.evidence;
  const combined = new Set(decision.finding.evidence);
  for (const ref of decision.supporting_evidence) {
    const candidate = byId.get(ref.member);
    const proof = candidate?.evidence[ref.index];
    ensure(decision.members.includes(ref.member) && ref.index >= 0 && proof?.trim(),
      'Invalid supporting evidence reference.', invalid);
    combined.add(proof);
  }
  ensure(combined.size <= 20, 'Too many distinct evidence items.', invalid);
  return [...combined];
}

export function growthReport(verdict) {
  const report = {};
  if (verdict.coverage) report.coverage = verdict.coverage;
  if (verdict.positive_observations) {
    const seen = new Set();
    report.positive_observations = verdict.positive_observations.map(item => {
      checkAttribution(item);
      const location = relativeLocation(item.location);
      const { file, start_line: start, end_line: end } = location;
      ensure([file, item.category, item.title, item.observation].every(nonblank) &&
        Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start &&
        item.evidence.length && item.evidence.every(nonblank) && item.origin_evidence.every(nonblank),
        'Positive observation needs a concrete location and evidence.', invalid);
      const reference = file + ':' + start + '-' + end;
      const key = [reference, item.category.trim().toLowerCase(), item.observation.trim().toLowerCase()];
      const id = 'KXP-' + createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 20);
      ensure(!seen.has(id), 'Duplicate positive observation.', invalid);
      seen.add(id);
      // General observations cite the concrete source range. A policy version
      // or policy source cannot be inferred from the public rule identifier.
      return { ...item, location, id, source: 'agent_reported', reference, source_references: [reference],
        policy_id: null, policy_version: null, rule_id: null };
    });
  }
  return report;
}
