import test from 'node:test';
import { relativeLocation } from '../src/growth.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { failure, RoleFailure, runRole } from '../src/role-result.mjs';
import { orchestrate } from '../src/contracts.mjs';

const reference = { provider: 'gitlab', external_id: '42', commit_sha: 'a'.repeat(40) };
const job = { review_job_id: 1, output_schema_version: '1.0' };
const fields = { change_origin: {}, origin_evidence: {}, issue_type: {}, root_cause: {}, practice: {} };
const contract = process.env.KALUT_TEST_REVIEW_SCHEMA
  ? JSON.parse(readFileSync(process.env.KALUT_TEST_REVIEW_SCHEMA, 'utf8'))
  : {
    type: 'object', properties: {
      findings: { type: 'array', items: { $ref: '#/$defs/StructuredFinding' } },
      coverage: {}, positive_observations: {},
    },
    $defs: { StructuredFinding: { type: 'object', properties: fields } },
  };
const coverage = {
  reviewed: [{ area: 'Failure-path testing' }],
  not_reviewed: [{ area: 'Resource cleanup', reason: 'No resource lifecycle changes.' }],
};
const positive = {
  category: 'testing', title: 'Failed save is tested', observation: 'A new test asserts the failure status.',
  location: { file: 'save.test.js', start_line: 10, end_line: 13 },
  evidence: ['The test checks the failed write response.'], confidence: 0.9,
  change_origin: 'introduced', origin_evidence: ['The patch adds the assertion.'],
};
const issue = {
  title: 'Pending count includes completed tasks', description: 'Finished items inflate the pending count.',
  identity: 'summary counts all tasks', severity: 'high', confidence: 0.95, category: 'correctness',
  recommendation: 'Filter out completed items.', evidence: ['The count uses every record.'],
  policy_id: null, rule_id: null, location: { file: 'summary.js', start_line: 3, end_line: 4 },
  change_origin: 'introduced', origin_evidence: ['The new summary adds the unfiltered count.'],
  issue_type: 'incorrect_aggregation', root_cause: 'The count includes records in a terminal state.',
  practice: 'Filter records by state before counting.',
};

function review({ clean = false, mutate = () => {}, schema = contract, policy = 'Review behavior.', locations, calls = [], wrap = false } = {}) {
  const worker = async (name, input, output) => {
    calls.push(name === 'orchestrator' ? (output.properties.groups ? 'grouping' : 'editing') : name);
    if (name.startsWith('reviewer')) {
      assert.ok(output.properties.findings.items.properties.root_cause);
      assert.deepEqual(Object.keys(output.properties.findings.items.properties.location.properties),
        ['file','start_line','end_line']);
      const finding = structuredClone(issue);
      if (name === 'reviewer2') finding.evidence = ['A mixed list yields two pending items instead of one.'];
      return { findings: clean ? [] : [finding], coverage, positive_observations: clean ? [] : [positive] };
    }
    if (output.properties.groups) {
      return { groups: clean ? [] : [{ members: input.required_ids, reason: 'Same cause and fix.' }] };
    }
    if (name === 'judge') {
      assert.equal(input.reviewer_reports.length, 3);
      const verdict = structuredClone({
        accepted: clean ? [] : [{
          members: input.required_ids, finding: issue,
          supporting_evidence: input.required_ids.map(member => ({ member, index: 0 })),
        }], rejected: [], coverage, positive_observations: clean ? [] : [positive],
      });
      mutate(verdict, input, output);
      return verdict;
    }
    return { text: clean ? 'No findings.' : 'One finding.',
      comments: input.findings.map(({ id, description, recommendation }) =>
        ({ id, title: 'Check pending count', description, recommendation })) };
  };
  const signal = new AbortController().signal;
  const agent = wrap ? (...args) => runRole(worker, signal, args, async () => {}, () => {}) : worker;
  return orchestrate({ agent, policy, diff: 'synthetic', reference, job, schema, locations });
}

