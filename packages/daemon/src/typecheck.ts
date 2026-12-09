import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  ANALYZER_PIPELINE,
  createBaselineDiffer,
  createTypecheckAnalyzer,
  createTypecheckRegistry,
  createWorktreePool,
  loadAttributionCompiler,
  poolPathFor,
} from '@interlock/core';
import type {
  Analyzer,
  GitRunner,
  ShadowRepo,
  TypecheckRegistry,
  WorktreePool,
} from '@interlock/core';
import type { InterlockConfig, Logger, Repo, RepoId } from '@interlock/shared';

export interface TypecheckOptions {
  readonly config: InterlockConfig;
  readonly runner: GitRunner;
  readonly logger: Logger;
  /**
   * Where the type-check registry comes from: its worker threads are a process
   * boundary Node does not report, so a test that must see them end wraps the
   * real registry here.
   */
  readonly registry?: typeof createTypecheckRegistry;
  /** Slots per repository; the scheduler's hot set is the same size by default. */
  readonly poolSize?: number;
}

export interface Typecheck {
  /** The pipeline a daemon runs: the textual analyzer, then the typecheck one. */
  readonly analyzers: readonly Analyzer[];
  /** A repository's worktree pool, over the shadow a run merges in. */
  pool(repo: Repo, shadow: ShadowRepo): WorktreePool;
  /** Every service let go; called once no run can ask for one. */
  close(): Promise<void>;
}

/**
 * The typecheck analyzer and what it runs on, made once for the process: a
 * type-check registry holding a service per hot slot, a differ caching tree
 * reports over it, and a worktree pool per repository whose slots the services
 * are rooted in.
 *
 * A pool is made for the shadow a run merges in, and made again when the
 * shadow registry hands a run a rebuilt one: a pool asserts the shadow it was
 * given is the real one, and a slot made from a shadow since rebuilt names
 * commits the new one has never had.
 */
export function openTypecheck(options: TypecheckOptions): Typecheck {
  const { config, runner, logger } = options;
  const log = logger.child('typecheck');
  const registry: TypecheckRegistry = (options.registry ?? createTypecheckRegistry)({
    ...config.typecheck,
    logger,
  });
  const differ = createBaselineDiffer({ runner, registry, logger });
  interface Known {
    readonly shadow: ShadowRepo;
    readonly pool: WorktreePool;
    /** Every `withSlot` not yet settled, so a pool replacing this one can wait them out. */
    readonly inUse: Set<Promise<unknown>>;
  }
  const pools = new Map<RepoId, Known>();

  /**
   * The services rooted in a repository's slots, let go. The pool made for a
   * rebuilt shadow discards the old slots without evicting them, since their
   * registrations went with the old clone, so nothing else would.
   */
  const releaseSlots = async (repoId: RepoId): Promise<void> => {
    const path = poolPathFor(repoId, config.dataDir);
    if (!existsSync(path)) return;
    const canonical = realpathSync(path);
    await Promise.all(
      readdirSync(canonical).map((name) => registry.release(join(canonical, name))),
    );
  };
  // Not awaited: it costs about 360 ms on this thread, and paid now it is not
  // paid inside the first run that attributes a diagnostic.
  void loadAttributionCompiler().catch((error: unknown) => {
    log.warn('the compiler attribution parses with did not load', {
      reason: error instanceof Error ? error.message : String(error),
    });
  });

  return {
    analyzers: [...ANALYZER_PIPELINE, createTypecheckAnalyzer({ differ })],
    pool: (repo, shadow) => {
      const known = pools.get(repo.id);
      // A refresh hands back a new object for the same clone; only a rebuilt
      // one, at another generation, has none of the slots the pool made.
      if (
        known?.shadow.rootPath === shadow.rootPath &&
        known.shadow.generation === shadow.generation
      ) {
        return known.pool;
      }
      // A pool for a rebuilt shadow shares the old one's directory but not its
      // locks, and its load discards every slot the old clone made. So it
      // loads only once no run is still reading one of them, and their
      // services are let go first.
      const ready =
        known === undefined
          ? Promise.resolve()
          : Promise.allSettled([...known.inUse]).then(() => releaseSlots(repo.id));
      const inner = ready.then(() =>
        createWorktreePool(shadow, {
          runner,
          dataDir: config.dataDir,
          repoId: repo.id,
          logger,
          ...(options.poolSize === undefined ? {} : { size: options.poolSize }),
          // Before the slot's files go: the service rooted in it is let go
          // while the tree it reads is still whole.
          onEvict: (eviction) => registry.release(eviction.path),
        }),
      );
      // Seen by the first `withSlot`; a pool asked for and never used would
      // otherwise leave a failed load unhandled.
      inner.catch(() => undefined);
      const inUse = new Set<Promise<unknown>>();
      const pool: WorktreePool = {
        withSlot: (request, use) => {
          const using = inner.then((made) => made.withSlot(request, use));
          const settled = using.then(
            () => undefined,
            () => undefined,
          );
          inUse.add(settled);
          void settled.then(() => inUse.delete(settled));
          return using;
        },
      };
      pools.set(repo.id, { shadow, pool, inUse });
      return pool;
    },
    close: () => registry.close(),
  };
}
