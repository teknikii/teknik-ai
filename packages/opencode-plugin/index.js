// Teknik plugin for OpenCode (MIT). Connects a terminal session to the owner's Teknik Core:
//   - mirrors the session into a Teknik conversation (source "cli") as it happens, so it shows up in the Teknik app
//   - adds the owner's Teknik instructions and memories (and, when continuing, the earlier conversation) to requests
//   - adds Teknik tools: teknik_web_search, teknik_fetch_url, teknik_remember, teknik_recall, teknik_generate_image
// Config (opencode.json): { "package": "git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin",
//   "options": { "core": "https://YOUR-CORE", "keyEnv": "TEKNIK_API_KEY", "mirror": true, "tools": true, "context": true } }
// The key comes from $TEKNIK_API_KEY or ~/.config/teknik/code.env. `teknik-code --continue <id>` sets TEKNIK_CONTINUE.
import { TOOLS, resolveConfig, createClient, createMirror, createSubagentCollector, rootOf, contextBlock } from './lib.js';

const SESSION_EVENTS = ['session.inbox.enqueued', 'session.text.ended', 'session.reasoning.ended', 'session.tool.input.started',
  'session.tool.called', 'session.tool.success', 'session.tool.failed', 'session.step.ended', 'session.renamed'];

const warn = (msg) => { try { process.stderr.write(`[teknik] ${msg}\n`); } catch { /* no stderr */ } };

