'use strict';
// Plain words for a model server that failed (llama-swap in front of llama-server, on a linked computer or next to
// Core). The raw text ("model backend error: unspecific error: upstream command exited prematurely") means little to
// the owner, so the chat says what happened, on which computer, and what to try, and keeps the raw text as a detail.
//
// explain(raw, {computer, local}) -> null when the text is not one we know, else
//   {kind, message, hint, detail, computer, local}
//   kind: stopped | timeout | refused | memory | missing
//   message: "The model on <computer> stopped while loading."   hint: the likely next step
//   local: true when that computer is the one Teknik Core runs on (the desktop app's own models): the app offers
//   This computer > Logs there; for other computers it says where to look.

// Checked in this order: memory first, since a crash for lack of memory also says "exited prematurely" in some builds.
const RULES = [
  { kind: 'memory', re: /out of memory|failed to allocate|unable to allocate|cannot allocate|alloc(ate)? .*failed|cudaMalloc failed|ggml_backend_\w*alloc\w* failed|ErrorOutOfDeviceMemory|insufficient memory|not enough memory|\bOOM\b/i },
  { kind: 'missing', re: /model not found|could not find (the )?model|unknown model|no such model|model .{1,120} (is )?not found|not found in (the )?config|could not find .{1,80}\.gguf|failed to load model|no such file or directory/i },
  { kind: 'stopped', re: /exited prematurely|upstream command exited|process exited|exited unexpectedly|exit status \d+|signal: (killed|aborted|segmentation)|terminated unexpectedly/i },
  { kind: 'timeout', re: /timed? ?out|timeout|deadline exceeded|health ?check (failed|timed)/i },
  { kind: 'refused', re: /connection refused|ECONNREFUSED|connect: connection|dial tcp|no route to host|connection reset|ECONNRESET|EOF$/i },
];

function words(kind, where, local) {
  const there = local ? 'this computer' : where;
  switch (kind) {
    case 'memory': return { message: `The model on ${where} ran out of memory while loading.`, hint: 'Pick a smaller model, or a shorter context, and try again.' };
    case 'missing': return { message: `The model on ${where} could not be found.`, hint: `Download it again in Models on ${there}, or pick another model.` };
    case 'stopped': return { message: `The model on ${where} stopped while loading.`, hint: `It may be too big for ${there}, or its file may be damaged. Try again, pick a smaller model, or look at the logs.` };
    case 'timeout': return { message: `The model on ${where} took too long to load.`, hint: 'A big model can take a few minutes the first time. Try again; if it keeps happening, look at the logs.' };
    case 'refused': return { message: `The model server on ${where} is not answering.`, hint: `Check that Teknik is running on ${there}, then try again.` };
    default: return null;
  }
}

function explain(raw, { computer, local } = {}) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;
  const rule = RULES.find((r) => r.re.test(text));
  if (!rule) return null;
  const where = computer ? String(computer).slice(0, 80) : (local ? 'this computer' : 'your computer');
  const w = words(rule.kind, where, !!local);
  return { kind: rule.kind, ...w, detail: text.slice(0, 1000), computer: computer || null, local: !!local };
}

// The one line the chat shows, and the fields the error event and the HTTP error carry.
function toError(ex) {
  return { message: `${ex.message} ${ex.hint}`, detail: ex.detail, computer: ex.computer, local: ex.local, reason: ex.kind };
}

module.exports = { explain, toError, RULES };
