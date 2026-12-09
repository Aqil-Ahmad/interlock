import type {
  AgentSessionId,
  BranchRefId,
  ChangeSetId,
  FindingId,
  MergePairId,
  RepoId,
  SpeculativeRunId,
} from '../ids.js';
import type { AgentKind } from '../models/agent-session.js';
import type { DismissalReason } from '../models/finding.js';
import type { AnalyzerKind, AnalyzerVerdict } from '../models/speculative-run.js';

/**
 * The internal event vocabulary.
 *
 * Components communicate over the bus and nothing else, which keeps the daemon
 * replayable from its log and keeps components testable without git, Docker or
 * the filesystem.
 *
 * To add an event: define the interface and add it to {@link InterlockEvent}.
 * The shape is a wire format from that point on — the log is persisted.
 */

interface EventBase {
  /** Repo the event concerns; null for daemon-lifecycle events. */
  readonly repoId: RepoId | null;
  readonly at: string;
}

// --- Watcher ----------------------------------------------------------------

export interface RepoDiscovered extends EventBase {
  readonly type: 'repo.discovered';
  readonly rootPath: string;
  readonly defaultBranch: string;
}

export interface BranchAppeared extends EventBase {
  readonly type: 'branch.appeared';
  readonly branchRefId: BranchRefId;
  readonly name: string;
  readonly headSha: string;
  readonly worktreePath: string | null;
}

export interface BranchUpdated extends EventBase {
  readonly type: 'branch.updated';
  readonly branchRefId: BranchRefId;
  readonly headSha: string;
  /**
   * `null` when the worktree could not be read, which is not the same as
   * clean. Folding the two together here would undo the distinction the store
   * keeps, one layer further out and in a log that is never re-derived.
   */
  readonly dirty: boolean | null;
}

export interface BranchDisappeared extends EventBase {
  readonly type: 'branch.disappeared';
  readonly branchRefId: BranchRefId;
  /**
   * Why it stopped being tracked.
   *
   * `deleted` — the branch is gone from the repository.
   * `ignored` — it still exists, and the repository asked to be left alone
   * about it. Without this the two are indistinguishable on replay, and a
   * branch the user merely excluded reads as one that was destroyed.
   */
  readonly reason: 'deleted' | 'ignored';
}

export interface WorkingTreeChanged extends EventBase {
  readonly type: 'worktree.changed';
  readonly branchRefId: BranchRefId;
  readonly changedPaths: readonly string[];
}

/**
 * A branch's content as it actually stands, uncommitted work included.
 *
 * The level downstream consumes. `worktree.changed` is filesystem noise — a
 * save that rewrote a file byte for byte is indistinguishable from one that
 * changed it — while this is keyed on the tree the content hashes to, so it is
 * published only when something really differs.
 */
export interface BranchSnapshot extends EventBase {
  readonly type: 'branch.snapshot';
  readonly branchRefId: BranchRefId;
  /**
   * Tree the worktree hashed to, or `null` when it could not be read.
   *
   * `null` is never compared against a previous value: unknown is not a state
   * to deduplicate on, and treating it as one would suppress the next real
   * change on a worktree that came back.
   */
  readonly treeOid: string | null;
  /**
   * The commit `HEAD` named when the tree was captured; null where it is unborn
   * or the worktree could not be read.
   *
   * The tree is this commit plus the uncommitted work, so it is the only
   * correct parent for a commit of it — and the branch's head may have moved
   * by the time anything reads this.
   */
  readonly headSha: string | null;
  /**
   * The diff computed from that tree, by id — the row itself is in the store.
   *
   * `null` when there was no tree to diff, or no merge base to diff it against.
   */
  readonly changeSetId: ChangeSetId | null;
  readonly fileCount: number;
}

// --- Agent sessions ---------------------------------------------------------

export interface SessionRegistered extends EventBase {
  readonly type: 'session.registered';
  readonly sessionId: AgentSessionId;
  readonly kind: AgentKind;
  readonly branchRefId: BranchRefId | null;
}

export interface SessionEnded extends EventBase {
  readonly type: 'session.ended';
  readonly sessionId: AgentSessionId;
}

// --- Scheduler and runs -----------------------------------------------------

export interface PairScheduled extends EventBase {
  readonly type: 'pair.scheduled';
  readonly mergePairId: MergePairId;
  readonly priority: number;
  readonly reason: 'new-pair' | 'branch-moved' | 'overlap' | 'manual' | 'retry' | 'escalated';
}

export interface RunStarted extends EventBase {
  readonly type: 'run.started';
  readonly runId: SpeculativeRunId;
  readonly mergePairId: MergePairId;
}

export interface MergeCompleted extends EventBase {
  readonly type: 'run.merge-completed';
  readonly runId: SpeculativeRunId;
  readonly clean: boolean;
  readonly conflictedPaths: readonly string[];
}

