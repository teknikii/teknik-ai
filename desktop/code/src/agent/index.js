// Which AI panel the Code view shows. The coding agent (OpenCode, panel.js) for folders on this computer in the
// desktop app; the simple assistant (ai.js) for remote folders and where there is no agent (the browser demo). The
// agent panel can still switch to the simple assistant ("Use the simple assistant").
import { AiPanel } from '../ai.js';
import { AgentPanel } from './panel.js';

export function createAiPanel(opts) {
  const { adapter } = opts;
  if (!adapter.agent || adapter.kind === 'remote') return new AiPanel(opts);
  return new AgentPanel({ ...opts, makeSimple: () => new AiPanel(opts) });
}
