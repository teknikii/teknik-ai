// Browser-only storage for local mode: conversations, messages and memories in IndexedDB.
// Nothing here ever leaves the browser except what is sent to the user's own AI provider.
const DB_NAME = 'teknik-local';
const DB_VERSION = 2; // 2: projects
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('conversations')) db.createObjectStore('conversations', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('messages')) {
        const m = db.createObjectStore('messages', { keyPath: 'id', autoIncrement: true });
        m.createIndex('conversation_id', 'conversation_id');
      }
      if (!db.objectStoreNames.contains('memories')) db.createObjectStore('memories', { keyPath: 'id', autoIncrement: true });
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function wrap(req) { return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); }); }

async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let out;
    Promise.resolve(fn(t)).then((v) => { out = v; }, reject);
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('storage transaction aborted'));
  });
}

export const store = {
  async listConversations() { return tx(['conversations'], 'readonly', (t) => wrap(t.objectStore('conversations').getAll())); },
  async getConversation(id) { return tx(['conversations'], 'readonly', (t) => wrap(t.objectStore('conversations').get(id))); },
  async putConversation(c) { await tx(['conversations'], 'readwrite', (t) => wrap(t.objectStore('conversations').put(c))); return c; },
  async deleteConversation(id) {
    return tx(['conversations', 'messages'], 'readwrite', async (t) => {
      t.objectStore('conversations').delete(id);
      const keys = await wrap(t.objectStore('messages').index('conversation_id').getAllKeys(id));
      for (const k of keys) t.objectStore('messages').delete(k);
    });
  },
  async messages(convId) {
    const rows = await tx(['messages'], 'readonly', (t) => wrap(t.objectStore('messages').index('conversation_id').getAll(convId)));
    return rows.sort((a, b) => a.id - b.id);
  },
  async addMessage(m) {
    const id = await tx(['messages'], 'readwrite', (t) => wrap(t.objectStore('messages').add(m)));
    return { ...m, id };
  },
  async putMessage(m) { await tx(['messages'], 'readwrite', (t) => wrap(t.objectStore('messages').put(m))); return m; },
  async allMessages() { return tx(['messages'], 'readonly', (t) => wrap(t.objectStore('messages').getAll())); },
  async memories() { return tx(['memories'], 'readonly', (t) => wrap(t.objectStore('memories').getAll())); },
  async addMemory(text) {
    const m = { text, created_at: new Date().toISOString() };
    const id = await tx(['memories'], 'readwrite', (t) => wrap(t.objectStore('memories').add(m)));
    return { ...m, id };
  },
  async deleteMemory(id) { return tx(['memories'], 'readwrite', (t) => wrap(t.objectStore('memories').delete(id))); },
  async listProjects() { return tx(['projects'], 'readonly', (t) => wrap(t.objectStore('projects').getAll())); },
  async getProject(id) { return tx(['projects'], 'readonly', (t) => wrap(t.objectStore('projects').get(id))); },
  async putProject(p) { await tx(['projects'], 'readwrite', (t) => wrap(t.objectStore('projects').put(p))); return p; },
  async deleteProject(id) { return tx(['projects'], 'readwrite', (t) => wrap(t.objectStore('projects').delete(id))); },
  async clearAll() {
    return tx(['conversations', 'messages', 'memories', 'projects'], 'readwrite', (t) => {
      t.objectStore('conversations').clear(); t.objectStore('messages').clear(); t.objectStore('memories').clear(); t.objectStore('projects').clear();
    });
  },
};