export interface AnalyzerCompleted extends EventBase {
  readonly type: 'run.analyzer-completed';
  readonly runId: SpeculativeRunId;
  readonly analyzer: AnalyzerKind;
  readonly verdict: AnalyzerVerdict;
  readonly durationMs: number;
  /**
   * The run whose analysis of the same content this reused, for a verdict
   * served from the cache; absent where the analyzer ran. What a hit's
   * Findings trace back to beyond the hit itself.
   */
  readonly cachedFrom?: SpeculativeRunId;
}

/**
 * A clean merge judged worth a semantic check, and given one of the pool's
 * slots for it.
 *
 * Recorded whether or not a semantic analyzer runs, so the rate at which clean
 * merges escalate — the number that decides whether continuous checking fits a
 * laptop — is measurable from the log.
 */
export interface RunEscalated extends EventBase {
  readonly type: 'run.escalated';
  readonly runId: SpeculativeRunId;
  readonly mergePairId: MergePairId;
  /**
   * The overlap that justified it, or a Finding the pair still holds; a clean
   * merge with neither never escalates.
   */
  readonly reason: 'common-file' | 'common-directory' | 'open-findings';
  /** The hot pair whose slot this took, when the set was full. */
  readonly evicted: MergePairId | null;
}

/**
 * The end of every run that started, however it ended.
 *
 * Without one for each, a `run.started` whose result was discarded, or whose
 * merge failed, reads on replay as a run still in flight.
 */
export interface RunFinished extends EventBase {
  readonly type: 'run.finished';
  readonly runId: SpeculativeRunId;
  /**
   * `complete` — its Findings were persisted. `superseded` — a branch moved
   * while it ran, and its result was discarded. `failed` — it could not finish.
   * Absent from events stored before the field existed, all of which were
   * `complete`.
   */
  readonly status: 'complete' | 'superseded' | 'failed';
  readonly findingCount: number;
  readonly durationMs: number;
}

// --- Findings and advice ----------------------------------------------------

export interface FindingRaised extends EventBase {
  readonly type: 'finding.raised';
  readonly findingId: FindingId;
  readonly runId: SpeculativeRunId;
  readonly kind: AnalyzerKind;
  readonly rule: string;
}

/**
 * A Finding stopped reproducing, or its branch went. A dismissed Finding whose
 * conflict stops reproducing ends with one too.
 *
 * `dismissed` is never published: a dismissal is `finding.dismissed`, and is a
 * verdict on a conflict that still stands, not the conflict going away. It
 * stays in the union because the log is a wire format.
 */
export interface FindingResolved extends EventBase {
  readonly type: 'finding.resolved';
  readonly findingId: FindingId;
  readonly reason: 'no-longer-reproduces' | 'branch-gone' | 'dismissed';
}

/**
 * A human dismissed a Finding. Caused by the Finding's own `finding.raised`,
 * so the dismissal traces back through the run to the edit behind it.
 */
export interface FindingDismissed extends EventBase {
  readonly type: 'finding.dismissed';
  readonly findingId: FindingId;
  /** The run that raised it: what retention keeps this event by, with the Finding's own. */
  readonly runId: SpeculativeRunId;
  readonly kind: AnalyzerKind;
  readonly rule: string;
  readonly reason: DismissalReason;
}

export interface AdviceDelivered extends EventBase {
  readonly type: 'advice.delivered';
  readonly adviceId: string;
  readonly audienceBranch: BranchRefId | null;
  readonly channel: 'mcp' | 'cli' | 'dashboard';
}

// --- Daemon lifecycle -------------------------------------------------------

export interface DaemonStarted extends EventBase {
  readonly type: 'daemon.started';
  readonly version: string;
  readonly pid: number;
}

export interface DaemonStopping extends EventBase {
  readonly type: 'daemon.stopping';
  readonly reason: 'signal' | 'request' | 'fatal';
}

/** Environmental failure. Never surfaced as a Finding. */
export interface InfraFailure extends EventBase {
  readonly type: 'infra.failure';
  readonly component: string;
  readonly code: string;
  readonly message: string;
}

export type InterlockEvent =
  | RepoDiscovered
  | BranchAppeared
  | BranchUpdated
  | BranchDisappeared
  | WorkingTreeChanged
  | BranchSnapshot
  | SessionRegistered
  | SessionEnded
  | PairScheduled
  | RunStarted
  | MergeCompleted
  | AnalyzerCompleted
  | RunEscalated
  | RunFinished
  | FindingRaised
  | FindingResolved
  | FindingDismissed
  | AdviceDelivered
  | DaemonStarted
  | DaemonStopping
  | InfraFailure;

export type InterlockEventType = InterlockEvent['type'];

/** Narrow an event union member by its `type` tag. */
export type EventOf<T extends InterlockEventType> = Extract<InterlockEvent, { type: T }>;

/** Handler signature used by the daemon's bus. */
export type EventHandler<T extends InterlockEventType = InterlockEventType> = (
  event: EventOf<T>,
) => void | Promise<void>;
