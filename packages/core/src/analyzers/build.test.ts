import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InterlockError, makePairKey, silentLogger, ulid } from '@interlock/shared';
import type {
  BranchRefId,
  ChangeSet,
  ChangeSetId,
  ProcessOutputEvidence,
  RepoId,
  SpeculativeRunId,
} from '@interlock/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openUserRepo } from '../git/discovery.js';
import { createGitRunner } from '../git/repo-handle.js';
import type { GitRunner, ShadowRepo } from '../git/repo-handle.js';
import { ensureShadow } from '../git/shadow.js';
import { createWorktreePool } from '../git/worktree-pool.js';
import type { PoolSlot } from '../git/worktree-pool.js';
import { speculativeMerge } from '../merge/speculative-merge.js';
import type {
  SpeculativeMergeRequest,
  SpeculativeMergeResult,
} from '../merge/speculative-merge.js';
import type { SandboxResult, SandboxRunner } from '../sandbox/runner.js';
import type { AnalyzerContext } from './analyzer.js';
import { MAX_TOOL_OUTPUT_CHARS, UNATTRIBUTED_CONFIDENCE } from './attribution.js';
import {
  BUILD_RULE,
  buildFindingContent,
  buildFindingKey,
  createBuildAnalyzer,
  buildFindingFromFailure,
  normalizeBuildOutput,
  parseBuildLocations,
} from './build.js';
import type { BuildBaselineRequest, BuildTreeOutcome } from './build.js';

/** A baseline on which every tree builds, for a test that is not about the baseline. */
const buildsClean = (): Promise<BuildTreeOutcome> => Promise.resolve({ kind: 'passed' });

const BRANCH_A = '01ARZ3NDEKTSV4RRFFQ69G5FAA' as BranchRefId;
const BRANCH_B = '01ARZ3NDEKTSV4RRFFQ69G5FAB' as BranchRefId;
const RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAC' as SpeculativeRunId;
const CS_A_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAD' as ChangeSetId;
const CS_B_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAE' as ChangeSetId;
const BASE_SHA = '1111111111111111111111111111111111111111';
const COMMIT_A = '2222222222222222222222222222222222222222';
const COMMIT_B = '3333333333333333333333333333333333333333';
const MERGED_SHA = '4444444444444444444444444444444444444444';
const TREE_OID = '5555555555555555555555555555555555555555';

function makeChangeSet(
  id: ChangeSetId,
  branchRefId: BranchRefId,
  paths: readonly string[],
): ChangeSet {
  return {
    id,
    branchRefId,
    snapshotId: null,
    mergeBaseSha: BASE_SHA,
    headSha: branchRefId === BRANCH_A ? COMMIT_A : COMMIT_B,
    files: paths.map((path) => ({
      path,
      previousPath: null,
      kind: 'modified' as const,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }],
      symbols: [],
      binary: false,
    })),
    computedAt: '2026-01-01T00:00:00.000Z',
  };
}

/**
 * Minimal GitRunner stub answering `ls-tree` and `cat-file` for toolchain
 * detection without spawning git.
 */
function makeToolchainGitRunner(files: Record<string, string>): GitRunner {
  const entries = Object.entries(files).map(([path, content], i) => {
    const oid = (i + 1).toString(16).padStart(40, '0');
    return { path, content, oid };
  });
  const byOid = new Map(entries.map((e) => [e.oid, e.content]));

  return {
    run: (_target, args) => {
      if (args[0] === 'ls-tree') {
        const stdout = entries
          .map(
            (e) => `100644 blob ${e.oid} ${String(e.content.length).padStart(7, ' ')}\t${e.path}\0`,
          )
          .join('');
        return Promise.resolve({ exitCode: 0, stdout, stderr: '', durationMs: 1 });
      }
      if (args[0] === 'cat-file' && args[1] === 'blob') {
        const oid = args[2] ?? '';
        const content = byOid.get(oid);
        if (content !== undefined) {
          return Promise.resolve({ exitCode: 0, stdout: content, stderr: '', durationMs: 1 });
        }
      }
      return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'not found', durationMs: 1 });
    },
  };
}