test('worker paths are portable for both findings and positive observations', async () => {
  const result = await review({ mutate(verdict) {
    verdict.accepted[0].finding.location.file = '/snapshot/summary.js';
    verdict.positive_observations[0].location.file = '/snapshot/test.js';
  } });
  assert.equal(result.findings[0].location.file, 'summary.js');
  assert.equal(result.positive_observations[0].location.file, 'test.js');
  assert.match(result.positive_observations[0].reference, /^test\.js:/);
  for (const file of ['../host', '/snapshot/../host', '/tmp/hidden', 'C:/temp', 'file\nline']) {
    assert.throws(() => relativeLocation({file}), /repository-relative/);
  }
});

test('only the supervisor annotates exact Git locations, preserving stable IDs and original evidence', async () => {
  const original = await review();
  for (const metadata of [{side:'head',old_file:null},{side:'base'},{side:'head',old_file:'previous.js'}]) {
    const result = await review({locations:new Map([['summary.js',metadata]])});
    const expected = structuredClone(original);
    Object.assign(expected.findings[0].location,metadata);
    assert.deepEqual(result,expected);
  }
  assert.deepEqual(await review({locations:new Map([['other/summary.js',{side:'base'}]])}),original);
});

test('frozen rule binding preserves evidence and growth metadata', async () => {
  const rule = 'KALUT-42-0123456789ABCDEF';
  const result = await review({
    policy: '## Applicable policies\n- **' + rule + '** Count only pending items.',
    mutate: (v, input, output) => {
      if (output.properties.coverage.properties.reviewed.items.properties.rule_id) {
        v.coverage.reviewed[0].rule_id = rule;
        v.coverage.not_reviewed[0].rule_id = null;
      }
      delete v.accepted[0].finding.policy_id;
      v.accepted[0].finding.rule_id = rule;
    },
  });
  assert.equal(result.findings[0].policy_id, 42);
  assert.equal(result.findings[0].root_cause, issue.root_cause);
  assert.equal(result.findings[0].evidence.length, 2);
  const expected = structuredClone(coverage);
  if (contract.$defs?.ReviewCoverageEntry?.properties?.rule_id &&
      contract.$defs?.ReviewUnreviewedEntry?.properties?.rule_id) {
    Object.assign(expected.reviewed[0], { rule_id: rule, policy_id: 42 });
  }
  assert.deepEqual(result.coverage, expected);
});

test('three reviewer observations become one attributed finding with verified evidence', async () => {
  const result = await review();
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.title, 'Check pending count');
  for (const key of Object.keys(fields)) assert.deepEqual(finding[key], issue[key]);
  assert.equal(finding.evidence.length, 2);
  assert.equal(finding.evidence[1], 'A mixed list yields two pending items instead of one.');
  assert.ok(!('supporting_evidence' in finding));
  assert.match(finding.id, /^KX-[a-f0-9]{20}$/);
  assert.deepEqual(result.coverage, coverage);
  assert.equal(result.positive_observations.length, 1);
  const [p] = result.positive_observations;
  assert.equal(p.reference, 'save.test.js:10-13');
  assert.deepEqual(p.source_references, [p.reference]);
  assert.equal(p.policy_id, null);
  assert.equal(p.source, 'agent_reported');
  assert.deepEqual(await review(), result);
  if (process.env.KALUT_TEST_REVIEW_OUTPUT) {
    writeFileSync(process.env.KALUT_TEST_REVIEW_OUTPUT, JSON.stringify(result, null, 2) + '\n');
  }
});

test('zero findings do not imply strengths and a positive leaves the risk unchanged', async () => {
  const clean = await review({ clean: true });
  assert.equal(clean.summary.text, 'No issues reported. Review covered Failure-path testing. Review excluded Resource cleanup.');
  assert.deepEqual(clean.positive_observations, []);
  const observed = await review({ clean: true, mutate: v => v.positive_observations.push(positive) });
  assert.deepEqual(observed.summary, clean.summary);
  assert.equal(observed.summary.status, 'approved');
  assert.deepEqual(observed.findings, []);
  assert.equal(observed.positive_observations.length, 1);
});

test('uncertain and pre-existing behavior may omit attribution proof', async () => {
  for (const origin of ['uncertain', 'pre_existing']) {
    const result = await review({ mutate: v => Object.assign(v.accepted[0].finding,
      { change_origin: origin, origin_evidence: [] }) });
    assert.equal(result.findings[0].change_origin, origin);
  }
});

