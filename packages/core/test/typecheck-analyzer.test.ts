import { silentLogger, ulid } from '@interlock/shared';
import type {
  BranchRefId,
  Finding,
  ProcessOutputEvidence,
  SpeculativeRunId,
  SymbolTrailEvidence,
} from '@interlock/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Analyzer, AnalyzerContext } from '../src/analyzers/analyzer.js';
import { ATTRIBUTION_RULES, UNATTRIBUTED_CONFIDENCE } from '../src/analyzers/attribution.js';
import { createBaselineDiffer } from '../src/analyzers/baseline.js';
import type { BaselineDiffer } from '../src/analyzers/baseline.js';
import {
  TSCONFIG_RULE,
  createTypecheckAnalyzer,
  typecheckFindingKey,
} from '../src/analyzers/typecheck-analyzer.js';
import { TYPESCRIPT_VERSION } from '../src/analyzers/typecheck-paths.js';
import { createTypecheckRegistry } from '../src/analyzers/typecheck.js';
import type { TypecheckRegistry } from '../src/analyzers/typecheck.js';
import { createGitRunner } from '../src/git/repo-handle.js';
import type { GitRunner } from '../src/git/repo-handle.js';
import {
  PROJECT,
  SEMANTIC_CASES,
  attributionFixtures,
  lines,
} from './support/attribution-fixtures.js';
import type { AttributionFixtures, BranchSpec } from './support/attribution-fixtures.js';

/**
 * The typecheck analyzer against real pairs: repositories in temporary
 * directories, merged in their shadows, each side's ChangeSet extracted as the
 * watcher extracts it, and the analyzer run in the pair's pool slot over a real
 * type-check service and baseline differ.
 */

let registry: TypecheckRegistry;
let analyzer: Analyzer;
let fixtures: AttributionFixtures;

beforeAll(() => {
  registry = createTypecheckRegistry();
});
afterAll(async () => {
  await registry.close();
});
beforeEach(() => {
  // A differ per test: its cache is keyed by tree, and a later test's base
  // could be an earlier test's tree.
  analyzer = createTypecheckAnalyzer({
    differ: createBaselineDiffer({ runner: createGitRunner(), registry }),
  });
  fixtures = attributionFixtures();
});
afterEach(() => {
  fixtures.dispose();
});

const write = (path: string, content: string): BranchSpec['committed'][number] => ({
  op: 'write',
  path,
  content,
});
const remove = (path: string): BranchSpec['committed'][number] => ({ op: 'delete', path });
const committed = (...operations: BranchSpec['committed']): BranchSpec => ({
  committed: operations,
  uncommitted: [],
});

const findingsOf = (outcome: { readonly findings: readonly Finding[] }): readonly Finding[] =>
  outcome.findings;

function trailOf(finding: Finding): SymbolTrailEvidence['steps'] {
  const trail = finding.evidence.find(
    (evidence): evidence is SymbolTrailEvidence => evidence.type === 'symbol-trail',
  );
  return trail?.steps ?? [];
}

function outputOf(finding: Finding): ProcessOutputEvidence {
  const output = finding.evidence.find(
    (evidence): evidence is ProcessOutputEvidence => evidence.type === 'process-output',
  );
  if (output === undefined) throw new Error('no compiler output');
  return output;
}

const caseNamed = (id: string): (typeof SEMANTIC_CASES)[number] =>
  SEMANTIC_CASES.find((each) => each.id === id)!;

