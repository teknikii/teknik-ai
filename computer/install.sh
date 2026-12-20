#!/usr/bin/env bash
# Teknik Core installer for a computer without a window (headless). The Teknik Core desktop app does the same with buttons.
# Sets up: llama.cpp (Vulkan, for AMD GPUs), llama-swap, the models, and the teknik-core service,
# which connects this computer to your Teknik Core so every Teknik app can use its GPU and tools.
#
#   curl -fsSL __TEKNIK_CORE_URL__/install/engine.sh | bash -s -- --token tn_xxx
#   (it asks which models to install; --all, --models or --main/--coder/--quick are for scripts)
#   (the old address /install/node.sh serves the same script)
# This is also the "Teknik Core on this computer" step of the one installer (install/teknik.sh --core-here), which
# runs it with flags: given a token and a model choice (or --skip-models) it asks nothing.
#
# Options:
#   --core URL           the Teknik Core to join (filled in when a Core serves this script; needed when run from a checkout)
#   --token TOKEN        token from the Teknik Core this computer joins (required on first install; later runs reuse it)
#   --models LIST        recommended models for these roles: main,coder,quick (fast = quick)
#   --main X / --coder X / --quick X   a recommended id (qwen3-8b) or any Hugging Face GGUF repo:
#                        owner/repo:Q4_K_M or owner/repo:path/file.gguf (for scripts; the picker can search)
#   --voice              speech to text (whisper.cpp, CPU) + text to speech (Kokoro, CPU)
#   --images             image generation (stable-diffusion.cpp Vulkan)
#   --image-model NAME   zimage (fast, default) or chroma (Chroma1-HD: uncensored, better people)
#   --all                main,coder,fast + --voice + --images
#   --name NAME          how this computer shows up in your Teknik Core (default: hostname)
#   --workspace DIR      the only folder AI tools may touch (default: ~/TeknikWork)
#   --no-tools           do not let the AI run shell commands or touch files on this computer
#   --models-dir DIR     where the model files go (default: ~/.local/share/teknik/models)
#   --skip-models        install everything but download no models
#   --yes                no questions: use the defaults (Main + Quick) unless flags say otherwise
#   With no model flags the installer shows your GPU, RAM and disk and asks what to install: a recommended
#   model per role, or ANY GGUF model on Hugging Face (search, plus an "Uncensored" quick search).
#   Manage models later with: teknik-core models
#   --no-services        do not create/start systemd user services
# Re-running is safe: finished downloads are kept, the config is rebuilt from what is installed.
set -euo pipefail

CORE_URL="__TEKNIK_CORE_URL__"
TOKEN=""; MODELS=""; NAME="$(hostname)"; SKIP_MODELS=0; SERVICES=1; PICKS=()
VOICE=0; IMAGES=0; TOOLS=true; CHOSEN=0; ASSUME_YES=0; IMAGE_MODEL=""
TEKNIK_HOME="${TEKNIK_HOME:-$HOME/.local/share/teknik}"
MODELS_DIR="$TEKNIK_HOME/models"
WORKSPACE="$HOME/TeknikWork"
ENGINE_CFG="$HOME/.config/teknik/engine.json"
OLD_NODE_CFG="$HOME/.config/teknik/node.json"   # before the Teknik Engine rename

while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="$2"; shift 2;;
    --core) CORE_URL="${2%/}"; shift 2;;
    --models) MODELS="$2"; CHOSEN=1; shift 2;;
    --main|--coder|--quick|--fast) PICKS+=("$1" "$2"); CHOSEN=1; shift 2;;
    --voice) VOICE=1; CHOSEN=1; shift;;
    --images) IMAGES=1; CHOSEN=1; shift;;
    --image-model) IMAGE_MODEL="$2"; shift 2;;
    --all) MODELS="main,coder,fast"; VOICE=1; IMAGES=1; CHOSEN=1; shift;;
    --yes|-y) ASSUME_YES=1; shift;;
    --name) NAME="$2"; shift 2;;
    --workspace) WORKSPACE="$2"; shift 2;;
    --no-tools) TOOLS=false; shift;;
    --models-dir) MODELS_DIR="$2"; shift 2;;
    --skip-models) SKIP_MODELS=1; CHOSEN=1; shift;;
    --no-services) SERVICES=0; shift;;
    *) echo "unknown option: $1"; exit 1;;
  esac
