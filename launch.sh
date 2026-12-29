#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Include user nvm node binary if launched from a desktop menu without login shell PATH
if ! command -v node >/dev/null 2>&1; then
  NVM_BIN="$(ls -d "$HOME/.nvm/versions/node"/*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$NVM_BIN" ]; then
    export PATH="$NVM_BIN:$PATH"
  fi
fi
export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"

cd "$APP_DIR"
exec "$APP_DIR/node_modules/.bin/electron" --no-sandbox --disable-gpu-sandbox --ozone-platform-hint=auto "$APP_DIR" "$@"
