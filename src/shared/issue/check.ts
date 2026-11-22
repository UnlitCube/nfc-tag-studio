// Checks of a batch-issue template that need no tag: which CSV columns / inputs it
// reads, and whether each row it would issue can be encoded (design-cli §5.1).
// Used by the issue screen (before starting), `nfcts check-template` and `nfcts
// issue`. Pure TypeScript (moved from the renderer's views/issue/model.ts so main
// can use the same check: one definition, the screen re-exports it).
import type { DataSchema, IssueContext } from '../schema/types';
import type { IssueTemplate } from '../types';
import type { NdefRecordDraft } from '../ndef/types';
import { factoryImage, isType2, specFor, type TagKind } from '../tags';
import { SchemaValueError, buildSchemaWrites, encodeSchema, expandDraft, listPlaceholders } from '../schema';
import { encodeDrafts, type2Capacity } from '../ndef';

/** CSV column names a schema references (source "csv"), first-seen order, deduped. */
export function schemaCsvColumns(schema: DataSchema): string[] {
  const cols: string[] = [];
  for (const f of schema.fields) {
    if (f.source.kind === 'csv' && !cols.includes(f.source.column)) cols.push(f.source.column);
  }
  return cols;
}

/**
 * The text fields of a draft that the issue engine expands ({{seq}}, {{csv:x}} ...),
 * mirroring expandDraft (src/shared/schema/template.ts). raw / empty have none.
 */
export function draftTexts(d: NdefRecordDraft): string[] {
  switch (d.kind) {
    case 'uri':
      return [d.uri];
    case 'text':
      return [d.text];
    case 'wifi':
      return [d.ssid, d.password];
    case 'vcard': {
      const f = d.fields;
      return [f.name, f.org, f.title, f.tel, f.email, f.url, f.address, f.note].filter((x): x is string => typeof x === 'string');
    }
    case 'mime':
      return [d.mimeType, d.payloadText];
    case 'aar':
      return [d.packageName];
    case 'external':
      return [d.domainType, d.payloadText];
    case 'smartposter':
      return [d.uri, d.title];
    case 'raw':
    case 'empty':
      return [];
  }
}

/** Placeholder tokens used by NDEF drafts ("seq:6", "csv:member_no" ...), first-seen order. */
export function draftPlaceholders(records: readonly NdefRecordDraft[]): string[] {
  const out: string[] = [];
  for (const r of records) {
    for (const text of draftTexts(r)) {
      for (const token of listPlaceholders(text)) if (!out.includes(token)) out.push(token);
    }
  }
  return out;
}

/** Placeholder names the issue engine knows (src/shared/schema/template.ts). */
export const KNOWN_PLACEHOLDERS = ['seq', 'uid', 'date', 'time', 'csv', 'input'] as const;

/**
 * A token's name and argument, split exactly like the expander does
 * (src/shared/schema/template.ts resolvePlaceholder): the spaces just inside the
 * braces are gone already (listPlaceholders trims the token), the name and the
 * argument are NOT trimmed. So '{{seq :6}}' has the name 'seq ' - unknown to the
 * expander, and refused here too (2026-11-22 review: it used to pass this check and
 * then fail on every tag).
 */
function tokenName(token: string): { name: string; arg: string } {
  const colon = token.indexOf(':');
  return colon < 0 ? { name: token, arg: '' } : { name: token.slice(0, colon), arg: token.slice(colon + 1) };
}

/**
 * Tokens a template cannot expand: an unknown name (also a known one with a space
 * before the colon), {{csv}} / {{input}} without a name, or with spaces around the
 * name ('{{csv: x}}': the expander would look up the column " x", while the inputs of
 * a call are matched without the spaces - the two would disagree).
 */
export function unknownPlaceholders(records: readonly NdefRecordDraft[]): string[] {
  return draftPlaceholders(records).filter((t) => {
    const { name, arg } = tokenName(t);
    if (!(KNOWN_PLACEHOLDERS as readonly string[]).includes(name)) return true;
    return (name === 'csv' || name === 'input') && (arg.trim() === '' || arg !== arg.trim());
  });
}

