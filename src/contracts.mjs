import { createHash } from 'node:crypto';
import { ensure, findingLevels, ReviewError, validate } from './common.mjs';
import { checkAttribution, checkVerdictFormat, growthFields, growthReport, relativeLocation, verifiedEvidence } from './growth.mjs';

const str = { type: 'string' };
const strings = { type: 'array', items: str };
const integer = { type: 'integer' };
const nullable = (type) => ({ type: [type, 'null'] });
const list = items => ({ type: 'array', items });
const object = properties => ({ type: 'object', properties, additionalProperties: false, required: Object.keys(properties) });
const finding = object({
  title: str, description: str, recommendation: str, evidence: strings,
  category: str, severity: { type: 'string', enum: findingLevels },
  confidence: { type: 'number' }, policy_id: nullable('integer'), rule_id: nullable('string'),
  location: object({ file: str, start_line: integer, end_line: integer }),
  identity: str,
});
export const candidatesSchema = object({ findings: list(finding) });
const responseId = { $ref: '#/$defs/responseId' };
function decisionSchema(properties) {
  return { ...object(properties), $defs: { responseId: str } };
}
export const groupsSchema = decisionSchema({ groups: list(object({ members: list(responseId), reason: str })) });
function verdictFor(findingSchema, report = {}) {
  const accepted = { members: list(responseId), finding: findingSchema };
  if (findingSchema.properties.root_cause) {
    accepted.supporting_evidence = list(object({ member: responseId, index: integer }));
  }
  return decisionSchema({
    accepted: list(object(accepted)),
    rejected: list(object({ members: list(responseId), reason: str })),
    ...report,
  });
}
export const verdictSchema = verdictFor(finding);
export const editSchema = decisionSchema({
  text: str, comments: list(object({ id: responseId, title: str, description: str, recommendation: str })),
});
function frozenRuleCatalog(policy) {
  // Kalut's headings are numbered by display order. Its generated rule IDs carry the actual policy ID.
  const guidance = policy.split('\nAdditional execution rules:')[0];
  if (!/^## Applicable policies\s*$/m.test(guidance)) return null;
  const rules = new Map();
  for (const match of guidance.matchAll(/^- \*\*(KALUT-([1-9]\d*)-[A-F0-9]{16})\*\*(?:\s|$)/gm)) {
    const policyId = Number(match[2]);
    if (Number.isSafeInteger(policyId)) rules.set(match[1], policyId);
  }
  return rules;
}
function citationSchema(ruleIds, findingSchema, report) {
  const properties = { ...findingSchema.properties };
  delete properties.policy_id;
  properties.rule_id = ruleIds.length <= 250
    ? { ...nullable('string'), enum: [...ruleIds, null] }
    : nullable('string');
  return verdictFor(object(properties), report);
}
async function completeDecisions(agent, role, stage, input, schema, requiredIds, readGroups, format) {
  const allowed = new Set(requiredIds);
  let request = { ...input, required_ids: requiredIds };
  // An enum guides constrained decoding. Larger reviews still use the same exact coverage check.
  const outputSchema = requiredIds.length > 0 && requiredIds.length <= 250
    ? { ...schema, $defs: { responseId: { type: 'string', enum: requiredIds } } }
    : schema;
  for (let attempt = 0; attempt < 2; attempt++) {
    let response;
    try {
      response = validate(schema, await agent(role, request, outputSchema), stage);
      format?.check(response);
    } catch (error) {
      // Share the candidate correction budget. Never echo a rejected answer,
      // a provider message or untrusted field contents into the next request.
      if (!format || attempt || !(error instanceof ReviewError) || error.reason !== 'output_validation_failed') throw error;
      console.warn('Kalut review: retrying policy judgment (invalid verdict format).');
      request = { ...request, correction: {
        instruction: 'Return the entire corrected verdict using the same evidence. Account for each required_ids entry exactly once. ' +
          'Check all required fields and types against the schema.' + format.guidance,
      } };
      continue;
    }
    const groups = readGroups(response);
    const seen = new Set();
    const repeated = new Set();
    let unknown = 0;
    for (const ids of groups) {
      for (const id of ids) {
        if (!allowed.has(id)) unknown++;
        else if (seen.has(id)) repeated.add(id);
        else seen.add(id);
      }
    }
    const missing = requiredIds.filter(id => !seen.has(id));
    const empty = groups.filter(ids => ids.length === 0).length;
    if (!missing.length && !repeated.size && !unknown && !empty) return response;

    const counts = `${missing.length} missing, ${repeated.size} repeated, ${unknown} unknown, ${empty} empty groups`;
    if (attempt === 1) {
      throw new ReviewError(`${stage} did not account for every candidate exactly once after correction (${counts}).`, 'output_validation_failed');
    }
    console.warn(`Kalut review: retrying ${stage} (${counts}).`);
    request = { ...request, correction: {
      instruction: 'Return the entire corrected answer. Use every required_ids entry exactly once. Omit empty groups. When required_ids is empty return empty decision lists.',
      missing_ids: missing,
      repeated_ids: [...repeated],
      unknown_id_count: unknown,
      empty_group_count: empty,
    } };
  }
}
// Empty groups and comments carry no judgment. Keep the judge's coverage
// and its omissions even when every candidate was rejected.
function cleanSummary(coverage) {
  const checked = coverage?.reviewed ?? [];
  const unchecked = coverage?.not_reviewed ?? [];
  const sentence = (prefix, area) => {
    const text = area.trim().replace(/\s+/gu, ' ');
    return prefix + text + (/[.!?]$/u.test(text) ? '' : '.');
  };
  const lines = ['No issues reported.'];
  if (checked.length) lines.push(sentence('Review covered ', checked[0].area));
  if (unchecked.length === 1) lines.push(sentence('Review excluded ', unchecked[0].area));
  if (unchecked.length > 1) lines.push(unchecked.length + ' areas were not reviewed.');
  return lines.join(' ');
}

// Resolve labels only after the judge has verified citations. Candidate labels
// are provisional. A job never changes the saved project setting.
function applyPolicyLevels(findings, levels, decisions) {
  if (!levels) return;
  const chosen = new Map();
  for (const { policy_id, severity } of decisions ?? []) {
    ensure(levels[policy_id] === 'ai_decision' && !chosen.has(policy_id),
      'Unexpected or duplicate AI policy decision.', 'output_validation_failed');
    chosen.set(policy_id, severity);
  }
  const used = new Set();
  for (const finding of findings) {
    if (finding.policy_id == null) continue;
    const level = levels[finding.policy_id];
    if (level === 'ai_decision') used.add(finding.policy_id);
    const severity = level === 'ai_decision' ? chosen.get(finding.policy_id) : level;
    ensure(findingLevels.includes(severity), 'Missing frozen or AI policy severity.', 'output_validation_failed');
    finding.severity = severity;
  }
  ensure(used.size === chosen.size, 'AI decision has no accepted finding.', 'output_validation_failed');
}

export async function orchestrate({ agent, policy, policySeverities, diff, locations, reference, job, schema, progress }) {
  const guidance = { policy, ...(policySeverities ? { policy_severities: policySeverities } : {}) };
  const context = { ...guidance, diff,
    location_guidance: 'Use repository-relative paths and head lines after a rename. For deleted files use original paths and base lines. Identify the change that caused each defect. Keep unrelated existing issues out of the review.' };
  const growth = growthFields(schema);
  const descriptors = Object.keys(growth.limits)
    .map(key => ' ' + key + ' must be nonblank. ' + growth.finding[key].description).join('');
  if (descriptors) context.finding_guidance = descriptors.trim();
  // Older frozen output schemas may predate suggestion support.
  const legacy = !policySeverities && !schema.$defs?.FindingEvidenceSeverity?.enum?.includes('suggestion');
  const severity = legacy ? { type:'string', enum:findingLevels.slice(1) } : finding.properties.severity;
  const findingSchema = object({ ...finding.properties, severity, ...growth.finding });
  const reviewerSchema = object({ findings: list(findingSchema), ...growth.report });
  const attempts = await Promise.allSettled([1,2,3].map(async number => {
    const res = await agent('reviewer' + number, context, reviewerSchema);
    const { findings, ...report } = validate(reviewerSchema, res, 'Reviewer');
    return { report, candidates: findings.map((item, i) =>
      ({ id: number + '-' + (i + 1), finding: item })) };
  }));
  const failed = attempts.find(attempt => attempt.status === 'rejected');
  if (failed) throw failed.reason;
  await progress?.('validating');
  const candidates = attempts.flatMap(attempt => attempt.value.candidates);
  const byId = new Map(candidates.map(c => [c.id, c.finding]));
  const ids = candidates.map(x => x.id);
  const grouped = !ids.length ? { groups: [] } : await completeDecisions(agent, 'orchestrator', 'candidate grouping', {
    ...guidance, candidates,
    task: 'Group all candidates by shared defect. Copy each candidate.id exactly once into a members list. Keep singletons.',
  }, groupsSchema, ids, output => output.groups.map(group => group.members));
  const rules = frozenRuleCatalog(policy);
  const ruleIds = rules ? [...rules.keys()] : undefined;
  const aiPolicies = Object.entries(policySeverities ?? {})
    .filter(([, level]) => level === 'ai_decision').map(([id]) => Number(id));
  const judgeReport = { ...growth.report };
  // Older frozen schemas may accept area-only coverage. Negotiate references
  // only when both arrays support them and the policy actually supplied IDs.
  const hasRules = !!(ruleIds?.length && judgeReport.coverage &&
    ['ReviewCoverageEntry','ReviewUnreviewedEntry'].every(key => schema.$defs?.[key]?.properties?.rule_id));
  if (hasRules) {
    const rule_id = ruleIds.length <= 250 ? { ...nullable('string'), enum:[...ruleIds,null] } : nullable('string');
    judgeReport.coverage = object({ reviewed:list(object({area:str,rule_id})),
      not_reviewed:list(object({area:str,rule_id,reason:str})) });
  }
  if (aiPolicies.length) {
    judgeReport.policy_decisions = list(object({
      policy_id: aiPolicies.length <= 250 ? { ...integer, enum: aiPolicies } : integer, severity,
    }));
  }
  const judgeSchema = rules ? citationSchema(ruleIds, findingSchema, judgeReport)
    : verdictFor(findingSchema, judgeReport);
  const coverage = hasRules
    ? ' Use each allowed rule_id exactly once across coverage.reviewed and coverage.not_reviewed combined. ' +
      'Assess the supplied rule text. If it cannot be checked, list it only in not_reviewed with a reason. ' +
      'Use rule_id null for general areas and limitations such as unavailable original policy documents. ' +
      'Give each area a distinct name. Never infer coverage from absence of findings.'
    : '';
  const verdict = await completeDecisions(agent, 'judge', 'policy judgment', {
    ...context, candidates, groups: grouped.groups,
    ...(Object.keys(growth.report).length ? { reviewer_reports: attempts.map(a => a.value.report) } : {}),
    allowed_rule_ids: ruleIds,
    task: 'Verify every candidate. Demonstrate a reachable trigger and check the proposed fix against requirements and exceptions. Reject unsupported claims, unrelated old issues and fixes that contradict policy. Include one decisive proof and reference only distinct supporting facts. Across accepted and rejected, copy every candidate.id exactly once into members. A merged finding includes all supporting IDs. An empty input needs two empty lists. When allowed_rule_ids is provided, cite an exact listed ID for a policy violation. Use null only for an independently evidenced general code issue.' +
      coverage +
      (aiPolicies.length ? ' In policy_decisions, return exactly one entry for each ai_decision policy cited by accepted findings. Choose one shared severity based on all its verified impact in this review. Omit fixed policies and policies with no accepted findings. The policy ID is the number in KALUT-<policy_id>-<digest>.' : ''),
  }, judgeSchema, ids, output => [...output.accepted, ...output.rejected].map(group => group.members), {
    check: output => checkVerdictFormat(output, growth.limits, rules),
    guidance: coverage + descriptors,
  });
  const findings = verdict.accepted.map(decision => {
    const { identity, ...result } = decision.finding;
    checkAttribution(result);
    result.location = relativeLocation(result.location);
    result.evidence = verifiedEvidence(decision, byId);
    ensure(identity.trim() && result.location.start_line > 0 && result.location.end_line >= result.location.start_line &&
      result.evidence.some(value => value.trim()), 'Judge supplied an unsupported finding.', 'output_validation_failed');
    if (rules && result.rule_id != null) {
      ensure(rules.has(result.rule_id), 'Policy judgment cited a rule outside the frozen review context.', 'output_validation_failed');
      result.policy_id = rules.get(result.rule_id);
    }
    if (result.policy_id == null) delete result.policy_id;
    if (result.rule_id == null) delete result.rule_id;
    const key = [result.location.file, result.rule_id || '', identity.trim().toLowerCase()];
    result.fingerprint = createHash('sha256').update(JSON.stringify(key)).digest('hex');
    result.id = 'KX-' + result.fingerprint.slice(0, 20);
    return result;
  });
  applyPolicyLevels(findings, policySeverities, verdict.policy_decisions);
  ensure(new Set(findings.map(x => x.id)).size === findings.length, 'Duplicate accepted finding identity.');
  // Keep public finding IDs and fingerprints under supervisor control. The editor only needs short references.
  const drafts = findings.map(({ fingerprint, ...finding }, index) => ({ ...finding, id: 'F' + (index + 1) }));
  let limitation;
  if (hasRules) {
    const checked = new Set();
    for (const [kind, entries] of Object.entries(verdict.coverage)) {
      for (const entry of entries) {
        const id = entry.rule_id;
        if (id == null) { delete entry.rule_id; continue; }
        entry.policy_id = rules.get(id);
        if (kind === 'reviewed') checked.add(id);
      }
    }
    if (checked.size !== rules.size) limitation = 'Explicit rule coverage is incomplete (' + checked.size + ' of ' + rules.size + ' checked).';
  }
  const report = growthReport(verdict);
  const edits = !drafts.length ? { comments: [], text: cleanSummary(report.coverage) } :
    await completeDecisions(agent, 'orchestrator', 'comment editing', {
      task: 'Edit one comment per accepted finding. Copy its short id exactly into comments[].id. In text, name the most important impact and fix in one sentence. Omit internal IDs, candidate counts and grouping decisions.',
      findings: drafts, ...guidance,
    }, editSchema, drafts.map(draft => draft.id), output => output.comments.map(comment => [comment.id]));
  const comments = new Map(edits.comments.map(({ id, ...text }) => [id, text]));
  const severities = ['critical', 'high', 'medium', 'low'];
  const risk = severities.find(level => findings.some(f => f.severity === level)) || 'low';
  const status = ['critical','high'].includes(risk) ? 'changes_requested' : findings.length || limitation ? 'commented' : 'approved';
  return validate(schema, {
    schema_version: job.output_schema_version, review_run_id: job.review_job_id, merge_request: reference,
    summary: { status, risk_level: risk, text: limitation ? edits.text + ' ' + limitation : edits.text },
    ...report,
    findings: findings.map((finding, index) => ({
      ...finding, ...comments.get(drafts[index].id),
      location: { ...finding.location, ...locations?.get(finding.location.file) },
    })),
  }, 'Kalut result');
}
