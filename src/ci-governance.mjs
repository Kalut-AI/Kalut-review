import { ensure } from './common.mjs';

const reasons = new Set(['missing', 'expired', 'scope_mismatch', 'stale', 'revoked']);

// Never accept receipt identifiers, paths, or unauthenticated claims from PR text.
// Only the trusted CI event and its pinned trees identify the change.
export async function checkHeadGuidance(mcp, projectID, head, paths) {
  ensure(Number.isSafeInteger(projectID) && projectID > 0 && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head),
    'A project and full commit ID are required for guidance verification.', 'context_unavailable');
  const check = await mcp.call('check_guidance_receipt', { head_sha:head, ...(paths ? {paths} : {}) });
  ensure(check?.head_sha === head && check.project_id === projectID &&
    ['advisory','automatic','required','enforced'].includes(check.mode) &&
    (check.verified === true ? check.reason === 'verified' : check.verified === false && reasons.has(check.reason)),
    'Invalid guidance response for the current project or commit.', 'context_unavailable');
  if (check.verified) {
    console.log('Kalut confirmed a guidance receipt for the reviewed commit.');
    return;
  }
  const message = 'Kalut guidance receipt: ' + check.reason +
    '. Use kalut start before editing and kalut handoff after committing.';
  ensure(check.mode !== 'enforced' && process.env.KALUT_REQUIRE_GUIDANCE !== 'true',
    message, 'context_unavailable');
  if (check.mode !== 'advisory') console.warn(message);
}
