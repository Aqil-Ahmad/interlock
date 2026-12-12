#!/usr/bin/env bash
# Builds the fixture for plan_docs/demo/00-manual-conflict.md and runs both
# walkthroughs in it: a textual conflict, and a semantic one that merges
# cleanly and fails to compile.
#
#   scripts/demo/00-manual-conflict.sh <empty or missing directory>
#
# Identity, dates and git config are pinned so every commit and tree id is the
# same on any machine. Matching ids are how a second run proves it reproduced
# the first, rather than producing something that merely looks alike.
set -euo pipefail

if [ $# -ne 1 ]; then
  echo "usage: $0 <empty or missing directory>" >&2
  exit 2
fi

# With CDPATH set, `cd` prints where it went, and that lands in the path.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
tsc="${TSC:-$here/../../node_modules/.bin/tsc}"
if [ ! -x "$tsc" ]; then
  echo "no tsc at $tsc: run pnpm install, or set TSC" >&2
  exit 2
fi
# Run later from inside the fixture's worktrees, so a relative path would miss.
case "$tsc" in
  /*) ;;
  *) tsc="$PWD/$tsc" ;;
esac

mkdir -p "$1"
# Checked apart from its output: a listing that fails prints nothing, which
# would pass for an empty directory and let the fixture overwrite what is there.
if ! listing="$(ls -A "$1")"; then
  echo "$1 cannot be listed" >&2
  exit 2
fi
if [ -n "$listing" ]; then
  echo "$1 is not empty" >&2
  exit 2
fi
root="$(cd "$1" && pwd)"

# A user's aliases, hooks, conflict style or default branch would change the
# output; the walkthrough has to show what git does, not what one setup does.
# Inherited GIT_DIR or GIT_WORK_TREE would point every command below at
# another repository, whatever `-C` says; none of the caller's git variables
# belong here.
for name in $(compgen -e); do
  case "$name" in GIT_*) unset "$name" ;; esac
done
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ATTR_NOSYSTEM=1 LC_ALL=C
export GIT_AUTHOR_NAME=demo GIT_AUTHOR_EMAIL=demo@example.invalid
export GIT_COMMITTER_NAME=demo GIT_COMMITTER_EMAIL=demo@example.invalid

commit() {
  export GIT_AUTHOR_DATE="2026-01-01T00:00:0$1Z" GIT_COMMITTER_DATE="2026-01-01T00:00:0$1Z"
  git -C "$2" add -A
  git -C "$2" commit -q -m "$3"
}

step() { printf '\n$ %s\n' "$*"; }

main="$root/demo"
git init -q -b main "$main"
# A user's attributes file is read whatever the global config says, and a
# `merge=union` in it would merge both conflicts cleanly.
git -C "$main" config core.attributesFile /dev/null

cat > "$main/tsconfig.json" <<'JSON'
{
  "compilerOptions": {
    "strict": true,
    "noEmit": true,
    "target": "es2022",
    "module": "esnext",
    "moduleResolution": "bundler",
    "types": []
  },
  "include": ["src"]
}
JSON
mkdir "$main/src"
cat > "$main/src/price.ts" <<'TS'
export function formatPrice(cents: number): string {
  return '$' + (cents / 100).toFixed(2);
}
TS
cat > "$main/src/cart.ts" <<'TS'
import { formatPrice } from './price';

export function cartTotal(items: readonly number[]): string {
  return formatPrice(items.reduce((sum, cents) => sum + cents, 0));
}
TS
commit 0 "$main" 'initial: formatPrice and its caller'

step git log --format=%H -1
git -C "$main" log --format=%H -1

# Part 1: the same line of formatPrice edited on two branches.
git -C "$main" worktree add -q ../demo-branch-a -b feature/a
git -C "$main" worktree add -q ../demo-branch-b -b feature/b
a="$root/demo-branch-a"
b="$root/demo-branch-b"

sed -i.orig "s/return '\\$' + (cents \\/ 100).toFixed(2);/return '\\$' + (cents \\/ 100).toFixed(2) + ' USD';/" "$a/src/price.ts"
sed -i.orig "s/return '\\$' + (cents \\/ 100).toFixed(2);/return '\\$' + (cents \\/ 100).toLocaleString('en-US', { minimumFractionDigits: 2 });/" "$b/src/price.ts"
rm "$a/src/price.ts.orig" "$b/src/price.ts.orig"
commit 1 "$a" 'a: append the currency code'
commit 2 "$b" 'b: group thousands'

printf '\n## Part 1: textual conflict\n'
step git diff main feature/a
git -C "$main" diff main feature/a
step git diff main feature/b
git -C "$main" diff main feature/b

# What a PR-time check would have said, read-only: merge-tree writes no ref,
# index or worktree file.
step git merge-tree --write-tree feature/a feature/b
git -C "$main" merge-tree --write-tree feature/a feature/b || echo "(exit $?)"

step git merge --no-ff feature/b '(in feature/a)'
git -C "$a" merge --no-ff -q feature/b || echo "(exit $?)"
step cat src/price.ts
cat "$a/src/price.ts"
git -C "$a" merge --abort

# Part 2: a rename against a new call site. Neither branch touches a line the
# other does, so git has nothing to report.
git -C "$main" worktree add -q ../demo-branch-rename -b feature/rename main
git -C "$main" worktree add -q ../demo-branch-receipt -b feature/receipt main
r="$root/demo-branch-rename"
c="$root/demo-branch-receipt"

sed -i.orig 's/formatPrice/formatCents/' "$r/src/price.ts" "$r/src/cart.ts"
rm "$r/src/price.ts.orig" "$r/src/cart.ts.orig"
commit 3 "$r" 'rename: formatPrice is formatCents'

cat > "$c/src/receipt.ts" <<'TS'
import { formatPrice } from './price';

export function receiptLine(label: string, cents: number): string {
  return `${label}: ${formatPrice(cents)}`;
}
TS
commit 4 "$c" 'receipt: a line per item'

printf '\n## Part 2: semantic conflict\n'
step git diff main feature/rename
git -C "$main" diff main feature/rename
step git diff main feature/receipt
git -C "$main" diff main feature/receipt

step tsc -p . --pretty false '(on feature/rename)'
(cd "$r" && "$tsc" -p . --pretty false && echo "(exit 0)")
step tsc -p . --pretty false '(on feature/receipt)'
(cd "$c" && "$tsc" -p . --pretty false && echo "(exit 0)")

step git merge-tree --write-tree feature/rename feature/receipt
git -C "$main" merge-tree --write-tree feature/rename feature/receipt && echo "(exit 0)"

export GIT_AUTHOR_DATE="2026-01-01T00:00:05Z" GIT_COMMITTER_DATE="2026-01-01T00:00:05Z"
step git merge --no-ff feature/receipt '(in feature/rename)'
git -C "$r" merge --no-ff -q -m 'merge feature/receipt' feature/receipt && echo "(exit 0)"
step git log --format=%H -1
git -C "$r" log --format=%H -1
step tsc -p . --pretty false '(on the merge)'
(cd "$r" && "$tsc" -p . --pretty false) || echo "(exit $?)"