function makeContext(overrides: {
  readonly files?: Record<string, string>;
  readonly clean?: boolean;
  readonly slot?: PoolSlot | null;
  readonly changeSetA?: ChangeSet | null;
  readonly changeSetB?: ChangeSet | null;
  readonly runner?: GitRunner;
  readonly signal?: AbortSignal;
}): AnalyzerContext {
  const shadow = { kind: 'shadow', path: '/tmp/shadow' } as unknown as ShadowRepo;
  const mergeRequest: SpeculativeMergeRequest = {
    shadow,
    mergeBaseSha: BASE_SHA,
    commitA: COMMIT_A,
    commitB: COMMIT_B,
  };
  const merged: SpeculativeMergeResult =
    overrides.clean === false
      ? {
          clean: false,
          treeOid: TREE_OID,
          conflictedPaths: ['src/a.ts'],
          stages: [],
          messages: [],
          conflictBlocks: [],
          durationMs: 1,
        }
      : {
          clean: true,
          treeOid: TREE_OID,
          conflictedPaths: [],
          stages: [],
          messages: [],
          conflictBlocks: [],
          durationMs: 1,
        };
  const slot: PoolSlot | null =
    overrides.slot === undefined
      ? {
          key: makePairKey(BRANCH_A, BRANCH_B),
          path: '/tmp/slot',
          repo: shadow,
          treeOid: TREE_OID,
          commitSha: MERGED_SHA,
          fill: 'cold',
        }
      : overrides.slot;

  const defaultFiles = overrides.files ?? {
    'package.json': JSON.stringify({
      name: 'fixture',
      packageManager: 'pnpm@11.20.0',
      scripts: { build: 'tsc -b' },
    }),
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
  };

  return {
    runId: RUN_ID,
    branchA: BRANCH_A,
    branchB: BRANCH_B,
    changeSetA:
      overrides.changeSetA === undefined
        ? makeChangeSet(CS_A_ID, BRANCH_A, ['src/a.ts'])
        : overrides.changeSetA,
    changeSetB:
      overrides.changeSetB === undefined
        ? makeChangeSet(CS_B_ID, BRANCH_B, ['src/b.ts'])
        : overrides.changeSetB,
    mergeRequest,
    merged,
    slot,
    runner: overrides.runner ?? makeToolchainGitRunner(defaultFiles),
    logger: silentLogger,
    signal: overrides.signal ?? new AbortController().signal,
  };
}

function makeSandbox(handler: (argv: readonly string[]) => Promise<SandboxResult>): SandboxRunner {
  return {
    run: (request) => handler(request.argv),
    reapOrphans: () => Promise.resolve(0),
  };
}

