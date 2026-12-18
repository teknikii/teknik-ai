// File type -> CodeMirror language + LSP language id + default language server.
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { rust } from '@codemirror/lang-rust';
import { json } from '@codemirror/lang-json';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { markdown } from '@codemirror/lang-markdown';
import { cpp } from '@codemirror/lang-cpp';
import { go } from '@codemirror/lang-go';
import { java } from '@codemirror/lang-java';
import { yaml } from '@codemirror/lang-yaml';
import { sql } from '@codemirror/lang-sql';

const TS_SERVER = { command: 'typescript-language-server', args: ['--stdio'] };
const LANGS = [
  { id: 'javascript', name: 'JavaScript', ext: ['js', 'mjs', 'cjs'], load: () => javascript(), server: TS_SERVER },
  { id: 'javascriptreact', name: 'JavaScript JSX', ext: ['jsx'], load: () => javascript({ jsx: true }), server: TS_SERVER },
  { id: 'typescript', name: 'TypeScript', ext: ['ts', 'mts', 'cts'], load: () => javascript({ typescript: true }), server: TS_SERVER },
  { id: 'typescriptreact', name: 'TypeScript JSX', ext: ['tsx'], load: () => javascript({ typescript: true, jsx: true }), server: TS_SERVER },
  { id: 'python', name: 'Python', ext: ['py', 'pyw'], load: () => python(), server: { command: 'pyright-langserver', args: ['--stdio'] } },
  { id: 'rust', name: 'Rust', ext: ['rs'], load: () => rust(), server: { command: 'rust-analyzer', args: [] } },
  { id: 'json', name: 'JSON', ext: ['json', 'jsonc', 'webmanifest'], load: () => json() },
  { id: 'css', name: 'CSS', ext: ['css', 'scss', 'less'], load: () => css() },
  { id: 'html', name: 'HTML', ext: ['html', 'htm', 'svg', 'xml'], load: () => html() },
  { id: 'markdown', name: 'Markdown', ext: ['md', 'markdown'], load: () => markdown() },
  { id: 'cpp', name: 'C/C++', ext: ['c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh'], load: () => cpp(), server: { command: 'clangd', args: [] } },
  { id: 'go', name: 'Go', ext: ['go'], load: () => go(), server: { command: 'gopls', args: [] } },
  { id: 'java', name: 'Java', ext: ['java'], load: () => java() },
  { id: 'yaml', name: 'YAML', ext: ['yml', 'yaml'], load: () => yaml() },
  { id: 'sql', name: 'SQL', ext: ['sql'], load: () => sql() },
];
const PLAIN = { id: 'plaintext', name: 'Plain text', ext: [], load: () => [] };

export function langFor(path) {
  const name = String(path).split(/[\\/]/).pop().toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : '';
  return LANGS.find((l) => l.ext.includes(ext)) || PLAIN;
}
export const ALL_LANGS = LANGS;
