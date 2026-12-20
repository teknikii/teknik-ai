// Teknik plugin for OpenCode (MIT). Connects a terminal session to the owner's Teknik Core:
//   - mirrors the session into a Teknik conversation (source "cli") as it happens, so it shows up in the Teknik app;
//     writes wait in OpenCode's plugin storage while the Core is unreachable and are sent on the next start
//   - adds the owner's Teknik instructions and memories (and, when continuing, the earlier conversation) to requests
//   - adds Teknik tools: teknik_web_search, teknik_fetch_url, teknik_remember, teknik_recall, teknik_generate_image,
//     and the outward ones OpenCode asks about first: teknik_crew_ask, teknik_project_files, teknik_schedule
//   - adds slash commands /teknik, /memory, /remember, /chats, /crew, /image, /approvals, /share, /unshare
//   - live sharing (only when asked: `teknik code --share` or /share): the Teknik app can watch the session, send
//     messages, interrupt it and answer its permission requests, through the owner's own Core
//   - offers Teknik search as an OpenCode web search provider ("Teknik") when the Core has web search
// Config (opencode.json): { "package": "git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin",
//   "options": { "core": "https://YOUR-CORE", "keyEnv": "TEKNIK_API_KEY", "mirror": true, "tools": true, "context": true,
//                "commands": true, "websearch": "auto", "share": null } }
// Own AI without a Core: { "mode": "local", "store": "/path/to/store-adapter.js" } (see lib.js, loadStore).
// The key comes from $TEKNIK_API_KEY or ~/.config/teknik/code.env. `teknik code --continue <id>` sets TEKNIK_CONTINUE.
import { hostname } from 'node:os';
import {
  TOOLS, COMMANDS, resolveConfig, createClient, createMirror, createSubagentCollector, rootOf, contextBlock,
  createQueue, memoryStorage, loadStore, clientFromStore, runCommand, parseSearchResults, clip,
  createLiveShare, LIVE_EVENTS,
} from './lib.js';

const SESSION_EVENTS = ['session.inbox.enqueued', 'session.text.ended', 'session.reasoning.ended', 'session.tool.input.started',
  'session.tool.called', 'session.tool.success', 'session.tool.failed', 'session.step.ended', 'session.renamed'];

const warn = (msg) => { try { process.stderr.write(`[teknik] ${msg}\n`); } catch { /* no stderr */ } };

// Fields OpenCode's permission prompt needs to show the request on the tool call's row. Undefined keys are left out.
function invocation(context = {}) {
  const out = { sessionID: context.sessionID };
  if (context.agent) out.agent = context.agent;
  if (context.messageID && context.id) out.source = { type: 'tool', messageID: context.messageID, id: context.id };
  return out;
}

