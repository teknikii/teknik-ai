#!/usr/bin/env bash
# Teknik Engine installer (command-line way; the Teknik Core desktop app does the same with buttons).
# Sets up: llama.cpp (Vulkan, for AMD GPUs), llama-swap, the models, and the Teknik Engine service,
# which connects this computer to your Teknik Core so every Teknik app can use its GPU and tools.
#
#   curl -fsSL __TEKNIK_CORE_URL__/install/engine.sh | bash -s -- --token tn_xxx [--all]
#   (the old address /install/node.sh serves the same script)
#
# Options:
#   --token TOKEN        Engine token from your Core (required on first install; later runs reuse the saved one)
#   --models LIST        comma list of: main,coder,fast   (default: main,fast)
#   --voice              speech to text (whisper.cpp, CPU) + text to speech (Kokoro, CPU)
#   --images             image generation (stable-diffusion.cpp Vulkan + Z-Image Turbo)
#   --all                main,coder,fast + --voice + --images
#   --name NAME          how this Engine shows up in your Core (default: hostname)
#   --workspace DIR      the only folder AI tools may touch (default: ~/TeknikWork)
#   --no-tools           do not let the AI run shell commands or touch files on this computer
#   --models-dir DIR     where the model files go (default: ~/.local/share/teknik/models)
#   --skip-models        install everything but download no models
#   --yes                no questions: use the defaults (Main + Quick) unless flags say otherwise
#   With no model flags the installer shows your GPU, RAM and disk and asks what to install.
#   --no-services        do not create/start systemd user services
# Re-running is safe: finished downloads are kept, the config is rebuilt from what is installed.
set -euo pipefail

CORE_URL="__TEKNIK_CORE_URL__"
TOKEN=""; MODELS="main,fast"; NAME="$(hostname)"; SKIP_MODELS=0; SERVICES=1
VOICE=0; IMAGES=0; TOOLS=true; CHOSEN=0; ASSUME_YES=0
TEKNIK_HOME="${TEKNIK_HOME:-$HOME/.local/share/teknik}"
MODELS_DIR="$TEKNIK_HOME/models"
WORKSPACE="$HOME/TeknikWork"
ENGINE_CFG="$HOME/.config/teknik/engine.json"
OLD_NODE_CFG="$HOME/.config/teknik/node.json"   # before the Teknik Engine rename

