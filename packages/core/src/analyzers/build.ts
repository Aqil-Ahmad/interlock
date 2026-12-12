import { createHash } from 'node:crypto';
import { isInterlockError, redact, ulid } from '@interlock/shared';
import type {
  BranchRefId,
  ChangeSet,
  Evidence,
  Finding,
  FindingId,
  ProcessOutputEvidence,
  RepoConfigOverride,
  SourceLocation,
  SpanEvidence,
} from '@interlock/shared';
import { shellCommand, TREE_TARGET } from '../sandbox/docker-args.js';
import type { SandboxMount } from '../sandbox/docker-args.js';
import type { SandboxResult, SandboxRunner } from '../sandbox/runner.js';
import { detectToolchain, toolchainUnsupported } from '../sandbox/toolchain.js';
import type { BuildPlan, ToolchainCache } from '../sandbox/toolchain.js';
import { CLEAN, infraFailure, infraFailureFrom } from './analyzer.js';
import type { Analyzer, AnalyzerContext, AnalyzerOutcome } from './analyzer.js';
import { MAX_TOOL_OUTPUT_CHARS, UNATTRIBUTED_CONFIDENCE } from './attribution.js';

/**
 * The build analyzer: runs the project's build command on the merged tree in
 * the Docker sandbox, filters out failures already present in the baseline
 * (merge base or either branch alone), and attributes the merge-induced
 * failure to the two branches.
 */

export const BUILD_RULE = 'merge-breaks-build';

const BUILD_TITLE = 'The merged tree fails to build';

const BUILD_DESCRIPTION =
  'Each branch builds on its own, and the merge of the two does not. The build output names the failure.';

const ATTRIBUTED_RATIONALE =
  'The build failure points to files changed by one branch in the merge.';

const UNATTRIBUTED_RATIONALE =
  'The build failed on the merged tree, and the output does not isolate which branch caused the failure.';

const TRUNCATION_NOTICE = '\n...[truncated]';

export type BuildBaselineTree = 'base' | 'a' | 'b';

export interface BuildBaselineRequest {
  readonly tree: BuildBaselineTree;
  readonly commitSha: string;
  readonly argv: readonly string[];
  readonly signal: AbortSignal;
}

export type BuildTreeOutcome =
  | { readonly kind: 'passed' }
  | {
      readonly kind: 'failed';
      readonly exitCode: number;
      readonly output: string;
      readonly tool: string;
    }
  | { readonly kind: 'skipped' }
  | { readonly kind: 'timeout'; readonly diagnostic: string }
  | { readonly kind: 'infra-failure'; readonly diagnostic: string };

export interface BuildAnalyzerOptions {
  /** Docker sandbox runner: the only place repository build commands execute. */
  readonly sandbox: SandboxRunner;
  /** Optional `.interlock.json` override for toolchain detection. */
  readonly repoConfig?: RepoConfigOverride;
  /** Optional shared toolchain detection cache. */
  readonly toolchainCache?: ToolchainCache;
  /** Optional read-only or cache mounts passed to the sandbox for each run. */
  readonly mounts?: readonly SandboxMount[];
  /** Optional host cache root when writable cache mounts are supplied. */
  readonly cacheRoot?: string;
  /**
   * Optional baseline checker for the merge base and each branch alone.
   * When provided, failures already present on the base or either branch are
   * filtered out so only merge-induced build failures produce Findings.
   */
  readonly checkBaseline?: (request: BuildBaselineRequest) => Promise<BuildTreeOutcome>;
}

/**
 * Create the build analyzer bound to a `SandboxRunner`.
 *
 * Unlike the textual analyzer, building executes repository code and therefore
 * requires both a clean-merge pool slot (`needsSlot: true`) and the Docker
 * sandbox.
 */