function okSandbox(result: Partial<SandboxResult> = {}): Promise<SandboxResult> {
  return Promise.resolve({
    exitCode: 0,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 1,
    ...result,
  });
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('build analyzer', () => {
  it('declares its contract: build kind, slot required, applies only to clean merges', () => {
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() => okSandbox()),
    });

    expect(analyzer.kind).toBe('build');
    expect(analyzer.name).toBe('build');
    expect(analyzer.version).toBe(1);
    expect(analyzer.needsSlot).toBe(true);
    expect(analyzer.appliesTo(makeContext({ clean: true }))).toBe(true);
    expect(analyzer.appliesTo(makeContext({ clean: false }))).toBe(false);
  });

  it('returns infra-failure when called without a pool slot', async () => {
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() => Promise.reject(new Error('sandbox must not be called'))),
    });

    const outcome = await analyzer.analyze(makeContext({ slot: null }));
    expect(outcome.verdict).toBe('infra-failure');
    expect(outcome.findings).toHaveLength(0);
    expect(outcome.diagnostic).toContain('slot');
  });

  it('returns clean without invoking the sandbox when package.json has no build script', async () => {
    let called = false;
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() => {
        called = true;
        return okSandbox();
      }),
    });

    const outcome = await analyzer.analyze(
      makeContext({
        files: {
          'package.json': JSON.stringify({ name: 'no-build', packageManager: 'pnpm@11.20.0' }),
          'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
        },
      }),
    );

    expect(outcome.verdict).toBe('clean');
    expect(outcome.findings).toHaveLength(0);
    expect(called).toBe(false);
  });

  it('returns infra-failure for an unsupported toolchain without invoking the sandbox', async () => {
    let called = false;
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() => {
        called = true;
        return okSandbox();
      }),
    });

    const outcome = await analyzer.analyze(
      makeContext({
        files: {
          'package.json': JSON.stringify({ name: 'bun-proj', packageManager: 'bun@1.2.0' }),
          'bun.lock': '',
        },
      }),
    );

    expect(outcome.verdict).toBe('infra-failure');
    expect(outcome.diagnostic).toContain('TOOLCHAIN_UNSUPPORTED');
    expect(called).toBe(false);
  });

  it('runs the detected build command in the sandbox and returns clean on exit 0', async () => {
    let seenArgv: readonly string[] = [];
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox((argv) => {
        seenArgv = argv;
        return okSandbox({ stdout: 'built ok', durationMs: 10 });
      }),
    });

    const outcome = await analyzer.analyze(makeContext({}));
    expect(outcome.verdict).toBe('clean');
    expect(seenArgv).toEqual(['pnpm', 'run', 'build']);
  });

  it('uses shellCommand for .interlock.json build overrides', async () => {
    let seenArgv: readonly string[] = [];
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox((argv) => {
        seenArgv = argv;
        return okSandbox({ durationMs: 5 });
      }),
      repoConfig: {
        toolchain: { build: 'make build' },
      },
    });

    const outcome = await analyzer.analyze(makeContext({}));
    expect(outcome.verdict).toBe('clean');
    expect(seenArgv).toEqual(['sh', '-c', 'make build']);
  });

  it('names an override command as the tool that failed, redacted and held short', async () => {
    const command = `make build TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz ${'x'.repeat(300)}`;
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() => okSandbox({ exitCode: 2, stderr: 'make: *** failed' })),
      repoConfig: { toolchain: { build: command } },
    });

    const outcome = await analyzer.analyze(makeContext({}));
    const proc = outcome.findings[0]?.evidence.find(
      (e): e is ProcessOutputEvidence => e.type === 'process-output',
    );
    expect(proc?.tool).toMatch(/^make build TOKEN=/u);
    expect(proc?.tool).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyz');
    expect(proc?.tool.length).toBeLessThanOrEqual(200);
  });

  it('raises a redacted Finding with ProcessOutputEvidence when the build fails', async () => {
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() =>
        okSandbox({
          exitCode: 2,
          stderr:
            '/work/src/a.ts(12,5): error TS2345: token ghp_1234567890abcdefghijklmnopqrstuvwxyz is invalid',
          durationMs: 25,
        }),
      ),
    });

    const outcome = await analyzer.analyze(makeContext({}));
    expect(outcome.verdict).toBe('findings');
    expect(outcome.findings).toHaveLength(1);

    const [finding] = outcome.findings;
    expect(finding?.kind).toBe('build');
    expect(finding?.rule).toBe(BUILD_RULE);
    expect(finding?.severity).toBe('high');
    // The file the failure surfaced in is branch A's, which says where it
    // showed up and not which change broke it.
    expect(finding?.attribution.originBranch).toBeNull();
    expect(finding?.confidence).toBe(UNATTRIBUTED_CONFIDENCE);
    expect(finding?.attribution.rationale).toContain('branch A');
    expect(finding?.title).not.toContain('src/a.ts');
    expect(finding?.description).not.toContain('src/a.ts');

    const proc = finding?.evidence.find(
      (e): e is ProcessOutputEvidence => e.type === 'process-output',
    );
    expect(proc).toBeDefined();
    expect(proc?.exitCode).toBe(2);
    expect(proc?.tool).toBe('pnpm run build');
    expect(proc?.output).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyz');
    expect(proc?.output).toContain('src/a.ts(12,5)');
    expect(proc?.locations).toEqual([{ path: 'src/a.ts', line: 12, column: 5 }]);
    // A span's excerpt is source text; the build output is not, so there is none.
    expect(finding?.evidence.some((e) => e.type === 'span')).toBe(false);
  });

  it('masks a secret assigned in the output or the command, a quoted one whole, and nothing else', async () => {
    const command = `API_KEY='abc def' DB_PASSWORD="p q" NODE_ENV=production node build.mjs`;
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() =>
        okSandbox({
          exitCode: 1,
          stdout: `> fixture build\n> export GITHUB_TOKEN=s3cr3t node build.mjs\nAUTH='unclosed tail`,
          stderr: 'src/a.ts:1:1 - error',
        }),
      ),
      repoConfig: { toolchain: { build: command } },
    });

    const outcome = await analyzer.analyze(makeContext({}));
    const proc = outcome.findings[0]?.evidence.find(
      (e): e is ProcessOutputEvidence => e.type === 'process-output',
    );
    expect(proc?.tool).toBe(
      'API_KEY=[redacted] DB_PASSWORD=[redacted] NODE_ENV=production node build.mjs',
    );
    expect(proc?.output).toContain('> export GITHUB_TOKEN=[redacted] node build.mjs');
    expect(proc?.output).toContain('AUTH=[redacted]');
    for (const secret of ['abc', 'def', 'p q', 's3cr3t', 'unclosed', 'tail']) {
      expect(`${proc?.tool ?? ''}\n${proc?.output ?? ''}`).not.toContain(secret);
    }
  });

  it('masks a secret in a tool label handed in directly', () => {
    const finding = buildFindingFromFailure({
      runId: RUN_ID,
      branchA: BRANCH_A,
      branchB: BRANCH_B,
      changeSetA: null,
      changeSetB: null,
      tool: 'SECRET=hunter2 make',
      exitCode: 2,
      output: 'failed',
      now: '2026-01-01T00:00:00.000Z',
    });
    const proc = finding.evidence.find(
      (e): e is ProcessOutputEvidence => e.type === 'process-output',
    );
    expect(proc?.tool).toBe('SECRET=[redacted] make');
  });

  it('bounds oversized build output to MAX_TOOL_OUTPUT_CHARS, keeping its head and its tail', async () => {
    const huge = `> fixture build\n${'progress line\n'.repeat(500)}ERROR in src/b.ts: the bundle failed`;
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() =>
        okSandbox({
          exitCode: 1,
          stdout: huge,
          stdoutTruncated: true,
          durationMs: 10,
        }),
      ),
    });

    const outcome = await analyzer.analyze(makeContext({}));
    expect(outcome.verdict).toBe('findings');
    const proc = outcome.findings[0]?.evidence.find(
      (e): e is ProcessOutputEvidence => e.type === 'process-output',
    );
    expect(proc?.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS);
    expect(proc?.output).toContain('[truncated]');
    expect(proc?.output.startsWith('> fixture build')).toBe(true);
    expect(proc?.output.endsWith('ERROR in src/b.ts: the bundle failed')).toBe(true);
  });

  it('names no origin whoever touched the failing file, and says whose files the output names', async () => {
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() =>
        okSandbox({
          exitCode: 1,
          stderr: 'src/shared.ts:8:3 - error: cannot resolve module',
          durationMs: 10,
        }),
      ),
    });

    const bothTouched = await analyzer.analyze(
      makeContext({
        changeSetA: makeChangeSet(CS_A_ID, BRANCH_A, ['src/shared.ts']),
        changeSetB: makeChangeSet(CS_B_ID, BRANCH_B, ['src/shared.ts']),
      }),
    );
    expect(bothTouched.findings[0]?.attribution.originBranch).toBeNull();
    expect(bothTouched.findings[0]?.confidence).toBe(UNATTRIBUTED_CONFIDENCE);
    expect(bothTouched.findings[0]?.attribution.rationale).toContain('both branches');

    const onlyB = await analyzer.analyze(
      makeContext({
        changeSetA: makeChangeSet(CS_A_ID, BRANCH_A, ['src/other.ts']),
        changeSetB: makeChangeSet(CS_B_ID, BRANCH_B, ['src/shared.ts']),
      }),
    );
    expect(onlyB.findings[0]?.attribution.originBranch).toBeNull();
    expect(onlyB.findings[0]?.confidence).toBe(UNATTRIBUTED_CONFIDENCE);
    expect(onlyB.findings[0]?.attribution.rationale).toContain('branch B');

    const noLocation = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() =>
        okSandbox({
          exitCode: 1,
          stderr: 'Build failed with unknown bundler error',
          durationMs: 10,
        }),
      ),
    });
    const unlocated = await noLocation.analyze(makeContext({}));
    expect(unlocated.findings[0]?.attribution.originBranch).toBeNull();
    expect(unlocated.findings[0]?.confidence).toBe(UNATTRIBUTED_CONFIDENCE);
  });

  describe('the baseline: each branch alone', () => {
    const failing = (tree: BuildBaselineRequest['tree'] | null) => {
      const asked: BuildBaselineRequest[] = [];
      const checkBaseline = (req: BuildBaselineRequest): Promise<BuildTreeOutcome> => {
        asked.push(req);
        return Promise.resolve(
          req.tree === tree
            ? {
                kind: 'failed',
                exitCode: 2,
                output: 'src/a.ts(4,2): error TS2345: already broken',
                tool: 'pnpm run build',
              }
            : { kind: 'passed' },
        );
      };
      return { asked, checkBaseline };
    };
    const brokenMerge = () =>
      makeSandbox(() =>
        okSandbox({ exitCode: 2, stderr: 'src/a.ts(12,5): error TS2345: broken', durationMs: 5 }),
      );

    it('asks each branch at its own commit with the merge’s command, and never the merge base', async () => {
      const { asked, checkBaseline } = failing(null);
      const analyzer = createBuildAnalyzer({ checkBaseline, sandbox: brokenMerge() });

      expect((await analyzer.analyze(makeContext({}))).verdict).toBe('findings');
      expect(asked.map(({ tree, commitSha, argv }) => ({ tree, commitSha, argv }))).toEqual([
        { tree: 'a', commitSha: COMMIT_A, argv: ['pnpm', 'run', 'build'] },
        { tree: 'b', commitSha: COMMIT_B, argv: ['pnpm', 'run', 'build'] },
      ]);
    });

    it('says nothing when branch A fails alone, and does not build branch B', async () => {
      const { asked, checkBaseline } = failing('a');
      const analyzer = createBuildAnalyzer({ checkBaseline, sandbox: brokenMerge() });

      expect(await analyzer.analyze(makeContext({}))).toEqual({ verdict: 'clean', findings: [] });
      expect(asked.map((req) => req.tree)).toEqual(['a']);
    });

    it('says nothing when branch B fails alone, whatever its output', async () => {
      const { checkBaseline } = failing('b');
      const analyzer = createBuildAnalyzer({ checkBaseline, sandbox: brokenMerge() });

      expect(await analyzer.analyze(makeContext({}))).toEqual({ verdict: 'clean', findings: [] });
    });

    it('is never asked when the merge builds', async () => {
      const { asked, checkBaseline } = failing('a');
      const analyzer = createBuildAnalyzer({
        checkBaseline,
        sandbox: makeSandbox(() => okSandbox()),
      });

      expect((await analyzer.analyze(makeContext({}))).verdict).toBe('clean');
      expect(asked).toEqual([]);
    });

    it.each([
      ['skipped', { kind: 'skipped' }, { verdict: 'skipped', findings: [] }],
      [
        'timeout',
        { kind: 'timeout', diagnostic: 'slow' },
        { verdict: 'timeout', findings: [], diagnostic: 'slow' },
      ],
      [
        'infra-failure',
        { kind: 'infra-failure', diagnostic: 'docker down' },
        { verdict: 'infra-failure', findings: [], diagnostic: 'docker down' },
      ],
    ] as const)(
      'answers a baseline that was %s as that, never as clean or a Finding',
      async (_name, outcome, expected) => {
        const analyzer = createBuildAnalyzer({
          checkBaseline: () => Promise.resolve(outcome),
          sandbox: brokenMerge(),
        });
        expect(await analyzer.analyze(makeContext({}))).toEqual(expected);
      },
    );
  });

  it('maps sandbox infrastructure errors, timeouts, and cancellations accurately', async () => {
    const unavailable = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() =>
        Promise.reject(
          new InterlockError('SANDBOX_UNAVAILABLE', 'docker is not running', {
            infra: true,
            remedy: 'Start Docker',
          }),
        ),
      ),
    });
    const uRes = await unavailable.analyze(makeContext({}));
    expect(uRes.verdict).toBe('infra-failure');
    expect(uRes.diagnostic).toContain('Start Docker');

    const timedOut = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() =>
        Promise.reject(new InterlockError('SANDBOX_TIMEOUT', 'exceeded 60000ms', { infra: true })),
      ),
    });
    const tRes = await timedOut.analyze(makeContext({}));
    expect(tRes.verdict).toBe('timeout');

    const cancelled = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() =>
        Promise.reject(new InterlockError('REQUEST_CANCELLED', 'superseded')),
      ),
    });
    const cRes = await cancelled.analyze(makeContext({}));
    expect(cRes.verdict).toBe('skipped');
  });

  it('rethrows unexpected non-infra errors rather than hiding them as infra-failure', async () => {
    const buggy = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() => Promise.reject(new TypeError('unexpected bug'))),
    });
    await expect(buggy.analyze(makeContext({}))).rejects.toThrow('unexpected bug');

    // An error of Interlock's own that is not the environment is a bug too.
    const refused = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() =>
        Promise.reject(new InterlockError('GIT_COMMAND_FAILED', 'a bug of our own')),
      ),
    });
    await expect(refused.analyze(makeContext({}))).rejects.toThrow('a bug of our own');
  });

  it('runs end-to-end against a real shadow repo and pool slot without touching the user repo', async () => {
    const root = mkdtempSync(join(tmpdir(), 'interlock-build-test-'));
    tempDirs.push(root);
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');

    const git = (dir: string, ...args: string[]): string =>
      execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' }).trim();

    execFileSync('git', ['init', '-q', '-b', 'main', repoDir], { stdio: 'pipe' });
    git(repoDir, 'config', 'user.email', 'test@example.com');
    git(repoDir, 'config', 'user.name', 'Test');
    git(repoDir, 'config', 'maintenance.auto', 'false');
    git(repoDir, 'config', 'gc.auto', '0');

    writeFileSync(
      join(repoDir, 'package.json'),
      JSON.stringify({
        name: 'e2e-build',
        packageManager: 'pnpm@11.20.0',
        scripts: { build: 'node build.mjs' },
      }),
    );
    writeFileSync(join(repoDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(repoDir, 'index.ts'), 'export const x = 1;\n');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-qm', 'init');

    const baseSha = git(repoDir, 'rev-parse', 'HEAD');
    git(repoDir, 'checkout', '-qb', 'feature-a');
    writeFileSync(join(repoDir, 'a.ts'), 'export const a = 1;\n');
    git(repoDir, 'add', 'a.ts');
    git(repoDir, 'commit', '-qm', 'a');
    const commitA = git(repoDir, 'rev-parse', 'HEAD');

    git(repoDir, 'checkout', '-qb', 'feature-b', baseSha);
    writeFileSync(join(repoDir, 'b.ts'), 'export const b = 2;\n');
    git(repoDir, 'add', 'b.ts');
    git(repoDir, 'commit', '-qm', 'b');
    const commitB = git(repoDir, 'rev-parse', 'HEAD');
    git(repoDir, 'checkout', '-q', 'main');

    const runner = createGitRunner();
    const userRepo = await openUserRepo(repoDir, { runner });
    const repoId = ulid<RepoId>();
    const shadow = await ensureShadow(userRepo, { repoId, dataDir, runner });
    const depTreeOid = (await runner.run(shadow, ['rev-parse', `${baseSha}^{tree}`])).stdout.trim();

    const merged = await speculativeMerge(
      { shadow, mergeBaseSha: baseSha, commitA, commitB },
      { runner },
    );
    expect(merged.clean).toBe(true);

    const pool = createWorktreePool(shadow, { runner, dataDir, repoId });
    const analyzer = createBuildAnalyzer({
      checkBaseline: buildsClean,
      sandbox: makeSandbox(() =>
        okSandbox({
          exitCode: 1,
          stderr: 'b.ts:1:1 - error: asset bundle failed',
          durationMs: 12,
        }),
      ),
    });

    const slotOutcome = await pool.withSlot(
      {
        key: makePairKey(BRANCH_A, BRANCH_B),
        commitA,
        commitB,
        merged,
        dependencyTreeOid: depTreeOid,
      },
      (slot) =>
        analyzer.analyze({
          runId: RUN_ID,
          branchA: BRANCH_A,
          branchB: BRANCH_B,
          changeSetA: makeChangeSet(CS_A_ID, BRANCH_A, ['a.ts']),
          changeSetB: makeChangeSet(CS_B_ID, BRANCH_B, ['b.ts']),
          mergeRequest: { shadow, mergeBaseSha: baseSha, commitA, commitB },
          merged,
          slot,
          runner,
          logger: silentLogger,
          signal: new AbortController().signal,
        }),
    );

    expect(slotOutcome.kind).toBe('ran');
    if (slotOutcome.kind !== 'ran') return;
    const outcome = slotOutcome.value;
    expect(outcome.verdict).toBe('findings');
    expect(outcome.findings[0]?.attribution.originBranch).toBeNull();
    expect(git(repoDir, 'status', '--porcelain')).toBe('');
  });

  describe('identity', () => {
    const findingFor = (output: string, pair: [BranchRefId, BranchRefId] = [BRANCH_A, BRANCH_B]) =>
      buildFindingFromFailure({
        runId: RUN_ID,
        branchA: pair[0],
        branchB: pair[1],
        changeSetA: null,
        changeSetB: null,
        tool: 'pnpm run build',
        exitCode: 2,
        output,
        now: '2026-01-01T00:00:00.000Z',
      });

    it('keys a build Finding on the pair unordered and the rule, whatever its output', () => {
      const key = buildFindingKey(findingFor('src/a.ts(12,4): error one'));
      expect(key).not.toBeNull();
      expect(buildFindingKey(findingFor('src/a.ts(12,4): error one', [BRANCH_B, BRANCH_A]))).toBe(
        key,
      );
      expect(buildFindingKey(findingFor('src/z.ts(1,1): error two'))).toBe(key);
      expect(buildFindingKey(findingFor('x', [BRANCH_A, ulid<BranchRefId>()]))).not.toBe(key);
    });

    it('holds a dismissal while the located lines stand, wherever they moved and whatever else ran', () => {
      const content = buildFindingContent(
        findingFor('> build\n/work/src/a.ts(12,4): error TS2345: broken\nDone in 1.2s'),
      );
      expect(
        buildFindingContent(
          findingFor('> build\nsrc/a.ts(99,1): error TS2345: broken\nDone in 9.8s'),
        ),
      ).toBe(content);
      expect(
        buildFindingContent(
          findingFor('> build\nsrc/a.ts(12,4): error TS2554: other\nDone in 1.2s'),
        ),
      ).not.toBe(content);
    });

    it('holds one with nothing located while only its numbers move', () => {
      const content = buildFindingContent(findingFor('bundle failed after 312 modules in 1.2s'));
      expect(buildFindingContent(findingFor('bundle failed after 318 modules in 4.0s'))).toBe(
        content,
      );
      expect(buildFindingContent(findingFor('bundle crashed after 312 modules in 1.2s'))).not.toBe(
        content,
      );
    });

    it('answers another kind, or one with no output, with null', () => {
      const textual = { ...findingFor('x'), kind: 'textual' as const };
      expect(buildFindingKey(textual)).toBeNull();
      expect(buildFindingContent(textual)).toBeNull();
      expect(buildFindingContent({ ...findingFor('x'), evidence: [] })).toBeNull();
    });
  });

  it('normalizes ANSI codes, container prefixes, and positions; parses source locations safely', () => {
    expect(normalizeBuildOutput('\x1b[31m/work/src/a.ts:10:2 - error\x1b[0m')).toBe(
      'src/a.ts:<pos> - error',
    );
    expect(parseBuildLocations('\x1b[31msrc/a.ts:10:2 - error\x1b[0m')).toEqual([
      { path: 'src/a.ts', line: 10, column: 2 },
    ]);
    expect(
      parseBuildLocations(
        '/work/src/a.ts(10,3): err\n../outside.ts:1:1\nsrc/b.ts:4:2 - err\n./src/c.ts:7:1 - err',
      ),
    ).toEqual([
      { path: 'src/a.ts', line: 10, column: 3 },
      { path: 'src/b.ts', line: 4, column: 2 },
      { path: 'src/c.ts', line: 7, column: 1 },
    ]);
  });
});
