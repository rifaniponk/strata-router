#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APPS_DIR="$HOME/.local/share/applications"
HICOLOR_DIR="$HOME/.local/share/icons/hicolor"

if ! command -v node >/dev/null 2>&1; then
  NVM_BIN="$(ls -d "$HOME/.nvm/versions/node"/*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$NVM_BIN" ]; then
    export PATH="$NVM_BIN:$PATH"
  fi
fi
export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"

cd "$APP_DIR"

echo "[1/4] Building production UI..."
npm run build:ui

echo "[2/4] Running router & queue verification tests..."
node tests/router-unit.test.js

echo "[3/4] Installing icons and desktop launcher..."
mkdir -p "$APPS_DIR" "$HICOLOR_DIR/scalable/apps"
cp "$APP_DIR/assets/strata-router.svg" "$HICOLOR_DIR/scalable/apps/strata-router.svg"

APP_DIR="$APP_DIR" python3 - << 'PY'
import os
from PIL import Image

app_dir = os.environ['APP_DIR']
src = os.path.join(app_dir, 'assets', 'icon-512.png')
hicolor = os.path.expanduser('~/.local/share/icons/hicolor')
im = Image.open(src).convert('RGBA')
im.resize((256, 256), Image.Resampling.LANCZOS).save(os.path.join(app_dir, 'assets', 'icon.png'))
for sz in (16, 24, 32, 48, 64, 128, 256, 512):
    d = os.path.join(hicolor, f'{sz}x{sz}', 'apps')
    os.makedirs(d, exist_ok=True)
    out = os.path.join(d, 'strata-router.png')
    (im if sz == 512 else im.resize((sz, sz), Image.Resampling.LANCZOS)).save(out)
PY

chmod +x "$APP_DIR/launch.sh" "$APP_DIR/install.sh"

cat > "$APPS_DIR/strata-router.desktop" << EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=Strata Router
GenericName=Multi-GPU LLM Smart Router
Comment=Multi-GPU Strata Engine, Smart Router & Chat Browser
Exec=$APP_DIR/launch.sh
Icon=strata-router
Terminal=false
Categories=Development;System;
Keywords=strata;llm;ai;router;gpu;mistral;qwen;chat;
StartupWMClass=strata-router
EOF

echo "[4/4] Refreshing system icon and desktop caches..."
gtk-update-icon-cache -f -t "$HICOLOR_DIR" 2>/dev/null || true
update-desktop-database "$APPS_DIR" 2>/dev/null || true
(kbuildsycoca6 --noincremental 2>/dev/null || kbuildsycoca5 --noincremental 2>/dev/null || true)

echo "Strata Router built and installed cleanly."