while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="$2"; shift 2;;
    --models) MODELS="$2"; CHOSEN=1; shift 2;;
    --voice) VOICE=1; CHOSEN=1; shift;;
    --images) IMAGES=1; CHOSEN=1; shift;;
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
for f in "$ENGINE_CFG" "$OLD_NODE_CFG"; do
  if [ -z "$TOKEN" ] && [ -f "$f" ]; then TOKEN="$(grep -o '"token": *"[^"]*"' "$f" | cut -d'"' -f4 || true)"; fi
done
[ -n "$TOKEN" ] || { echo "Missing --token (make one in Teknik: Settings > Install, or on the server: node bin/teknik.js engine-token create home-pc)"; exit 1; }
[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || { echo "This installer is for x86_64 Linux."; exit 1; }
mkdir -p "$TEKNIK_HOME" "$MODELS_DIR" "$HOME/.config/teknik" "$TEKNIK_HOME/bin"
WORKSPACE="$(mkdir -p "$WORKSPACE" && cd "$WORKSPACE" && pwd)"
GH_API="https://api.github.com/repos"

# Latest release asset URL whose name matches a regex (looks through recent releases, newest first).
gh_asset() { # repo regex
  curl -fsSL "$GH_API/$1/releases?per_page=15" \
    | grep -o '"browser_download_url": *"[^"]*"' | cut -d'"' -f4 | grep -E "$2" | awk 'NR==1' || true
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

# ---------- 1b. let the person choose what to install ----------
# Asked only in a terminal and only when no model flags were given (curl | bash still works: we read /dev/tty).
vram_gb() {
  local b=0 f
  for f in /sys/class/drm/card*/device/mem_info_vram_total; do [ -r "$f" ] && b=$(( $(cat "$f") > b ? $(cat "$f") : b )); done
  if [ "$b" -gt 0 ]; then echo $(( b / 1073741824 )); return; fi
  if command -v nvidia-smi >/dev/null; then nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | sort -n | tail -1 | awk '{print int($1/1024)}'; return; fi
  echo 0
}
pick_install() {
  local vram ram disk gpu_name
  vram="$(vram_gb)"; ram=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1048576 ))
  disk=$(( $(df -Pk "$MODELS_DIR" | awk 'NR==2 {print $4}') / 1048576 ))
  gpu_name="${GPU:-no GPU found (models will run on the CPU, slowly)}"
  # id | label | what | size GB (x10 for integer math) | needs VRAM GB for "fits fully"
  local -a ids=(main coder fast voice images)
  local -a names=("Main   (Qwen3 VL 30B)" "Coder  (Qwen3 Coder 30B)" "Quick  (gpt-oss 20B)" "Voice  (Whisper + Kokoro)" "Images (Z-Image Turbo)")
  local -a what=("everyday chat, reads images" "coding, for Teknik Code" "fast short answers" "talk and listen; runs on the CPU" "make pictures")
  local -a size10=(196 186 121 9 67)
  local -a need=(20 19 13 0 8)
  local -a on=(1 0 1 0 0)
  while true; do
    printf '\n\033[1mYour computer:\033[0m %s, %s GB GPU memory, %s GB RAM, %s GB free disk\n\n' "$gpu_name" "$vram" "$ram" "$disk"
    local total=0 k fit
    for k in 0 1 2 3 4; do
      if [ "${need[$k]}" = 0 ]; then fit="CPU"
      elif [ "$vram" -ge "${need[$k]}" ]; then fit="fits on your GPU"
      elif [ $(( vram + ram )) -ge "${need[$k]}" ] && [ "$vram" -ge 8 ]; then fit="GPU + RAM (fast, MoE)"
      elif [ "$ram" -ge "${need[$k]}" ]; then fit="CPU only (slow)"
      else fit="too big for this computer"; fi
      [ "${on[$k]}" = 1 ] && total=$(( total + size10[k] ))
      printf '  [%s] %d  %-27s %5s GB  %-34s %s\n' "$([ "${on[$k]}" = 1 ] && echo x || echo ' ')" $((k+1)) "${names[$k]}" "$(awk "BEGIN{printf \"%.1f\", ${size10[$k]}/10}")" "${what[$k]}" "$fit"
    done
    printf '\n  Download: \033[1m%s GB\033[0m' "$(awk "BEGIN{printf \"%.1f\", $total/10}")"
    [ $(( total / 10 )) -ge "$disk" ] && printf '  \033[1;31m(more than your free disk)\033[0m'
    printf '\n  Type numbers to switch items on/off (for example: 2 4), Enter to continue, q to quit: '
    local ans; IFS= read -r ans < /dev/tty || ans=""
    case "$ans" in
      q|Q) echo "Nothing installed."; exit 0;;
      "") break;;
      *) for k in $ans; do case "$k" in [1-5]) on[$((k-1))]=$(( 1 - on[$((k-1))] ));; esac; done;;
    esac
  done
  local m=""; for k in 0 1 2; do [ "${on[$k]}" = 1 ] && m="${m:+$m,}${ids[$k]}"; done
  MODELS="${m:-none}"; VOICE="${on[3]}"; IMAGES="${on[4]}"
  [ "$MODELS" = none ] && [ "$VOICE" = 0 ] && [ "$IMAGES" = 0 ] && SKIP_MODELS=1
  printf '  Name for this computer in Teknik [%s]: ' "$NAME"; local n; IFS= read -r n < /dev/tty || n=""; [ -n "$n" ] && NAME="$n"
  echo "  Installing: models=${MODELS} voice=$([ "$VOICE" = 1 ] && echo yes || echo no) images=$([ "$IMAGES" = 1 ] && echo yes || echo no), name=$NAME"
}
if [ "$CHOSEN" = 0 ] && [ "$ASSUME_YES" = 0 ] && [ -r /dev/tty ] && { : < /dev/tty; } 2>/dev/null; then
  say "Choose what to install"
  pick_install
