// "This computer" next to a computer's name. The name itself never carries it (computer names are 1 to 80 letters,
// numbers, . _ @ -, contracts section 31). Teknik Core says which computer runs next to it (local: true); that is
// this computer only when this page talks to a Core on the same machine (127.0.0.1 or localhost), as in the
// desktop app. From a phone or another computer it is just that computer's name.
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export function coreIsHere(loc = (typeof location !== 'undefined' ? location : null)) { return !!(loc && LOOPBACK.has(loc.hostname)); }
/** True for the computer this page runs on. */
export function isThisComputer(c, loc) {
  if (!c) return false;
  const local = c.local === true || !!(c.capabilities && c.capabilities.local === true);
  return local && coreIsHere(loc);
}
/** "Mac-mini.local (this computer)" for labels; the name alone for everything sent to Teknik Core. */
export function computerLabel(c, loc) { return c ? (isThisComputer(c, loc) ? `${c.name} (this computer)` : c.name) : ''; }
