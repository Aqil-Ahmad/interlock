import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { SEMANTIC_CASES } from './support/attribution-fixtures.js';

/**
 * The attribution suite's copy of the evaluation suite's typecheck cases, held
 * equal to the original.
 *
 * Read rather than imported: nothing under `packages/` imports from `eval/`,
 * which `eval/fixtures/fixtures.test.ts` asserts, so that the suite stays
 * outside what it measures. The file is read as text and its one export
 * evaluated on its own — it imports types and nothing else — so a change there
 * that is not copied here fails this test instead of passing unnoticed.
 */

interface EvalCase {
  readonly id: string;
  readonly base: unknown;
  readonly a: unknown;
  readonly b: unknown;
  readonly expected: readonly { readonly analyzer: string }[];
  readonly twinOf: string | null;
}

function evaluationCases(): readonly EvalCase[] {
  const source = readFileSync(
    new URL('../../../eval/fixtures/semantic.ts', import.meta.url),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exported: { SEMANTIC?: readonly EvalCase[] } = {};
  runInNewContext(outputText, { exports: exported });
  if (exported.SEMANTIC === undefined) throw new Error('semantic.ts exports no SEMANTIC');
  // Plain data, made in the sandbox's realm, whose `Object` is not this one's:
  // brought across so that a strict comparison compares values alone.
  return JSON.parse(JSON.stringify(exported.SEMANTIC)) as readonly EvalCase[];
}

describe("the evaluation suite's typecheck cases, mirrored", () => {
  const original = evaluationCases();

  it('mirrors every typecheck case and its twins, and nothing else', () => {
    const conflicts = original.filter((each) =>
      each.expected.some((label) => label.analyzer === 'typecheck'),
    );
    const twins = original.filter((each) =>
      conflicts.some((conflict) => conflict.id === each.twinOf),
    );
    expect(SEMANTIC_CASES.map((each) => each.id).sort()).toEqual(
      [...conflicts, ...twins].map((each) => each.id).sort(),
    );
  });

  for (const mirrored of SEMANTIC_CASES) {
    it(`holds ${mirrored.id} equal to the original, file by file and label by label`, () => {
      const copy = original.find((each) => each.id === mirrored.id);
      expect(copy).toBeDefined();
      expect({
        base: mirrored.base,
        a: mirrored.a,
        b: mirrored.b,
        expected: mirrored.expected,
        twinOf: mirrored.twinOf,
      }).toStrictEqual({
        base: copy!.base,
        a: copy!.a,
        b: copy!.b,
        expected: copy!.expected,
        twinOf: copy!.twinOf,
      });
    });
  }
});
