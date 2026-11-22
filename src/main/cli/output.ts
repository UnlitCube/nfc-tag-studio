// CommandOutcome -> CliResult -> stdout text (design-cli §3).
// Owner: cli-commands (担当 2).
//
// stdout carries exactly ONE JSON value (Electron may print a blank line before
// it: M2). Non-ASCII is escaped as \uXXXX unless --utf8, so PowerShell 5.1 / CP932
// cannot break it (M8). --text is for people (UTF-8). Neither ever carries a key,
// a password or an argv value (I4): outcomes do not hold them in the first place.
import { CLI_RESULT_FORMAT, CLI_RESULT_VERSION, cliMessage, exitCodeOf, isCliReason } from '@shared/cli';
import type { CliResult, CliTagInfo, CliWarning, Wrote } from '@shared/cli';
import type { LanguageSetting } from '@shared/types';
import type { PlanWarning } from '@shared/tag/plan';
import { describeDraft } from '@shared/ndef';
import type { NdefRecordDraft } from '@shared/ndef/types';
import { OpError } from '../errors';
import { CLI_WARNING_TEXT, PLAN_WARNING_EN, cliText, fmt, reasonText } from './messages';
import type { CliWarningKey } from './messages';
import type { CommandOutcome, FormatResult, RenderResult } from './types';

// ---------------------------------------------------------------------------
// Outcomes the commands share
// ---------------------------------------------------------------------------

/** Stopped before writing (Ctrl+C / --timeout / the window started / the caller left). The reason is the abort's, when it is a CliReason. */
export function abortOutcome(signal: AbortSignal, extra: Partial<CommandOutcome> = {}): CommandOutcome {
  const r: unknown = signal.reason;
  return { code: 'CANCELLED', reason: isCliReason(r) ? r : 'interrupted', ...extra };
}

/** Something thrown -> an outcome. OpError keeps its code / detail (never a secret, errors.ts); anything else is INTERNAL. */
export function outcomeOfError(e: unknown, signal: AbortSignal | null, extra: Partial<CommandOutcome> = {}): CommandOutcome {
  if (e instanceof OpError) {
    if (e.code === 'CANCELLED' && signal?.aborted) return abortOutcome(signal, extra);
    return { code: e.code, detail: e.detail ?? null, ...extra };
  }
  const name = e instanceof Error ? e.name : typeof e;
  const msg = e instanceof Error ? (e.message.split(/\r?\n/)[0] ?? '').slice(0, 200) : '';
  return { code: 'INTERNAL', detail: msg ? `${name}: ${msg}` : name, ...extra };
}

/** The plan's warnings in the request's language (plan.ts words them in Japanese). */
export function planWarnings(ws: readonly PlanWarning[], lang: LanguageSetting): CliWarning[] {
  return ws.map((w) => ({ code: w.code, unit: w.unit, severity: w.severity, message: lang === 'ja' ? w.message : PLAN_WARNING_EN[w.code] }));
}

export function cliWarning(code: CliWarningKey, lang: LanguageSetting, opts: { unit?: number | null; severity?: CliWarning['severity']; vars?: Record<string, string | number> } = {}): CliWarning {
  return { code, unit: opts.unit ?? null, severity: opts.severity ?? 'warn', message: fmt(CLI_WARNING_TEXT[code][lang], opts.vars) };
}

/** exitCode = exitCodeOf(code); message = outcome.message ?? the reason's sentence ?? cliMessage(code, lang). */
export const renderResult: RenderResult = (outcome, meta) => {
  const code = outcome.code;
  const result: CliResult = {
    format: CLI_RESULT_FORMAT,
    version: CLI_RESULT_VERSION,
    app: meta.app,
    ok: code === null,
    command: meta.command,
    exitCode: exitCodeOf(code),
    error:
      code === null
        ? null
        : {
            code,
            cause: outcome.cause ?? null,
            reason: outcome.reason ?? null,
            message: outcome.message ?? reasonText(outcome.reason, meta.lang) ?? cliMessage(code, meta.lang),
            detail: outcome.detail ?? null,
          },
    via: meta.via,
    reader: outcome.reader ?? null,
    tag: outcome.tag ?? null,
    result: outcome.result ?? null,
    warnings: outcome.warnings ?? [],
    elapsedMs: Math.max(0, Math.round(meta.elapsedMs)),
  };
  // Write commands only: the keys exist exactly when the command said something about writing.
  if (outcome.wrote !== undefined) result.wrote = outcome.wrote;
  if (outcome.write !== undefined || outcome.wrote !== undefined) result.write = outcome.write ?? null;
  return orderKeys(result);
};

/** The documented key order (design-cli §3.2), so the JSON reads the same every time. */
function orderKeys(r: CliResult): CliResult {
  const out: Record<string, unknown> = {};
  for (const k of ['format', 'version', 'app', 'ok', 'command', 'exitCode', 'error', 'via', 'reader', 'tag', 'wrote', 'write', 'result', 'warnings', 'elapsedMs'] as const) {
    if (k in r) out[k] = r[k];
  }
  return out as unknown as CliResult;
}

