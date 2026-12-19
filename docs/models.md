# Models: pick, swap, edit, replace, delete

Teknik runs any GGUF model from Hugging Face. Three roles decide what answers where:

| Role | Used for | Model id the apps use |
|---|---|---|
| **Main** | everyday chat (vision models also read images) | `main` (old: `teknik`) |
| **Coder** | Teknik Code and coding tasks | `coder` (old: `teknik-code`) |
| **Quick** | fast short answers | `quick` (old: `teknik-fast`; the Engine serves it as `fast`) |

## Where you manage them

- **Installer** (`curl .../install/engine.sh | bash -s -- --token ...`): shows your GPU, RAM and disk, then one line per
  role. Change a role to pick a recommended model, any model already on disk, **search Hugging Face**, or the
  **Uncensored** quick search (abliterated / uncensored / heretic variants of popular families). Every option shows
  its size and how it runs on your computer; a repo opens to its quantizations with the recommended one marked.
- **Terminal, any time:** `teknik-engine models` (menu) or the commands:
  ```
  teknik-engine models list
  teknik-engine models assign qwen3-8b coder
  teknik-engine models swap main quick
  teknik-engine models edit gpt-oss-20b --ctx 16384 --extra "--temp 0.7"
  teknik-engine models edit qwen3-vl-30b --auto
  teknik-engine models add --repo unsloth/Qwen3-8B-GGUF --quant Q4_K_M --role coder
  teknik-engine models delete old-model --force
  teknik-engine models search llama 3.1 8b [--uncensored]
  ```
  Add `--json` to any command. Changes restart the model server; if it does not come back, the previous config is
  restored automatically.
- **From Teknik:** Settings > Engines > Manage models (any Engine that is online), same operations.
- **Teknik Core for your computer:** the Models page (Your models, Recommended for you, Find on Hugging Face).

## How "does it fit" works

The picker reads each model's GGUF header over HTTP Range requests (no full download) to get its architecture,
layer count, experts and attention shape, then works out for your GPU memory and RAM:

- **Fits on your GPU**: everything on the GPU, the largest context (up to 32k, capped by training) that still fits.
- **Runs on GPU + RAM (fast, MoE)**: mixture-of-experts models keep attention on the GPU and some expert layers in
  RAM (`--n-cpu-moe N`, computed).
- **Runs on GPU + RAM (slower)**: dense models split by layers (`-ngl N`).
- **CPU only** or **too big**.

The recommended quantization is the best quality that fits on the GPU (up to Q8_0), else a MoE quant that stays
mostly on the GPU, else the smallest that runs with at least Q4 quality.

## Hugging Face tokens

Gated or private repos need a token: `HF_TOKEN` in the environment, `"hfToken"` in `~/.config/teknik/engine.json`,
or the token field on the desktop Models page. It is sent only to huggingface.co.

## Nothing is hidden

Search results are never filtered. Repos Hugging Face tags `not-for-all-audiences` show an **18+** badge and
abliterated/uncensored models show **Uncensored**, so you can choose knowingly.

## Code

- `packages/hf-models/`: search, files and quants, GGUF header, fit and tuning (`index.js`), the recommended list
  (`curated.js`), the model registry with roles and safe config apply (`store.js`), resumable verified downloads (`download.js`).
- `node/engine/`: the `teknik-engine` commands. `common.js` (paths, config, services, safe apply, hardware),
  `admin.js` (op registry used by the CLI and by Core), `cli.js` (commands), `models-cli.js`, `picker.js`, `tty.js`.
