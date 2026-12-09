import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Core from '@interlock/core';
import { createGitRunner } from '@interlock/core';
import { createLogger, resolveConfig } from '@interlock/shared';
import type { LogRecord } from '@interlock/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openTypecheck } from '../src/typecheck.js';

/**
 * The compiler attribution parses with is loaded when the daemon opens its
 * type checking, not awaited. A load that fails there has no caller to reach,
 * so it is a warning — never an unhandled rejection that ends the daemon.
 */

vi.mock('@interlock/core', async (importOriginal) => ({
  ...(await importOriginal<typeof Core>()),
  loadAttributionCompiler: () => Promise.reject(new Error('typescript is not installed')),
}));

describe('openTypecheck, when the compiler does not load', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'interlock-compiler-load-')));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('warns, with the reason, and still opens', async () => {
    const warnings: LogRecord[] = [];
    const typecheck = openTypecheck({
      config: resolveConfig({ dataDir }),
      runner: createGitRunner(),
      logger: createLogger('test', { level: 'warn', sink: (record) => warnings.push(record) }),
    });

    await vi.waitFor(() => {
      expect(warnings).toContainEqual(
        expect.objectContaining({
          msg: 'the compiler attribution parses with did not load',
          reason: 'typescript is not installed',
        }),
      );
    });
    expect(typecheck.analyzers.map((analyzer) => analyzer.kind)).toEqual(['textual', 'typecheck']);
    await typecheck.close();
  });
});