export function createBuildAnalyzer(options: BuildAnalyzerOptions): Analyzer {
  const { sandbox, repoConfig, toolchainCache, mounts, cacheRoot, checkBaseline } = options;

  return {
    kind: 'build',
    name: 'build',
    version: 1,
    needsSlot: true,

    // A conflicted merge never enters a pool slot; textual analysis already
    // reports the merge conflict.
    appliesTo: (context: AnalyzerContext) => context.merged.clean,

    analyze: async (context: AnalyzerContext): Promise<AnalyzerOutcome> => {
      const { slot, mergeRequest, signal } = context;
      if (slot === null) {
        return infraFailure('the build analyzer was asked to run without a pool slot');
      }

      const log = context.logger.child('build', { runId: context.runId });

      let buildPlan: BuildPlan;
      try {
        const toolchain = await detectToolchain({
          shadow: mergeRequest.shadow,
          tree: slot.treeOid,
          runner: context.runner,
          ...(repoConfig?.toolchain === undefined ? {} : { override: repoConfig.toolchain }),
          ...(toolchainCache === undefined ? {} : { cache: toolchainCache }),
          logger: log,
        });
        buildPlan = toolchain.build;
      } catch (error) {
        if (!isInterlockError(error) || !error.infra) throw error;
        log.warn('build toolchain detection failed', { code: error.code });
        return infraFailureFrom(error);
      }

      if (buildPlan.status === 'none') return CLEAN;
      if (buildPlan.status === 'unsupported') {
        return infraFailureFrom(toolchainUnsupported('build', buildPlan));
      }

      const argv =
        buildPlan.origin === 'detected' ? buildPlan.argv : shellCommand(buildPlan.command);
      const tool = buildPlan.origin === 'detected' ? buildPlan.argv.join(' ') : 'override';

      const mergeOutcome = await runBuildInSandbox(sandbox, {
        tree: slot.path,
        argv,
        tool,
        ...(mounts === undefined ? {} : { mounts }),
        ...(cacheRoot === undefined ? {} : { cacheRoot }),
        signal,
      });

      if (mergeOutcome.kind === 'passed') return CLEAN;
      if (mergeOutcome.kind === 'skipped') return { verdict: 'skipped', findings: [] };
      if (mergeOutcome.kind === 'timeout') {
        return { verdict: 'timeout', findings: [], diagnostic: mergeOutcome.diagnostic };
      }
      if (mergeOutcome.kind === 'infra-failure') {
        return infraFailure(mergeOutcome.diagnostic);
      }

      let inducedOutput = mergeOutcome.output;
      if (checkBaseline !== undefined) {
        const baselineResult = await filterWithBaseline(
          inducedOutput,
          {
            mergeBaseSha: mergeRequest.mergeBaseSha,
            commitA: mergeRequest.commitA,
            commitB: mergeRequest.commitB,
            argv,
            signal,
          },
          checkBaseline,
        );
        if (baselineResult.kind === 'skipped') return { verdict: 'skipped', findings: [] };
        if (baselineResult.kind === 'timeout') {
          return { verdict: 'timeout', findings: [], diagnostic: baselineResult.diagnostic };
        }
        if (baselineResult.kind === 'infra-failure') {
          return infraFailure(baselineResult.diagnostic);
        }
        if (baselineResult.kind === 'pre-existing') return CLEAN;
        inducedOutput = baselineResult.output;
      }

      const finding = buildFindingFromFailure({
        runId: context.runId,
        branchA: context.branchA,
        branchB: context.branchB,
        changeSetA: context.changeSetA,
        changeSetB: context.changeSetB,
        tool: mergeOutcome.tool,
        exitCode: mergeOutcome.exitCode,
        output: inducedOutput,
        now: new Date().toISOString(),
      });

      return { verdict: 'findings', findings: [finding] };
    },
  };
}

/**
 * Run a build command inside the Docker sandbox and map its result or
 * infrastructure error to a `BuildTreeOutcome`.
 */
export async function runBuildInSandbox(
  sandbox: SandboxRunner,
  request: {
    readonly tree: string;
    readonly argv: readonly string[];
    readonly tool: string;
    readonly mounts?: readonly SandboxMount[];
    readonly cacheRoot?: string;
    readonly signal: AbortSignal;
  },
): Promise<BuildTreeOutcome> {
  let result: SandboxResult;
  try {
    result = await sandbox.run({
      tree: request.tree,
      argv: request.argv,
      ...(request.mounts === undefined ? {} : { mounts: request.mounts }),
      ...(request.cacheRoot === undefined ? {} : { cacheRoot: request.cacheRoot }),
      signal: request.signal,
    });
  } catch (error) {
    if (!isInterlockError(error)) throw error;
    if (error.code === 'REQUEST_CANCELLED') return { kind: 'skipped' };
    if (error.code === 'SANDBOX_TIMEOUT') {
      return { kind: 'timeout', diagnostic: redact(error.message) };
    }
    if (!error.infra) throw error;
    const remedy = error.remedy === undefined ? '' : ` (${error.remedy})`;
    return {
      kind: 'infra-failure',
      diagnostic: redact(`${error.code}: ${error.message}${remedy}`),
    };
  }

  if (result.exitCode === 0) return { kind: 'passed' };

  const combined = formatBuildOutput(result.stdout, result.stderr);
  return {
    kind: 'failed',
    exitCode: result.exitCode,
    output: boundOutput(redact(combined)),
    tool: request.tool,
  };
}