fi

# Ubuntu 23.10+ blocks unprivileged user namespaces unless an AppArmor profile allows the program.
# bubblewrap needs them, so give /usr/bin/bwrap that permission (the same fix Ubuntu documents).
if [ "$TOOLS" = true ] && command -v bwrap >/dev/null \
   && [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ] \
   && ! bwrap --ro-bind / / true 2>/dev/null; then
  say "Allowing bubblewrap to create its sandbox (AppArmor profile)"
  BWRAP_BIN="$(command -v bwrap)"
  $SUDO tee /etc/apparmor.d/teknik-bwrap >/dev/null <<EOF
abi <abi/4.0>,
include <tunables/global>

profile teknik-bwrap $BWRAP_BIN flags=(unconfined) {
  userns,
  include if exists <local/teknik-bwrap>
}
EOF
  $SUDO apparmor_parser -r /etc/apparmor.d/teknik-bwrap || warn "Could not load the AppArmor profile; shell tools will run without a sandbox."
fi
if [ "$TOOLS" = true ]; then
  if command -v bwrap >/dev/null && bwrap --ro-bind / / true 2>/dev/null; then echo "sandbox: bubblewrap works"
  else warn "bubblewrap is not usable here: AI shell commands will run WITHOUT a sandbox (still limited to approved commands)."; fi
fi

# ---------- 2. Node.js (for the Teknik Engine and text to speech) ----------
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

# ---------- 3. llama.cpp (Vulkan build) ----------
say "Installing llama.cpp (Vulkan)"
TAG="$(curl -fsSL "$GH_API/ggml-org/llama.cpp/releases?per_page=10" | grep -o '"tag_name": *"b[0-9]*"' | head -1 | grep -o 'b[0-9]*')"
[ -n "$TAG" ] || { echo "Could not find a llama.cpp release"; exit 1; }
if [ ! -f "$TEKNIK_HOME/llama.cpp/.tag" ] || [ "$(cat "$TEKNIK_HOME/llama.cpp/.tag")" != "$TAG" ]; then
  rm -rf "$TEKNIK_HOME/llama.cpp"; mkdir -p "$TEKNIK_HOME/llama.cpp"
  curl -fL --progress-bar "https://github.com/ggml-org/llama.cpp/releases/download/$TAG/llama-$TAG-bin-ubuntu-vulkan-x64.tar.gz" \
    | tar -xz -C "$TEKNIK_HOME/llama.cpp"
  echo "$TAG" > "$TEKNIK_HOME/llama.cpp/.tag"
fi
LLAMA_SERVER="$(find "$TEKNIK_HOME/llama.cpp" -type f -name llama-server | awk 'NR==1')"
[ -x "$LLAMA_SERVER" ] || { echo "llama-server not found in the release"; exit 1; }
echo "llama.cpp $TAG: $LLAMA_SERVER"

