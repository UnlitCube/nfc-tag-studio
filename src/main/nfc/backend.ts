// Reader backend abstraction. CONTRACT FILE - frozen (integrator-owned).
// Implemented by the PC/SC backend (koffi -> winscard.dll / PCSC.framework /
// libpcsclite) and by the simulator (virtual reader + virtual tags). Everything
// above this layer (tag operations, issue engine) speaks APDUs only, so the
// simulator exercises the same code paths as real hardware.

import type { ReaderInfo } from '@shared/types';

export type BackendEvent =
  | {
      type: 'service';
      state: 'ok' | 'unavailable' | 'error';
      message: string | null;
      /**
       * 'unavailable' only because no reader is connected (Windows starts the
       * Smart Card service when a reader is plugged in). The UI then says "connect
       * a reader", not "the service is stopped" (2026-11-12 UX audit CARD-8).
       */
      noReaders?: boolean;
    }
  /** Full reader list snapshot (sent whenever it changes). */
  | { type: 'readers'; readers: ReaderInfo[] }
  | { type: 'card-inserted'; reader: string; atr: Uint8Array }
  | { type: 'card-removed'; reader: string }
  /**
   * The reader kept reporting a card, but its insertion counter / ATR changed:
   * the tag MAY have been replaced between two polls. The service confirms by
   * reading the UID (same UID = nothing happened) - it is never treated as a
   * removal by itself, so an unverified signal cannot make issue mode re-issue
   * the same tag.
   */
  | { type: 'card-changed'; reader: string; atr: Uint8Array };

/**
 * D16 (2026-11-22, Sony PaSoRi 4.0): how to open a card.
 */
export interface ConnectOptions {
  /**
   * Open the card inside a raw session on the reader's escape channel instead of
   * a shared connection. Only for readers whose ReaderInfo.rawSession is true
   * (Sony PaSoRi 4.0 on Windows); other readers reject it (OpError 'READ_FAILED').
   *
   * Measured 2026-11-22 on a PaSoRi 4.0 + NTAG213: the session is a PC/SC part 3
   * transparent session (Start = FF C2 00 00 02 81 00, Switch Protocol ISO/IEC
   * 14443-A layer 3 = FF C2 00 02 04 8F 02 00 03, End = FF C2 00 00 02 82 00) sent
   * over SCardControl(SCARD_CTL_CODE(3500)) on a SCARD_SHARE_DIRECT handle. Started
   * over a shared handle instead, Windows drops the handle (REMOVED_CARD) and the
   * reader stays in the session, detecting no tag until an End arrives.
   *
   * The backend sends Start + Switch Protocol before connect() resolves (rejects
   * 'NO_CARD' when no NFC-A tag answers the switch) and always sends End on
   * disconnect(). While the session is open - and until the reader reports the
   * tag again after End, at most a few seconds - the backend keeps reporting the
   * reader's previous presence / ATR and emits no card-removed / card-inserted for
   * it (Windows sees the tag removed meanwhile).
   */
  rawSession?: boolean;
}

export interface CardConnection {
  readonly readerName: string;
  readonly atr: Uint8Array;
  /**
   * D16: this connection is a raw session (ConnectOptions.rawSession). transmit()
   * then sends each APDU over the reader's escape channel: only PC/SC part 3
   * transparent frames (FF C2 ..) work - storage pseudo-APDUs (FF CA / FF B0 /
   * FF D6) answer 69 85. The ISO 14443-A tag is selected (layer 3, the reader
   * adds / checks CRC-A). Absent / false = an ordinary shared connection.
   */
  readonly rawSession?: boolean;
  /**
   * Send one APDU, resolve with the full response INCLUDING SW1 SW2.
   * Rejects with OpError('CARD_REMOVED') when the card left the field,
   * OpError('READ_FAILED' | 'INTERNAL') for transport errors.
   */
  transmit(apdu: Uint8Array): Promise<Uint8Array>;
  /** Release the card. Idempotent. */
  disconnect(): Promise<void>;
}

export interface ReaderBackend {
  readonly id: 'pcsc' | 'simulator';
  /** Start monitoring. Events are delivered until stop(). Must not throw when the service is missing (emit 'service' instead). */
  start(listener: (e: BackendEvent) => void): Promise<void>;
  stop(): Promise<void>;
  /** Re-enumerate readers now. */
  refresh(): Promise<void>;
  /** Last known reader list. */
  readers(): ReaderInfo[];
  /**
   * Connect to the card on `readerName`: shared mode, or a raw session when
   * opts.rawSession (D16). Rejects OpError('NO_CARD') when empty.
   */
  connect(readerName: string, opts?: ConnectOptions): Promise<CardConnection>;
}