/** Escape every UTF-16 code unit >= U+0080 (surrogate pairs become two escapes: still valid JSON). */
export function escapeNonAscii(json: string): string {
  return json.replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** JSON: one value + newline, non-ASCII escaped unless utf8. text: for people (UTF-8). */
export const formatResult: FormatResult = (result, opts) => {
  if (opts.output === 'json') {
    const json = JSON.stringify(result);
    return `${opts.utf8 ? json : escapeNonAscii(json)}\n`;
  }
  return `${textOf(result, opts.lang).join('\n')}\n`;
};

// ---------------------------------------------------------------------------
// --text
// ---------------------------------------------------------------------------

function tagLine(tag: CliTagInfo, lang: LanguageSetting): string {
  const parts = [tag.kind ?? cliText('unknownKind', lang)];
  if (tag.uid) parts.push(`UID ${tag.uid}`);
  return parts.join(' · ');
}

function wroteText(w: Wrote | null | undefined, lang: LanguageSetting): string | null {
  if (w === undefined || w === null) return null;
  const key = ({ none: 'wroteNone', partial: 'wrotePartial', all: 'wroteAll', unknown: 'wroteUnknown' } as const)[w];
  return cliText(key, lang);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function resultLines(r: CliResult, lang: LanguageSetting): string[] {
  const out: string[] = [];
  const res = r.result;
  if (!isRecord(res)) return out;
  switch (r.command) {
    case 'help':
      if (typeof res.text === 'string') out.push(res.text);
      break;
    case 'version':
      for (const k of ['app', 'electron', 'node', 'isPackaged', 'cliFormatVersion']) if (k in res) out.push(`${k}: ${String(res[k])}`);
      break;
    case 'list-readers': {
      out.push(`service: ${String(res.service)}${res.serviceMessage ? ` (${String(res.serviceMessage)})` : ''}`);
      const readers = Array.isArray(res.readers) ? res.readers : [];
      for (const rd of readers) {
        if (!isRecord(rd)) continue;
        const flags = [rd.virtual ? 'virtual' : null, rd.likelyContactless ? 'nfc' : 'not-nfc', rd.cardPresent ? 'tag' : null, rd.inUse ? 'in-use' : null]
          .filter(Boolean)
          .join(', ');
        out.push(`${rd.name === res.autoPick ? '*' : '-'} ${String(rd.name)} [${flags}]${rd.atr ? ` ATR ${String(rd.atr)}` : ''}`);
      }
      break;
    }
    case 'list-keys': {
      const keys = Array.isArray(res.keys) ? res.keys : [];
      for (const k of keys) if (isRecord(k)) out.push(`- ${String(k.id)}  ${String(k.label)}  ${String(k.masked)}${k.builtin ? '  (builtin)' : ''}`);
      break;
    }
    case 'read': {
      const ndef = isRecord(res.ndef) ? res.ndef : null;
      if (ndef) {
        const state = String(ndef.state);
        const records = Array.isArray(ndef.records) ? (ndef.records as NdefRecordDraft[]) : [];
        if (state === 'records') for (const d of records) out.push(`${cliText('labelNdef', lang)}: ${describeDraft(d, lang)}`);
        else {
          const key = ({ none: 'ndefNone', empty: 'ndefEmpty', unreadable: 'ndefUnreadable', invalid: 'ndefInvalid', unsupported: 'ndefUnsupported' } as const)[
            state as 'none' | 'empty' | 'unreadable' | 'invalid' | 'unsupported'
          ];
          if (key) out.push(`${cliText('labelNdef', lang)}: ${cliText(key, lang)}`);
        }
      }
      const image = isRecord(res.image) ? res.image : null;
      if (image && typeof image.data === 'string' && typeof image.unitSize === 'number') {
        const size = image.unitSize * 2;
        const status = Array.isArray(image.unitStatus) ? image.unitStatus : [];
        const unitWord = image.unitSize === 4 ? cliText('pagesUnit', lang) : cliText('blocksUnit', lang);
        out.push(`${cliText('labelData', lang)} (${unitWord}):`);
        for (let i = 0; i * size < image.data.length; i++) {
          const hex = image.data.slice(i * size, (i + 1) * size).replace(/(..)/g, '$1 ').trim();
          const st = status[i] && status[i] !== 'ok' ? `  (${String(status[i])})` : '';
          out.push(`  ${String(i).padStart(3, ' ')}: ${hex}${st}`);
        }
      }
      break;
    }
    default:
      if (res.changed === false) out.push(cliText('unchanged', lang));
      if (res.dryRun === true) out.push(cliText('dryRun', lang));
      break;
  }
  return out;
}

function textOf(r: CliResult, lang: LanguageSetting): string[] {
  const out: string[] = [];
  out.push(r.ok ? cliText('done', lang) : cliText('failed', lang, { message: r.error?.message ?? '' }));
  if (r.reader) out.push(`${cliText('labelReader', lang)}: ${r.reader.name}`);
  if (r.tag) out.push(`${cliText('labelTag', lang)}: ${tagLine(r.tag, lang)}`);
  const w = wroteText(r.wrote, lang);
  if (w) out.push(`${cliText('labelWrote', lang)}: ${w}`);
  out.push(...resultLines(r, lang));
  if (r.warnings.length > 0) {
    out.push(`${cliText('labelWarnings', lang)}:`);
    for (const x of r.warnings) out.push(`  - ${x.unit !== null ? `[${x.unit}] ` : ''}${x.message}`);
  }
  if (r.error?.detail) out.push(`${cliText('labelDetail', lang)}: ${r.error.detail}`);
  out.push(`${cliText('labelExit', lang)}: ${r.exitCode}`);
  return out;
}
