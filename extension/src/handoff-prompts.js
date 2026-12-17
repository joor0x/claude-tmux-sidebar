// The prompts Pair Mode sends, and parsing the marked block an agent answers with.

const { cfg } = require('./config');
const { agentSpec } = require('./agents');

function extractMarkedBlock(value, prefix, id) {
  const begin = `${prefix}_BEGIN:${id}`;
  const end = `${prefix}_END:${id}`;
  const start = String(value || '').lastIndexOf(begin);
  if (start < 0) return null;
  const contentStart = start + begin.length;
  const finish = String(value).indexOf(end, contentStart);
  if (finish < 0) return null;
  const content = String(value).slice(contentStart, finish).trim();
  return content || null;
}

// Where the source agent should put its authored block: through the
// .claude/agentmux file channel when enabled (no capture-window limits), with
// the pane-marker block as the universal fallback. Marker strings are always
// described indirectly so the echoed prompt can never satisfy the matcher.
function handoffReturnInstructions(id, kind = 'draft') {
  const fileName = `${kind}-${id}.md`;
  const lines = [];
  if (cfg().get('fileChannel') !== false) {
    lines.push(
      `Write the complete output to the workspace file .claude/agentmux/${fileName} (create the directories if needed).`,
      'The very last line of that file must be the end marker described below; do not add anything after it.',
      'If you cannot write files, instead print the output in your reply as one delimited block using both markers.'
    );
  } else {
    lines.push('Return only one delimited block.');
  }
  lines.push(
    'Build each marker by joining the prefix, a colon, and the transaction ID.',
    'Begin prefix: HANDOFF_BEGIN',
    'End prefix: HANDOFF_END',
    `Transaction ID: ${id}`
  );
  return lines;
}

function sourceHandoffPrompt(source, target, id, details = '', sourceLabel = '', targetLabel = '', notes = []) {
  const userDetails = String(details || '');
  const srcName = sourceLabel || agentSpec(source)?.label || source;
  const dstName = targetLabel || agentSpec(target)?.label || target;
  return [
    `Prepare a standalone handoff specifically from ${srcName} to ${dstName}.`,
    'Do not continue implementation and do not modify files other than the handoff file described below. Report only verified facts and label uncertainty.',
    `${dstName} must be able to continue without reading this chat or terminal history.`,
    ...notes,
    ...(userDetails.trim() ? [
      '',
      'The user supplied these additional details. Treat them as requirements/context and reflect every relevant point in the handoff:',
      '<USER_HANDOFF_DETAILS>',
      userDetails,
      '</USER_HANDOFF_DETAILS>',
    ] : []),
    '',
    'Include these concise sections:',
    '- Objective and acceptance criteria',
    '- Completed work',
    '- Files and symbols involved',
    '- Decisions and constraints',
    '- Verification already run',
    '- Open risks or questions',
    '- Recommended next action',
    '',
    ...handoffReturnInstructions(id, 'draft'),
  ].join('\n');
}

// Reverse leg after a review-mode handoff: the reviewer reports structured
// findings back to the original author under the same transaction machinery.
function findingsPrompt(source, target, id, details = '', sourceLabel = '', targetLabel = '') {
  const userDetails = String(details || '');
  const srcName = sourceLabel || agentSpec(source)?.label || source;
  const dstName = targetLabel || agentSpec(target)?.label || target;
  return [
    `Report your review findings from ${srcName} back to ${dstName}, who authored the work you just reviewed.`,
    'Do not start new implementation work. Report only findings you actually verified, with concrete evidence.',
    ...(userDetails.trim() ? [
      '',
      'The user supplied these additional details:',
      '<USER_HANDOFF_DETAILS>',
      userDetails,
      '</USER_HANDOFF_DETAILS>',
    ] : []),
    '',
    'Include these concise sections:',
    '- Verdict (one sentence)',
    '- Confirmed issues: file:line, severity, what breaks, suggested fix',
    '- Checked and found sound',
    '- Not verified / out of scope',
    '- Recommended next action for the author',
    '',
    ...handoffReturnInstructions(id, 'draft'),
  ].join('\n');
}

module.exports = { extractMarkedBlock, sourceHandoffPrompt, findingsPrompt };
