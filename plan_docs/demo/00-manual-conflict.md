# Demo 00 — Reproducing the problem by hand

**Goal:** establish, with no Interlock code involved, exactly what the product must detect — and how invisible both failures are until merge time.

## Setup

Any machine with git ≥ 2.38 (for `merge-tree --write-tree`), bash, and this repository installed with `pnpm install`; the walkthrough compiles with the repository's own `tsc`. Nothing else is read: the script pins identity, dates, default branch and git config, so a user's aliases, hooks or `merge.conflictStyle` change nothing.

```bash
scripts/demo/00-manual-conflict.sh /tmp/interlock-demo
```

It builds one repository and four worktrees beside it, all under the directory given, which must be empty or missing:

```
/tmp/interlock-demo/demo                   main, the shared base
/tmp/interlock-demo/demo-branch-a          feature/a        (part 1)
/tmp/interlock-demo/demo-branch-b          feature/b        (part 1)
/tmp/interlock-demo/demo-branch-rename     feature/rename   (part 2)
/tmp/interlock-demo/demo-branch-receipt    feature/receipt  (part 2)
```

The base is a strict TypeScript project of two files: `src/price.ts` exports `formatPrice`, and `src/cart.ts` calls it.

```
$ git log --format=%H -1
637092bfc2456d21a020df04f00c587e82d5a0a5
```

Because every commit is pinned, every id below is the same on any machine. A run that prints different ids did not reproduce this one, however alike the conflict looks. Recorded with git 2.43.0 and TypeScript 6.0.3, on Node 24.22.3 and again on Node 22.23.5 with an emptied environment (`env -i`); both runs printed the same bytes.

## Part 1 — Textual conflict

Two branches edit the same line of `formatPrice`: `feature/a` appends a currency code, `feature/b` groups thousands.

```
$ git diff main feature/a
diff --git a/src/price.ts b/src/price.ts
index 6330238..d312b77 100644
--- a/src/price.ts
+++ b/src/price.ts
@@ -1,3 +1,3 @@
 export function formatPrice(cents: number): string {
-  return '$' + (cents / 100).toFixed(2);
+  return '$' + (cents / 100).toFixed(2) + ' USD';
 }

$ git diff main feature/b
diff --git a/src/price.ts b/src/price.ts
index 6330238..6ff6991 100644
--- a/src/price.ts
+++ b/src/price.ts
@@ -1,3 +1,3 @@
 export function formatPrice(cents: number): string {
-  return '$' + (cents / 100).toFixed(2);
+  return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });
 }

$ git merge-tree --write-tree feature/a feature/b
89e820debd9008b0e6ff4d5efa0ef9d1797a2c0b
100644 63302382f2b1e8f89c408f42edb38ef2fb6db264 1	src/price.ts
100644 d312b771971d315139f9050a029289c5669e7fcb 2	src/price.ts
100644 6ff6991cbc453126e8859483badb08631c5180a8 3	src/price.ts

Auto-merging src/price.ts
CONFLICT (content): Merge conflict in src/price.ts
(exit 1)

$ git merge --no-ff feature/b (in feature/a)
Auto-merging src/price.ts
CONFLICT (content): Merge conflict in src/price.ts
Automatic merge failed; fix conflicts and then commit the result.
(exit 1)

$ cat src/price.ts
export function formatPrice(cents: number): string {
<<<<<<< HEAD
  return '$' + (cents / 100).toFixed(2) + ' USD';
=======
  return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });
>>>>>>> feature/b
}
```

What this shows:

- **The PR-time baseline.** `merge-tree --write-tree` gives the same answer as the merge without touching a worktree, index or ref: exit 1, the conflicted path at stages 1, 2 and 3 (base, ours, theirs), and the same `CONFLICT (content)` message. It could have been run the moment `feature/b` was committed, and is what `merge/speculative-merge.ts` runs.
- **The markers** are git's default `merge` style, two sides and no base. A shadow with `merge.conflictStyle=diff3` adds the `|||||||` base section, which is what tells two edits of one line from two additions beside each other.
- **How long both branches worked before anyone found out:** the conflict was fully determined at the second commit, and nothing reported it until someone ran a merge. In a fixture that gap is a second; between two agents it is however long the slower one keeps working.

