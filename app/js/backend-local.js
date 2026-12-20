// Backend for "Use your own AI": answers the same /api/* paths as a Teknik Core, but entirely in
// this browser. History in IndexedDB, settings and keys in localStorage, and model calls go
// straight to the user's own provider. Nothing is sent to any Teknik server.
// The logic is shared with the `teknik` command (packages/local-core, copied to ./local-core/ by
// bin/sync-providers.sh); this file plugs in the browser's storage and settings.
import { store } from './local/store.js';
import * as cfgs from './local/config.js';
import { streamChat, listModels } from './providers/index.js';
import { ApiError } from './backend-core.js';
import { createLocalBackend } from './local-core/index.js';

const local = createLocalBackend({ store, config: cfgs, streamChat, listModels, ApiError });

export const { request, streamMessage, exportAll, importAll, forgetProbe } = local;

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));

export async function uploadFile(file) {
  const url = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new ApiError('Could not read that file', 400, 'invalid_request'));
    r.readAsDataURL(file);
  });
  return { id: uuid(), name: file.name || 'image', mime: file.type, size: file.size, url };
}

export const backend = { kind: 'local', request, uploadFile, streamMessage };
