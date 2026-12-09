import { ulid } from '@interlock/shared';
import type {
  BranchRefId,
  Evidence,
  Finding,
  FindingId,
  SpeculativeRunId,
} from '@interlock/shared';
import { describe, expect, it } from 'vitest';
import { findingContent, findingKey } from './finding-identity.js';
import { typecheckFindingContent, typecheckFindingKey } from './typecheck-analyzer.js';

const [one, two] = [ulid<BranchRefId>(), ulid<BranchRefId>()];

/** A typecheck Finding as attribution makes one, with what a test varies. */
function finding(
  overrides: {
    readonly kind?: Finding['kind'];
    readonly rule?: string;
    readonly branchA?: BranchRefId;
    readonly branchB?: BranchRefId;
    readonly path?: string;
    readonly symbol?: string | null;
    readonly output?: string;
    readonly excerptB?: string;
    readonly lineB?: number;
    readonly evidence?: readonly Evidence[];
  } = {},
): Finding {
  const path = overrides.path ?? 'src/support.ts';
  const lineB = overrides.lineB ?? 4;
  const evidence: Evidence[] = [
    {
      type: 'span',
      branchRefId: one,
      path: 'src/payments.ts',
      startLine: 1,
      endLine: 1,
      excerpt: 'export function refundPayment(orderId: string): string {',
    },
    {
      type: 'span',
      branchRefId: two,
      path,
      startLine: lineB,
      endLine: lineB,
      excerpt: overrides.excerptB ?? '  return processRefund(orderId);',
    },
    ...(overrides.symbol === null
      ? []
      : [
          {
            type: 'symbol-trail' as const,
            steps: [
              {
                branchRefId: one,
                symbol: overrides.symbol ?? 'processRefund',
                action: 'renamed' as const,
                location: { path: 'src/payments.ts', line: 1, column: 17 },
              },
            ],
          },
        ]),
    {
      type: 'process-output',
      tool: 'typescript 6.0.3',
      exitCode: 2,
      output:
        overrides.output ??
        `${path}(${String(lineB)},10): error TS2305: Module '"./payments"' has no exported member 'processRefund'.`,
      locations: [{ path, line: lineB, column: 10 }],
    },
  ];
  return {
    id: ulid<FindingId>(),
    runId: ulid<SpeculativeRunId>(),
    kind: overrides.kind ?? 'typecheck',
    rule: overrides.rule ?? 'rename-vs-callsite',
    severity: 'high',
    confidence: 1,
    status: 'open',
    title: 'title',
    description: 'description',
    attribution: {
      branchA: overrides.branchA ?? one,
      branchB: overrides.branchB ?? two,
      originBranch: one,
      rationale: 'rationale',
    },
    evidence: overrides.evidence ?? evidence,
    firstSeenAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    resolvedAt: null,
  };
}

describe('typecheckFindingKey', () => {
  const key = typecheckFindingKey(finding());

  it('is the same however the pair was ordered, and wherever the lines moved', () => {
    expect(typecheckFindingKey(finding({ branchA: two, branchB: one }))).toBe(key);
    expect(
      typecheckFindingKey(
        finding({
          lineB: 40,
          output: `src/support.ts(40,10): error TS2305: Module '"./payments"' has no exported member 'processRefund'.`,
        }),
      ),
    ).toBe(key);
  });

  it.each([
    ['the rule', { rule: 'merge-breaks-typecheck' }],
    ['the file', { path: 'src/other.ts' }],
    ['the name', { symbol: 'slugify' }],
    [
      "the compiler's code",
      { output: 'src/support.ts(4,10): error TS2554: Expected 2 arguments, but got 1.' },
    ],
    ['the pair', { branchB: ulid<BranchRefId>() }],
  ])('changes with %s', (_name, change) => {
    expect(typecheckFindingKey(finding(change))).not.toBe(key);
  });

  it('keys a Finding with no trail on what it has', () => {
    expect(typecheckFindingKey(finding({ symbol: null }))).not.toBeNull();
  });

  it('tells two breaks in one file with no trail apart by message, not by line', () => {
    const at = (line: number, name: string) =>
      typecheckFindingKey(
        finding({
          symbol: null,
          lineB: line,
          output: `src/support.ts(${String(line)},10): error TS2304: Cannot find name '${name}'.`,
        }),
      );
    expect(at(4, 'refund')).not.toBe(at(9, 'charge'));
    expect(at(4, 'refund')).toBe(at(40, 'refund'));
  });

  it('takes the position out of a message whose path holds a colon', () => {
    const at = (line: number) =>
      typecheckFindingKey(
        finding({
          symbol: null,
          path: 'src/a:b.ts',
          lineB: line,
          output: `src/a:b.ts(${String(line)},10): error TS2322: Type 'string' is not assignable to type 'number'.`,
        }),
      );
    expect(at(4)).toBe(at(5));
  });

  it('is no key for another kind, or for one with no compiler output', () => {
    expect(typecheckFindingKey(finding({ kind: 'textual' }))).toBeNull();
    expect(typecheckFindingKey(finding({ evidence: [] }))).toBeNull();
  });
});

describe('typecheckFindingContent', () => {
  const content = typecheckFindingContent(finding());

  it('stands while the code stands, wherever an edit above moved it', () => {
    expect(
      typecheckFindingContent(
        finding({
          lineB: 40,
          output: `src/support.ts(40,10): error TS2305: Module '"./payments"' has no exported member 'processRefund'.`,
        }),
      ),
    ).toBe(content);
  });

  it('changes when either half is rewritten', () => {
    expect(typecheckFindingContent(finding({ excerptB: '  return processRefund(id);' }))).not.toBe(
      content,
    );
    expect(
      typecheckFindingContent(
        finding({
          output: `src/support.ts(4,10): error TS2724: '"./payments"' has no exported member named 'processRefund'.`,
        }),
      ),
    ).not.toBe(content);
  });

  it('is no content for another kind, or for one with no compiler output', () => {
    expect(typecheckFindingContent(finding({ kind: 'build' }))).toBeNull();
    expect(typecheckFindingContent(finding({ evidence: [] }))).toBeNull();
  });
});

describe('findingKey and findingContent', () => {
  it("answer a typecheck Finding by the typecheck analyzer's own key and content", () => {
    const typecheck = finding();
    expect(findingKey(typecheck)).toBe(typecheckFindingKey(typecheck));
    expect(findingContent(typecheck)).toBe(typecheckFindingContent(typecheck));
  });

  it('answer a kind with no key as none, so it is neither matched nor dismissed', () => {
    const build = finding({ kind: 'build' });
    expect(findingKey(build)).toBeNull();
    expect(findingContent(build)).toBeNull();
  });

  it('never let two kinds share a key', () => {
    const typecheck = findingKey(finding());
    expect(typecheck).not.toBeNull();
    expect((JSON.parse(typecheck!) as unknown[])[0]).toBe('typecheck');
  });
});
