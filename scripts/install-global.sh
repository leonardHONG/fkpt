#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
PLUGIN_DIR="${HOME}/.gemini/config/plugins"
TARGET="${PLUGIN_DIR}/codex-supervisor"

mkdir -p "${PLUGIN_DIR}"

if [ -L "${TARGET}" ]; then
  rm "${TARGET}"
elif [ -e "${TARGET}" ]; then
  echo "Refusing to overwrite existing non-symlink directory: ${TARGET}" >&2
  echo "Move or remove it first, then re-run this script." >&2
  exit 1
fi

ln -s "${REPO_ROOT}" "${TARGET}"
echo "Linked Antigravity plugin:"
echo "  ${TARGET} -> ${REPO_ROOT}"
echo "Antigravity discovers it automatically on the next turn."
