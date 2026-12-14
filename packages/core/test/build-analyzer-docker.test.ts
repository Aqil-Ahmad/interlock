import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, makePairKey, silentLogger, ulid } from '@interlock/shared';
import type {
  BranchRefId,
  ChangeSet,
  ChangeSetId,
  ProcessOutputEvidence,
  RepoId,
  SpeculativeRunId,
} from '@interlock/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUILD_RULE,
  SANDBOX_LABEL,
  createBuildAnalyzer,
  createGitRunner,
  createSandboxRunner,
  createWorktreePool,
  ensureShadow,
  openUserRepo,
  speculativeMerge,
} from '../src/index.js';
import { TEST_IMAGE, removeLabelled, sandboxSuiteStatus } from './support/docker.js';

const status = sandboxSuiteStatus();

const BRANCH_A = '01ARZ3NDEKTSV4RRFFQ69G5GAA' as BranchRefId;
const BRANCH_B = '01ARZ3NDEKTSV4RRFFQ69G5GAB' as BranchRefId;
const RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5GAC' as SpeculativeRunId;
const CS_A_ID = '01ARZ3NDEKTSV4RRFFQ69G5GAD' as ChangeSetId;
const CS_B_ID = '01ARZ3NDEKTSV4RRFFQ69G5GAE' as ChangeSetId;

let root: string;
let owner: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'interlock-build-docker-'));
  owner = `build-test-${randomUUID()}`;
});

afterEach(() => {
  if (status.blocker === null) removeLabelled(`${SANDBOX_LABEL}=${owner}`);
  rmSync(root, { recursive: true, force: true });
});

function makeChangeSet(
  id: ChangeSetId,
  branchRefId: BranchRefId,
  baseSha: string,
  headSha: string,
  paths: readonly string[],
): ChangeSet {
  return {
    id,
    branchRefId,
    snapshotId: null,
    mergeBaseSha: baseSha,
    headSha,
    files: paths.map((path) => ({
      path,
      previousPath: null,
      kind: 'modified',
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }],
      symbols: [],
      binary: false,
    })),
    computedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe.skipIf(status.blocker !== null)('build analyzer with Docker sandbox', () => {
  it('executes the build override inside Docker and raises a redacted Finding on failure', async () => {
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
        name: 'docker-build-test',
        packageManager: 'pnpm@11.20.0',
        scripts: { build: 'node build.mjs' },
      }),
    );
    writeFileSync(join(repoDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(repoDir, 'a.js'), 'export const a = 1;\n');
    writeFileSync(join(repoDir, 'b.js'), 'export const b = 1;\n');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-qm', 'init');

    const baseSha = git(repoDir, 'rev-parse', 'HEAD');
    git(repoDir, 'checkout', '-qb', 'feature-a');
    writeFileSync(join(repoDir, 'a.js'), 'export const a = 2;\n');
    git(repoDir, 'add', 'a.js');
    git(repoDir, 'commit', '-qm', 'a');
    const commitA = git(repoDir, 'rev-parse', 'HEAD');

    git(repoDir, 'checkout', '-qb', 'feature-b', baseSha);
    writeFileSync(
      join(repoDir, 'b.js'),
      'console.error("/work/b.js:2:1 - error: ghp_1234567890abcdefghijklmnopqrstuvwxyz"); process.exit(2);\n',
    );
    git(repoDir, 'add', 'b.js');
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

    const sandbox = createSandboxRunner({
      owner,
      config: {
        ...DEFAULT_CONFIG.sandbox,
        image: TEST_IMAGE,
        cpuLimit: 1,
        memoryLimitMb: 256,
        timeoutMs: 20_000,
      },
    });

    const pool = createWorktreePool(shadow, { runner, dataDir, repoId });

    const passingAnalyzer = createBuildAnalyzer({
      checkBaseline: () => Promise.resolve({ kind: 'passed' }),
      sandbox,
      repoConfig: { toolchain: { build: 'node a.js' } },
    });
    const passSlot = await pool.withSlot(
      {
        key: makePairKey(BRANCH_A, BRANCH_B),
        commitA,
        commitB,
        merged,
        dependencyTreeOid: depTreeOid,
      },
      (slot) =>
        passingAnalyzer.analyze({
          runId: RUN_ID,
          branchA: BRANCH_A,
          branchB: BRANCH_B,
          changeSetA: makeChangeSet(CS_A_ID, BRANCH_A, baseSha, commitA, ['a.js']),
          changeSetB: makeChangeSet(CS_B_ID, BRANCH_B, baseSha, commitB, ['b.js']),
          mergeRequest: { shadow, mergeBaseSha: baseSha, commitA, commitB },
          merged,
          slot,
          runner,
          logger: silentLogger,
          signal: new AbortController().signal,
        }),
    );
    expect(passSlot.kind).toBe('ran');
    if (passSlot.kind === 'ran') {
      expect(passSlot.value.verdict).toBe('clean');
    }

    const failingAnalyzer = createBuildAnalyzer({
      checkBaseline: () => Promise.resolve({ kind: 'passed' }),
      sandbox,
      repoConfig: { toolchain: { build: 'node b.js' } },
    });
    const failSlot = await pool.withSlot(
      {
        key: makePairKey(BRANCH_A, BRANCH_B),
        commitA,
        commitB,
        merged,
        dependencyTreeOid: depTreeOid,
      },
      (slot) =>
        failingAnalyzer.analyze({
          runId: RUN_ID,
          branchA: BRANCH_A,
          branchB: BRANCH_B,
          changeSetA: makeChangeSet(CS_A_ID, BRANCH_A, baseSha, commitA, ['a.js']),
          changeSetB: makeChangeSet(CS_B_ID, BRANCH_B, baseSha, commitB, ['b.js']),
          mergeRequest: { shadow, mergeBaseSha: baseSha, commitA, commitB },
          merged,
          slot,
          runner,
          logger: silentLogger,
          signal: new AbortController().signal,
        }),
    );

    expect(failSlot.kind).toBe('ran');
    if (failSlot.kind !== 'ran') return;
    const outcome = failSlot.value;
    expect(outcome.verdict).toBe('findings');
    expect(outcome.findings[0]?.rule).toBe(BUILD_RULE);
    expect(outcome.findings[0]?.attribution.originBranch).toBeNull();

    const proc = outcome.findings[0]?.evidence.find(
      (e): e is ProcessOutputEvidence => e.type === 'process-output',
    );
    expect(proc?.exitCode).toBe(2);
    expect(proc?.output).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyz');
    expect(proc?.locations).toEqual([{ path: 'b.js', line: 2, column: 1 }]);
    expect(git(repoDir, 'status', '--porcelain')).toBe('');
  }, 60_000);
});