for (const [name, mutate, expected] of [
  ['blank origin', v => v.accepted[0].finding.origin_evidence = [' '], /origin evidence/],
  ['blank cause', v => v.accepted[0].finding.root_cause = ' ', /descriptor/],
  ['unrelated evidence', v => v.accepted[0].supporting_evidence[0].member = '4-1', /supporting evidence/],
  ['missing evidence index', v => v.accepted[0].supporting_evidence[0].index = 9, /supporting evidence/],
  ['positive without origin', v => v.positive_observations[0].origin_evidence = [], /origin evidence/],
  ['positive without proof', v => v.positive_observations[0].evidence = [], /concrete location/],
  ['invalid location', v => v.positive_observations[0].location.end_line = 1, /concrete location/],
  ['duplicate positive', v => v.positive_observations.push(positive), /Duplicate positive/],
  ['coverage conflict', v => v.coverage.not_reviewed[0].area = ' failure-path  testing ', /Coverage/],
  ['missing reason', v => v.coverage.not_reviewed[0].reason = ' ', /Coverage/],
]) {
  test('rejects ' + name, async () => assert.rejects(review({ mutate }), expected));
}

test('a previously prepared schema can request attribution alone', async () => {
  const schema = { type: 'object', properties: { findings: { type: 'array', items: {
    type: 'object', properties: { change_origin: {}, origin_evidence: {} },
  } } } };
  const { practice, root_cause, issue_type, ...legacy } = issue;
  const agent = async (role, input, output) => {
    if (role.startsWith('reviewer')) return { findings: [legacy] };
    if (output.properties.groups) return { groups: [{ members: input.required_ids, reason: 'Same issue' }] };
    if (role === 'judge') return { accepted: [{ members: input.required_ids, finding: legacy }], rejected: [] };
    const { id, title, description, recommendation } = input.findings[0];
    return { text: 'One issue', comments: [{ id, title, description, recommendation }] };
  };
  const result = await orchestrate({ agent, policy: '', diff: '', job, reference, schema });
  assert.ok(!('positive_observations' in result) && !('coverage' in result));
  assert.equal(result.findings[0].change_origin, 'introduced');
  assert.ok(!('root_cause' in result.findings[0]));
});

test('only explicit checked rule coverage supports a clean approval with a negotiated contract', async () => {
  const rule_id = 'KALUT-42-0123456789ABCDEF';
  const entry = { properties:{rule_id:{type:'string'}} };
  const schema = { ...contract,$defs:{...contract.$defs,ReviewCoverageEntry:entry,ReviewUnreviewedEntry:entry} };
  const policy = '## Applicable policies\n- **' + rule_id + '** Count only pending items.';
  const covered = {area:'Pending count',rule_id};
  for (const [reviewed,not_reviewed,status] of [
    [[covered],[],'approved'], [[{area:'Other',rule_id:null}],[],'commented'],
    [[],[{...covered,reason:'Source missing'}],'commented'], [[],[],'commented'],
  ]) {
    const result = await review({clean:true,policy,schema,mutate:v=>{ v.coverage={reviewed,not_reviewed}; }});
    assert.equal(result.summary.status,status);
    if (status === 'commented') assert.match(result.summary.text,/coverage is incomplete/);
    else assert.equal(result.coverage.reviewed[0].policy_id,42);
  }
});

const rule = 'KALUT-42-0123456789ABCDEF';
const negotiatedSchema = {
  ...contract, $defs: {
    ...contract.$defs,
    StructuredFinding: {
      ...contract.$defs.StructuredFinding,
      properties: {
        ...contract.$defs.StructuredFinding.properties,
        issue_type: { type: 'string', pattern: '^[a-z][a-z0-9_]*$', minLength: 1, maxLength: 100 },
        root_cause: { type: 'string', minLength: 1, maxLength: 1000 },
        practice: { type: 'string', minLength: 1, maxLength: 300 },
      },
    },
    ReviewCoverageEntry: { properties: { rule_id: { type: 'string' } } },
    ReviewUnreviewedEntry: { properties: { rule_id: { type: 'string' } } },
  },
};
const policyWithRule = '## Applicable policies\n- **' + rule + '** Count only pending items.';

