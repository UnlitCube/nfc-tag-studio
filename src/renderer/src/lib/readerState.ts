// Pure helpers over ReaderStatus so every screen shows the SAME reader / tag
// state (the reader main actually uses - never readers[0]). Integrator-owned
// (renderer-core). 2026-11-12 UX audit CARD-1/3/7, FIRST-5/19.
import type { ReaderInfo, ReaderStatus } from '@shared/types';
import { isFelica, isNtag, type TagKind } from '@shared/tags';

/** The reader read/write actually use, or null. */
export function activeReaderInfo(s: ReaderStatus | null): ReaderInfo | null {
  if (!s || !s.activeReader) return null;
  return s.readers.find((r) => r.name === s.activeReader) ?? null;
}

/** An identified, supported tag is on the active reader. */
export function isCardReady(s: ReaderStatus | null): boolean {
  return !!s && s.cardState === 'ready' && !!s.card && !!s.card.kind;
}

/** The identified tag on the active reader has this UID. */
export function isCardUid(s: ReaderStatus | null, uid: string | null | undefined): boolean {
  return !!uid && isCardReady(s) && s!.card!.uid.toUpperCase() === uid.toUpperCase();
}

/**
 * Why a single-tag read / write cannot start right now (null = it can). Screens
 * disable the button and show the localized reason + its fix instead of letting
 * the operator press and then refusing (business-app-ux: 押してから断らない).
 */
export type TagOpBlock =
  | 'service' // PC/SC unavailable
  | 'no-reader' // no usable reader / selected reader missing
  | 'absent' // no tag on the reader
  | 'detecting' // tag being identified
  | 'unsupported' // tag kind not supported
  | 'error' // tag present but unreadable (see cardError)
  | 'issuing' // batch issue running
  | 'busy'; // another single-tag op in flight

export function tagOpBlock(s: ReaderStatus | null, opts: { issueRunning: boolean; busyOp: string | null }): TagOpBlock | null {
  if (opts.issueRunning) return 'issuing';
  if (opts.busyOp || (s?.busy && s.busy.op !== 'identify')) return 'busy';
  if (!s) return 'service';
  if (s.cardState === 'no-reader') return s.service === 'unavailable' || s.service === 'error' ? 'service' : 'no-reader';
  if (s.cardState === 'absent') return 'absent';
  if (s.cardState === 'detecting') return 'detecting';
  if (s.cardState === 'unsupported') return 'unsupported';
  if (s.cardState === 'error') return 'error';
  return null;
}

/**
 * Protection settings written to a tag of this kind take effect from the next read
 * or write, without lifting the tag. Measured 2026-11-22 on a Sony PaSoRi 4.0 + FeliCa
 * Lite-S: an MC write-protect bit latched on the next connection (the reader activates
 * the card again for each connection), while a PaSoRi 3.0 keeps the card activated and
 * latches it only when the card is lifted and placed again. The PaSoRi 4.0 is known by
 * ReaderStatus.activeRawSession. NTAG on a 4.0 (AUTH0 written over storage) was not
 * measured: the "place it again" wording stays (safe side). Pure.
 */
export function protectionTakesEffectNextRead(s: ReaderStatus | null, kind: TagKind | null | undefined): boolean {
  return !!kind && isFelica(kind) && s?.activeRawSession === true;
}

/**
 * Can an NTAG password (PWD_AUTH) be used with the tag on the active reader? null =
 * no tag there (the caller judges the reader: ReaderStatus.activeDriver /
 * activeRawSession). Pure.
 *  - the tag's own transport has raw commands (ACR122U / transparent, the virtual
 *    reader), or the reader opens a raw session for this tag (D16: Sony PaSoRi 4.0
 *    + an NFC Forum Type 2 ATR - CardInfo.rawSession): yes;
 *  - 2026-11-22 review F2: a raw-session reader with a tag the session is not for (a
 *    MIFARE / FeliCa / IC card - card.rawSession is false only for a non-Type 2 ATR):
 *    the password is an NTAG matter, so the READER decides - it can authenticate
 *    an NTAG. Saying "this reader cannot" there was false, and flipped with the tag;
 *  - otherwise (a storage-only reader, or an NTAG the session cannot reach): no.
 */
export function cardPasswordAuth(s: ReaderStatus): boolean | null {
  const card = s.card;
  if (!card) return null;
  if (card.rawCommands || card.rawSession) return true;
  if (s.activeRawSession && card.readerName === s.activeReader && !(card.kind && isNtag(card.kind))) return true;
  return false;
}