describe('the typecheck analyzer', () => {
  it('declares what it is: slot-bound, and keyed on the compiler it runs', () => {
    expect(analyzer).toMatchObject({
      kind: 'typecheck',
      name: 'typecheck',
      needsSlot: true,
      tools: [`typescript ${TYPESCRIPT_VERSION}`],
    });
  });

  for (const fixture of SEMANTIC_CASES.filter((each) => each.twinOf === null)) {
    it(`raises ${fixture.id} with the eval label's rule, on branch A's change`, async () => {
      const pair = await fixtures.pair(fixture.base, fixture.a, fixture.b);
      const outcome = await pair.analyse(analyzer);

      expect(outcome.verdict).toBe('findings');
      const [finding, ...rest] = findingsOf(outcome);
      expect(rest).toEqual([]);
      expect(finding).toMatchObject({
        kind: 'typecheck',
        rule: fixture.expected[0]!.class,
        severity: 'high',
        confidence: 1,
        status: 'open',
      });
      expect(finding!.attribution.originBranch).toBe(pair.branchA);
      expect(trailOf(finding!).map((step) => step.symbol)).toContain(fixture.expected[0]!.symbol);
    });
  }

  for (const twin of SEMANTIC_CASES.filter((each) => each.twinOf !== null)) {
    it(`finds nothing in ${twin.id}`, async () => {
      const pair = await fixtures.pair(twin.base, twin.a, twin.b);
      expect(await pair.analyse(analyzer)).toEqual({ verdict: 'clean', findings: [] });
    });
  }

  it('finds nothing, and is no failure, in a repository with no TypeScript project', async () => {
    const pair = await fixtures.pair(
      { 'config.js': 'export const retries = 3;\n' },
      committed(write('config.js', 'export const retries = 4;\n')),
      committed(write('other.js', 'export const other = 1;\n')),
    );
    expect(await pair.analyse(analyzer)).toEqual({ verdict: 'clean', findings: [] });
  });

  it("keeps the default branch's own errors out, and reports the merge's beside them", async () => {
    const rename = caseNamed('rename-vs-callsite');
    const pair = await fixtures.pair(
      // An error on the default branch, in a file neither side touches.
      { ...rename.base, 'src/legacy.ts': 'export const legacy: number = "not a number";\n' },
      rename.a,
      rename.b,
    );
    const findings = findingsOf(await pair.analyse(analyzer));
    expect(findings.map((finding) => finding.rule)).toEqual([ATTRIBUTION_RULES.rename]);
    expect(findings.map((finding) => outputOf(finding).locations[0]?.path)).toEqual([
      'src/support.ts',
    ]);
  });

  it('keeps an error one side already had on its own out', async () => {
    const rename = caseNamed('rename-vs-callsite');
    const pair = await fixtures.pair(
      rename.base,
      committed(...rename.a.committed, write('src/broken.ts', 'export const x: string = 1;\n')),
      rename.b,
    );
    const findings = findingsOf(await pair.analyse(analyzer));
    expect(findings.map((finding) => finding.rule)).toEqual([ATTRIBUTION_RULES.rename]);
  });

  it('raises a configuration error only the merge has under a rule of its own', async () => {
    const base = {
      ...PROJECT,
      'tsconfig.base.json': '{ "compilerOptions": { "strict": true } }\n',
      'src/a.ts': 'export const a = 1;\n',
    };
    const tsconfig = JSON.parse(PROJECT['tsconfig.json']!) as Record<string, unknown>;
    const pair = await fixtures.pair(
      base,
      // A extends the shared config; B, never using it, removes it.
      committed(
        write(
          'tsconfig.json',
          `${JSON.stringify({ extends: './tsconfig.base.json', ...tsconfig }, null, 2)}\n`,
        ),
      ),
      committed(remove('tsconfig.base.json')),
    );
    const findings = findingsOf(await pair.analyse(analyzer));

    expect(findings).toHaveLength(1);
    const [finding] = findings;
    expect(finding).toMatchObject({
      kind: 'typecheck',
      rule: TSCONFIG_RULE,
      confidence: UNATTRIBUTED_CONFIDENCE,
    });
    expect(finding!.attribution.originBranch).toBeNull();
    // Never a compiler code for a rule, and the compiler's words in the output.
    expect(finding!.rule).not.toMatch(/^TS\d+$/u);
    expect(outputOf(finding!).output).toMatch(/error TS\d+/u);
    for (const field of [finding!.title, finding!.description, finding!.attribution.rationale]) {
      expect(field).not.toContain('tsconfig.base.json');
    }
  });

  it('keeps two errors about the same name in one file as one Finding', async () => {
    const signature = caseNamed('signature-vs-caller');
    const twice = lines(
      'import { formatPrice } from "./format";',
      '',
      'export const one = formatPrice(1);',
      'export const two = formatPrice(2);',
    );
    const pair = await fixtures.pair(
      signature.base,
      signature.a,
      committed(write('src/invoice.ts', twice)),
    );
    const findings = findingsOf(await pair.analyse(analyzer));
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe(ATTRIBUTION_RULES.signature);
  });

  it('is an infrastructure failure, never clean, when a tree cannot be checked', async () => {
    const pair = await fixtures.pair(
      {
        ...PROJECT,
        // The base's configuration is broken: nothing it says about code is
        // an answer, so nothing can be compared against it.
        'tsconfig.json': JSON.stringify({
          compilerOptions: { strict: true, noEmit: true, target: 'not-a-target' },
          include: ['src'],
        }),
        'src/a.ts': 'export const a = 1;\n',
      },
      committed(write('src/one.ts', 'export const one = 1;\n')),
      committed(write('src/two.ts', 'export const two = 2;\n')),
    );
    const outcome = await pair.analyse(analyzer);
    expect(outcome.verdict).toBe('infra-failure');
    expect(outcome.findings).toEqual([]);
    expect(outcome.diagnostic).toMatch(/base/u);
  });

  it('is an infrastructure failure when asked to run without a slot', async () => {
    const rename = caseNamed('rename-vs-callsite');
    const pair = await fixtures.pair(rename.base, rename.a, rename.b);
    const outcome = await pair.analyse(analyzer, { slot: false });
    expect(outcome.verdict).toBe('infra-failure');
    expect(outcome.findings).toEqual([]);
  });

  it('judges nothing once the run is superseded: skipped, never clean', async () => {
    const rename = caseNamed('rename-vs-callsite');
    const pair = await fixtures.pair(rename.base, rename.a, rename.b);
    const controller = new AbortController();
    controller.abort();
    expect(await pair.analyse(analyzer, { signal: controller.signal })).toEqual({
      verdict: 'skipped',
      findings: [],
    });
  });

  it('applies to a clean merge only', async () => {
    const rename = caseNamed('rename-vs-callsite');
    const pair = await fixtures.pair(rename.base, rename.a, rename.b);
    const context = {
      merged: pair.merged,
    } as Parameters<Analyzer['appliesTo']>[0];
    expect(analyzer.appliesTo(context)).toBe(true);
    expect(analyzer.appliesTo({ merged: { ...pair.merged, clean: false } } as typeof context)).toBe(
      false,
    );
  });

  it('gives each Finding a key a later run of the same pair finds again', async () => {
    const rename = caseNamed('rename-vs-callsite');
    const first = await fixtures.pair(rename.base, rename.a, rename.b);
    const [once] = findingsOf(await first.analyse(analyzer));
    const [again] = findingsOf(await first.analyse(analyzer));
    expect(typecheckFindingKey(once!)).not.toBeNull();
    expect(typecheckFindingKey(again!)).toBe(typecheckFindingKey(once!));
    expect(again!.id).not.toBe(once!.id);
  });
});

