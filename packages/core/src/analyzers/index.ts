/**
 * The analyzer pipeline.
 *
 * Ordered cheapest-first so a run reports something in seconds and refines it
 * over minutes: textual and AST verdicts land almost immediately, sandboxed
 * typecheck/build/test verdicts follow and act as ground truth for the
 * heuristic layers.
 *
 * An analyzer joins by implementing `Analyzer` and being appended here.
 */
export * from './analyzer.js';
export * from './attribution.js';
export * from './baseline.js';
export * from './build.js';
export * from './finding-identity.js';
export * from './textual.js';
export * from './typecheck.js';
export * from './typecheck-analyzer.js';

import type { Analyzer } from './analyzer.js';
import { textualAnalyzer } from './textual.js';

/**
 * Pipeline order. Cheap, high-precision analyzers first.
 *
 * The typecheck analyzer follows the textual one in a daemon, appended there
 * because it is made over a differ and a type-check registry the daemon owns
 * (`createTypecheckAnalyzer`); this list is what runs without them.
 */
export const ANALYZER_PIPELINE: readonly Analyzer[] = [textualAnalyzer];
