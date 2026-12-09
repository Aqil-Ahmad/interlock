import { createHash } from 'node:crypto';
import { InterlockError, redact, ulid } from '@interlock/shared';
import type {
  Finding,
  FindingId,
  ProcessOutputEvidence,
  SpanEvidence,
  SymbolTrailEvidence,
} from '@interlock/shared';
import { CLEAN, infraFailure } from './analyzer.js';
import type { Analyzer, AnalyzerContext, AnalyzerOutcome } from './analyzer.js';
import {
  MAX_TOOL_OUTPUT_CHARS,
  TSC_ERROR_EXIT,
  UNATTRIBUTED_CONFIDENCE,
  attributeDiagnostics,
} from './attribution.js';
import type { BaselineDiffer } from './baseline.js';
import { runRequired } from '../git/repo-handle.js';
import { DEFAULT_PROJECT, TYPESCRIPT_VERSION } from './typecheck-paths.js';
import type { ConfigDiagnostic } from './typecheck.js';

/**
 * The typecheck analyzer: the merged tree type-checked in the pair's pool
 * slot, the diagnostics the baseline differ says the merge introduced, and
 * each of those attributed to the two branches.
 *
 * Nothing here decides what a diagnostic means; the three steps it joins do.
 * What it owns is the joining: that attribution is only ever handed what the
 * differ kept, that a tree which could not be checked is an infrastructure
 * failure and never an empty answer, and what makes two of its Findings the
 * same Finding across runs.
 */

/** The rule of a configuration error only the merge has: the merged tsconfig does not hold. */
export const TSCONFIG_RULE = 'merge-breaks-tsconfig';

const CONFIG_TITLE = "The merged tree's TypeScript configuration has an error neither branch has";

const CONFIG_DESCRIPTION =
  'Each branch type-checks against its own configuration, and the merge of the two does not: the compiler stops at the configuration and checks no code. The compiler output names the error; which branch caused which half of it is not told.';

const CONFIG_RATIONALE =
  'A configuration error names no declaration and no reference, so neither branch is named; the merge base and both branches are free of it.';

export interface TypecheckAnalyzerOptions {
  /** The differ, and through it the type-check registry: both live as long as the daemon. */
  readonly differ: BaselineDiffer;
}

/**
 * Open the analyzer over a differ the caller owns.
 *
 * Not a constant like the textual analyzer: the differ holds a type-check
 * service per hot slot and a cache of tree reports, which belong to the
 * process, so whoever starts the process makes them and hands them in.
 */
export function createTypecheckAnalyzer(options: TypecheckAnalyzerOptions): Analyzer {
  const { differ } = options;
  return {
    kind: 'typecheck',
    name: 'typecheck',
    version: 1,
    tools: [`typescript ${TYPESCRIPT_VERSION}`],
    needsSlot: true,

    // A conflicted merge has markers in it and never enters a slot; the
    // textual analyzer has already said what is wrong with it.
    appliesTo: (context: AnalyzerContext) => context.merged.clean,

    analyze: async (context: AnalyzerContext): Promise<AnalyzerOutcome> => {
      const { slot, dependencies, mergeRequest, signal } = context;
      // A merge with no project to check has no type errors to find: clean,
      // as a repository that is not TypeScript is, and not the environment.
      if (!(await hasProject(context))) return CLEAN;
      // The pipeline never calls a slot analyzer without one; asked anyway,
      // a check that cannot happen is not one that found nothing.
      if (slot === null || dependencies === undefined) {
        return infraFailure('the typecheck analyzer was asked to run without a pool slot');
      }
      const log = context.logger.child('typecheck', { runId: context.runId });

      const compared = await differ.compare({
        shadow: mergeRequest.shadow,
        slot,
        mergeBaseSha: mergeRequest.mergeBaseSha,
        commitA: mergeRequest.commitA,
        commitB: mergeRequest.commitB,
        dependencyRoot: dependencies.root,
        dependencyTreeOid: dependencies.treeOid,
        signal,
      });
      // Stopped because the run was superseded, which the pipeline sees from
      // the same signal and discards the run for. Not clean, and not cached.
      if (compared.kind === 'cancelled') return { verdict: 'skipped', findings: [] };
      if (compared.kind === 'unavailable') {
        return infraFailure(
          redact(`the ${compared.tree} tree could not be checked: ${compared.reason}`),
        );
      }

      const now = new Date().toISOString();
      let attributed: Finding[];
      try {
        const result = await attributeDiagnostics(
          {
            runId: context.runId,
            branchA: context.branchA,
            branchB: context.branchB,
            changeSetA: context.changeSetA,
            changeSetB: context.changeSetB,
            merge: mergeRequest,
            mergedTreeOid: slot.treeOid,
            // What the merge introduced, and nothing else: attribution makes
            // a Finding of every diagnostic it is given.
            diagnostics: compared.induced.files,
            now,
          },
          { runner: context.runner, logger: context.logger, signal },
        );
        attributed = [...result.findings];
      } catch (error) {
        if (error instanceof InterlockError && error.code === 'REQUEST_CANCELLED') {
          return { verdict: 'skipped', findings: [] };
        }
        throw error;
      }

      const configured = compared.induced.config
        // A warning does not stop the compiler; only an error breaks the merge.
        .filter((diagnostic) => diagnostic.category === 'error')
        .map((diagnostic) => configFinding(context, diagnostic, now));

      const findings = oneFindingPerKey([...attributed, ...configured]);
      const merged = attributed.length + configured.length - findings.length;
      if (merged > 0) {
        log.debug('diagnostics about the same thing kept as one Finding', { merged });
      }
      return findings.length === 0 ? CLEAN : { verdict: 'findings', findings };
    },
  };
}