done

say()  { printf '\n\033[1;33m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;31m!!\033[0m %s\n' "$*"; }
case "$CORE_URL" in
  http://*|https://*) ;;
  *) echo "Which Teknik Core should this computer join? Pass --core https://your-core (or download this script from your Core: <core>/install/core.sh)."; exit 1;;
esac
for f in "$ENGINE_CFG" "$OLD_NODE_CFG"; do
  if [ -z "$TOKEN" ] && [ -f "$f" ]; then TOKEN="$(grep -o '"token": *"[^"]*"' "$f" | cut -d'"' -f4 || true)"; fi
done
[ -n "$TOKEN" ] || { echo "Missing --token (make one in Teknik: Settings > Install, or on the server: node bin/teknik.js engine-token create my-computer; or use the Teknik Core desktop app and a pairing code)"; exit 1; }
[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || { echo "This installer is for x86_64 Linux."; exit 1; }
mkdir -p "$TEKNIK_HOME" "$MODELS_DIR" "$HOME/.config/teknik" "$TEKNIK_HOME/bin"
WORKSPACE="$(mkdir -p "$WORKSPACE" && cd "$WORKSPACE" && pwd)"
GH_API="https://api.github.com/repos"

# Latest release asset URL whose name matches a regex (looks through recent releases, newest first).
# The GitHub API allows 60 anonymous requests an hour per address, so when it refuses (shared networks, CI,
# re-runs) the same facts come from github.com itself: the releases feed for tags, each release page for files.
gh_asset() { # repo regex
  local u
  u="$(curl -fsSL "$GH_API/$1/releases?per_page=15" 2>/dev/null \
    | grep -o '"browser_download_url": *"[^"]*"' | cut -d'"' -f4 | grep -E "$2" | awk 'NR==1' || true)"
  if [ -z "$u" ]; then
    local t
    for t in $(curl -fsSL "https://github.com/$1/releases.atom" 2>/dev/null | grep -o '/releases/tag/[^"<]*' | sed 's#.*/releases/tag/##' | awk '!s[$0]++' | head -6 || true); do
      u="$(curl -fsSL "https://github.com/$1/releases/expanded_assets/$t" 2>/dev/null \
        | grep -o "href=\"/$1/releases/download/$t/[^\"]*\"" | sed 's/^href="//; s/"$//' | sed 's#^#https://github.com#' \
        | grep -E "$2" | awk 'NR==1' || true)"
      [ -n "$u" ] && break
    done
  fi
  printf '%s\n' "$u"
}

# ---------- 1. system packages ----------
say "Installing system packages (Vulkan driver, bubblewrap sandbox)"
SUDO=""; if [ "$(id -u)" != 0 ]; then command -v sudo >/dev/null && SUDO="sudo"; fi
if command -v apt-get >/dev/null; then
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq mesa-vulkan-drivers libvulkan1 vulkan-tools libgomp1 bubblewrap curl tar unzip xz-utils >/dev/null
elif command -v dnf >/dev/null; then
  $SUDO dnf install -y -q mesa-vulkan-drivers vulkan-loader vulkan-tools libgomp bubblewrap curl tar unzip xz
elif command -v pacman >/dev/null; then
  $SUDO pacman -S --needed --noconfirm vulkan-radeon vulkan-icd-loader vulkan-tools bubblewrap curl tar unzip xz
else
  warn "Unknown package manager: install the Mesa RADV Vulkan driver, bubblewrap, curl, tar, unzip and xz yourself."
fi
if command -v vulkaninfo >/dev/null; then
  GPU="$(vulkaninfo --summary 2>/dev/null | grep -m1 -i 'deviceName' | sed 's/.*= //' || true)"
  echo "Vulkan GPU: ${GPU:-not found}"
  case "$GPU" in *Radeon*|*AMD*) ;; *) warn "No Radeon seen by Vulkan. llama.cpp may fall back to CPU.";; esac
fi