function checkedVerdict(v) {
  v.coverage = {
    reviewed: [{ area: 'Counting pending items', rule_id: rule }],
    not_reviewed: [{ area: 'Full policy source', rule_id: null, reason: 'Only the rule excerpt was supplied.' }],
  };
  if (v.accepted.length) {
    const { finding } = v.accepted[0];
    delete finding.policy_id;
    finding.rule_id = rule;
  }
}

for (const clean of [true, false]) {
  test('correct contradictory rule coverage once with ' + (clean ? 'no findings' : 'an accepted finding'), async () => {
    const calls = [];
    const result = await review({
      clean, policy: policyWithRule, schema: negotiatedSchema, calls,
      mutate(v, input) {
        checkedVerdict(v);
        if (!input.correction) {
          v.coverage.not_reviewed[0].rule_id = rule;
          if (!clean) v.accepted[0].finding.issue_type = 'Duplicate payment';
        } else {
          assert.match(input.correction.instruction, /rule_id/);
          assert.match(input.correction.instruction, /null/);
          assert.deepEqual(input.allowed_rule_ids, [rule]);
          assert.equal(input.candidates.length, clean ? 0 : 3);
        }
      },
    });
    assert.deepEqual(calls, ['reviewer1', 'reviewer2', 'reviewer3',
      ...(clean ? [] : ['grouping']), 'judge', 'judge', ...(clean ? [] : ['editing'])]);
    assert.deepEqual(result.coverage.reviewed, [{ area: 'Counting pending items', rule_id: rule, policy_id: 42 }]);
    assert.equal(result.coverage.not_reviewed[0].rule_id, undefined);
    assert.equal(result.summary.status, clean ? 'approved' : 'changes_requested');
    if (!clean) {
      assert.equal(result.findings[0].rule_id, rule);
      assert.equal(result.findings[0].issue_type, issue.issue_type);
      assert.equal(result.findings[0].evidence.length, 2);
    }
  });
}

for (const [field, value] of [
  ['issue_type', 'duplicate charge'], ['issue_type', 'a'.repeat(101)],
  ['root_cause', 'b'.repeat(1001)], ['practice', 'c'.repeat(301)],
]) {
  test('correct invalid ' + field + ' of length ' + value.length + ' before editing', async () => {
    const calls = [];
    const result = await review({
      schema: negotiatedSchema, calls,
      mutate(v, input) {
        if (!input.correction) v.accepted[0].finding[field] = value;
      },
    });
    assert.equal(result.findings[0][field], issue[field]);
    assert.deepEqual(calls.slice(3), ['grouping', 'judge', 'judge', 'editing']);
  });
}

test('repeated or inconsistent corrections cannot bypass validation or start another retry', async () => {
  for (const second of ['overlap', 'bad type', 'missing candidate']) {
    const calls = [];
    await assert.rejects(review({
      policy: policyWithRule, schema: negotiatedSchema, calls,
      mutate(v, input) {
        checkedVerdict(v);
        if (!input.correction || second === 'overlap') v.coverage.not_reviewed[0].rule_id = rule;
        else if (second === 'bad type') v.accepted[0].finding.issue_type = 'Duplicate payment';
        else v.accepted[0].members.pop();
      },
    }), { reason: 'output_validation_failed' });
    assert.deepEqual(calls.slice(3), ['grouping', 'judge', 'judge']);
  }
});

test('native judge validation shares a single correction budget and provider denial stops immediately', async () => {
  for (const [code, attempts] of [[failure.schema, 2], [failure.access, 1]]) {
    const calls = [];
    await assert.rejects(review({
      calls, wrap: true, clean: true, schema: negotiatedSchema, policy: policyWithRule,
      mutate() { throw new RoleFailure('judge', code); },
    }));
    assert.equal(calls.filter(role => role === 'judge').length, attempts);
    assert.ok(!calls.includes('editing'));
  }
});
