# Models: pick, swap, edit, replace, delete

Teknik runs any GGUF model from Hugging Face. Three roles decide what answers where:

| Role | Used for | Model id the apps use |
|---|---|---|
| **Main** | everyday chat (vision models also read images) | `main` (old: `teknik`) |
| **Coder** | Teknik Code and coding tasks | `coder` (old: `teknik-code`) |
| **Quick** | fast short answers | `quick` (old: `teknik-fast`; the computer serves it as `fast`) |

## Where you manage them

- **Installer** (`curl .../install/core.sh | bash -s -- --token ...`): shows your GPU, RAM and disk, then one line per
  role. Change a role to pick a recommended model, any model already on disk, **search Hugging Face**, or the
  **Uncensored** quick search (abliterated / uncensored / heretic variants of popular families). Every option shows
  its size and how it runs on your computer; a repo opens to its quantizations with the recommended one marked.
- **Terminal, any time:** `teknik-core models` (menu) or the commands:
  ```
  teknik-core models list
  teknik-core models assign qwen3-8b coder
  teknik-core models swap main quick
  teknik-core models edit gpt-oss-20b --ctx 16384 --extra "--temp 0.7"
  teknik-core models edit qwen3-vl-30b --auto
  teknik-core models add --repo unsloth/Qwen3-8B-GGUF --quant Q4_K_M --role coder
  teknik-core models delete old-model --force      (or: models remove)
  teknik-core reset [--keep-conversations] [--yes]  start over: delete the models, then pick new ones
  teknik-core models search llama 3.1 8b [--uncensored]
  ```
  Add `--json` to any command. Changes restart the model server; if it does not come back, the previous config is
  restored automatically.
- **From Teknik:** Settings > Computers > Manage models (any computer that is online), same operations.
- **Teknik Core for your computer:** the Models page (Your models, Recommended for you, Find on Hugging Face).

## The memory budget and safe defaults

One rule decides what fits, everywhere (setup sheet, Computers and models, the installer, `teknik-core`):
`packages/hf-models/fit.js`.

- **A gap for the operating system first.** On unified memory (Apple Silicon) and computers without a GPU, Teknik
  keeps max(4 GB, 25 percent of memory) free for the system and your apps. On a discrete GPU it keeps 1 GB of GPU
  memory free and, only for RAM spill, max(4 GB, 25 percent) of RAM. The advanced setting on This computer >
  Settings changes it, never below max(2 GB, 10 percent).
- **Labels.** *Fits easily*: weights plus context use at most 60 percent of what is left for the AI.
  *Tight, may slow your computer*: it fits, but barely. *Too big for this computer*: it does not.
  *Too big with your other picks*: it fits alone but not beside what stays loaded.
- **Several models in the same memory.** Chat models and the image maker load one at a time (llama-swap swaps
  them), so the budget holds the largest of them; speech to text and spoken replies stay loaded beside it. A model
  picked for two roles counts once ("shared with Main"). There is no setting to keep several chat models loaded.
- **Defaults.** One Main model that fits easily, shared by Coder and Quick; add-ons unpicked. Order tried: Qwen3 VL
  30B, Qwen3 VL 8B, Qwen3 8B, Qwen3 4B, Qwen3 0.6B (without a GPU: Qwen3 4B, then 0.6B). Nothing fits easily:
  nothing is preselected. Tight or too big picks need "Use it anyway".

Examples: a 16 GB Mac mini keeps 4.3 GB free, has 12.9 GB for the AI and gets Qwen3 VL 8B (30B models are too big);
an 8 GB Mac gets Qwen3 4B; a 32 GB Mac gets Qwen3 VL 8B (30B is tight); a 24 GB GPU gets Qwen3 VL 30B.

## How "does it fit" works

The picker reads each model's GGUF header over HTTP Range requests (no full download) to get its architecture,
layer count, experts and attention shape. Every quantization then gets the label from the fit rule above (Fits
easily, Tight, Too big), the same as the recommended list and the setup sheet. Picking a Too big one asks first.

Behind the label, Teknik works out where the layers go, for the model server's settings:

- **On the GPU**: everything on the GPU.
- **GPU + RAM (fast, MoE)**: mixture-of-experts models keep attention on the GPU and some expert layers in RAM
  (`--n-cpu-moe N`, computed).
- **GPU + RAM (slower)**: dense models split by layers (`-ngl N`).
- **CPU only** (also every Mac: Apple Silicon has one shared memory, counted by the fit rule).

The context is the largest of 32k, 16k, 8k and 4k (capped by the model's training) that keeps the best label, and
never larger than that, so a model that fits easily with 16k is not set up with 32k and made tight.

The recommended quantization is the best quality that fits easily (up to Q8_0). When none does: a MoE quant that
stays mostly on the GPU, else the smallest tight one with at least Q4 quality, else the smallest.

`teknik-core models list`, its dashboard and This computer show each installed model's label worked out now, for
this computer, its context setting and the memory reserve, not the label saved when it was downloaded.

## Hugging Face tokens

Gated or private repos need a token: `HF_TOKEN` in the environment, `"hfToken"` in `~/.config/teknik/engine.json`,
or the token field on the desktop Models page. It is sent only to huggingface.co.

## Nothing is hidden

Search results are never filtered. Repos Hugging Face tags `not-for-all-audiences` show an **18+** badge and
abliterated/uncensored models show **Uncensored**, so you can choose knowingly.

## Code

- `packages/hf-models/`: search, files and quants, GGUF header, fit and tuning (`index.js`), the recommended list
  (`curated.js`), the model registry with roles and safe config apply (`store.js`), resumable verified downloads (`download.js`).
- `node/engine/`: the `teknik-core` commands. `common.js` (paths, config, services, safe apply, hardware),
  `admin.js` (op registry used by the CLI and by Core), `cli.js` (commands), `models-cli.js`, `picker.js`, `tty.js`.
