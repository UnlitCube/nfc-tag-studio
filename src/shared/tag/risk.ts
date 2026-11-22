// Which changed units of an edit are protected, and which changes can never be
// undone: the gates of `nfcts write-units` (design-cli-delta 変更 A). Pure
// TypeScript (no Node / DOM).
//
// Implementation (2026-11-22, agent cli-safety). The judgement is planWrites'
// (plan.ts), not a second copy of it:
//  - protected units = planWrites(..., { includeProtected: true }).protectedUnits.
//    With includeProtected the plan already moved every unit it will never write
//    (UID pages, block 0, locked units, invalid access bits, a trailer whose key A
//    is the unknown 00..00) to forbiddenUnits, so those are not reported here: the
//    command refuses them whatever the flags (I1/I2).
//  - irreversible = every `danger` warning the plan raises on a protected unit
//    (lock bits set or an OTP bit cleared: LOCK_IRREVERSIBLE / CC_OTP; an MC edit
//    that protects something: FELICA_MC, i.e. felicaMcProtects), plus what the
//    design-cli-delta list names and the plan only calls `warn`:
//      * any change of the NTAG CC page (OTP: a bit once set stays set)  -> CC_OTP
//      * CFG1 setting CFGLCK (CFG0 / CFG1 frozen for good)               -> CONFIG
//      * a MIFARE trailer whose new access bits can never be written again
//        (MF1S50 datasheet: only 001 / 011 / 101 let a key rewrite the
//        access bits), or that the app's own lockedUnitsOf never writes
//        again (101 and the like: keys frozen)                            -> TRAILER
//        2026-11-22 CLI review: judged by mifare.ts' TRAILER_TABLE alone,
//        000 / 100 passed as reversible ('A' / 'B' there is the KEY write
//        right; their access bits are frozen) - with the data groups set
//        read-only that sector's data could never be written again, without
//        --allow-irreversible. The table below is risk.ts' own: TRAILER_TABLE
//        also decides lockedUnitsOf and is not changed for this.
// Stricter than the screen on one point: FeliCa Lite-S REG (unit 14, block 0x0E)
// counts as protected here (design-cli-delta 変更 A lists "FeliCa の REG・MC"),
// although isProtectedUnit / planWrites treat it as a normal block. It is not
// called irreversible (not checked on a real tag).
// 2026-11-22 NTAG203: the CC page of every Type 2 kind is OTP (CC_OTP); its static /
// dynamic lock pages are LOCK_IRREVERSIBLE (the plan's danger) and page 41, the one-way
// counter, COUNTER (the plan's danger: a start value cannot be undone). CFGLCK is
// NTAG21x only.
import { type TagKind, isFelica, isMifare, isNtag, isType2, mifareIsTrailer, parseAccessBits, specFor, type2Layout } from '../tags';
import type { TagImage } from '../types';
import { diffUnits, unitBytes } from './image';
import { describeAccess } from './mifare';
import { readNtagConfig } from './ntag';
import { type PlanWarning, planWrites } from './plan';

/** One change that cannot be undone once written. */
export interface IrreversibleChange {
  unit: number;
  /**
   * Why it cannot be undone. The planWrites warning code where there is one
   * ('LOCK_IRREVERSIBLE' / 'CC_OTP' / 'CONFIG' (CFGLCK) / 'COUNTER' (NTAG203) /
   * 'FELICA_MC' / 'TRAILER' / 'ACCESS_BITS_INVALID'), so the CLI output and the screen
   * name it alike.
   * (ACCESS_BITS_INVALID never comes: such a trailer is forbidden, not protected.)
   */
  code: string;
}

export interface WriteRisk {
  /**
   * Changed units that are protected (NTAG CC / lock / CFG0 / CFG1 / PWD / PACK,
   * NTAG203 CC / lock / counter, MIFARE trailers, FeliCa REG / MC), ascending. The CLI
   * writes them only with advanced mode + --allow-protected + --expect-uid.
   */
  protectedUnits: number[];
  /**
   * Changes that can never be undone (setting NTAG static / dynamic lock bits, the
   * CC OTP bits, CFGLCK, the NTAG203 counter's start value, FeliCa MC write / read
   * protection or MC[2] read-only, a MIFARE trailer whose access conditions can never
   * be changed again). Each also needs --allow-irreversible. Ascending by unit.
   */
  irreversible: IrreversibleChange[];
}

/** FeliCa Lite-S REG block (0x0E) in the editable grid. */
const FELICA_REG_UNIT = 14;

/** CFG1 byte 0 (ACCESS) bit 6: CFGLCK. */
function setsCfgLock(kind: TagKind, base: Uint8Array, edited: Uint8Array): boolean {
  return !readNtagConfig(kind, base).cfgLock && readNtagConfig(kind, edited).cfgLock;
}

/**
 * Who may write the ACCESS BITS of a sector trailer, by its C1C2C3 (MF1S50 / MF1S70
 * datasheet, "Access conditions for the sector trailer", the "access bits: write"
 * column). Only 001 (key A), 011 and 101 (key B) let them be written again.
 */
