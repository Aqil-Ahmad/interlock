import {
  ANALYZER_PIPELINE,
  createBaselineDiffer,
  createTypecheckAnalyzer,
  createTypecheckRegistry,
  createWorktreePool,
  loadAttributionCompiler,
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
  const pools = new Map<RepoId, { readonly shadow: ShadowRepo; readonly pool: WorktreePool }>();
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
      const pool = createWorktreePool(shadow, {
        runner,
        dataDir: config.dataDir,
        repoId: repo.id,
        logger,
        ...(options.poolSize === undefined ? {} : { size: options.poolSize }),
        // Before the slot's files go: the service rooted in it is let go
        // while the tree it reads is still whole.
        onEvict: (eviction) => registry.release(eviction.path),
      });
      pools.set(repo.id, { shadow, pool });
      return pool;
    },
    close: () => registry.close(),
  };
}
