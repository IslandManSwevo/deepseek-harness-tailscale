#!/usr/bin/env bash
# SessionStart hook: make sure the graphify CLI is available and the code graph
# in graphify-out/ matches the checkout, so Claude can query the graph instead
# of reading whole files. Never blocks a session: every failure exits 0.
set -u
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0

if ! command -v graphify >/dev/null 2>&1; then
  # Only auto-install in Claude Code cloud sessions (fresh container each time).
  # On a local machine, install it yourself: uv tool install graphifyy
  if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ]; then
    pip install -q --disable-pip-version-check 'graphifyy~=0.9.129' >/dev/null 2>&1 \
      || uv tool install -q 'graphifyy~=0.9.129' >/dev/null 2>&1 \
      || true
  fi
fi
command -v graphify >/dev/null 2>&1 || exit 0

# Build or refresh the graph. AST-only: no LLM, no API key, ~2s on this repo.
# graphify-out/ is gitignored, so this never dirties the checkout.
graphify update . >/dev/null 2>&1 || true
exit 0
