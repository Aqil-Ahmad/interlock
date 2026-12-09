import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createGitRunner,
  createTypecheckRegistry,
  ensureShadow,
  speculativeMerge,
} from '@interlock/core';
import type { ShadowRepo, TypecheckRegistry, UserRepo } from '@interlock/core';
import { makePairKey, resolveConfig, silentLogger, ulid } from '@interlock/shared';
import type { BranchRefId, Repo, RepoId } from '@interlock/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTypecheck } from '../src/typecheck.js';

/**
 * What the daemon makes the typecheck analyzer from: its registry, its differ,
 * and a pool per repository whose evictions let the slot's service go.
 */
describe('openTypecheck', () => {
  let base: string;
  let root: string;
  let dataDir: string;
  let repo: Repo;
  let shadow: ShadowRepo;
  let released: string[];
  let closed: number;
  const runner = createGitRunner();

  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', root, ...args], { stdio: 'pipe', encoding: 'utf8' }).trim();

  /** A registry that is the real one, counting what is let go. */
  const counting = (options: Parameters<typeof createTypecheckRegistry>[0]): TypecheckRegistry => {
    const real = createTypecheckRegistry(options);
    return {
      check: (request) => real.check(request),
      release: (path) => {
        released.push(path);
        return real.release(path);
      },
      close: () => {
        closed += 1;
        return real.close();
      },
      get live() {
        return real.live;
      },
    };
  };

  /** A branch off `main` adding one file, as its commit. */
  const branch = (name: string): string => {
    git('checkout', '-q', '-b', name, 'main');
    writeFileSync(join(root, `${name}.ts`), `export const ${name} = 1;\n`);
    git('add', '-A');
    git('commit', '-qm', name);
    const sha = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    return sha;
  };

  beforeEach(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'interlock-typecheck-wiring-')));
    root = join(base, 'repo');
    dataDir = join(base, 'data');
    execFileSync('git', ['init', '-q', '-b', 'main', root], { stdio: 'pipe' });
    git('config', 'user.name', 'Interlock Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'maintenance.auto', 'false');
    git('config', 'gc.auto', '0');
    writeFileSync(join(root, 'base.ts'), 'export const base = 1;\n');
    git('add', '-A');
    git('commit', '-qm', 'base');
    const id = ulid<RepoId>();
    const now = new Date().toISOString();
    repo = {
      id,
      rootPath: root,
      defaultBranch: 'main',
      shadowPath: join(dataDir, 'shadows', id),
      config: {},
      discoveredAt: now,
      lastSeenAt: now,
    };
    const handle: UserRepo = { kind: 'user', rootPath: root, gitDir: join(root, '.git') };
    shadow = await ensureShadow(handle, { runner, dataDir, repoId: id });
    released = [];
    closed = 0;
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const open = (poolSize?: number): ReturnType<typeof openTypecheck> =>
    openTypecheck({
      config: resolveConfig({ dataDir, repos: [root] }),
      runner,
      logger: silentLogger,
      registry: counting,
      ...(poolSize === undefined ? {} : { poolSize }),
    });

  it('runs the textual analyzer, then the typecheck one', async () => {
    const typecheck = open();
    expect(typecheck.analyzers.map((analyzer) => analyzer.kind)).toEqual(['textual', 'typecheck']);
    await typecheck.close();
  });

  it("lets an evicted slot's service go before the slot's files do", async () => {
    const typecheck = open(1);
    const pool = typecheck.pool(repo, shadow);
    const mergeBaseSha = git('rev-parse', 'main');
    const [x, y, z] = ['x', 'y', 'z'].map(branch) as [string, string, string];
    const dependencyTreeOid = git('rev-parse', 'main^{tree}');
    const fill = async (commitB: string): Promise<string> => {
      const merged = await speculativeMerge(
        { shadow, commitA: x, commitB, mergeBaseSha },
        { runner },
      );
      const outcome = await pool.withSlot(
        {
          key: makePairKey(ulid<BranchRefId>(), ulid<BranchRefId>()),
          commitA: x,
          commitB,
          merged,
          dependencyTreeOid,
        },
        (slot) => Promise.resolve(slot.path),
      );
      if (outcome.kind !== 'ran') throw new Error('the slot was skipped');
      return outcome.value;
    };

    const first = await fill(y);
    expect(released).toEqual([]);
    // One slot: a second pair evicts the first, whose service is let go.
    await fill(z);
    expect(released).toEqual([first]);
    await typecheck.close();
  });

  it('keeps one pool per clone, refreshed or not, and makes another for a clone rebuilt', async () => {
    const typecheck = open();
    const pool = typecheck.pool(repo, shadow);
    expect(typecheck.pool(repo, shadow)).toBe(pool);
    expect(typecheck.pool(repo, { ...shadow })).toBe(pool);
    expect(typecheck.pool(repo, { ...shadow, generation: 'rebuilt' })).not.toBe(pool);
    await typecheck.close();
  });

  it('closes the registry, and with it every service', async () => {
    const typecheck = open();
    await typecheck.close();
    expect(closed).toBe(1);
  });
});