/**
 * A configuration error only the merge has, as its own Finding. Its rule is
 * not a compiler code and its text is fixed; the compiler's words are the
 * evidence, redacted.
 */
function configFinding(
  context: AnalyzerContext,
  diagnostic: ConfigDiagnostic,
  now: string,
): Finding {
  const where = diagnostic.file ?? 'tsconfig';
  const output: ProcessOutputEvidence = {
    type: 'process-output',
    tool: `typescript ${TYPESCRIPT_VERSION}`,
    exitCode: TSC_ERROR_EXIT,
    output: [...redact(`${where}: error TS${String(diagnostic.code)}: ${diagnostic.message}`)]
      .slice(0, MAX_TOOL_OUTPUT_CHARS)
      .join(''),
    // A configuration diagnostic carries an offset and no line; the file it
    // names is in the output, and no location is claimed that was not read.
    locations: [],
  };
  return {
    id: ulid<FindingId>(),
    runId: context.runId,
    kind: 'typecheck',
    rule: TSCONFIG_RULE,
    severity: 'high',
    confidence: UNATTRIBUTED_CONFIDENCE,
    status: 'open',
    title: CONFIG_TITLE,
    description: CONFIG_DESCRIPTION,
    attribution: {
      branchA: context.branchA,
      branchB: context.branchB,
      originBranch: null,
      rationale: CONFIG_RATIONALE,
    },
    evidence: [output],
    firstSeenAt: now,
    updatedAt: now,
    resolvedAt: null,
  };
}

/**
 * One Finding per key, the first of each kept: the same stale name read twice
 * in one file is one thing for a person to fix, and two Findings under one key
 * would leave reconciliation choosing between them run after run.
 */
function oneFindingPerKey(findings: readonly Finding[]): Finding[] {
  const seen = new Set<string>();
  return findings.filter((finding) => {
    const key = typecheckFindingKey(finding);
    if (key === null || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const COMPILER_CODE = /\bTS(\d+)\b/u;

function outputOf(finding: Finding): ProcessOutputEvidence | undefined {
  return finding.evidence.find(
    (evidence): evidence is ProcessOutputEvidence => evidence.type === 'process-output',
  );
}

/**
 * What makes two typecheck Findings the same Finding, or null for any other.
 *
 * Built as the textual key is: the pair unordered, since a break does not
 * change with the order the pair was merged in; the rule; and what the break is
 * about — the file the compiler reported it in, the name it reads and the
 * compiler's code. Never a line or a column, which move whenever either branch
 * edits above them, and never a commit.
 */
export function typecheckFindingKey(finding: Finding): string | null {
  const output = outputOf(finding);
  if (finding.kind !== 'typecheck' || output === undefined) return null;
  const trail = finding.evidence.find(
    (evidence): evidence is SymbolTrailEvidence => evidence.type === 'symbol-trail',
  );
  const pair = [finding.attribution.branchA, finding.attribution.branchB].sort();
  return JSON.stringify([
    'typecheck',
    finding.rule,
    ...pair,
    output.locations[0]?.path ?? null,
    // With no name to tell two breaks in one file apart, the message does: it
    // names what the compiler could not resolve, and carries no position.
    trail?.steps[0]?.symbol ?? withoutPosition(output.output),
    COMPILER_CODE.exec(output.output)?.[1] ?? null,
  ]);
}

/**
 * The content a typecheck Finding was raised at, or null for any other.
 *
 * What a dismissal is held to beside {@link typecheckFindingKey}: the compiler's
 * message, with the position it prints taken out, and each span's own text by
 * branch. A dismissal lasts while those stand; code moved down by an edit above
 * it is the same content, and either half rewritten is not.
 */
export function typecheckFindingContent(finding: Finding): string | null {
  const output = outputOf(finding);
  if (finding.kind !== 'typecheck' || output === undefined) return null;
  const spans = finding.evidence
    .filter((evidence): evidence is SpanEvidence => evidence.type === 'span')
    .map((span): [string, string, string] => [span.branchRefId, span.path, span.excerpt])
    .sort((one, two) => (JSON.stringify(one) < JSON.stringify(two) ? -1 : 1));
  const message = withoutPosition(output.output);
  return createHash('sha256')
    .update(JSON.stringify([message, spans]))
    .digest('hex');
}

/** The compiler's message with the `file(line,col): ` it opens with taken out. */
function withoutPosition(output: string): string {
  // Up to the first `(line,col): `, not the first colon: a path can hold one.
  return output.replace(/^[^\n]*?\(\d+,\d+\): /u, '');
}

/**
 * Whether the merged tree has the project the differ checks, read from the
 * shadow rather than the slot: a merge with no slot can still say it has none.
 */
async function hasProject(context: AnalyzerContext): Promise<boolean> {
  const listed = await runRequired(context.runner, context.mergeRequest.shadow, [
    'ls-tree',
    '--name-only',
    context.merged.treeOid,
    '--',
    DEFAULT_PROJECT,
  ]);
  return listed.stdout.trim() !== '';
}
