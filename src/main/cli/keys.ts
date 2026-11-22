// MIFARE keys named by a request / template -> the ids to pass to readTag / writeTag
// (I3: the built-in public keys plus the keys named; never "every key").
// Owner: cli-commands (担当 2).
//
// An empty / missing mifareKeyIds would mean "every key in the store" in the service
// (service.ts keyIds), so a command always passes this explicit list. A --key-id that
// is really a raw key (12 hex digits, no such id or label) is refused without
// echoing it (secret-in-argv, I4).
import type { CliReason } from '@shared/cli';
import { looksLikeRawKey } from './secrets';
import type { CliKeys, CliKeySelection } from './types';

export type KeySelectionResult =
  | { ok: true; ids: string[] }
  | {
      ok: false;
      reason: Extract<CliReason, 'unknown-key' | 'key-label-missing' | 'key-label-ambiguous' | 'secret-in-argv'>;
      /** The id / label that failed; null when it looks like a raw key (never echoed, I4). */
      name: string | null;
    };

/** Built-in public keys first, then the named ones (ids and labels), without duplicates. */
export function resolveKeySelection(keys: CliKeys, sel: CliKeySelection): KeySelectionResult {
  const list = keys.list();
  const ids: string[] = list.filter((k) => k.builtin).map((k) => k.id);
  const add = (id: string): void => {
    if (!ids.includes(id)) ids.push(id);
  };
  for (const id of sel.keyIds) {
    const byId = list.find((k) => k.id === id);
    if (byId) {
      add(byId.id);
      continue;
    }
    if (looksLikeRawKey(id)) return { ok: false, reason: 'secret-in-argv', name: null };
    return { ok: false, reason: 'unknown-key', name: id };
  }
  for (const label of sel.keyLabels) {
    const hits = list.filter((k) => k.label === label);
    if (hits.length === 1) {
      add(hits[0].id);
      continue;
    }
    if (hits.length > 1) return { ok: false, reason: 'key-label-ambiguous', name: label };
    if (looksLikeRawKey(label)) return { ok: false, reason: 'secret-in-argv', name: null };
    return { ok: false, reason: 'key-label-missing', name: label };
  }
  return { ok: true, ids };
}
