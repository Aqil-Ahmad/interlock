#!/usr/bin/env bash
# Two agent sessions edit the same function on two branches, neither commits,
# and the daemon raises a textual Finding while both are still running.
#
# Everything lives under one directory — the repository, both worktrees and the
# daemon's data dir — so a run touches none of the machine's own Interlock
# state, and a second run starts from nothing.
#
# Usage: scripts/demo/02-textual-warning.sh [--live] [workdir]
#
#   (default)  the script plays both agents: it posts what each agent's
#              SessionStart hook posts, writes both edits, and times the Finding.
#   --live     sets up the repository, the daemon and the agents' hooks, then
#              stops, leaving the daemon running for two real agent sessions.
set -euo pipefail

live=false
if [[ ${1:-} == --live ]]; then
  live=true
  shift
fi

here=$(cd "$(dirname "$0")/../.." && pwd -P)
cli="$here/packages/cli/dist/main.js"
if [[ ! -f $cli ]]; then
  echo "Build first: pnpm install && pnpm build" >&2
  exit 1
fi
interlock() { node "$cli" "$@"; }

work=${1:-$(mktemp -d "${TMPDIR:-/tmp}/interlock-demo-02.XXXXXX")}
mkdir -p "$work"
work=$(cd "$work" && pwd -P)
if [[ -n $(ls -A "$work") ]]; then
  echo "$work is not empty; give an empty or new directory" >&2
  exit 1
fi
export INTERLOCK_DATA_DIR="$work/data"
repo="$work/repo"

step() { printf '\n== %s\n' "$*"; }
now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }
# Findings first raised in the last 24 hours, as `interlock status` counts them.
raised() {
  interlock status --json |
    node -e 'let s="";process.stdin.on("data",(c)=>(s+=c)).on("end",()=>process.stdout.write(String(JSON.parse(s).budget.windows[0].raised)))'
}

step "repository: one function, two worktrees"
git init -q -b main "$repo"
git -C "$repo" config user.name 'Interlock Demo'
git -C "$repo" config user.email 'demo@example.invalid'
git -C "$repo" config commit.gpgsign false
cat >"$repo/total.ts" <<'TS'
export function total(items: { price: number }[]): number {
  return items.length;
}
TS
# The agents' hook settings are per worktree and are not the agents' work.
printf '.claude/\n' >"$repo/.gitignore"
git -C "$repo" add total.ts .gitignore
GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z' \
  git -C "$repo" commit -qm 'base'
git -C "$repo" worktree add -q -b agent-a "$work/a"
git -C "$repo" worktree add -q -b agent-b "$work/b"
echo "base $(git -C "$repo" rev-parse HEAD)"

step "daemon: watching only this repository"
mkdir -m 700 "$INTERLOCK_DATA_DIR"
printf '{ "repos": ["%s"], "daemon": { "port": 0 } }\n' "$repo" >"$INTERLOCK_DATA_DIR/config.json"
interlock daemon start

if $live; then
  # What `interlock hook` needs from a Claude Code session: the session id and
  # the working directory from the hook payload, and the agent's pid, which is
  # the parent of the shell the hook runs in.
  for side in a b; do
    mkdir -p "$work/$side/.claude"
    cat >"$work/$side/.claude/settings.local.json" <<JSON
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "INTERLOCK_DATA_DIR='$INTERLOCK_DATA_DIR' node '$cli' hook start --kind claude-code --pid \$PPID" }] }],
    "PostToolUse": [{ "hooks": [{ "type": "command", "command": "INTERLOCK_DATA_DIR='$INTERLOCK_DATA_DIR' node '$cli' hook activity --kind claude-code --pid \$PPID" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "INTERLOCK_DATA_DIR='$INTERLOCK_DATA_DIR' node '$cli' hook end --kind claude-code --pid \$PPID" }] }]
  }
}
JSON
  done
  cat <<EOF

Ready. In two terminals:

  cd $work/a && claude
  cd $work/b && claude

and in a third:

  export INTERLOCK_DATA_DIR=$INTERLOCK_DATA_DIR
  cd $work/a
  watch -n1 node $cli status

Stop the daemon afterwards with:

  INTERLOCK_DATA_DIR=$INTERLOCK_DATA_DIR node $cli daemon stop
EOF
  exit 0
fi

trap 'interlock daemon stop >/dev/null 2>&1 || true' EXIT

step "sessions: what each agent's SessionStart hook posts"
for side in a b; do
  printf '{"session_id":"demo-agent-%s","cwd":"%s"}' "$side" "$work/$side" |
    interlock hook start --kind claude-code --pid $$
done
interlock status

step "edits: both agents change the same line, neither commits"
before=$(raised)
start=$(now_ms)
cat >"$work/a/total.ts" <<'TS'
export function total(items: { price: number }[]): number {
  return items.reduce((sum, item) => sum + item.price, 0);
}
TS
cat >"$work/b/total.ts" <<'TS'
export function total(items: { price: number }[]): number {
  return items.filter((item) => item.price > 0).length;
}
TS

# Polled once a second: the latency printed is accurate to that, which the
# 60-second budget leaves plenty of room for.
while (($(raised) == before)); do
  if (($(now_ms) - start > 60000)); then
    echo "no Finding within 60 s; the daemon's log follows" >&2
    interlock daemon logs >&2 || true
    exit 1
  fi
  sleep 1
done
echo "Finding raised $((($(now_ms) - start) / 1000)) s after the second edit"

step "interlock status"
interlock status

step "interlock check agent-a agent-b"
cd "$work/a"
set +e
interlock check agent-a agent-b
code=$?
set -e
echo "exit $code"

step "neither agent has committed"
git -C "$work/a" status --short
git -C "$work/b" status --short
git -C "$repo" rev-parse agent-a agent-b
