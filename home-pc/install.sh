#!/usr/bin/env bash
# Teknik AI home PC installer.
# Sets up: llama.cpp (Vulkan, for AMD GPUs), llama-swap, the models, and teknik-node,
# which connects this PC to Teknik Core so every Teknik app can use its GPU.
#
#   curl -fsSL __TEKNIK_CORE_URL__/install/node.sh | bash -s -- --token tn_xxx
#
# Options:
#   --token TOKEN        node token from the core (required)
#   --models LIST        comma list of: main,coder,fast   (default: main,fast)
#   --name NAME          how this PC shows up in the core (default: hostname)
#   --models-dir DIR     where the model files go (default: ~/.local/share/teknik/models)
#   --skip-models        install everything but download no models
#   --no-services        do not create/start systemd user services
set -euo pipefail

CORE_URL="__TEKNIK_CORE_URL__"
TOKEN=""; MODELS="main,fast"; NAME="$(hostname)"; SKIP_MODELS=0; SERVICES=1
TEKNIK_HOME="${TEKNIK_HOME:-$HOME/.local/share/teknik}"
MODELS_DIR="$TEKNIK_HOME/models"

while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="$2"; shift 2;;
    --models) MODELS="$2"; shift 2;;
    --name) NAME="$2"; shift 2;;
    --models-dir) MODELS_DIR="$2"; shift 2;;
    --skip-models) SKIP_MODELS=1; shift;;
    --no-services) SERVICES=0; shift;;
    *) echo "unknown option: $1"; exit 1;;
  esac
done

say()  { printf '\n\033[1;33m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;31m!!\033[0m %s\n' "$*"; }
[ -n "$TOKEN" ] || { echo "Missing --token (create one on the server: node bin/teknik.js node-token create home-pc)"; exit 1; }
[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || { echo "This installer is for x86_64 Linux."; exit 1; }
mkdir -p "$TEKNIK_HOME" "$MODELS_DIR" "$HOME/.config/teknik"

# ---------- 1. system packages (Vulkan driver for the Radeon) ----------
say "Checking Vulkan driver"
SUDO=""; if [ "$(id -u)" != 0 ]; then command -v sudo >/dev/null && SUDO="sudo"; fi
if command -v apt-get >/dev/null; then
  $SUDO apt-get update -qq && $SUDO apt-get install -y -qq mesa-vulkan-drivers libvulkan1 vulkan-tools libgomp1 curl tar >/dev/null
elif command -v dnf >/dev/null; then
  $SUDO dnf install -y -q mesa-vulkan-drivers vulkan-loader vulkan-tools libgomp curl tar
elif command -v pacman >/dev/null; then
  $SUDO pacman -S --needed --noconfirm vulkan-radeon vulkan-icd-loader vulkan-tools curl tar
else
  warn "Unknown package manager: make sure the Mesa RADV Vulkan driver is installed."
fi
if command -v vulkaninfo >/dev/null; then
  GPU="$(vulkaninfo --summary 2>/dev/null | grep -m1 -i 'deviceName' | sed 's/.*= //')"
  echo "Vulkan GPU: ${GPU:-not found}"
  case "$GPU" in *Radeon*|*AMD*) ;; *) warn "No Radeon seen by Vulkan. llama.cpp may fall back to CPU.";; esac
fi

# ---------- 2. Node.js (for teknik-node) ----------
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  say "Installing a private copy of Node.js 22"
  NV="$(curl -fsSL https://nodejs.org/dist/index.json | grep -o '"version":"v22[^"]*"' | head -1 | cut -d'"' -f4)"
  curl -fsSL "https://nodejs.org/dist/$NV/node-$NV-linux-x64.tar.xz" | tar -xJ -C "$TEKNIK_HOME"
  rm -rf "$TEKNIK_HOME/node"; mv "$TEKNIK_HOME/node-$NV-linux-x64" "$TEKNIK_HOME/node"
  NODE_BIN="$TEKNIK_HOME/node/bin/node"
fi
NPM_BIN="$(dirname "$NODE_BIN")/npm"
echo "node: $NODE_BIN ($("$NODE_BIN" -v))"

# ---------- 3. llama.cpp (Vulkan build) ----------
say "Installing llama.cpp (Vulkan)"
TAG="$(curl -fsSL 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10' | grep -o '"tag_name": *"b[0-9]*"' | head -1 | grep -o 'b[0-9]*')"
[ -n "$TAG" ] || { echo "Could not find a llama.cpp release"; exit 1; }
if [ ! -f "$TEKNIK_HOME/llama.cpp/.tag" ] || [ "$(cat "$TEKNIK_HOME/llama.cpp/.tag")" != "$TAG" ]; then
  rm -rf "$TEKNIK_HOME/llama.cpp"; mkdir -p "$TEKNIK_HOME/llama.cpp"
  curl -fL --progress-bar "https://github.com/ggml-org/llama.cpp/releases/download/$TAG/llama-$TAG-bin-ubuntu-vulkan-x64.tar.gz" \
    | tar -xz -C "$TEKNIK_HOME/llama.cpp"
  echo "$TAG" > "$TEKNIK_HOME/llama.cpp/.tag"
fi
LLAMA_SERVER="$(find "$TEKNIK_HOME/llama.cpp" -type f -name llama-server | head -1)"
[ -x "$LLAMA_SERVER" ] || { echo "llama-server not found in the release"; exit 1; }
echo "llama.cpp $TAG: $LLAMA_SERVER"

# ---------- 4. llama-swap (loads one model at a time on demand) ----------
say "Installing llama-swap"
LS_TAG="$(curl -fsSL https://api.github.com/repos/mostlygeek/llama-swap/releases/latest | grep -o '"tag_name": *"[^"]*"' | head -1 | cut -d'"' -f4)"
LS_VER="${LS_TAG#v}"
mkdir -p "$TEKNIK_HOME/bin"
curl -fL --progress-bar "https://github.com/mostlygeek/llama-swap/releases/download/$LS_TAG/llama-swap_${LS_VER}_linux_amd64.tar.gz" \
  | tar -xz -C "$TEKNIK_HOME/bin" llama-swap
echo "llama-swap $LS_TAG"

# ---------- 5. models ----------
HF="https://huggingface.co"
fetch() { # repo file
  local out="$MODELS_DIR/$2"
  if [ -f "$out" ] && [ ! -f "$out.part" ]; then echo "have $2"; return; fi
  echo "downloading $2"
  touch "$out.part"
  curl -fL -C - --retry 5 --progress-bar -o "$out" "$HF/$1/resolve/main/$2?download=true"
  rm -f "$out.part"
}
want() { case ",$MODELS," in *",$1,"*) return 0;; *) return 1;; esac; }
if [ "$SKIP_MODELS" = 0 ]; then
  say "Downloading models into $MODELS_DIR (this is the long part)"
  want main  && { fetch unsloth/Qwen3-VL-30B-A3B-Instruct-GGUF Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf; fetch unsloth/Qwen3-VL-30B-A3B-Instruct-GGUF mmproj-F16.gguf; }
  want coder && fetch unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf
  want fast  && fetch ggml-org/gpt-oss-20b-GGUF gpt-oss-20b-MXFP4.gguf
