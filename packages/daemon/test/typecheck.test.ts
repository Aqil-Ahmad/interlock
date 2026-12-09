import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

  it('loads the pool for a rebuilt clone only once the old slots are out of use, and lets their services go', async () => {
    const typecheck = open();
    const mergeBaseSha = git('rev-parse', 'main');
    const [x, y] = ['x', 'y'].map(branch) as [string, string];
    const dependencyTreeOid = git('rev-parse', 'main^{tree}');
    const request = async (on: ShadowRepo) => ({
      key: makePairKey(ulid<BranchRefId>(), ulid<BranchRefId>()),
      commitA: x,
      commitB: y,
      merged: await speculativeMerge(
        { shadow: on, commitA: x, commitB: y, mergeBaseSha },
        { runner },
      ),
      dependencyTreeOid,
    });

    const order: string[] = [];
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let oldSlot = '';
    const old = typecheck.pool(repo, shadow).withSlot(await request(shadow), async (slot) => {
      oldSlot = slot.path;
      await held;
      order.push(existsSync(join(slot.path, 'x.ts')) ? 'old slot whole' : 'old slot gone');
    });
    while (oldSlot === '') await new Promise((resolve) => setImmediate(resolve));

    rmSync(shadow.rootPath, { recursive: true, force: true });
    const rebuilt = await ensureShadow(
      { kind: 'user', rootPath: root, gitDir: join(root, '.git') },
      { runner, dataDir, repoId: repo.id },
    );
    expect(rebuilt.generation).not.toBe(shadow.generation);
    const fresh = typecheck.pool(repo, rebuilt).withSlot(await request(rebuilt), () => {
      order.push('new slot');
      return Promise.resolve();
    });

    // Time for a pool that did not wait to load, discard the old slot and run
    // in its own: what is asserted is that nothing of that happened.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(order).toEqual([]);
    letGo();
    await old;
    await fresh;
    expect(order).toEqual(['old slot whole', 'new slot']);
    expect(released).toContain(oldSlot);
    await typecheck.close();
  });

  it('hands a rejected slot run back to its caller, and does not hold a rebuilt clone on it', async () => {
    const typecheck = open();
    const mergeBaseSha = git('rev-parse', 'main');
    const [x, y] = ['x', 'y'].map(branch) as [string, string];
    const dependencyTreeOid = git('rev-parse', 'main^{tree}');
    const request = async (on: ShadowRepo) => ({
      key: makePairKey(ulid<BranchRefId>(), ulid<BranchRefId>()),
      commitA: x,
      commitB: y,
      merged: await speculativeMerge(
        { shadow: on, commitA: x, commitB: y, mergeBaseSha },
        { runner },
      ),
      dependencyTreeOid,
    });

    const failure = new Error('the analyzer threw');
    await expect(
      typecheck.pool(repo, shadow).withSlot(await request(shadow), () => Promise.reject(failure)),
    ).rejects.toBe(failure);

    rmSync(shadow.rootPath, { recursive: true, force: true });
    const rebuilt = await ensureShadow(
      { kind: 'user', rootPath: root, gitDir: join(root, '.git') },
      { runner, dataDir, repoId: repo.id },
    );
    const outcome = await typecheck
      .pool(repo, rebuilt)
      .withSlot(await request(rebuilt), () => Promise.resolve('ran'));
    expect(outcome.kind === 'ran' && outcome.value).toBe('ran');
    await typecheck.close();
  });

  it('closes the registry, and with it every service', async () => {
    const typecheck = open();
    await typecheck.close();
    expect(closed).toBe(1);
  });
});