## Part 2 — Semantic conflict

`feature/rename` renames `formatPrice` to `formatCents` and updates its one call site. `feature/receipt` adds `src/receipt.ts`, a new caller of `formatPrice`. Neither touches a line the other does.

```
$ git diff main feature/rename
diff --git a/src/cart.ts b/src/cart.ts
index 8eb9779..d771325 100644
--- a/src/cart.ts
+++ b/src/cart.ts
@@ -1,5 +1,5 @@
-import { formatPrice } from './price';
+import { formatCents } from './price';

 export function cartTotal(items: readonly number[]): string {
-  return formatPrice(items.reduce((sum, cents) => sum + cents, 0));
+  return formatCents(items.reduce((sum, cents) => sum + cents, 0));
 }
diff --git a/src/price.ts b/src/price.ts
index 6330238..3656eb9 100644
--- a/src/price.ts
+++ b/src/price.ts
@@ -1,3 +1,3 @@
-export function formatPrice(cents: number): string {
+export function formatCents(cents: number): string {
   return '$' + (cents / 100).toFixed(2);
 }

$ git diff main feature/receipt
diff --git a/src/receipt.ts b/src/receipt.ts
new file mode 100644
index 0000000..76a194c
--- /dev/null
+++ b/src/receipt.ts
@@ -0,0 +1,5 @@
+import { formatPrice } from './price';
+
+export function receiptLine(label: string, cents: number): string {
+  return `${label}: ${formatPrice(cents)}`;
+}

$ tsc -p . --pretty false (on feature/rename)
(exit 0)

$ tsc -p . --pretty false (on feature/receipt)
(exit 0)

$ git merge-tree --write-tree feature/rename feature/receipt
f55931fb61bfb74b686569513a10c628ad25574d
(exit 0)

$ git merge --no-ff feature/receipt (in feature/rename)
(exit 0)

$ git log --format=%H -1
51791ee573579c8ee9225145a52cc349468cd120

$ tsc -p . --pretty false (on the merge)
src/receipt.ts(1,10): error TS2305: Module '"./price"' has no exported member 'formatPrice'.
(exit 2)
```

What this shows:

- **Each branch is green alone:** `tsc` exits 0 on both.
- **The merge is clean:** `merge-tree` prints a tree id and no conflicted path, and the real merge commits without a prompt. There is nothing for a reviewer to look at.
- **The merged tree does not compile.** The compiler's output, verbatim, with `--pretty false`:

  ```
  src/receipt.ts(1,10): error TS2305: Module '"./price"' has no exported member 'formatPrice'.
  ```

  This line is what the typecheck analyzer parses and has to attribute. It names one file, and that file belongs wholly to `feature/receipt`; the cause is on `feature/rename`, in a file the error does not mention. Attribution has to supply the second half: `src/price.ts` stopped exporting `formatPrice` on `feature/rename`, and `src/receipt.ts` started importing it on `feature/receipt`.

- **The AST-level shape:** an exported function declaration renamed on one side (`formatPrice` → `formatCents` in `src/price.ts`, its references updated with it), and a new reference to the old name on the other (an import specifier and a call in `src/receipt.ts`). That is `rename-vs-callsite`.
- **The error lands on the import, not the call.** TS2305 is reported at `(1,10)`, the import specifier; the call at line 4 raises nothing further, because the binding it uses failed already. A rename that leaves a call through a namespace import (`price.formatPrice(…)`) gives TS2339 at the call instead, and that message embeds the absolute path of the tree checked — `typeof import("/…/src/price")` — so it differs per checkout and is not something to match on.

## What this establishes

1. Textual conflicts are found late, but git does find them.
2. Semantic conflicts are found later still, by a build or a test, and git never finds them.
3. Both were fully determined the moment the second commit landed. Everything after that point was avoidable waste.

That gap between determined and discovered is what the product closes.

## Artefacts

`scripts/demo/00-manual-conflict.sh` is the fixture and the transcript: rerunning it rebuilds both repositories and prints the output above. It is the first golden fixture and the first regression case.