/**
 * Compare the merge's build failure output against the merge base and each
 * branch alone. Returns `pre-existing` when the baseline already explains the
 * failure, or `induced` with only the lines new to the merge.
 */
async function filterWithBaseline(
  mergeOutput: string,
  params: {
    readonly mergeBaseSha: string;
    readonly commitA: string;
    readonly commitB: string;
    readonly argv: readonly string[];
    readonly signal: AbortSignal;
  },
  checkBaseline: (request: BuildBaselineRequest) => Promise<BuildTreeOutcome>,
): Promise<
  | { readonly kind: 'induced'; readonly output: string }
  | { readonly kind: 'pre-existing' }
  | { readonly kind: 'skipped' }
  | { readonly kind: 'timeout'; readonly diagnostic: string }
  | { readonly kind: 'infra-failure'; readonly diagnostic: string }
> {
  const baselineEntries: readonly [BuildBaselineTree, string][] = [
    ['base', params.mergeBaseSha],
    ['a', params.commitA],
    ['b', params.commitB],
  ];

  const baselineOutputs: string[] = [];
  for (const [tree, commitSha] of baselineEntries) {
    const outcome = await checkBaseline({
      tree,
      commitSha,
      argv: params.argv,
      signal: params.signal,
    });
    if (outcome.kind === 'skipped') return outcome;
    if (outcome.kind === 'timeout') return outcome;
    if (outcome.kind === 'infra-failure') return outcome;
    if (outcome.kind === 'failed') {
      baselineOutputs.push(outcome.output);
    }
  }

  if (baselineOutputs.length === 0) {
    return { kind: 'induced', output: mergeOutput };
  }

  const filtered = diffBuildOutputs(mergeOutput, baselineOutputs);
  if (filtered === null) return { kind: 'pre-existing' };
  return { kind: 'induced', output: filtered };
}

/**
 * Subtract baseline failure lines from the merge's build output using
 * normalized line signatures. Returns `null` when every failure line in the
 * merge output is already explained by at least one baseline run.
 */
export function diffBuildOutputs(
  mergeOutput: string,
  baselineOutputs: readonly string[],
): string | null {
  const normalizedMerge = normalizeBuildOutput(mergeOutput);
  if (normalizedMerge === '') return null;

  for (const baseOut of baselineOutputs) {
    if (normalizeBuildOutput(baseOut) === normalizedMerge) {
      return null;
    }
  }

  const baselineLines = new Set<string>();
  for (const baseOut of baselineOutputs) {
    for (const line of baseOut.split(/\r?\n/u)) {
      const norm = normalizeBuildOutput(line);
      if (norm !== '') baselineLines.add(norm);
    }
  }

  const remaining = mergeOutput.split(/\r?\n/u).filter((line) => {
    const norm = normalizeBuildOutput(line);
    return norm !== '' && !baselineLines.has(norm);
  });

  if (remaining.length === 0) return null;
  return boundOutput(remaining.join('\n'));
}

/**
 * Strip container paths, ANSI escape sequences, and line/column numbers so
 * equivalent build diagnostics compare equal across trees and runs.
 */
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, 'gu');

export function normalizeBuildOutput(output: string): string {
  return output
    .replace(ANSI_ESCAPE, '')
    .replaceAll(`${TREE_TARGET}/`, '')
    .replace(/:\d+:\d+/gu, ':<pos>')
    .replace(/\(\d+,\d+\)/gu, '(<pos>)')
    .trim();
}

/**
 * Extract relative source locations from common compiler/bundler diagnostics
 * (e.g. `src/foo.ts(12,3): error ...` or `src/foo.ts:12:3 - error ...`).
 */
