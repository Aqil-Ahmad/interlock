import type { Finding } from '@interlock/shared';
import { textualFindingContent, textualFindingKey } from '../merge/conflict-classifier.js';
import { typecheckFindingContent, typecheckFindingKey } from './typecheck-analyzer.js';

/**
 * What makes two Findings the same Finding across runs, whatever analyzer
 * raised them, or null for a kind that has no way to say.
 *
 * Each kind's key is its analyzer's own — a textual conflict is its path and
 * class, a type error its file, name and code — and each begins with the kind,
 * so keys of two kinds never meet. A Finding with no key is raised afresh on
 * every run and cannot be dismissed: nothing would recognise it again.
 */
export function findingKey(finding: Finding): string | null {
  switch (finding.kind) {
    case 'textual':
      return textualFindingKey(finding);
    case 'typecheck':
      return typecheckFindingKey(finding);
    default:
      return null;
  }
}

/** The content a Finding was raised at, which a dismissal of it is held to, or null. */
export function findingContent(finding: Finding): string | null {
  switch (finding.kind) {
    case 'textual':
      return textualFindingContent(finding);
    case 'typecheck':
      return typecheckFindingContent(finding);
    default:
      return null;
  }
}
