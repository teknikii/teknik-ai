'use strict';
// teknik search / teknik fetch: the Core's web tools, run directly (POST /api/tools/:name/run). Search goes to the
// Core's own search service (SearXNG); fetch reads a public page as text, with the Core's address checks.
const A = require('../admin');
const { usage, CliError } = require('../errors');

async function runTool(ctx, name, args, what) {
  const { core } = A.coreFor(ctx, what);
  const r = await core.post(`/api/tools/${name}/run`, { args }, { timeoutMs: 60000, signal: ctx.signal });
  if (!r.ok) throw new CliError(`${what} did not work: ${r.result}`, { type: 'tool_failed' });
  return r;
}

const search = {
  name: 'search',
  summary: 'Search the web through your Teknik Core',
  usage: 'teknik search <words...>',
  flags: {},
  features: [],
  async run(ctx) {
    const query = ctx.args.join(' ').trim();
    if (!query) throw usage('What should be searched for? For example: teknik search llama.cpp vulkan');
    const r = await runTool(ctx, 'web_search', { query }, 'Web search');
    // The tool answers "1. title\nurl\nsnippet" blocks; --json also gets them as a list.
    const results = r.result === 'No results.' ? [] : r.result.split(/\n\n(?=\d+\. )/).map((b) => {
      const [first, url, ...snip] = b.split('\n');
      return { title: first.replace(/^\d+\.\s*/, ''), url: url || '', snippet: snip.join(' ').trim() };
    });
    return { query, data: results, text: r.result };
  },
  human(r, ctx) {
    if (!r.data.length) return 'No results.';
    return r.data.map((x, i) => `${ctx.paint.bold(`${i + 1}. ${x.title}`)}\n   ${ctx.paint.cyan(x.url)}${x.snippet ? `\n   ${x.snippet}` : ''}`).join('\n\n');
  },
};

const fetchCmd = {
  name: 'fetch',
  summary: 'Read a web page as text through your Teknik Core',
  usage: 'teknik fetch <url>',
  flags: {},
  features: [],
  async run(ctx) {
    const url = ctx.args[0];
    if (!url || !/^https?:\/\//i.test(url)) throw usage('Give a web address that starts with http:// or https://.');
    const r = await runTool(ctx, 'fetch_url', { url }, 'Reading the page');
    return { url, text: r.result };
  },
  human(r) { return r.text; },
};

module.exports = [search, fetchCmd];
