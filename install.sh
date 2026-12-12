#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${TASKBOARD_REPO_URL:-https://github.com/Zhangw1998/agy-taskboard.git}"
BRANCH="${TASKBOARD_BRANCH:-main}"
INSTALL_DIR="${TASKBOARD_INSTALL_DIR:-$HOME/.gemini/config/plugins/taskboard}"

if ! command -v git >/dev/null 2>&1; then
  echo "[taskboard] Error: git is required to install or update from GitHub." >&2
  exit 1
fi

mkdir -p "$(dirname "$INSTALL_DIR")"

LOCAL_OVERRIDE_BACKUP=""
if [ -f "$INSTALL_DIR/rules/AGENTS.local.md" ]; then
  LOCAL_OVERRIDE_BACKUP="$(mktemp)"
  cp "$INSTALL_DIR/rules/AGENTS.local.md" "$LOCAL_OVERRIDE_BACKUP"
fi

restore_local_override() {
  if [ -n "$LOCAL_OVERRIDE_BACKUP" ] && [ -f "$LOCAL_OVERRIDE_BACKUP" ]; then
    mkdir -p "$INSTALL_DIR/rules"
    cp "$LOCAL_OVERRIDE_BACKUP" "$INSTALL_DIR/rules/AGENTS.local.md"
    rm -f "$LOCAL_OVERRIDE_BACKUP"
    echo "[taskboard] Preserved local rules/AGENTS.local.md"
  fi
}
trap restore_local_override EXIT

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "[taskboard] Existing Git installation detected at $INSTALL_DIR; pulling latest ($BRANCH)..."
  git -C "$INSTALL_DIR" fetch origin "$BRANCH"
  git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"
else
  if [ -d "$INSTALL_DIR" ]; then
    BACKUP_PARENT="${TASKBOARD_BACKUP_DIR:-$HOME/.gemini/cache/taskboard-backups}"
    mkdir -p "$BACKUP_PARENT"
    BACKUP_DIR="$BACKUP_PARENT/$(basename "$INSTALL_DIR").bak.$(date +%Y%m%d-%H%M%S)"
    echo "[taskboard] Backing up existing directory to $BACKUP_DIR..."
    mv "$INSTALL_DIR" "$BACKUP_DIR"
  fi
  echo "[taskboard] Cloning $REPO_URL ($BRANCH) into $INSTALL_DIR..."
  git clone --branch "$BRANCH" --single-branch "$REPO_URL" "$INSTALL_DIR"
fi

echo "[taskboard] Done! User database under ~/.gemini/antigravity/plugin_data/taskboard was untouched."
echo "[taskboard] Reload Taskboard in Antigravity Customizations (or open a new chat) to use the latest version."
