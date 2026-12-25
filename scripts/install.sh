#!/usr/bin/env bash
# Installs the agent-bus CLI and skill for the local agents, and optionally the
# TmuxAgents extension.
#
#   scripts/install.sh            CLI + skill
#   scripts/install.sh --vsix     also package extension/ and install the .vsix
#
# Environment:
#   AGENT_BUS_URL, AGENT_BUS_TOKEN   if both are set and no config file exists
#                                    yet, ~/.config/agent-bus/config.json is
#                                    written from them (mode 600)
#   VSCODE_BIN                       editor CLI for --vsix (default: first of
#                                    code, code-insiders, codium, cursor)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILL_SRC="$ROOT/skill"
CONFIG_DIR="$HOME/.config/agent-bus"
SKILL_DIRS=(
  "$HOME/.claude/skills/agent-bus"          # Claude Code
  "$HOME/.agents/skills/agent-bus"          # Codex
  "$HOME/.gemini/config/skills/agent-bus"   # Antigravity (agy)
)

with_vsix=0
for arg in "$@"; do
  case "$arg" in
    --vsix) with_vsix=1 ;;
    -h|--help) sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }
python3 -m py_compile "$SKILL_SRC/scripts/bus.py"

# 1. The CLI every agent calls.
mkdir -p "$CONFIG_DIR"
install -m 755 "$SKILL_SRC/scripts/bus.py" "$CONFIG_DIR/bus.py"
echo "installed  $CONFIG_DIR/bus.py"

# 2. The skill, once per agent.
for dir in "${SKILL_DIRS[@]}"; do
  mkdir -p "$dir/scripts"
  install -m 644 "$SKILL_SRC/SKILL.md" "$dir/SKILL.md"
  install -m 755 "$SKILL_SRC/scripts/bus.py" "$dir/scripts/bus.py"
  echo "installed  $dir"
done

# 3. Configuration. An existing file is never overwritten.
config="$CONFIG_DIR/config.json"
if [ -f "$config" ]; then
  chmod 600 "$config"
  echo "kept       $config"
elif [ -n "${AGENT_BUS_URL:-}" ] && [ -n "${AGENT_BUS_TOKEN:-}" ]; then
  (umask 077 && python3 -c 'import json, os, sys
json.dump({"url": os.environ["AGENT_BUS_URL"], "token": os.environ["AGENT_BUS_TOKEN"]}, open(sys.argv[1], "w"), indent=2)' "$config")
  echo "wrote      $config"
else
  echo
  echo "No configuration yet. Create $config (chmod 600) with:"
  echo '  {"url": "https://agent-bus.<account>.workers.dev", "token": "<AGENT_BUS_TOKEN>"}'
fi

# 4. Optionally, the extension.
if [ "$with_vsix" = 1 ]; then
  command -v npm >/dev/null || { echo "npm is required for --vsix" >&2; exit 1; }
  cd "$ROOT/extension"
  [ -d node_modules ] || npm ci
  vsix="$ROOT/extension/tmux-agents.vsix"
  npm run --silent package -- --out "$vsix"
  editor="${VSCODE_BIN:-}"
  if [ -z "$editor" ]; then
    for candidate in code code-insiders codium cursor; do
      if command -v "$candidate" >/dev/null; then editor="$candidate"; break; fi
    done
  fi
  if [ -n "$editor" ]; then
    "$editor" --install-extension "$vsix" --force
    echo "installed  $vsix with $editor (reload the window to pick it up)"
  else
    echo "packaged   $vsix (no editor CLI found; install it with: code --install-extension $vsix)"
  fi
fi
