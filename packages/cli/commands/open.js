'use strict';
// teknik open: show a conversation in the Teknik desktop app (which focuses its window and opens the chat, see
// docs/contracts.md section 28 `--open <conversation id>`) or in the browser at <core>/c/<id>.
const { usage } = require('../errors');
const chat = require('./chat');

module.exports = {
  name: 'open',
  summary: 'Open a conversation in the desktop app or the browser',
  usage: 'teknik open <id> [--desktop|--browser|--print] | teknik open --last',
  help: `Without an option the desktop app is used when it is installed, the browser otherwise. The desktop app shows the
chat from the Core it is signed in to; --browser always uses this profile's Core. Set TEKNIK_DESKTOP_BIN if the
app is installed somewhere unusual. To continue in the terminal instead: \`teknik chat --continue <id>\`.`,
  flags: {
    desktop: { type: 'boolean', desc: 'only the desktop app (fails when it is not installed)' },
    browser: { type: 'boolean', short: 'b', desc: 'only the browser' },
    print: { type: 'boolean', short: 'p', desc: 'just print the address' },
    last: { type: 'boolean', desc: 'the most recent conversation' },
  },
  features: ['desktop.single-instance'],
  async run(ctx) {
    const { flags } = ctx;
    if ([flags.desktop, flags.browser, flags.print].filter(Boolean).length > 1) throw usage('Pick one of --desktop, --browser and --print.');
    const { core, profile } = chat.coreFor(ctx, 'Opening a chat');
    if (!ctx.args[0] && !flags.last) throw usage('Which conversation? `teknik open <id>` (see `teknik chats`) or `teknik open --last`.');
    if (ctx.args[0] && flags.last) throw usage('Use an id or --last, not both.');
    const id = flags.last ? await chat.latestConversation(core) : await chat.resolveConversation(core, ctx.args[0]);
    await core.get(`/api/conversations/${id}`); // a clear "not found" before opening anything
    const how = flags.print ? 'print' : flags.desktop ? 'desktop' : flags.browser ? 'browser' : 'auto';
    return chat.openConversation(ctx, profile, id, how);
  },
  human(r) {
    if (!r.opened) return r.url;
    return r.opened === 'desktop' ? `Opened in the desktop app (${r.url}).` : `Opened ${r.url} in your browser.`;
  },
};
