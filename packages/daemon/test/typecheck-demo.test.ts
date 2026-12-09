import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createLogger, resolveConfig, tokenPath } from '@interlock/shared';
import type { BranchRef, Finding, Repo, SpanEvidence } from '@interlock/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTypecheckRegistry } from '@interlock/core';
import type { TypecheckRegistry } from '@interlock/core';
import { createDaemon } from '../src/daemon.js';
import type { Daemon } from '../src/daemon.js';

/**
 * The M3 demo end to end: branch A renames an exported function, branch B adds
 * a call to the old name, both type-check alone, and a real daemon — watcher,
 * scheduler, worktree pool, type-check service, baseline differ, attribution —
 * raises a typecheck Finding naming A, inside the three minutes M3 allows.
 *
 * Driven through the check route an agent uses, which refreshes the repository
 * itself, so no filesystem event is needed to see an edit.
 */

const PROJECT = {
  'package.json': '{\n  "name": "fixture",\n  "private": true,\n  "type": "module"\n}\n',
  'tsconfig.json': `${JSON.stringify(
    {
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: 'es2022',
        module: 'esnext',
        moduleResolution: 'bundler',
      },
      include: ['src'],
    },
    null,
    2,
  )}\n`,
};
const lines = (...content: string[]): string => `${content.join('\n')}\n`;
const PAYMENTS = lines(
  'export function processRefund(orderId: string): string {',
  '  return `refund:${orderId}`;',
  '}',
);
const CHECKOUT = lines(
  'import { processRefund } from "./payments";',
  '',
  'export function cancel(orderId: string): string {',
  '  return processRefund(orderId);',
  '}',
);
const SUPPORT = lines(
  'import { processRefund } from "./payments";',
  '',
  'export function escalate(orderId: string): string {',
  '  return processRefund(orderId);',
  '}',
);

/** M3's exit criterion: edit to Finding. */
const BUDGET_MS = 3 * 60_000;

/** A watch accepted by the kernel that never reports: the check route refreshes on its own. */
const silent = (): FSWatcher =>
  Object.assign(new EventEmitter(), {
    close: (): void => undefined,
    ref() {
      return this;
    },
    unref() {
      return this;
    },
  }) as unknown as FSWatcher;

