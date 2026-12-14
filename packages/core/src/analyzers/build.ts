import { createHash } from 'node:crypto';
import { isInterlockError, redact, REDACTED, ulid } from '@interlock/shared';
import type {
  BranchRefId,
  ChangeSet,
  Evidence,
  Finding,
  FindingId,
  ProcessOutputEvidence,
  RepoConfigOverride,
  SourceLocation,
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
 * The build analyzer: the project's build command run on the merged tree in
 * the Docker sandbox, kept only when each branch builds on its own, and the
 * files its output names set against what each branch changed.
 *
 * A build answers pass or fail, and its output is not a list of diagnostics
 * with identities the way the compiler's is: progress lines, timings, counts
 * and hashes change from run to run. So the baseline is not subtracted line by
 * line, which would call a build already broken on `main` broken by the merge
 * whenever a timing differed. The merge broke the build when both branches
 * build and it does not; when either branch fails alone, the analyzer cannot
 * tell what the merge added, and says nothing.
 */

export const BUILD_RULE = 'merge-breaks-build';

const BUILD_TITLE = 'The merged tree fails to build';

const BUILD_DESCRIPTION =
  'Each branch builds on its own, and the merge of the two does not. The build output names the failure.';

/**
 * What the rationale says when the output names files. The file a failure is
 * reported in is usually the one that depends on the change, not the one that
 * made it, so which branches touched it is evidence and never a verdict on who
 * caused the break.
 */
const LOCATED_RATIONALE = 'The build failed on the merged tree. The output names files changed by';

const UNATTRIBUTED_RATIONALE =
  'The build failed on the merged tree, and the output does not isolate which branch caused the failure.';

const TRUNCATION_NOTICE = '\n...[truncated]...\n';

/** How much of a bounded output is its head; the rest is its tail. */
const HEAD_SHARE = 1 / 3;

/** The longest override command an evidence's `tool` carries. */
const MAX_TOOL_LABEL_CHARS = 200;

/** Each branch alone: the merge base is not asked, since its result changes nothing. */
export type BuildBaselineTree = 'a' | 'b';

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
   * Builds each branch alone, so only a failure the merge introduced produces
   * a Finding. Asked only once the merge has failed, and for branch B only
   * once branch A has built.
   *
   * Required, so no analyzer can be made without deciding: with no baseline a
   * repository that already fails to build, or a build that cannot run in the
   * sandbox at all, would raise a Finding for every pair it is merged in.
   */
  readonly checkBaseline: (request: BuildBaselineRequest) => Promise<BuildTreeOutcome>;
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
      const tool = toolLabel(
        buildPlan.origin === 'detected' ? buildPlan.argv.join(' ') : buildPlan.command,
      );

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

      const baseline = await branchesBuildAlone(
        { commitA: mergeRequest.commitA, commitB: mergeRequest.commitB, argv, signal },
        checkBaseline,
      );
      if (baseline.kind === 'skipped') return { verdict: 'skipped', findings: [] };
      if (baseline.kind === 'timeout') {
        return { verdict: 'timeout', findings: [], diagnostic: baseline.diagnostic };
      }
      if (baseline.kind === 'infra-failure') return infraFailure(baseline.diagnostic);
      if (baseline.kind === 'branch-fails') {
        log.debug('merge build failure not judged: a branch fails to build alone', {
          tree: baseline.tree,
        });
        return CLEAN;
      }

      const finding = buildFindingFromFailure({
        runId: context.runId,
        branchA: context.branchA,
        branchB: context.branchB,
        changeSetA: context.changeSetA,
        changeSetB: context.changeSetB,
        tool: mergeOutcome.tool,
        exitCode: mergeOutcome.exitCode,
        output: mergeOutcome.output,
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
    output: boundOutput(redactBuild(combined)),
    tool: request.tool,
  };
}

/**
 * Whether each branch builds on its own: `built` when both do, or the first
 * that does not. Sequential, and stopped at the first failure, since each is
 * a whole build and one failure settles the answer.
 */
async function branchesBuildAlone(
  params: {
    readonly commitA: string;
    readonly commitB: string;
    readonly argv: readonly string[];
    readonly signal: AbortSignal;
  },
  checkBaseline: (request: BuildBaselineRequest) => Promise<BuildTreeOutcome>,
): Promise<
  | { readonly kind: 'built' }
  | { readonly kind: 'branch-fails'; readonly tree: BuildBaselineTree }
  | { readonly kind: 'skipped' }
  | { readonly kind: 'timeout'; readonly diagnostic: string }
  | { readonly kind: 'infra-failure'; readonly diagnostic: string }
> {
  const branches: readonly (readonly [BuildBaselineTree, string])[] = [
    ['a', params.commitA],
    ['b', params.commitB],
  ];
  for (const [tree, commitSha] of branches) {
    const outcome = await checkBaseline({
      tree,
      commitSha,
      argv: params.argv,
      signal: params.signal,
    });
    if (outcome.kind === 'failed') return { kind: 'branch-fails', tree };
    if (outcome.kind !== 'passed') return outcome;
  }
  return { kind: 'built' };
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

  // A colour code before a path takes the boundary the path needs to match.
  for (const match of output.replace(ANSI_ESCAPE, '').matchAll(pattern)) {
    // `./src/a.ts` is the path git and the change set know as `src/a.ts`.
    const rawPath = match[1]?.replace(/^(?:\.\/)+/u, '');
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
  const safeOutput = boundOutput(redactBuild(params.output));
  const locations = parseBuildLocations(safeOutput);

  const touchedA = changedPathsOf(params.changeSetA);
  const touchedB = changedPathsOf(params.changeSetB);
  const byA = locations.some((loc) => touchedA.has(loc.path));
  const byB = locations.some((loc) => touchedB.has(loc.path));

  // Never an origin: build output names where a failure surfaced, not which
  // change made it fail, and a Finding names a branch only when it can show it.
  let rationale = UNATTRIBUTED_RATIONALE;
  if (byA || byB) {
    const who = byA && byB ? 'both branches' : byA ? 'branch A' : 'branch B';
    rationale = `${LOCATED_RATIONALE} ${who}; which change broke it is not told.`;
  }

  const processEvidence: ProcessOutputEvidence = {
    type: 'process-output',
    tool: toolLabel(params.tool),
    exitCode: params.exitCode,
    output: safeOutput,
    locations,
  };

  const evidence: Evidence[] = [processEvidence];

  return {
    id: ulid<FindingId>(),
    runId: params.runId,
    kind: 'build',
    rule: BUILD_RULE,
    severity: 'high',
    confidence: UNATTRIBUTED_CONFIDENCE,
    status: 'open',
    title: BUILD_TITLE,
    description: BUILD_DESCRIPTION,
    attribution: {
      branchA: params.branchA,
      branchB: params.branchB,
      originBranch: null,
      rationale,
    },
    evidence,
    firstSeenAt: params.now,
    updatedAt: params.now,
    resolvedAt: null,
  };
}

/**
 * The key a build Finding is reconciled across runs by, or null for any
 * other: the pair unordered and the rule. One per pair, since a build fails
 * as a whole, and never a line, a commit or the output, which change from run
 * to run while the break stands.
 */
export function buildFindingKey(finding: Finding): string | null {
  if (finding.kind !== 'build') return null;
  const pair = [finding.attribution.branchA, finding.attribution.branchB].sort();
  return JSON.stringify(['build', finding.rule, ...pair]);
}

/**
 * What a dismissal of a build Finding is held to, or null for any other or
 * one with no output: the lines of its output that name a location, with
 * positions taken out; or, when none does, the whole output with every number
 * taken out, since timings and counts move on every run.
 */
export function buildFindingContent(finding: Finding): string | null {
  if (finding.kind !== 'build') return null;
  const output = finding.evidence.find(
    (evidence): evidence is ProcessOutputEvidence => evidence.type === 'process-output',
  );
  if (output === undefined) return null;
  const located = output.output
    .split(/\r?\n/u)
    .filter((line) => parseBuildLocations(line).length > 0)
    .map(normalizeBuildOutput);
  const identity =
    located.length > 0
      ? [...new Set(located)].sort()
      : [normalizeBuildOutput(output.output).replace(/\d+/gu, '#')];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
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

function formatBuildOutput(stdout: string, stderr: string): string {
  const parts = [stderr.trim(), stdout.trim()].filter((part) => part !== '');
  return parts.join('\n');
}

/**
 * The output held to the evidence cap, keeping both ends: a package manager
 * prints the command at the head and a bundler its error at the tail, after
 * whatever progress came first.
 */
function boundOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  const keep = MAX_TOOL_OUTPUT_CHARS - TRUNCATION_NOTICE.length;
  const head = Math.floor(keep * HEAD_SHARE);
  return `${text.slice(0, head)}${TRUNCATION_NOTICE}${text.slice(text.length - (keep - head))}`;
}

/**
 * A name a secret is assigned to: `API_KEY=`, `GITHUB_TOKEN=`, `DB_PASSWORD=`.
 * Over-matching costs a value nobody needed in evidence; under-matching
 * stores a credential.
 */
const SECRET_NAME = /token|secret|passw|pwd|key|auth|credential|cookie|session/iu;

/**
 * `NAME=value` where the name is a secret's, at the start of a word: its
 * value is one shell word, quotes and escapes included, so a quoted value
 * with spaces is masked whole and an unclosed quote masks to the end.
 */
const ASSIGNMENT =
  /(^|[\s;&|(`])((?:export\s+)?[A-Za-z_][A-Za-z0-9_]*)=((?:'[^']*(?:'|$)|"(?:\\.|[^"\\])*(?:"|$)|\\.|[^\s'"\\;&|`)])*)/gu;

/**
 * Build text made safe to store. `redact` knows a token by its shape; a build
 * also prints the commands it runs, a package manager echoing the script line
 * among them, and a credential assigned in one has no shape to know it by.
 */
function redactBuild(text: string): string {
  return redact(text).replace(ASSIGNMENT, (whole, lead: string, name: string, value: string) =>
    SECRET_NAME.test(name) && value !== '' ? `${lead}${name}=${REDACTED}` : whole,
  );
}

/** What ran, as evidence names it: an override command redacted and held short. */
function toolLabel(command: string): string {
  const label = redactBuild(command);
  return label.length <= MAX_TOOL_LABEL_CHARS
    ? label
    : `${label.slice(0, MAX_TOOL_LABEL_CHARS - 1)}…`;
}