const ACCESS_BITS_WRITE: Record<number, 'A' | 'B' | 'never'> = {
  0b000: 'never',
  0b010: 'never',
  0b100: 'never',
  0b110: 'never',
  0b001: 'A',
  0b011: 'B',
  0b101: 'B',
  0b111: 'never',
};

/** Access bytes 6..8 of a trailer (byte 9 is the general purpose byte). */
function accessBytes(trailer: Uint8Array): string {
  return Array.from(trailer.subarray(6, 9)).join(',');
}

/**
 * These access bits can never be changed again: no key may write them (datasheet), or
 * the app itself never writes this trailer again (TRAILER_TABLE 'never': 101 - the
 * keys are frozen, so lockedUnitsOf calls it locked - and the ones above).
 */
function accessFrozen(trailer: Uint8Array): boolean {
  const bits = parseAccessBits(trailer);
  if (bits === null) return false; // invalid: the plan forbids writing it (ACCESS_BITS_INVALID)
  const [c1, c2, c3] = bits.c[3];
  const code = ((c1 & 1) << 2) | ((c2 & 1) << 1) | (c3 & 1);
  return ACCESS_BITS_WRITE[code] === 'never' || describeAccess(bits, 3).write === 'never';
}

/**
 * The edit freezes the sector's access conditions for good: the edited trailer's access
 * bits can never be changed again, and they are new (a trailer already frozen with the
 * same access bytes - e.g. 000, whose key A key A may still change - closes nothing more).
 * A base trailer that was not read ('unread' / 'error', zero-filled) never counts as
 * "the same": the safe side.
 */
function closesTrailer(kind: TagKind, base: TagImage, edited: Uint8Array, unit: number): boolean {
  const after = unitBytes(kind, edited, unit);
  if (!accessFrozen(after)) return false;
  const before = unitBytes(kind, base.data, unit);
  const sameAsRead = base.unitStatus[unit] === 'ok' && accessFrozen(before) && accessBytes(before) === accessBytes(after);
  return !sameAsRead;
}

/** Why the change of protected `unit` cannot be undone, or null when it can. */
function irreversibleCode(kind: TagKind, base: TagImage, edited: Uint8Array, unit: number, warnings: PlanWarning[]): string | null {
  // 1. Whatever the plan already calls danger (lock bits, OTP bits cleared, MC protection).
  const danger = warnings.find((w) => w.severity === 'danger');
  if (danger) return danger.code;
  if (isType2(kind)) {
    const l = type2Layout(kind);
    // 2. The CC page is OTP: every bit written stays (the plan says only `warn`).
    if (unit === l.ccPage) return 'CC_OTP';
    // 3. The NTAG203 counter: its start value stays (the plan already says danger).
    if (unit === l.counterPage) return 'COUNTER';
    // 4. CFGLCK freezes CFG0 / CFG1 for good (NTAG21x only).
    if (isNtag(kind) && l.config && unit === l.config.cfg1 && setsCfgLock(kind, base.data, edited)) return 'CONFIG';
    return null;
  }
  // 5. A MIFARE trailer whose access conditions can never be changed again.
  if (isMifare(kind) && mifareIsTrailer(unit) && closesTrailer(kind, base, edited, unit)) return 'TRAILER';
  return null;
}

/**
 * Classify the edit `edited` (the whole image's bytes, unitCount * unitSize) of
 * `base` (the image read from the tag right before writing) for `kind`.
 * Forbidden units (UID pages, block 0, locked units, a trailer the plan will not
 * write) are not reported here: planWrites refuses them whatever the flags (I1/I2).
 * Throws when `edited` is not the size of the kind's image (a caller's bug).
 */
export function classifyWriteRisk(kind: TagKind, base: TagImage, edited: Uint8Array): WriteRisk {
  const spec = specFor(kind);
  const size = spec.unitCount * spec.unitSize;
  if (edited.length !== size || base.data.length !== size) {
    throw new Error(`classifyWriteRisk: ${kind} images are ${size} bytes (base ${base.data.length}, edited ${edited.length})`);
  }
  const plan = planWrites(kind, base, edited, { includeProtected: true });
  const protectedSet = new Set(plan.protectedUnits);
  if (isFelica(kind) && !plan.forbiddenUnits.includes(FELICA_REG_UNIT) && diffUnits(kind, base.data, edited).includes(FELICA_REG_UNIT)) {
    protectedSet.add(FELICA_REG_UNIT);
  }
  const protectedUnits = Array.from(protectedSet).sort((a, b) => a - b);
  const irreversible: IrreversibleChange[] = [];
  for (const unit of protectedUnits) {
    const code = irreversibleCode(
      kind,
      base,
      edited,
      unit,
      plan.warnings.filter((w) => w.unit === unit),
    );
    if (code !== null) irreversible.push({ unit, code });
  }
  return { protectedUnits, irreversible };
}
