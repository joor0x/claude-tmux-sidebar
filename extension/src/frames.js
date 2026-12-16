// Capture frames: the fused frame+meta format and per-line deltas.

// The live tick fuses `capture-pane` and the cursor/size `display-message` into
// ONE tmux invocation (';'-separated commands run in a single process). The
// meta line is prefixed with \x1f so it can be split from arbitrary pane text,
// and it is always exactly as fresh as the frame it describes.
const META_SENTINEL = '\x1f';
// Some tmux versions (e.g. 3.4 on Ubuntu 24.04) sanitize control characters in
// display-message output, so the sentinel arrives as the literal text "\037"
// instead of the raw byte. Both forms must parse, or the cursor/size meta is
// never seen and the meta line leaks into the rendered frame as pane text.
const META_SENTINEL_ESCAPED = '\\037';
const META_FORMAT = '#{cursor_x},#{cursor_y},#{pane_width},#{pane_height},#{session_created},#{history_size},#{session_attached},#{alternate_on},#{mouse_any_flag},#{mouse_sgr_flag}';

// A leaked meta line is the sentinel followed by the numeric CSV (7 legacy
// fields or 10 with alternate/mouse flags) at end of line; arbitrary pane
// bytes that merely contain \x1f must survive.
const META_LEAK_RE = /^.*(?:\x1f|\\037)\d+(?:,\d+){6,9}\s*$/;

function splitFusedCapture(out) {
  const text = String(out || '');
  for (const sentinel of [META_SENTINEL, META_SENTINEL_ESCAPED]) {
    const idx = text.lastIndexOf(sentinel);
    if (idx < 0) continue;
    const metaText = text.slice(idx + sentinel.length).trim();
    if (/^\d+(?:,\d+){6,9}$/.test(metaText)) {
      // Defense in depth: if reply framing ever drifts again, never let a
      // sentinel/meta line reach the renderer as pane text.
      return { frame: stripMetaLines(text.slice(0, idx)), meta: metaText };
    }
  }
  return { frame: stripMetaLines(text), meta: null };
}

function stripMetaLines(frame) {
  if (!frame.includes(META_SENTINEL) && !frame.includes(META_SENTINEL_ESCAPED)) return frame;
  return frame
    .split('\n')
    .filter((line) => !META_LEAK_RE.test(line))
    .join('\n');
}

// Index-wise line diff for the frame transport. Returns null when a full frame
// is cheaper or safer (row count changed, or the delta isn't small enough).
function diffFrameLines(oldLines, newLines, fullLength) {
  if (!oldLines || oldLines.length !== newLines.length) return null;
  const changes = [];
  let changedBytes = 0;
  for (let i = 0; i < newLines.length; i++) {
    if (newLines[i] !== oldLines[i]) {
      changes.push([i, newLines[i]]);
      changedBytes += newLines[i].length + 8;
      if (changedBytes >= fullLength * 0.4) return null;
    }
  }
  return changes;
}

module.exports = { META_SENTINEL, META_FORMAT, splitFusedCapture, diffFrameLines };