export default {
  id: 'teknik',
  async setup(ctx) {
    const cfg = resolveConfig(ctx.options || {});
    if (!cfg.core || !cfg.key) { warn('no Teknik Core URL or API key (run the Teknik Code installer); plugin is off'); return; }
    const api = createClient(cfg);
    const ext = (sid) => encodeURIComponent(`opencode:${sid}`);
    let stopped = false;

    // ---- session -> Teknik conversation ----
    const convs = new Map();
    let continueId = cfg.continueId;
    function convFor(sid) {
      if (!convs.has(sid)) {
        const body = continueId ? { conversation_id: continueId } : {};
        continueId = ''; // only the first session of a `--continue` run joins the app conversation
        const p = api.call('PUT', `/api/conversations/external/${ext(sid)}`, body);
        p.catch((e) => { convs.delete(sid); warn(`could not link session to Teknik: ${e.message}`); });
        convs.set(sid, p);
      }
      return convs.get(sid);
    }

    // ---- mirroring, one ordered queue per session, retried with backoff ----
    const queues = new Map();
    const history = new Map(); // sid -> {at, data}
    function enqueue(sid, job) {
      const prev = queues.get(sid) || Promise.resolve();
      const next = prev.then(async () => {
        for (let attempt = 0; attempt < 4 && !stopped; attempt++) {
          try { await job(); return; } catch (e) {
            if (e.status && e.status >= 400 && e.status < 500 && e.status !== 429) { warn(`Teknik rejected a sync: ${e.message}`); return; }
            await new Promise((r) => setTimeout(r, 1000 * 3 ** attempt));
          }
        }
      });
      queues.set(sid, next.catch(() => {}));
    }
    const mirror = createMirror({
      flush: (sid, messages) => enqueue(sid, async () => {
        const conv = await convFor(sid);
        await api.call('POST', `/api/conversations/${conv.id}/import`, { messages });
        history.delete(sid);
      }),
      rename: (sid, title) => enqueue(sid, async () => { await convFor(sid); await api.call('PUT', `/api/conversations/external/${ext(sid)}`, { title }); }),
    });
    // Subagent (child) sessions are written into their root session's conversation as "subagent" tool cards.
    const subagents = createSubagentCollector({ emit: (rootSid, messages) => enqueue(rootSid, async () => {
      const conv = await convFor(rootSid);
      await api.call('POST', `/api/conversations/${conv.id}/import`, { messages });
    }) });
    const agentName = (a) => (typeof a === 'string' ? a : a && (a.name || a.id)) || undefined;
    const getInfo = async (sid) => {
      const info = await ctx.session.get({ sessionID: sid });
      return { parentID: info && info.parentID, agent: agentName(info && info.agent) };
    };
    const kinds = new Map(); // sid -> Promise<{root, child, agent}>
    const kindOf = (sid) => {
      if (!kinds.has(sid)) {
        kinds.set(sid, (ctx.session && ctx.session.get ? rootOf(sid, getInfo) : Promise.reject(new Error('no session.get')))
          .catch(() => ({ root: sid, child: false })));
      }
      return kinds.get(sid);
    };
    const order = new Map(); // sid -> promise chain, keeps each session's events in order while its kind resolves
    const route = (ev) => {
      const sid = ev && ev.data && ev.data.sessionID;
      if (!sid) return;
      const next = (order.get(sid) || Promise.resolve()).then(async () => {
        const k = await kindOf(sid);
        if (k.child) subagents.onEvent(ev, { root: k.root, agent: k.agent });
        else mirror.onEvent(ev);
      }).catch((e) => warn(`mirror: ${e.message}`));
      order.set(sid, next);
    };
    if (cfg.mirror && ctx.event && ctx.event.subscribe) {
      (async () => {
        try {
          for await (const ev of ctx.event.subscribe({ types: SESSION_EVENTS })) {
            if (stopped) break;
            route(ev);
          }
        } catch (e) { if (!stopped) warn(`event stream ended: ${e.message}`); }
      })();
    }

    // ---- instructions, memories and outside history in every request ----
    let shared = { at: 0, instructions: '', memories: [] };
    async function sharedContext() {
      if (Date.now() - shared.at < 60000) return shared;
      const [s, m] = await Promise.all([api.call('GET', '/api/settings'), api.call('GET', '/api/memories')]);
      shared = { at: Date.now(), instructions: (s && s.instructions) || '', memories: (m && m.data) || [] };
      return shared;
    }
    async function outsideHistory(sid) {
      const h = history.get(sid);
      if (h && Date.now() - h.at < 15000) return h.data;
      await convFor(sid);
      const c = await api.call('GET', `/api/conversations/external/${ext(sid)}?messages=1`);
      const data = (c && c.messages) || [];
      history.set(sid, { at: Date.now(), data });
      return data;
    }
    if (cfg.context && ctx.session && ctx.session.hook) {
      await ctx.session.hook('context', async (event) => {
        try {
          const k = cfg.mirror ? await kindOf(event.sessionID) : { child: true };
          // Subagents get instructions + memories but no conversation history (they start with fresh context).
          const [s, h] = await Promise.all([sharedContext(), k.child ? Promise.resolve([]) : outsideHistory(event.sessionID)]);
          const text = contextBlock({ instructions: s.instructions, memories: s.memories, history: h, sessionID: event.sessionID });
          if (text) event.system.push({ type: 'text', text });
        } catch (e) { warn(`could not load Teknik context: ${e.message}`); }
      });
    }

    // ---- Teknik tools ----
    if (cfg.tools && ctx.tool && ctx.tool.transform) {
      let features = {};
      try { features = ((await api.call('GET', '/api/status', undefined, { timeoutMs: 8000 })) || {}).features || {}; } catch { /* add the ungated ones */ }
      await ctx.tool.transform((tools) => {
        for (const [name, t] of Object.entries(TOOLS)) {
          if (t.feature && !features[t.feature]) continue;
          tools.add({
            name: `teknik_${name}`,
            options: { codemode: false },
            description: t.description,
            input: t.input,
            execute: async (input) => {
              try {
                const r = await api.call('POST', `/api/tools/${name}/run`, { args: input || {} }, { timeoutMs: 180000 });
                let text = r.result || (r.ok ? 'Done.' : 'Failed.');
                if (r.file) text += `\nSaved in Teknik: ${cfg.core}${r.file.url}`;
                return { content: r.ok ? text : `Teknik ${name} failed: ${text}` };
              } catch (e) { return { content: `Teknik ${name} failed: ${e.message}` }; }
            },
          });
        }
      });
    }

    return () => { stopped = true; };
  },
};