fi

# ---------- 6. llama-swap config ----------
# Tuned for a 16 GB Radeon + 64 GB RAM. --n-cpu-moe keeps that many layers' experts in RAM:
# raise it if you run out of VRAM, lower it for more speed.
say "Writing llama-swap config"
CONF="$HOME/.config/teknik/llama-swap.yaml"
{
  echo "# Teknik AI models. Generated by the installer; edit freely, then: systemctl --user restart teknik-llama-swap"
  echo "healthCheckTimeout: 600"
  echo "models:"
  if [ -f "$MODELS_DIR/Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf" ]; then cat <<EOF
  "main":
    cmd: >
      $LLAMA_SERVER --host 127.0.0.1 --port \${PORT}
      -m $MODELS_DIR/Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf
      --mmproj $MODELS_DIR/mmproj-F16.gguf
      -ngl 99 --n-cpu-moe 18 -c 32768 -ctk q8_0 -ctv q8_0 --jinja
EOF
  fi
  if [ -f "$MODELS_DIR/Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf" ]; then cat <<EOF
  "coder":
    cmd: >
      $LLAMA_SERVER --host 127.0.0.1 --port \${PORT}
      -m $MODELS_DIR/Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf
      -ngl 99 --n-cpu-moe 20 -c 65536 -ctk q8_0 -ctv q8_0 --jinja
EOF
  fi
  if [ -f "$MODELS_DIR/gpt-oss-20b-MXFP4.gguf" ]; then cat <<EOF
  "fast":
    cmd: >
      $LLAMA_SERVER --host 127.0.0.1 --port \${PORT}
      -m $MODELS_DIR/gpt-oss-20b-MXFP4.gguf
      -ngl 99 -c 32768 --jinja
EOF
  fi
} > "$CONF"
grep -q '^  "' "$CONF" || warn "No models downloaded yet, so llama-swap has nothing to serve."

# ---------- 7. teknik-node ----------
say "Installing teknik-node"
mkdir -p "$TEKNIK_HOME/teknik-node"
curl -fsSL "$CORE_URL/install/files/teknik-node.js" -o "$TEKNIK_HOME/teknik-node/teknik-node.js"
curl -fsSL "$CORE_URL/install/files/package.json"   -o "$TEKNIK_HOME/teknik-node/package.json"
(cd "$TEKNIK_HOME/teknik-node" && PATH="$(dirname "$NODE_BIN"):$PATH" "$NPM_BIN" install --omit=dev --silent)
umask 077
cat > "$HOME/.config/teknik/node.json" <<EOF
{ "core": "$CORE_URL", "token": "$TOKEN", "backend": "http://127.0.0.1:8080", "name": "$NAME" }
EOF
umask 022

# ---------- 8. services ----------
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
  cat > "$UD/teknik-node.service" <<EOF
[Unit]
Description=Teknik AI node (connects this PC to Teknik Core)
After=network-online.target teknik-llama-swap.service

[Service]
ExecStart=$NODE_BIN $TEKNIK_HOME/teknik-node/teknik-node.js
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now teknik-llama-swap.service teknik-node.service
  # Keep running after you log out / before you log in.
  if [ -n "$SUDO" ] || [ "$(id -u)" = 0 ]; then $SUDO loginctl enable-linger "$USER" || true; fi
  sleep 3
  systemctl --user --no-pager --lines=3 status teknik-node.service || true
fi

say "Done"
cat <<EOF
This PC now serves Teknik AI. Check it:
  journalctl --user -u teknik-node -f          (connection log)
  journalctl --user -u teknik-llama-swap -f    (model loading)
  curl -s http://127.0.0.1:8080/v1/models      (local models)
Config: $CONF and ~/.config/teknik/node.json
Add a model later: rerun this with --models main,coder,fast
EOF