/** The CSV columns a template reads: schema csv fields, or {{csv:column}} in the NDEF records. */
export function templateCsvColumns(t: IssueTemplate): string[] {
  if (t.type === 'schema') return schemaCsvColumns(t.schema);
  if (t.type === 'ndef') {
    const cols: string[] = [];
    for (const token of draftPlaceholders(t.records)) {
      const { name, arg } = tokenName(token);
      if (name === 'csv' && arg && !cols.includes(arg)) cols.push(arg);
    }
    return cols;
  }
  return [];
}

/** The input names a template reads: schema fields with source "input" (by id), or {{input:name}}. */
export function templateInputNames(t: IssueTemplate): string[] {
  if (t.type === 'schema') return t.schema.fields.filter((f) => f.source.kind === 'input').map((f) => f.id);
  if (t.type === 'ndef') {
    const names: string[] = [];
    for (const token of draftPlaceholders(t.records)) {
      const { name, arg } = tokenName(token);
      if (name === 'input' && arg && !names.includes(arg)) names.push(arg);
    }
    return names;
  }
  return [];
}

/** True when the template writes the job's sequence number. */
export function templateUsesSequence(t: IssueTemplate): boolean {
  if (t.type === 'schema') return t.schema.fields.some((f) => f.source.kind === 'sequence');
  if (t.type === 'ndef') return draftPlaceholders(t.records).some((token) => tokenName(token).name === 'seq');
  return false;
}

export type RowProblem =
  /** `row`: 1-based CSV data row (header not counted); null = the template itself (no CSV). */
  | { row: number | null; type: 'too-big'; bytes: number; cap: number }
  | { row: number | null; type: 'value'; fieldId: string | null; message: string };

/** A placeholder UID of the kind's length, so {{uid}} / uid fields encode at their real size. */
export function dummyUid(kind: TagKind): string {
  return '0'.repeat(specFor(kind).uidBytes * 2);
}

/**
 * Try to build the data for every tag the job would issue (each CSV row from
 * `rowStart`, or one tag when there is no CSV) and report the rows that cannot
 * be written: values that do not fit the schema, NDEF messages larger than the
 * NTAG's capacity. A bad row would otherwise fail on every tag placed (the
 * engine does not skip it). Duplicate mode has nothing to check. Pure.
 */
export function findBadRows(a: {
  template: IssueTemplate;
  kind: TagKind;
  rows: Record<string, string>[] | null;
  rowStart: number;
  next: number;
  step: number;
  now: Date;
  /** How many problems to return in `first` (the count covers every row). */
  max?: number;
}): { count: number; first: RowProblem[] } {
  const max = a.max ?? 5;
  const first: RowProblem[] = [];
  let count = 0;
  if (a.template.type === 'image') return { count, first };
  const uid = dummyUid(a.kind);
  const indices: (number | null)[] = [];
  if (a.rows) for (let i = Math.max(0, a.rowStart); i < a.rows.length; i++) indices.push(i);
  else indices.push(null);
  let n = 0;
  for (const i of indices) {
    const ctx: IssueContext = {
      seq: a.next + n * a.step,
      row: i != null && a.rows ? (a.rows[i] ?? null) : null,
      inputs: a.template.type === 'schema' ? a.template.inputs : {},
      uid,
      now: a.now,
    };
    n += 1;
    const p = checkOne(a.template, a.kind, ctx, i == null ? null : i + 1);
    if (p) {
      count += 1;
      if (first.length < max) first.push(p);
    }
  }
  return { count, first };
}

function checkOne(tpl: IssueTemplate, kind: TagKind, ctx: IssueContext, row: number | null): RowProblem | null {
  try {
    if (tpl.type === 'schema') {
      const { bytes } = encodeSchema(tpl.schema, ctx);
      if (tpl.schema.area.mode === 'ndef' && isType2(kind)) {
        buildSchemaWrites(tpl.schema, kind, factoryImage(kind, new Uint8Array(specFor(kind).uidBytes)), bytes);
      }
      return null;
    }
    if (tpl.type === 'ndef') {
      const message = encodeDrafts(tpl.records.map((r) => expandDraft(r, ctx)));
      if (isType2(kind)) {
        const cap = type2Capacity(kind);
        if (message.length > cap) return { row, type: 'too-big', bytes: message.length, cap };
      }
      return null;
    }
    return null;
  } catch (err) {
    const fieldId = err instanceof SchemaValueError && !err.fieldId.startsWith('_') ? err.fieldId : null;
    return { row, type: 'value', fieldId, message: err instanceof Error ? err.message : String(err) };
  }
}