# ---------- 4. llama-swap (loads models on demand) ----------
say "Installing llama-swap"
LS_TAG="$(curl -fsSL "$GH_API/mostlygeek/llama-swap/releases/latest" | grep -o '"tag_name": *"[^"]*"' | head -1 | cut -d'"' -f4)"
LS_VER="${LS_TAG#v}"
curl -fL --progress-bar "https://github.com/mostlygeek/llama-swap/releases/download/$LS_TAG/llama-swap_${LS_VER}_linux_amd64.tar.gz" \
  | tar -xz -C "$TEKNIK_HOME/bin" llama-swap
echo "llama-swap $LS_TAG"

# ---------- 5. downloads ----------
HF="https://huggingface.co"
fetch() { # repo path-in-repo [local-name]
  local out="$MODELS_DIR/${3:-$(basename "$2")}"
  if [ -f "$out" ] && [ ! -f "$out.part" ]; then echo "have $(basename "$out")"; return; fi
  echo "downloading $(basename "$out")"
  mkdir -p "$(dirname "$out")"; touch "$out.part"
  curl -fL -C - --retry 5 --progress-bar -o "$out" "$HF/$1/resolve/main/$2?download=true"
  rm -f "$out.part"
}
want() { case ",$MODELS," in *",$1,"*) return 0;; *) return 1;; esac; }
if [ "$SKIP_MODELS" = 0 ]; then
  say "Downloading language models into $MODELS_DIR (this is the long part)"
  want main  && { fetch unsloth/Qwen3-VL-30B-A3B-Instruct-GGUF Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf; fetch unsloth/Qwen3-VL-30B-A3B-Instruct-GGUF mmproj-F16.gguf; }
  want coder && fetch unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf
  want fast  && fetch ggml-org/gpt-oss-20b-GGUF gpt-oss-20b-MXFP4.gguf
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
    fetch leejet/Z-Image-Turbo-GGUF z_image_turbo-Q4_K.gguf image/z_image_turbo-Q4_K.gguf
    fetch unsloth/Qwen3-4B-Instruct-2507-GGUF Qwen3-4B-Instruct-2507-Q4_K_M.gguf image/Qwen3-4B-Instruct-2507-Q4_K_M.gguf
    fetch Comfy-Org/z_image_turbo split_files/vae/ae.safetensors image/ae.safetensors
  fi
fi