# ---------- 2. Node.js (for Teknik Core and text to speech) ----------
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] || [ "$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  if [ ! -x "$TEKNIK_HOME/node/bin/node" ]; then
    say "Installing a private copy of Node.js 22"
    NV="$(curl -fsSL https://nodejs.org/dist/index.json | grep -o '"version":"v22[^"]*"' | head -1 | cut -d'"' -f4)"
    curl -fsSL "https://nodejs.org/dist/$NV/node-$NV-linux-x64.tar.xz" | tar -xJ -C "$TEKNIK_HOME"
    rm -rf "$TEKNIK_HOME/node"; mv "$TEKNIK_HOME/node-$NV-linux-x64" "$TEKNIK_HOME/node"
  fi
  NODE_BIN="$TEKNIK_HOME/node/bin/node"
fi
NPM_BIN="$(dirname "$NODE_BIN")/npm"
echo "node: $NODE_BIN ($("$NODE_BIN" -v))"
npm_install() { (cd "$1" && PATH="$(dirname "$NODE_BIN"):$PATH" "$NPM_BIN" install --omit=dev --silent --no-audit --no-fund); }

# ---------- 2b. the Teknik Core program (also runs the model picker and manager) ----------
say "Installing Teknik Core"
ENGINE_DIR="$TEKNIK_HOME/teknik-engine"
mkdir -p "$ENGINE_DIR/engine" "$ENGINE_DIR/hf-models"
# Every Teknik Core file listed in the Core's manifest, each checked against its sha256 (later updates use the same list).
CORE_URL="$CORE_URL" ENGINE_DIR="$ENGINE_DIR" "$NODE_BIN" -e '
  const fs = require("fs"); const path = require("path"); const crypto = require("crypto"); const e = process.env;
  (async () => {
    const m = await (await fetch(`${e.CORE_URL}/install/engine-manifest.json`)).json();
    for (const f of m.files) {
      if (!/^(teknik-engine\.js|package\.json|engine\/[\w-]+\.js|hf-models\/[\w-]+\.js)$/.test(f.dest)) throw new Error(`unexpected file ${f.dest}`);
      const r = await fetch(`${e.CORE_URL}/install/files/${encodeURIComponent(f.name)}`); if (!r.ok) throw new Error(`${f.name}: HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (crypto.createHash("sha256").update(buf).digest("hex") !== f.sha256) throw new Error(`checksum mismatch for ${f.dest}`);
      const out = path.join(e.ENGINE_DIR, f.dest); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, buf);
    }
    console.log(`Teknik Core ${m.version}: ${m.files.length} files checked`);
  })().catch((err) => { console.error(`Could not download Teknik Core: ${err.message}`); process.exit(1); });'
npm_install "$ENGINE_DIR"
export TEKNIK_HOME TEKNIK_MODELS_DIR="$MODELS_DIR"
TE() { "$NODE_BIN" "$ENGINE_DIR/teknik-engine.js" "$@"; }
# engine.json: merge (keeps settings made later with `teknik-engine`, like modelsDir or hfToken)
( umask 077; mkdir -p "$(dirname "$ENGINE_CFG")"
  CORE_URL="$CORE_URL" TOKEN="$TOKEN" NAME="$NAME" WORKSPACE="$WORKSPACE" TOOLS="$TOOLS" MODELS_DIR="$MODELS_DIR" OLD="$OLD_NODE_CFG" \
  "$NODE_BIN" -e '
    const fs = require("fs"); const f = process.argv[1]; const e = process.env;
    let cur = {}; for (const p of [e.OLD, f]) { try { cur = { ...cur, ...JSON.parse(fs.readFileSync(p, "utf8")) }; } catch {} }
    const next = { ...cur, core: e.CORE_URL, token: e.TOKEN, backend: cur.backend || "http://127.0.0.1:8080", name: e.NAME,
      workspace: e.WORKSPACE, tools: e.TOOLS === "true", modelsDir: e.MODELS_DIR };
    fs.writeFileSync(f, JSON.stringify(next, null, 2), { mode: 0o600 });' "$ENGINE_CFG" )

# ---------- 3. llama.cpp (Vulkan build) ----------
say "Installing llama.cpp (Vulkan)"
LLAMA_URL="$(gh_asset ggml-org/llama.cpp '/llama-b[0-9]+-bin-ubuntu-vulkan-x64\.tar\.gz$')"
TAG="$(printf '%s' "$LLAMA_URL" | grep -o '/download/b[0-9]*/' | cut -d/ -f3 || true)"
if [ -z "$TAG" ] && [ -f "$TEKNIK_HOME/llama.cpp/.tag" ]; then
  TAG="$(cat "$TEKNIK_HOME/llama.cpp/.tag")"; warn "Could not reach GitHub to check for a newer llama.cpp; keeping $TAG."
fi
[ -n "$TAG" ] || { echo "Could not find a llama.cpp release (GitHub unreachable or rate-limited; try again in a few minutes)"; exit 1; }
if [ ! -f "$TEKNIK_HOME/llama.cpp/.tag" ] || [ "$(cat "$TEKNIK_HOME/llama.cpp/.tag")" != "$TAG" ]; then
  rm -rf "$TEKNIK_HOME/llama.cpp"; mkdir -p "$TEKNIK_HOME/llama.cpp"
  curl -fL --retry 3 --progress-bar "$LLAMA_URL" | tar -xz -C "$TEKNIK_HOME/llama.cpp"
  echo "$TAG" > "$TEKNIK_HOME/llama.cpp/.tag"
fi
LLAMA_SERVER="$(find "$TEKNIK_HOME/llama.cpp" -type f -name llama-server | awk 'NR==1')"
[ -x "$LLAMA_SERVER" ] || { echo "llama-server not found in the release"; exit 1; }
echo "llama.cpp $TAG: $LLAMA_SERVER"

# ---------- 4. llama-swap (loads models on demand) ----------
say "Installing llama-swap"
LS_URL="$(gh_asset mostlygeek/llama-swap '/llama-swap_[0-9.]+_linux_amd64\.tar\.gz$')"
LS_TAG="$(printf '%s' "$LS_URL" | grep -o '/download/[^/]*/' | cut -d/ -f3 || true)"
if [ -n "$LS_URL" ]; then
  curl -fL --retry 3 --progress-bar "$LS_URL" | tar -xz -C "$TEKNIK_HOME/bin" llama-swap
elif [ -x "$TEKNIK_HOME/bin/llama-swap" ]; then
  LS_TAG="(kept)"; warn "Could not reach GitHub to check for a newer llama-swap; keeping the installed one."
else
  echo "Could not find a llama-swap release (GitHub unreachable or rate-limited; try again in a few minutes)"; exit 1
fi
echo "llama-swap $LS_TAG"

# ---------- 5. downloads ----------
HF="https://huggingface.co"
fetch() { # repo path-in-repo [local-name]
  local out="$MODELS_DIR/${3:-$(basename "$2")}"
  if [ -f "$out" ] && [ ! -f "$out.part" ]; then echo "have $(basename "$out")"; return; fi
  # Already in the previous models folder (the picker moved new downloads elsewhere): link it, never copy.
  local prev="${FIRST_MODELS_DIR:-$MODELS_DIR}/${3:-$(basename "$2")}"
  if [ "$prev" != "$out" ] && [ -f "$prev" ] && [ ! -f "$prev.part" ]; then
    mkdir -p "$(dirname "$out")"; ln "$prev" "$out" 2>/dev/null || ln -s "$prev" "$out"; echo "have $(basename "$out") (from $(dirname "$prev"))"; return
  fi
  echo "downloading $(basename "$out")"
  mkdir -p "$(dirname "$out")"; touch "$out.part"
  curl -fL -C - --retry 5 --progress-bar -o "$out" "$HF/$1/resolve/main/$2?download=true"
  rm -f "$out.part"
}
# Language models: the picker (or the flags) decides, Teknik Core downloads them (resumable, sha256-checked)
# into its model store and points the roles (Main, Coder, Quick) at them.
CHOICES="$HOME/.config/teknik/install-choices.json"
if [ "$SKIP_MODELS" = 0 ]; then
  SETUP_ARGS=(--out "$CHOICES")
  [ -n "$MODELS" ] && SETUP_ARGS+=(--models "$MODELS")
  [ ${#PICKS[@]} -gt 0 ] && SETUP_ARGS+=("${PICKS[@]}")
  [ "$VOICE" = 1 ] && SETUP_ARGS+=(--voice)
  [ "$IMAGES" = 1 ] && SETUP_ARGS+=(--images)
  if [ -z "$IMAGE_MODEL" ]; then [ -f "$MODELS_DIR/image/Chroma1-HD-Q4_K_M.gguf" ] && IMAGE_MODEL=chroma || IMAGE_MODEL=zimage; fi
  SETUP_ARGS+=(--image-model "$IMAGE_MODEL")
  if [ "$CHOSEN" = 0 ] && { [ "$ASSUME_YES" = 1 ] || ! { : < /dev/tty; } 2>/dev/null; }; then SETUP_ARGS+=(--defaults); fi
  [ "$CHOSEN" = 0 ] && [ "$ASSUME_YES" = 0 ] && say "Choose your models"
  set +e; TE models setup "${SETUP_ARGS[@]}"; rc=$?; set -e
  [ "$rc" = 3 ] && { echo "Nothing installed."; exit 0; }
  [ "$rc" = 0 ] || { echo "The model picker failed (see above)."; exit 1; }
  VOICE="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).voice ? 1 : 0' "$CHOICES")"
  IMAGES="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).images ? 1 : 0' "$CHOICES")"
  IMAGE_MODEL="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).imageModel || "zimage"' "$CHOICES")"
  PICKED_DIR="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).modelsDir || ""' "$CHOICES")"
  if [ -n "$PICKED_DIR" ]; then FIRST_MODELS_DIR="$MODELS_DIR"; MODELS_DIR="$PICKED_DIR"; export TEKNIK_MODELS_DIR="$MODELS_DIR"; mkdir -p "$MODELS_DIR"; fi
  PICKED_NAME="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).name || ""' "$CHOICES")"
  if [ -n "$PICKED_NAME" ]; then
    # The full-screen picker already asked for the name (same screen as the models).
    NAME="$PICKED_NAME"
    TE_NAME="$NAME" "$NODE_BIN" -e 'const fs=require("fs");const f=process.argv[1];const c=JSON.parse(fs.readFileSync(f,"utf8"));c.name=process.env.TE_NAME;fs.writeFileSync(f,JSON.stringify(c,null,2),{mode:0o600})' "$ENGINE_CFG"
  elif [ "$CHOSEN" = 0 ] && [ "$ASSUME_YES" = 0 ] && { : < /dev/tty; } 2>/dev/null; then
    printf '  Name for this computer in Teknik [%s]: ' "$NAME"; IFS= read -r n < /dev/tty || n=""; [ -n "$n" ] && NAME="$n"
    TE_NAME="$NAME" "$NODE_BIN" -e 'const fs=require("fs");const f=process.argv[1];const c=JSON.parse(fs.readFileSync(f,"utf8"));c.name=process.env.TE_NAME;fs.writeFileSync(f,JSON.stringify(c,null,2),{mode:0o600})' "$ENGINE_CFG"
  fi
  say "Downloading your models into $MODELS_DIR (this is the long part)"
  TE models install --choices "$CHOICES" --no-restart
fi

# ---------- 6. voice: whisper.cpp (speech to text) + Kokoro (text to speech), both on the CPU ----------
# CPU on purpose: they stay loaded next to the language model instead of swapping it out of VRAM.
if [ "$VOICE" = 1 ]; then
  say "Installing speech to text (whisper.cpp server)"
  W_URL="$(gh_asset ggml-org/whisper.cpp '/whisper-bin-ubuntu-x64\.tar\.gz$')"
  [ -n "$W_URL" ] || { echo "Could not find a whisper.cpp Linux release"; exit 1; }
  if [ ! -f "$TEKNIK_HOME/whisper/.url" ] || [ "$(cat "$TEKNIK_HOME/whisper/.url")" != "$W_URL" ]; then
    rm -rf "$TEKNIK_HOME/whisper"; mkdir -p "$TEKNIK_HOME/whisper"
    curl -fL --progress-bar "$W_URL" | tar -xz -C "$TEKNIK_HOME/whisper" --strip-components=1
    echo "$W_URL" > "$TEKNIK_HOME/whisper/.url"
  fi
  [ -x "$TEKNIK_HOME/whisper/whisper-server" ] || { echo "whisper-server missing from $W_URL"; exit 1; }
  [ "$SKIP_MODELS" = 0 ] && fetch ggerganov/whisper.cpp ggml-large-v3-turbo-q5_0.bin whisper/ggml-large-v3-turbo-q5_0.bin

  say "Installing text to speech (Kokoro)"
  mkdir -p "$TEKNIK_HOME/tts"
  curl -fsSL "$CORE_URL/install/files/teknik-tts.js"    -o "$TEKNIK_HOME/tts/teknik-tts.js"
  curl -fsSL "$CORE_URL/install/files/tts-package.json" -o "$TEKNIK_HOME/tts/package.json"
  npm_install "$TEKNIK_HOME/tts"
  # Download the Kokoro weights now so the first request is fast.
  if [ "$SKIP_MODELS" = 0 ]; then
    (cd "$TEKNIK_HOME/tts" && "$NODE_BIN" -e "
      import('kokoro-js').then(async ({KokoroTTS}) => {
        const {env} = await import('@huggingface/transformers'); env.cacheDir = process.argv[1];
        await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {dtype:'q8', device:'cpu'});
        console.log('Kokoro ready');
      }).catch((e) => { console.error(e.message); process.exit(1); });" "$MODELS_DIR/kokoro") \
      || warn "Kokoro download failed; it will retry on first use."
  fi
fi

# ---------- 7. images: stable-diffusion.cpp server (Vulkan) + Z-Image Turbo ----------
if [ "$IMAGES" = 1 ]; then
  say "Installing image generation (stable-diffusion.cpp, Vulkan)"
  SD_URL="$(gh_asset leejet/stable-diffusion.cpp 'Linux-Ubuntu-24\.04-x86_64-vulkan\.zip$')"
  [ -n "$SD_URL" ] || { echo "Could not find a stable-diffusion.cpp Vulkan release"; exit 1; }
  if [ ! -f "$TEKNIK_HOME/sd/.url" ] || [ "$(cat "$TEKNIK_HOME/sd/.url")" != "$SD_URL" ]; then
    rm -rf "$TEKNIK_HOME/sd"; mkdir -p "$TEKNIK_HOME/sd"
    curl -fL --progress-bar -o "$TEKNIK_HOME/sd/sd.zip" "$SD_URL"
    unzip -q -o "$TEKNIK_HOME/sd/sd.zip" -d "$TEKNIK_HOME/sd" && rm -f "$TEKNIK_HOME/sd/sd.zip"
    echo "$SD_URL" > "$TEKNIK_HOME/sd/.url"
  fi
  SD_SERVER="$(find "$TEKNIK_HOME/sd" -type f -name sd-server | awk 'NR==1')"
  [ -n "$SD_SERVER" ] || { echo "sd-server missing from $SD_URL"; exit 1; }
  chmod +x "$SD_SERVER"
  if [ "$SKIP_MODELS" = 0 ]; then
    fetch Comfy-Org/z_image_turbo split_files/vae/ae.safetensors image/ae.safetensors   # Flux VAE, used by both
    if [ "${IMAGE_MODEL:-zimage}" = chroma ]; then
      fetch silveroxides/Chroma1-HD-GGUF Chroma1-HD-Q4_K_M.gguf image/Chroma1-HD-Q4_K_M.gguf
      fetch city96/t5-v1_1-xxl-encoder-gguf t5-v1_1-xxl-encoder-Q5_K_M.gguf image/t5-v1_1-xxl-encoder-Q5_K_M.gguf
    else
      fetch leejet/Z-Image-Turbo-GGUF z_image_turbo-Q4_K.gguf image/z_image_turbo-Q4_K.gguf
      fetch unsloth/Qwen3-4B-Instruct-2507-GGUF Qwen3-4B-Instruct-2507-Q4_K_M.gguf image/Qwen3-4B-Instruct-2507-Q4_K_M.gguf
    fi
  fi
fi

# ---------- 8. llama-swap config (built from whatever is installed) ----------
# Tuned for a 16 GB Radeon + 64 GB RAM. --n-cpu-moe keeps that many layers' experts in RAM:
# raise it if you run out of VRAM, lower it for more speed.
say "Writing llama-swap config"
CONF="$HOME/.config/teknik/llama-swap.yaml"
EXTRAS="$HOME/.config/teknik/llama-swap.extras.yaml"
GPU_MEMBERS=(); CPU_MEMBERS=()
THREADS="$(( $(nproc) / 2 ))"; [ "$THREADS" -ge 1 ] || THREADS=1
SD_SERVER="$(find "$TEKNIK_HOME/sd" -type f -name sd-server 2>/dev/null | awk 'NR==1' || true)"
M="$MODELS_DIR"
# Chroma needs its DiT mask off; the flag name changed between stable-diffusion.cpp versions.
SD_CHROMA_FLAG=""
if [ -n "$SD_SERVER" ]; then
  SD_HELP="$(LD_LIBRARY_PATH="$(dirname "$SD_SERVER")" "$SD_SERVER" --help 2>&1 || true)"
  if printf '%s' "$SD_HELP" | grep -q -- '--model-args'; then SD_CHROMA_FLAG="--model-args chroma_use_dit_mask=false"
  elif printf '%s' "$SD_HELP" | grep -q -- '--chroma-disable-dit-mask'; then SD_CHROMA_FLAG="--chroma-disable-dit-mask"; fi
fi
# Voice and image servers (the language models come from Teknik Core's model store).
{
  if [ -z "$IMAGE_MODEL" ]; then [ -f "$M/image/Chroma1-HD-Q4_K_M.gguf" ] && IMAGE_MODEL=chroma || IMAGE_MODEL=zimage; fi
  if [ -n "$SD_SERVER" ] && [ "$IMAGE_MODEL" = chroma ] && [ -f "$M/image/Chroma1-HD-Q4_K_M.gguf" ] && [ -f "$M/image/t5-v1_1-xxl-encoder-Q5_K_M.gguf" ] && [ -f "$M/image/ae.safetensors" ]; then GPU_MEMBERS+=(image); cat <<EOF
  "image":
    proxy: http://127.0.0.1:\${PORT}
    checkEndpoint: /v1/models
    env:
      - "LD_LIBRARY_PATH=$(dirname "$SD_SERVER")"
    cmd: >
      $SD_SERVER --listen-ip 127.0.0.1 --listen-port \${PORT}
      --model-dir $M/image
      --diffusion-model $M/image/Chroma1-HD-Q4_K_M.gguf
      --t5xxl $M/image/t5-v1_1-xxl-encoder-Q5_K_M.gguf
      --vae $M/image/ae.safetensors
      --cfg-scale 4.0 --steps 26 --sampling-method euler --vae-tiling --clip-on-cpu
      $SD_CHROMA_FLAG
EOF
  elif [ -n "$SD_SERVER" ] && [ -f "$M/image/z_image_turbo-Q4_K.gguf" ] && [ -f "$M/image/Qwen3-4B-Instruct-2507-Q4_K_M.gguf" ] && [ -f "$M/image/ae.safetensors" ]; then GPU_MEMBERS+=(image); cat <<EOF
  "image":
    proxy: http://127.0.0.1:\${PORT}
    checkEndpoint: /v1/models
    env:
      - "LD_LIBRARY_PATH=$(dirname "$SD_SERVER")"
    cmd: >
      $SD_SERVER --listen-ip 127.0.0.1 --listen-port \${PORT}
      --model-dir $M/image
      --diffusion-model $M/image/z_image_turbo-Q4_K.gguf
      --llm $M/image/Qwen3-4B-Instruct-2507-Q4_K_M.gguf
      --vae $M/image/ae.safetensors
      --cfg-scale 1.0 --steps 9 --sampling-method euler --vae-tiling
EOF
  fi
  if [ -x "$TEKNIK_HOME/whisper/whisper-server" ] && [ -f "$M/whisper/ggml-large-v3-turbo-q5_0.bin" ]; then CPU_MEMBERS+=(whisper); cat <<EOF
  "whisper":
    proxy: http://127.0.0.1:\${PORT}
    env:
      - "LD_LIBRARY_PATH=$TEKNIK_HOME/whisper"
    cmd: >
      $TEKNIK_HOME/whisper/whisper-server --host 127.0.0.1 --port \${PORT}
      -m $M/whisper/ggml-large-v3-turbo-q5_0.bin
      --inference-path /v1/audio/transcriptions -t $THREADS
EOF
  fi
  if [ -f "$TEKNIK_HOME/tts/teknik-tts.js" ] && [ -d "$TEKNIK_HOME/tts/node_modules/kokoro-js" ]; then CPU_MEMBERS+=(tts); cat <<EOF
  "tts":
    proxy: http://127.0.0.1:\${PORT}
    cmd: >
      $NODE_BIN $TEKNIK_HOME/tts/teknik-tts.js --host 127.0.0.1 --port \${PORT}
      --cache $M/kokoro
EOF
  fi
} > "$EXTRAS"
J() { local out="" x; for x in "$@"; do out="$out${out:+,}\"$x\""; done; echo "[$out]"; }
echo "{\"gpu\": $(J "${GPU_MEMBERS[@]}"), \"cpu\": $(J "${CPU_MEMBERS[@]}")}" > "$HOME/.config/teknik/llama-swap.extras.json"
LLAMA_SERVER="$LLAMA_SERVER" "$NODE_BIN" -e 'const fs=require("fs");const f=process.argv[1];const c=JSON.parse(fs.readFileSync(f,"utf8"));c.llamaServer=process.env.LLAMA_SERVER;fs.writeFileSync(f,JSON.stringify(c,null,2),{mode:0o600})' "$ENGINE_CFG"
TE models rescan >/dev/null || true
TE models apply --no-restart >/dev/null
echo "$(TE models list | head -1)"
if grep -q '^  "' "$CONF"; then
  "$TEKNIK_HOME/bin/llama-swap" -config "$CONF" -validate || warn "llama-swap says the config has a problem (see above)."
else
  warn "No models yet, so llama-swap has nothing to serve. Add one with: teknik-core models"
fi

# ---------- 10. services ----------
if [ "$SERVICES" = 1 ]; then
  say "Creating systemd user services"
  UD="$HOME/.config/systemd/user"; mkdir -p "$UD"
  cat > "$UD/teknik-llama-swap.service" <<EOF
[Unit]
Description=Teknik AI model server (llama-swap + llama.cpp Vulkan)
After=network-online.target

[Service]
ExecStart=$TEKNIK_HOME/bin/llama-swap --config $CONF --listen 127.0.0.1:8080
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
  # Older installs ran as teknik-node.service, then teknik-engine.service: stop and remove those so only
  # one copy runs (config files keep their names and are still read).
  for old in teknik-node.service teknik-engine.service; do
    if [ -f "$UD/$old" ]; then
      systemctl --user disable --now "$old" 2>/dev/null || true
      rm -f "$UD/$old"
      echo "Replaced the old $old with teknik-core.service."
    fi
  done
  cat > "$UD/teknik-core.service" <<EOF
[Unit]
Description=Teknik Core (headless: runs this computer's models and connects it to your Teknik Core)
After=network-online.target teknik-llama-swap.service

[Service]
ExecStart=$NODE_BIN $ENGINE_DIR/teknik-engine.js run
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable teknik-llama-swap.service teknik-core.service
  systemctl --user restart teknik-llama-swap.service teknik-core.service
  # Keep running after you log out / before you log in.
  if [ -n "$SUDO" ] || [ "$(id -u)" = 0 ]; then $SUDO loginctl enable-linger "$USER" || true; fi
  sleep 3
  systemctl --user --no-pager --lines=5 status teknik-core.service || true
fi

# `teknik-core` on the PATH (models, update, health checks and more); `teknik-engine` stays as the old name.
mkdir -p "$HOME/.local/bin"
for cmd in teknik-core teknik-engine; do
cat > "$HOME/.local/bin/$cmd" <<WRAP
#!/usr/bin/env bash
export TEKNIK_HOME="$TEKNIK_HOME"
exec "$NODE_BIN" "$ENGINE_DIR/teknik-engine.js" "\$@"
WRAP
chmod 755 "$HOME/.local/bin/$cmd"
done
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) warn "Add ~/.local/bin to your PATH to use the teknik-core command (or run $HOME/.local/bin/teknik-core).";; esac

say "Done"
cat <<EOF
This computer now runs Teknik Core and has joined your Teknik Core. Check it:
  teknik-core status                           (versions, services, GPU, connection)
  journalctl --user -u teknik-core -f          (connection + tool log)
  journalctl --user -u teknik-llama-swap -f    (model loading)
  curl -s http://127.0.0.1:8080/v1/models      (local models)
Config: $CONF and $ENGINE_CFG
AI tools can only touch: $WORKSPACE
Manage models (swap, edit, replace with any Hugging Face model, delete): teknik-core models
Add voice or images later: rerun this installer
EOF
