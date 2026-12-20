'use strict';
// One list of what Teknik Core can do, shared by every front end (MIT, no dependencies):
//  - SETUP_STEPS: the first-run choices, in order. The installer picker (`teknik-core models setup`, full
//    screen) and the desktop app's wizard both declare which steps they show from this list.
//  - ROLE_SOURCES: where a role's model can come from, shown in that order in both.
//  - ACTIONS: every dashboard action: {id, title, section, remote, local}. `remote` is the engine admin op
//    (`teknik-core` CLI, the TUI dashboard, and Teknik Core over the node link); `local` is the desktop app's
//    control route. The TUI and the desktop dashboard both declare the action ids they offer; the parity test
//    fails when one has an action the other lacks.
const SECTIONS = ['Home', 'Models', 'Memory', 'Context', 'Connections', 'Logs', 'Health', 'Settings'];

const SETUP_STEPS = [
  { id: 'roles', title: 'Models', detail: 'One model per role (Main, Coder, Quick), each with size and fit for this computer' },
  { id: 'extras', title: 'Extras', detail: 'Voice (Whisper + Kokoro) and Images, with the image model: Z-Image Turbo or Chroma1-HD' },
  { id: 'folder', title: 'Models folder', detail: 'Where new downloads go; models already in a known folder are reused' },
  { id: 'name', title: 'Name', detail: 'Name for this computer in Teknik' },
  { id: 'review', title: 'Review', detail: 'Download total, free disk, then Install or Back. Nothing downloads before this.' },
];
const ROLE_SOURCES = [
  { id: 'found', title: 'Found on this computer' },
  { id: 'recommended', title: 'Recommended for you' },
  { id: 'search', title: 'Search Hugging Face' },
  { id: 'uncensored', title: 'Uncensored models' },
  { id: 'none', title: 'None for this role' },
];

const A = (id, title, section, remote, local) => ({ id, title, section, remote, local });
const ACTIONS = [
  A('status', 'Status: model server, GPU, memory', 'Home', 'engine.status', 'GET /state'),
  A('server.start', 'Start the model server', 'Home', 'swap.start', 'POST /engine/start'),
  A('server.stop', 'Stop the model server', 'Home', 'swap.stop', 'POST /engine/stop'),
  A('server.restart', 'Restart the model server', 'Home', 'swap.restart', 'POST /engine/restart'),
  A('models.list', 'Installed models and roles', 'Models', 'models.list', 'GET /models'),
  A('models.role', 'Give a model a role', 'Models', 'models.assign', 'POST /models/:id/role'),
  A('models.add', 'Download a model (recommended or Hugging Face)', 'Models', 'models.add', 'POST /hf/add'),
  A('models.search', 'Search Hugging Face', 'Models', 'models.search', 'GET /hf/search'),
  A('models.link', 'Download from a Hugging Face link', 'Models', 'models.link', 'POST /hf/link'),
  A('models.delete', 'Delete a model', 'Models', 'models.delete', 'DELETE /models/:id'),
  A('models.rescan', 'Find models already on this computer', 'Models', 'models.rescan', 'POST /models/rescan'),
  A('models.folders', 'Models folders', 'Models', 'models.folders', 'GET /folders'),
  A('extras.set', 'Voice and Images', 'Models', 'extras.set', 'POST /extras'),
  A('memory.list', 'Memories (search, project and Crew views)', 'Memory', 'memory.list', 'GET /memory'),
  A('memory.add', 'Remember something', 'Memory', 'memory.add', 'POST /memory'),
  A('memory.edit', 'Edit a memory', 'Memory', 'memory.edit', 'PATCH /memory/:id'),
  A('memory.forget', 'Forget a memory', 'Memory', 'memory.forget', 'DELETE /memory/:id'),
  A('context.get', 'Context per model with a GPU memory estimate', 'Context', 'context.get', 'GET /context'),
  A('context.set', 'Change context, KV cache and flash attention', 'Context', 'context.set', 'POST /context'),
  A('history.get', 'Chat history policy', 'Context', 'history.get', 'GET /history-policy'),
  A('history.set', 'Change the chat history policy', 'Context', 'history.set', 'POST /history-policy'),
  A('connection.status', 'The Core this computer is linked to', 'Connections', 'connection.status', 'GET /connection'),
  A('remote.status', 'Reach this Core from your phone (Tailscale, or a server Core)', 'Connections', 'remote.status', 'GET /remote'),
  A('logs.get', 'Recent logs', 'Logs', 'logs.get', 'GET /logs'),
  A('health.check', 'Health checks', 'Health', 'doctor.run', 'GET /health'),
  A('settings.get', 'Settings', 'Settings', 'settings.get', 'GET /core-settings'),
  A('settings.set', 'Change a setting', 'Settings', 'settings.set', 'POST /core-settings'),
];

const byId = (id) => ACTIONS.find((a) => a.id === id) || null;
const byRemote = (op) => ACTIONS.find((a) => a.remote === op) || null;

module.exports = { SECTIONS, SETUP_STEPS, ROLE_SOURCES, ACTIONS, byId, byRemote };