# ---------- 8. llama-swap config (built from whatever is installed) ----------
# Tuned for a 16 GB Radeon + 64 GB RAM. --n-cpu-moe keeps that many layers' experts in RAM:
# raise it if you run out of VRAM, lower it for more speed.
say "Writing llama-swap config"
CONF="$HOME/.config/teknik/llama-swap.yaml"
GPU_MEMBERS=(); CPU_MEMBERS=()
THREADS="$(( $(nproc) / 2 ))"; [ "$THREADS" -ge 1 ] || THREADS=1
SD_SERVER="$(find "$TEKNIK_HOME/sd" -type f -name sd-server 2>/dev/null | awk 'NR==1' || true)"
M="$MODELS_DIR"
{
  echo "# Teknik AI models. Generated by the installer; edit freely, then: systemctl --user restart teknik-llama-swap"
  echo "healthCheckTimeout: 600"
  echo "models:"
  if [ -f "$M/Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf" ]; then GPU_MEMBERS+=(main); cat <<EOF
  "main":
    proxy: http://127.0.0.1:\${PORT}
    cmd: >
      $LLAMA_SERVER --host 127.0.0.1 --port \${PORT}
      -m $M/Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf
      --mmproj $M/mmproj-F16.gguf
      -ngl 99 --n-cpu-moe 18 -c 32768 -ctk q8_0 -ctv q8_0 --jinja
EOF
  fi
  if [ -f "$M/Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf" ]; then GPU_MEMBERS+=(coder); cat <<EOF
  "coder":
    proxy: http://127.0.0.1:\${PORT}
    cmd: >
      $LLAMA_SERVER --host 127.0.0.1 --port \${PORT}
      -m $M/Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf
      -ngl 99 --n-cpu-moe 20 -c 65536 -ctk q8_0 -ctv q8_0 --jinja
EOF
  fi
  if [ -f "$M/gpt-oss-20b-MXFP4.gguf" ]; then GPU_MEMBERS+=(fast); cat <<EOF
  "fast":
    proxy: http://127.0.0.1:\${PORT}
    cmd: >
      $LLAMA_SERVER --host 127.0.0.1 --port \${PORT}
      -m $M/gpt-oss-20b-MXFP4.gguf
      -ngl 99 -c 32768 --jinja
EOF
  fi
  if [ -n "$SD_SERVER" ] && [ -f "$M/image/z_image_turbo-Q4_K.gguf" ] && [ -f "$M/image/Qwen3-4B-Instruct-2507-Q4_K_M.gguf" ] && [ -f "$M/image/ae.safetensors" ]; then GPU_MEMBERS+=(image); cat <<EOF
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
  # GPU models swap with each other (one at a time in VRAM); CPU voice models stay loaded beside them.
  if [ ${#GPU_MEMBERS[@]} -gt 0 ] || [ ${#CPU_MEMBERS[@]} -gt 0 ]; then
    echo "routing:"
    echo "  router:"
    echo "    use: group"
    echo "    settings:"
    echo "      groups:"
    if [ ${#GPU_MEMBERS[@]} -gt 0 ]; then
      echo "        \"gpu\":"
      echo "          swap: true"
      echo "          exclusive: false"
      echo "          members:"
      for x in "${GPU_MEMBERS[@]}"; do echo "            - \"$x\""; done
    fi
    if [ ${#CPU_MEMBERS[@]} -gt 0 ]; then
      echo "        \"cpu\":"
      echo "          swap: false"
      echo "          exclusive: false"
      echo "          persistent: true"
      echo "          members:"
      for x in "${CPU_MEMBERS[@]}"; do echo "            - \"$x\""; done
    fi
  fi
} > "$CONF"
if [ ${#GPU_MEMBERS[@]} -eq 0 ] && [ ${#CPU_MEMBERS[@]} -eq 0 ]; then
  warn "No models downloaded yet, so llama-swap has nothing to serve."
else
  echo "models: ${GPU_MEMBERS[*]:-} ${CPU_MEMBERS[*]:-}"
  "$TEKNIK_HOME/bin/llama-swap" -config "$CONF" -validate || warn "llama-swap says the config has a problem (see above)."
fi

# ---------- 9. Teknik Engine ----------
say "Installing the Teknik Engine"
mkdir -p "$TEKNIK_HOME/teknik-engine"
curl -fsSL "$CORE_URL/install/files/teknik-engine.js" -o "$TEKNIK_HOME/teknik-engine/teknik-engine.js"
curl -fsSL "$CORE_URL/install/files/package.json"     -o "$TEKNIK_HOME/teknik-engine/package.json"
npm_install "$TEKNIK_HOME/teknik-engine"
( umask 077
  cat > "$ENGINE_CFG" <<EOF
{ "core": "$CORE_URL", "token": "$TOKEN", "backend": "http://127.0.0.1:8080", "name": "$NAME",
  "workspace": "$WORKSPACE", "tools": $TOOLS }
EOF
)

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
  # Before the rename the service was teknik-node.service: stop and remove it so only one Engine runs.
  if [ -f "$UD/teknik-node.service" ]; then
    systemctl --user disable --now teknik-node.service 2>/dev/null || true
    rm -f "$UD/teknik-node.service"
    echo "Replaced the old teknik-node service with teknik-engine."
  fi
  cat > "$UD/teknik-engine.service" <<EOF
[Unit]
Description=Teknik Engine (runs your models for Teknik Core)
After=network-online.target teknik-llama-swap.service

[Service]
ExecStart=$NODE_BIN $TEKNIK_HOME/teknik-engine/teknik-engine.js
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable teknik-llama-swap.service teknik-engine.service
  systemctl --user restart teknik-llama-swap.service teknik-engine.service
  # Keep running after you log out / before you log in.
  if [ -n "$SUDO" ] || [ "$(id -u)" = 0 ]; then $SUDO loginctl enable-linger "$USER" || true; fi
  sleep 3
  systemctl --user --no-pager --lines=5 status teknik-engine.service || true
fi

say "Done"
cat <<EOF
This computer now runs a Teknik Engine for your Core. Check it:
  journalctl --user -u teknik-engine -f        (connection + tool log)
  journalctl --user -u teknik-llama-swap -f    (model loading)
  curl -s http://127.0.0.1:8080/v1/models      (local models)
Config: $CONF and $ENGINE_CFG
AI tools can only touch: $WORKSPACE
Add more later: rerun with --models main,coder,fast, --voice, --images or --all
EOF
