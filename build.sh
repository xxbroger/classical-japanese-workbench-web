#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
DEFAULT_MAC_DIR="~/OneDrive/Classical-Japanese-Workbench-Mac/Resources/WebUI"

if [[ "${1:-}" == "--sync-from-mac" && -z "${2:-}" ]]; then
  python3 scripts/build_web.py --sync-from-mac "$DEFAULT_MAC_DIR"
elif [[ ! -f "src/app.js" && -d "$DEFAULT_MAC_DIR" ]]; then
  python3 scripts/build_web.py --sync-from-mac "$DEFAULT_MAC_DIR" "$@"
else
  python3 scripts/build_web.py "$@"
fi