export function parseBuildLocations(output: string): SourceLocation[] {
  const locations: SourceLocation[] = [];
  const seen = new Set<string>();
  const pattern =
    /(?:^|[\s(])(?:\/work\/)?([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?:\((\d+),(\d+)\)|:(\d+):(\d+))/gmu;

  for (const match of output.matchAll(pattern)) {
    const rawPath = match[1];
    if (rawPath === undefined || rawPath.startsWith('/') || rawPath.includes('..')) continue;
    const lineStr = match[2] ?? match[4];
    const colStr = match[3] ?? match[5];
    const line = Number(lineStr);
    const column = colStr === undefined ? null : Number(colStr);
    if (!Number.isInteger(line) || line < 1) continue;
    const key = `${rawPath}:${line}:${column ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push({ path: rawPath, line, column: Number.isInteger(column) ? column : null });
  }

  return locations;
}

/**
 * Construct a build `Finding` with redacted `ProcessOutputEvidence`, parsed
 * source locations, and conservative branch attribution.
 */
export function buildFindingFromFailure(params: {
  readonly runId: AnalyzerContext['runId'];
  readonly branchA: BranchRefId;
  readonly branchB: BranchRefId;
  readonly changeSetA: ChangeSet | null;
  readonly changeSetB: ChangeSet | null;
  readonly tool: string;
  readonly exitCode: number;
  readonly output: string;
  readonly now: string;
}): Finding {
  const safeOutput = boundOutput(redact(params.output));
  const locations = parseBuildLocations(safeOutput);

  const touchedA = changedPathsOf(params.changeSetA);
  const touchedB = changedPathsOf(params.changeSetB);

  let originBranch: BranchRefId | null = null;
  let confidence = UNATTRIBUTED_CONFIDENCE;
  let rationale = UNATTRIBUTED_RATIONALE;
  const spans: SpanEvidence[] = [];

  if (locations.length > 0 && params.changeSetA !== null && params.changeSetB !== null) {
    const hitA = locations.some((loc) => touchedA.has(loc.path));
    const hitB = locations.some((loc) => touchedB.has(loc.path));

    if (hitA && !hitB) {
      originBranch = params.branchA;
      confidence = 1;
      rationale = ATTRIBUTED_RATIONALE;
    } else if (hitB && !hitA) {
      originBranch = params.branchB;
      confidence = 1;
      rationale = ATTRIBUTED_RATIONALE;
    }

    for (const loc of locations) {
      if (touchedA.has(loc.path)) {
        spans.push(spanFromLocation(params.branchA, loc, safeOutput));
      }
      if (touchedB.has(loc.path)) {
        spans.push(spanFromLocation(params.branchB, loc, safeOutput));
      }
    }
  }

  const processEvidence: ProcessOutputEvidence = {
    type: 'process-output',
    tool: params.tool,
    exitCode: params.exitCode,
    output: safeOutput,
    locations,
  };

  const evidence: Evidence[] = [processEvidence, ...spans];

  return {
    id: ulid<FindingId>(),
    runId: params.runId,
    kind: 'build',
    rule: BUILD_RULE,
    severity: 'high',
    confidence,
    status: 'open',
    title: BUILD_TITLE,
    description: BUILD_DESCRIPTION,
    attribution: {
      branchA: params.branchA,
      branchB: params.branchB,
      originBranch,
      rationale,
    },
    evidence,
    firstSeenAt: params.now,
    updatedAt: params.now,
    resolvedAt: null,
  };
}

/** Stable reconciliation key for a build Finding across runs, unordered by branch. */
export function buildFindingKey(
  branchA: BranchRefId,
  branchB: BranchRefId,
  rule: string = BUILD_RULE,
): string {
  const [first, second] = branchA < branchB ? [branchA, branchB] : [branchB, branchA];
  return JSON.stringify(['build', first, second, rule]);
}

/** Content hash for build Finding dismissal matching: ignores line/column shifts. */
export function buildFindingContent(output: string): string {
  return createHash('sha256')
    .update(normalizeBuildOutput(redact(output)))
    .digest('hex');
}

function changedPathsOf(changeSet: ChangeSet | null): Set<string> {
  const paths = new Set<string>();
  if (changeSet === null) return paths;
  for (const file of changeSet.files) {
    paths.add(file.path);
    if (file.previousPath !== null) paths.add(file.previousPath);
  }
  return paths;
}

function spanFromLocation(
  branchRefId: BranchRefId,
  loc: SourceLocation,
  output: string,
): SpanEvidence {
  const firstLine = output.split(/\r?\n/u)[0] ?? '';
  return {
    type: 'span',
    branchRefId,
    path: loc.path,
    startLine: loc.line,
    endLine: loc.line,
    excerpt: firstLine.slice(0, 200),
  };
}

function formatBuildOutput(stdout: string, stderr: string): string {
  const parts = [stderr.trim(), stdout.trim()].filter((part) => part !== '');
  return parts.join('\n');
}

function boundOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  const keep = MAX_TOOL_OUTPUT_CHARS - TRUNCATION_NOTICE.length;
  return `${text.slice(0, Math.max(0, keep))}${TRUNCATION_NOTICE}`;
}