// `overrides.store` injects a local store adapter (own-AI mode) in code; `overrides.fetch` replaces fetch (tests).
export function createTeknikPlugin(overrides = {}) {
  return {
    id: 'teknik',
    async setup(ctx) {
      const cfg = resolveConfig(ctx.options || {});
      const local = cfg.mode === 'local';
      let api;
      if (local) {
        try { api = clientFromStore(await loadStore(overrides.store || cfg.store, ctx.options || {})); } catch (e) {
          warn(`own-AI mode needs a local store (${e.message}); plugin is off`); return;
        }
      } else {
        if (!cfg.core || !cfg.key) { warn('no Teknik Core URL or API key (run `teknik setup`); plugin is off'); return; }
        api = createClient({ ...cfg, ...(overrides.fetch ? { fetchImpl: overrides.fetch } : {}) });
      }
      const ext = (sid) => encodeURIComponent(`opencode:${sid}`);
      const folder = (ctx.location && ctx.location.directory) || '';
      let stopped = false;

      // ---- session -> Teknik conversation ----
      // The link body is decided once per session: the first session of a `--continue` run joins the app conversation.
      let continueId = cfg.continueId;
      const links = new Map();
      function linkFor(sid) {
        if (!links.has(sid)) {
          const body = {};
          if (continueId) { body.conversation_id = continueId; continueId = ''; }
          if (folder) body.meta = { folder };
          links.set(sid, body);
        }
        return links.get(sid);
      }
      const convs = new Map();
      function convFor(sid, link) {
        if (!convs.has(sid)) {
          const p = api.call('PUT', `/api/conversations/external/${ext(sid)}`, link || linkFor(sid));
          p.catch((e) => { convs.delete(sid); warn(`could not link session to Teknik: ${e.message}`); });
          convs.set(sid, p);
        }
        return convs.get(sid);
      }

      // ---- mirroring through the persistent queue ----
      const history = new Map(); // sid -> {at, data}
      const queue = createQueue({
        storage: ctx.storage && ctx.storage.set ? ctx.storage : memoryStorage(),
        target: local ? 'local' : cfg.core,
        warn,
        send: async (job) => {
          if (job.t === 'import') {
            const conv = await convFor(job.sid, job.link);
            await api.call('POST', `/api/conversations/${encodeURIComponent(conv.id)}/import`, { messages: job.messages });
            history.delete(job.sid);
          } else if (job.t === 'rename') {
            await convFor(job.sid, job.link);
            await api.call('PUT', `/api/conversations/external/${ext(job.sid)}`, { title: job.title });
          }
        },
      });
      const mirror = createMirror({
        flush: (sid, messages) => queue.add({ t: 'import', sid, link: linkFor(sid), messages }),
        rename: (sid, title) => queue.add({ t: 'rename', sid, link: linkFor(sid), title }),
      });
      // Subagent (child) sessions are written into their root session's conversation as "subagent" tool cards.
      const subagents = createSubagentCollector({ emit: (rootSid, messages) => queue.add({ t: 'import', sid: rootSid, link: linkFor(rootSid), messages }) });
      if (cfg.mirror) {
        queue.restore().then((n) => { if (n) warn(`sending ${n} earlier ${n === 1 ? 'change' : 'changes'} to Teknik`); })
          .catch((e) => warn(`could not read earlier syncs: ${e.message}`));
      }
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

      // ---- live sharing: the app watches and steers this session (only when asked) ----
      let live = null;
      const canLive = !local && ctx.session && ctx.session.prompt && ctx.permission && ctx.permission.reply && ctx.event && ctx.event.subscribe;
      if (canLive) {
        const data = (r) => (r && r.data !== undefined ? r.data : r);
        live = createLiveShare({
          api, core: cfg.core, key: cfg.key, fetchImpl: overrides.fetch || globalThis.fetch, warn,
          info: { folder, host: hostname(), version: (ctx.app && ctx.app.version) || '' },
          hooks: {
            rootOf: (sid) => kindOf(sid),
            prompt: (sessionID, text) => ctx.session.prompt({ sessionID, text }),
            reply: (sessionID, requestID, reply) => ctx.permission.reply({ sessionID, requestID, decision: reply }),
            interrupt: (sessionID) => ctx.session.interrupt({ sessionID }),
            createSession: async () => { const r = data(await ctx.session.create({})); return r && r.id; },
            notice: (sessionID, text) => (ctx.session.synthetic ? ctx.session.synthetic({
              sessionID, text, description: text, metadata: { source: 'teknik', command: 'share' }, delivery: 'queue', resume: false,
            }) : undefined),
          },
        });
        let subscribed = false;
        const origStart = live.start;
        live.start = async (...a) => {
          if (!subscribed) {
            subscribed = true;
            (async () => {
              try {
                for await (const ev of ctx.event.subscribe({ types: LIVE_EVENTS })) {
                  if (stopped) break;
                  live.onEvent(ev).catch((e) => warn(`live: ${e.message}`));
                }
              } catch (e) { if (!stopped) warn(`live event stream ended: ${e.message}`); }
            })();
          }
          return origStart(...a);
        };
        if (cfg.share) {
          // `teknik code --share` already printed the notice before OpenCode started.
          live.start(cfg.share).catch((e) => warn(`could not share this session with Teknik (${e.message})`));
        }
      } else if (cfg.share && !local) warn('sharing needs OpenCode 2.6 or later; this session is not shared');

      // ---- instructions, memories and outside history in every request ----
      let shared = { at: 0, instructions: '', memories: [] };
      async function sharedContext() {
        if (Date.now() - shared.at < 60000) return shared;
        // A key without the admin scope (a session started from the app, contracts section 36) cannot read the
        // settings: then the instructions come from the plugin options (`teknik code --headless` passes them); the
        // memories still come.
        const [s, m] = await Promise.all([api.call('GET', '/api/settings').catch(() => null), api.call('GET', '/api/memories')]);
        shared = { at: Date.now(), instructions: s ? (s.instructions || '') : cfg.instructions, memories: (m && m.data) || [] };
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

      // ---- what the Core offers (features), rechecked every minute until the Core answers ----
      const state = { features: {} };
      const wantsStatus = !local && ((cfg.tools && ctx.tool && ctx.tool.transform) || (cfg.websearch !== false && ctx.websearch && ctx.websearch.transform));
      let statusTimer = null;
      async function loadStatus() {
        try {
          state.features = ((await api.call('GET', '/api/status', undefined, { timeoutMs: 8000 })) || {}).features || {};
          return true;
        } catch { return false; }
      }
      if (wantsStatus && !(await loadStatus())) {
        statusTimer = setInterval(async () => {
          if (stopped || !(await loadStatus())) return;
          clearInterval(statusTimer); statusTimer = null;
          try { if (ctx.tool && ctx.tool.reload) await ctx.tool.reload(); } catch { /* next start */ }
          try { if (ctx.websearch && ctx.websearch.reload) await ctx.websearch.reload(); } catch { /* next start */ }
        }, 60000);
        if (statusTimer.unref) statusTimer.unref();
      }

      // ---- Teknik tools ----
      if (cfg.tools && ctx.tool && ctx.tool.transform) {
        await ctx.tool.transform((tools) => {
          for (const [name, t] of Object.entries(TOOLS)) {
            if (local ? !t.local : (t.feature && !state.features[t.feature])) continue;
            const id = `teknik_${name}`;
            tools.add({
              name: id,
              options: { codemode: false },
              description: t.description,
              input: t.input,
              execute: async (input, context) => {
                if (t.ask) {
                  // Outward tool: OpenCode's permission rules decide (ask by default); a refusal ends the call here.
                  if (!ctx.permission || !ctx.permission.assert) return { content: `${id} needs OpenCode's permission prompts (OpenCode 2.6 or later).` };
                  await ctx.permission.assert({ ...invocation(context), action: id, resources: t.ask(input || {}), save: ['*'], metadata: { ...(input || {}) } });
                }
                try {
                  if (t.run) {
                    const r = await t.run(api, input || {}, cfg);
                    return { content: r.ok ? r.text : `Teknik ${name} failed: ${r.text}` };
                  }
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

      // ---- OpenCode web search backed by the Core's search ----
      if (!local && cfg.websearch !== false && ctx.websearch && ctx.websearch.transform) {
        await ctx.websearch.transform((editor) => {
          if (cfg.websearch === 'auto' && !state.features.web_search) return;
          editor.add({
            id: 'teknik',
            name: 'Teknik',
            execute: async (input, opts = {}) => {
              const r = await api.call('POST', '/api/tools/web_search/run', { args: { query: input.query } }, { timeoutMs: 30000, signal: opts.signal });
              if (!r.ok) throw new Error(`Teknik web search failed: ${r.result}`);
              return parseSearchResults(r.result);
            },
          });
          // Only when asked: otherwise the user picks the provider in OpenCode (it asks on the first search).
          if (cfg.websearch === 'default' && editor.default && editor.default.set) editor.default.set('teknik');
        });
      }

      // ---- slash commands ----
      if (cfg.commands && ctx.command && ctx.command.transform) {
        const say = async (input, name, out) => {
          const text = `${out.title}\n\n${out.body}`;
          if (!ctx.session || !ctx.session.synthetic) throw new Error(text);
          // A notice in the transcript. resume:false: it does not start the model; it reads it with the next prompt.
          await ctx.session.synthetic({
            sessionID: input.sessionID, text, description: clip(text, 4000),
            metadata: { source: 'teknik', command: name }, delivery: input.delivery || 'queue', resume: false,
          });
        };
        await ctx.command.transform((editor) => {
          for (const [name, c] of Object.entries(COMMANDS)) {
            editor.add({
              name,
              description: c.description,
              execute: async (input) => {
                const prompt = input.prompt || {};
                const out = await runCommand(name, prompt.text, { api, cfg, local, queue, features: state.features, live, sessionID: input.sessionID });
                await say(input, name, out);
              },
            });
          }
        });
      }

      return async () => {
        if (live && live.active()) await live.stop('exit').catch(() => {});
        stopped = true;
        if (statusTimer) clearInterval(statusTimer);
        await queue.close({ drainMs: 3000 });
      };
    },
  };
}

export default createTeknikPlugin();