describe('the typecheck analyzer, with a differ stood in', () => {
  // What the analyzer does with each answer the differ can give, where a real
  // tree would have to be built to make the differ give it.
  const answering = (
    compared: Awaited<ReturnType<BaselineDiffer['compare']>>,
    before?: () => void,
  ): BaselineDiffer => ({
    compare: () => {
      before?.();
      return Promise.resolve(compared);
    },
    cached: 0,
  });
  const context = (signal: AbortSignal): AnalyzerContext =>
    ({
      runId: ulid<SpeculativeRunId>(),
      branchA: ulid<BranchRefId>(),
      branchB: ulid<BranchRefId>(),
      changeSetA: null,
      changeSetB: null,
      mergeRequest: {
        shadow: { kind: 'shadow', rootPath: '/nowhere', generation: 0 },
        commitA: 'a'.repeat(40),
        commitB: 'b'.repeat(40),
        mergeBaseSha: 'c'.repeat(40),
      },
      merged: { clean: true, treeOid: 'd'.repeat(40), conflictedPaths: [] },
      slot: { path: '/nowhere/slot', treeOid: 'd'.repeat(40), commitSha: 'e'.repeat(40) },
      dependencies: { root: '/nowhere', treeOid: 'f'.repeat(40) },
      runner: projectListed,
      logger: silentLogger,
      signal,
    }) as unknown as AnalyzerContext;
  // The tree is stood in too: it lists a project, and anything else reaches a
  // real git, which fails on a shadow that is not there.
  const git = createGitRunner();
  const projectListed: GitRunner = {
    run: (repo, args, options) =>
      args[0] === 'ls-tree'
        ? Promise.resolve({ stdout: 'tsconfig.json\n', stderr: '', exitCode: 0 })
        : git.run(repo, args, options),
  };

  it('reports no configuration warning: a warning stops nothing', async () => {
    const warned = createTypecheckAnalyzer({
      differ: answering({
        kind: 'compared',
        induced: {
          files: [],
          config: [
            {
              code: 5101,
              category: 'warning',
              message: 'Option is deprecated',
              file: 'tsconfig.json',
              start: 0,
              length: 1,
            },
          ],
        },
        checked: [],
        durationsMs: {},
      }),
    });
    expect(await warned.analyze(context(new AbortController().signal))).toEqual({
      verdict: 'clean',
      findings: [],
    });
  });

  it('judges nothing when the run is superseded between the check and attribution', async () => {
    const controller = new AbortController();
    const superseded = createTypecheckAnalyzer({
      differ: answering(
        {
          kind: 'compared',
          induced: {
            files: [
              {
                code: 2305,
                category: 'error',
                message: "Module has no exported member 'processRefund'.",
                file: 'src/support.ts',
                start: 9,
                length: 13,
                line: 1,
                column: 10,
              },
            ],
            config: [],
          },
          checked: [],
          durationsMs: {},
        },
        // Superseded while the differ answered: attribution, next, sees it.
        () => controller.abort(),
      ),
    });
    expect(await superseded.analyze(context(controller.signal))).toEqual({
      verdict: 'skipped',
      findings: [],
    });
  });
});
