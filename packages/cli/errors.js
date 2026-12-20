'use strict';
// Errors and exit codes for the `teknik` command (docs/contracts.md section 30).
//   0 ok, 1 failed, 2 bad usage, 3 not set up or signed in, 4 needs a Teknik Core, 5 the Core refused (401/403),
//   130 interrupted.

const EXIT = { ok: 0, failed: 1, usage: 2, setup: 3, needsCore: 4, refused: 5, interrupted: 130 };

class CliError extends Error {
  // type: a short machine name (usage_error, not_set_up, needs_core, ...). exit: one of EXIT.
  constructor(message, { type = 'failed', exit = EXIT.failed, status } = {}) {
    super(message);
    this.type = type;
    this.exit = exit;
    if (status !== undefined) this.status = status;
  }
}

const usage = (message) => new CliError(message, { type: 'usage_error', exit: EXIT.usage });
const notSetUp = (message = 'Teknik is not set up here yet. Run `teknik setup` (or `teknik login --core <address>`).') =>
  new CliError(message, { type: 'not_set_up', exit: EXIT.setup });
const needsCore = (feature) => new CliError(`${feature} needs a Teknik Core. This profile uses your own AI. Run \`teknik login --core <address>\` to add a Core.`,
  { type: 'needs_core', exit: EXIT.needsCore });

module.exports = { EXIT, CliError, usage, notSetUp, needsCore };