describe('the M3 demo, through a daemon', () => {
  let base: string;
  let root: string;
  let dataDir: string;
  let daemon: Daemon;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe', encoding: 'utf8' });
  const writeAll = (where: string, files: Readonly<Record<string, string>>): void => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(where, path)), { recursive: true });
      writeFileSync(join(where, path), content);
    }
  };

  const call = <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? '' : JSON.stringify(body);
      const outgoing = request(
        {
          host: '127.0.0.1',
          port: daemon.runtime?.port ?? 0,
          path,
          method,
          headers: {
            Authorization: `Bearer ${readFileSync(tokenPath(dataDir), 'utf8').trim()}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => {
            text += chunk;
          });
          response.on('end', () => {
            if ((response.statusCode ?? 0) >= 400) {
              reject(new Error(`${String(response.statusCode)}: ${text}`));
            } else {
              resolve(JSON.parse(text) as T);
            }
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end(payload);
    });

  /** The registry the daemon made, wrapped so a test can see its services. */
  let registry: TypecheckRegistry | null;

  const startDaemon = async (): Promise<void> => {
    daemon = createDaemon({
      config: resolveConfig({ dataDir, repos: [root], daemon: { port: 0 } }),
      logger: createLogger('test', { level: 'error', sink: () => undefined }),
      sweepIntervalMs: 60 * 60_000,
      watchFactory: silent,
      typecheckRegistry: (registryOptions) => {
        registry = createTypecheckRegistry(registryOptions);
        return registry;
      },
    });
    await daemon.start();
  };

  beforeEach(() => {
    registry = null;
    base = realpathSync(mkdtempSync(join(tmpdir(), 'interlock-demo-')));
    root = join(base, 'repo');
    dataDir = join(base, 'data');
    execFileSync('git', ['init', '-q', '-b', 'main', root], { stdio: 'pipe' });
    git(root, 'config', 'user.name', 'Interlock Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'maintenance.auto', 'false');
    git(root, 'config', 'gc.auto', '0');
    writeAll(root, { ...PROJECT, 'src/payments.ts': PAYMENTS, 'src/checkout.ts': CHECKOUT });
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'base');
    for (const name of ['a', 'b']) git(root, 'worktree', 'add', '-q', '-b', name, join(base, name));
  });

  afterEach(async () => {
    await daemon.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it(
    'raises the rename as a typecheck Finding naming A, within three minutes of the edit',
    async () => {
      await startDaemon();

      // A renames and updates its own caller, committed; B adds a call to the
      // old name, uncommitted. Each type-checks on its own.
      const edited = Date.now();
      writeAll(join(base, 'a'), {
        'src/payments.ts': PAYMENTS.replace('processRefund', 'refundPayment'),
        'src/checkout.ts': CHECKOUT.replaceAll('processRefund', 'refundPayment'),
      });
      git(join(base, 'a'), 'commit', '-qam', 'rename processRefund');
      writeAll(join(base, 'b'), { 'src/support.ts': SUPPORT });

      const { repos } = await call<{ repos: Repo[] }>('GET', '/api/repos');
      const repoId = encodeURIComponent(repos[0]!.id);
      const check = (): Promise<{ check: { findings: Finding[] } }> =>
        call('POST', `/api/repos/${repoId}/check`, { a: 'a', b: 'b' });

      // The first check merges clean, which earns the pair a slot; the run in
      // the slot follows, and a later check answers with what it found.
      let typeErrors: Finding[];
      for (;;) {
        const { check: report } = await check();
        typeErrors = report.findings.filter((finding) => finding.kind === 'typecheck');
        if (typeErrors.length > 0 || Date.now() - edited > BUDGET_MS) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const elapsed = Date.now() - edited;

      expect(elapsed).toBeLessThan(BUDGET_MS);
      expect(typeErrors).toHaveLength(1);
      const [finding] = typeErrors;
      const { branches } = await call<{ branches: BranchRef[] }>(
        'GET',
        `/api/repos/${repoId}/branches`,
      );
      const a = branches.find((branch) => branch.name === 'a')!;
      const b = branches.find((branch) => branch.name === 'b')!;
      expect(finding).toMatchObject({ rule: 'rename-vs-callsite', confidence: 1, status: 'open' });
      expect(finding!.attribution.originBranch).toBe(a.id);
      const spans = finding!.evidence.filter(
        (evidence): evidence is SpanEvidence => evidence.type === 'span',
      );
      expect(spans.map((span) => [span.branchRefId, span.path])).toEqual([
        [a.id, 'src/payments.ts'],
        [b.id, 'src/support.ts'],
        [b.id, 'src/support.ts'],
      ]);
    },
    BUDGET_MS + 30_000,
  );

  it(
    'leaves no type-check service running once the daemon stops',
    async () => {
      await startDaemon();
      writeAll(join(base, 'a'), {
        'src/payments.ts': PAYMENTS.replace('processRefund', 'refundPayment'),
        'src/checkout.ts': CHECKOUT.replaceAll('processRefund', 'refundPayment'),
      });
      git(join(base, 'a'), 'commit', '-qam', 'rename processRefund');
      writeAll(join(base, 'b'), { 'src/support.ts': SUPPORT });
      const { repos } = await call<{ repos: Repo[] }>('GET', '/api/repos');
      const repoId = encodeURIComponent(repos[0]!.id);
      const deadline = Date.now() + BUDGET_MS;
      // Until the pair has been checked in its slot, which keeps a service
      // rooted there for the next check.
      while (registry!.live === 0 && Date.now() < deadline) {
        await call('POST', `/api/repos/${repoId}/check`, { a: 'a', b: 'b' });
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(registry!.live).toBeGreaterThan(0);

      await daemon.stop();
      expect(registry!.live).toBe(0);
    },
    BUDGET_MS + 30_000,
  );
});
