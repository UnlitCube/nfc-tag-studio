// Read / write the batch-issue template file `*.nfcissue` (design-cli §5.1). Pure
// TypeScript (no Node, no DOM). Owner: agent cli-issue (担当 3). Types: ./types.ts.
//
// What a file never holds (refused when present): an NTAG password (ntagProtect),
// CSV rows, an `image` (duplicate) template. `limit` / `sound` are not written and
// are ignored when present. The NDEF records may hold a Wi-Fi password, so the file
// is the operator's secret material (not encrypted; docs/ISSUE-TEMPLATE-FORMAT.md).
import type { IssueJob, IssueTemplate } from '../types';
import type { NdefRecordDraft, Tnf, VcardFields, WifiAuth, WifiEncryption } from '../ndef/types';
import { TAG_KINDS, isFelica, isMifare, type TagKind } from '../tags';
import { validateSchema } from '../schema';
import { utf8ToBytes } from '../hex';
import { templateCsvColumns, unknownPlaceholders } from './check';
import {
  ISSUE_TEMPLATE_FORMAT,
  ISSUE_TEMPLATE_ID_RE,
  ISSUE_TEMPLATE_VERSION,
  type IssueTemplateContent,
  type IssueTemplateError,
  type IssueTemplateErrorReason,
  type IssueTemplateFile,
  type JobFromTemplateContext,
  type ParseIssueTemplateResult,
  type TemplateFromJobMeta,
} from './types';

/** Upper bounds that keep a hand-edited file sane (the screen never reaches them). */
const MAX_NAME = 200;
const MAX_RECORDS = 64;
const MAX_COLUMNS = 256;
const MAX_KEY_LABELS = 64;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

class TemplateInvalid extends Error {
  constructor(
    readonly reason: IssueTemplateErrorReason,
    readonly path: string | null,
    message: string,
  ) {
    super(message);
  }
}

function invalid(path: string | null, message: string): never {
  throw new TemplateInvalid('invalid', path, message);
}

// ---------------------------------------------------------------------------
// NDEF record drafts (the JSON of an NdefRecordDraft)
// ---------------------------------------------------------------------------

const WIFI_AUTH: readonly WifiAuth[] = ['open', 'wpa-personal', 'wpa2-personal', 'wpa-wpa2-personal', 'wpa3-personal'];
const WIFI_ENC: readonly WifiEncryption[] = ['none', 'tkip', 'aes', 'aes-tkip'];
const HEX_TEXT = /^[0-9a-fA-F\s:-]*$/;

function str(o: Obj, key: string, path: string, def?: string): string {
  const v = o[key];
  if (v === undefined && def !== undefined) return def;
  if (!isStr(v)) invalid(`${path}.${key}`, `${key} must be a string`);
  return v;
}

function hexStr(o: Obj, key: string, path: string): string {
  const v = str(o, key, path, '');
  if (!HEX_TEXT.test(v)) invalid(`${path}.${key}`, `${key} must be hex`);
  return v;
}

function oneOf<T extends string>(o: Obj, key: string, path: string, allowed: readonly T[], def: T): T {
  const v = o[key] === undefined ? def : o[key];
  if (!isStr(v) || !(allowed as readonly string[]).includes(v)) invalid(`${path}.${key}`, `${key} must be one of ${allowed.join(', ')}`);
  return v as T;
}

/** One NdefRecordDraft from JSON (strict types, defaults for the optional fields). Throws TemplateInvalid. */
function draftOf(v: unknown, path: string): NdefRecordDraft {
  if (!isObj(v)) invalid(path, 'a record must be an object');
  switch (v.kind) {
    case 'uri':
      return { kind: 'uri', uri: str(v, 'uri', path) };
    case 'text':
      return {
        kind: 'text',
        text: str(v, 'text', path),
        lang: str(v, 'lang', path, 'en'),
        encoding: oneOf(v, 'encoding', path, ['utf8', 'utf16'] as const, 'utf8'),
      };
    case 'wifi': {
      const hidden = v.hidden === undefined ? false : v.hidden;
      if (typeof hidden !== 'boolean') invalid(`${path}.hidden`, 'hidden must be true or false');
      return {
        kind: 'wifi',
        ssid: str(v, 'ssid', path),
        auth: oneOf(v, 'auth', path, WIFI_AUTH, 'wpa2-personal'),
        encryption: oneOf(v, 'encryption', path, WIFI_ENC, 'aes'),
        password: str(v, 'password', path, ''),
        hidden,
      };
    }
    case 'vcard': {
      if (!isObj(v.fields)) invalid(`${path}.fields`, 'fields must be an object');
      const f = v.fields;
      const fp = `${path}.fields`;
      const fields: VcardFields = { name: str(f, 'name', fp) };
      for (const k of ['org', 'title', 'tel', 'email', 'url', 'address', 'note'] as const) {
        if (f[k] !== undefined) fields[k] = str(f, k, fp);
      }
      return { kind: 'vcard', fields };
    }
    case 'mime':
      return { kind: 'mime', mimeType: str(v, 'mimeType', path), payloadText: str(v, 'payloadText', path, ''), payloadHex: hexStr(v, 'payloadHex', path) };
    case 'aar':
      return { kind: 'aar', packageName: str(v, 'packageName', path) };
    case 'external':
      return {
        kind: 'external',
        domainType: str(v, 'domainType', path),
        payloadText: str(v, 'payloadText', path, ''),
        payloadHex: hexStr(v, 'payloadHex', path),
      };
    case 'smartposter':
      return { kind: 'smartposter', uri: str(v, 'uri', path), title: str(v, 'title', path, ''), lang: str(v, 'lang', path, 'en') };
    case 'raw': {
      const tnf = v.tnf;
      if (!isInt(tnf) || tnf < 0 || tnf > 7) invalid(`${path}.tnf`, 'tnf must be an integer 0-7');
      return { kind: 'raw', tnf: tnf as Tnf, typeHex: hexStr(v, 'typeHex', path), idHex: hexStr(v, 'idHex', path), payloadHex: hexStr(v, 'payloadHex', path) };
    }
    case 'empty':
      return { kind: 'empty' };
    default:
      return invalid(`${path}.kind`, 'unknown record kind');
  }
}

/**
 * NDEF record drafts from JSON (e.g. a template's records, or `--records` /
 * `request.records` of `write-ndef`): strict types, unknown placeholders refused.
 * `path` names the array in error messages ('template.records').
 */
export function parseNdefDrafts(
  value: unknown,
  path = 'records',
): { ok: true; records: NdefRecordDraft[] } | { ok: false; error: IssueTemplateError } {
  try {
    return { ok: true, records: draftsOf(value, path) };
  } catch (err) {
    return { ok: false, error: errorOf(err) };
  }
}

function draftsOf(value: unknown, path: string): NdefRecordDraft[] {
  if (!Array.isArray(value)) invalid(path, 'records must be an array');
  if (value.length === 0) invalid(path, 'at least one record is needed');
  if (value.length > MAX_RECORDS) invalid(path, `at most ${MAX_RECORDS} records`);
  const records = value.map((r, i) => draftOf(r, `${path}[${i}]`));
  const unknown = unknownPlaceholders(records);
  if (unknown.length > 0) invalid(path, `unknown placeholder: ${unknown.map((t) => `{{${t}}}`).join(', ')}`);
  return records;
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

function errorOf(err: unknown): IssueTemplateError {
  if (err instanceof TemplateInvalid) return { reason: err.reason, path: err.path, message: err.message };
  return { reason: 'invalid', path: null, message: err instanceof Error ? err.message : String(err) };
}

function stringList(v: unknown, path: string, max: number): string[] {
  if (!Array.isArray(v)) invalid(path, 'must be an array of strings');
  if (v.length > max) invalid(path, `at most ${max} entries`);
  const out: string[] = [];
  v.forEach((x, i) => {
    if (!isStr(x) || x.trim() === '') invalid(`${path}[${i}]`, 'must be a non-empty string');
    if (out.includes(x)) invalid(`${path}[${i}]`, `duplicate entry: ${x}`);
    out.push(x);
  });
  return out;
}

function bool(o: Obj, key: string, path: string, def: boolean): boolean {
  const v = o[key] === undefined ? def : o[key];
  if (typeof v !== 'boolean') invalid(`${path}.${key}`, `${key} must be true or false`);
  return v;
}

function contentOf(t: Obj, kind: TagKind): IssueTemplateContent {
  if (t.type === 'image') throw new TemplateInvalid('image', 'template.type', 'a duplicate (image) template cannot be saved in a template file');
  if (t.type === 'ndef') {
    if (isFelica(kind)) invalid('kind', 'FeliCa Lite-S cannot be issued with an NDEF template');
    return { type: 'ndef', records: draftsOf(t.records, 'template.records') };
  }
  if (t.type === 'schema') {
    const { schema, issues } = validateSchema(t.schema, kind);
    if (!schema) {
      const first = issues.find((i) => i.severity === 'error');
      throw new TemplateInvalid('schema', first?.field ? `template.schema.fields.${first.field}` : 'template.schema', first?.message ?? 'invalid schema');
    }
    if (schema.tagKinds.length > 0 && !schema.tagKinds.includes(kind)) invalid('kind', `the schema is not made for ${kind}`);
    const rawInputs = t.inputs === undefined ? {} : t.inputs;
    if (!isObj(rawInputs)) invalid('template.inputs', 'inputs must be an object of strings');
    const inputs: Record<string, string> = {};
    for (const [k, val] of Object.entries(rawInputs)) {
      if (!isStr(val)) invalid(`template.inputs.${k}`, 'input values must be strings');
      inputs[k] = val;
    }
    return { type: 'schema', schema, inputs };
  }
  return invalid('template.type', 'template.type must be "ndef" or "schema"');
}

/** Validate a parsed `*.nfcissue` value; returns a normalized copy (keys in file order). */
export function validateIssueTemplate(value: unknown): ParseIssueTemplateResult {
  try {
    return { ok: true, file: fileOf(value) };
  } catch (err) {
    return { ok: false, error: errorOf(err) };
  }
}

function fileOf(v: unknown): IssueTemplateFile {
  if (!isObj(v)) invalid(null, 'the file must hold a JSON object');
  if (v.format !== ISSUE_TEMPLATE_FORMAT) throw new TemplateInvalid('format', 'format', `format is not "${ISSUE_TEMPLATE_FORMAT}"`);
  if (!isInt(v.version)) invalid('version', 'version must be an integer');
  if (v.version !== ISSUE_TEMPLATE_VERSION) throw new TemplateInvalid('version', 'version', `version ${v.version} is not supported (this app reads version ${ISSUE_TEMPLATE_VERSION})`);
  // Never in a file: a password, CSV rows (design-cli §5.1).
  const options = v.options === undefined ? {} : v.options;
  if (!isObj(options)) invalid('options', 'options must be an object');
  if (v.ntagProtect != null) throw new TemplateInvalid('ntag-protect', 'ntagProtect', 'an NTAG password cannot be kept in a template file');
  if (options.ntagProtect != null) throw new TemplateInvalid('ntag-protect', 'options.ntagProtect', 'an NTAG password cannot be kept in a template file');
  if (v.rows != null) throw new TemplateInvalid('rows', 'rows', 'CSV rows cannot be kept in a template file');
  if (isObj(v.csv) && v.csv.rows != null) throw new TemplateInvalid('rows', 'csv.rows', 'CSV rows cannot be kept in a template file');
  if (!isObj(v.template)) invalid('template', 'template must be an object');
  if (v.template.type === 'image') throw new TemplateInvalid('image', 'template.type', 'a duplicate (image) template cannot be saved in a template file');

  if (!isStr(v.id) || !ISSUE_TEMPLATE_ID_RE.test(v.id)) invalid('id', 'id must be 1-64 characters of A-Z a-z 0-9 . _ -');
  if (!isStr(v.name) || v.name.trim() === '' || v.name.length > MAX_NAME) invalid('name', `name must be a non-empty string (at most ${MAX_NAME} characters)`);
  if (!isStr(v.kind) || !(TAG_KINDS as readonly string[]).includes(v.kind)) invalid('kind', `kind must be one of ${TAG_KINDS.join(', ')}`);
  const kind = v.kind as TagKind;
  const template = contentOf(v.template, kind);

  if (!isObj(v.sequence)) invalid('sequence', 'sequence must be an object');
  if (!isInt(v.sequence.start)) invalid('sequence.start', 'sequence.start must be an integer');
  if (!isInt(v.sequence.step)) invalid('sequence.step', 'sequence.step must be an integer');
  const sequence = { start: v.sequence.start, step: v.sequence.step };

  let csv: IssueTemplateFile['csv'] = null;
  if (v.csv != null) {
    if (!isObj(v.csv)) invalid('csv', 'csv must be null or { "columns": [...] }');
    csv = { columns: stringList(v.csv.columns, 'csv.columns', MAX_COLUMNS) };
  }
  const needed = templateCsvColumns(template);
  if (needed.length > 0) {
    if (!csv) invalid('csv', `the template reads the CSV columns ${needed.join(', ')}: list them in csv.columns`);
    const missing = needed.filter((c) => !csv!.columns.includes(c));
    if (missing.length > 0) invalid('csv.columns', `csv.columns lacks ${missing.join(', ')}`);
  }

  const opts = {
    verify: bool(options, 'verify', 'options', true),
    requireBlank: bool(options, 'requireBlank', 'options', false),
    skipDuplicateUid: bool(options, 'skipDuplicateUid', 'options', true),
  };

  let mifare: IssueTemplateFile['mifare'] = null;
  if (v.mifare != null) {
    if (!isObj(v.mifare)) invalid('mifare', 'mifare must be null or { "keyLabels": [...] }');
    mifare = { keyLabels: stringList(v.mifare.keyLabels, 'mifare.keyLabels', MAX_KEY_LABELS) };
  }

  const savedAt = v.savedAt === undefined ? '' : v.savedAt;
  if (!isStr(savedAt)) invalid('savedAt', 'savedAt must be a string');
  const appVersion = v.appVersion === undefined ? '' : v.appVersion;
  if (!isStr(appVersion)) invalid('appVersion', 'appVersion must be a string');

  return {
    format: ISSUE_TEMPLATE_FORMAT,
    version: ISSUE_TEMPLATE_VERSION,
    id: v.id,
    name: v.name,
    kind,
    template,
    sequence,
    csv,
    options: opts,
    mifare,
    savedAt,
    appVersion,
  };
}

/** Parse a `*.nfcissue` file (UTF-8 JSON, BOM allowed). Validates the schema with validateSchema. */
export function parseIssueTemplateFile(bytes: Uint8Array): ParseIssueTemplateResult {
  let body = bytes;
  if (body.length >= 3 && body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) body = body.subarray(3);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return { ok: false, error: { reason: 'not-json', path: null, message: 'the file is not UTF-8 text' } };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: { reason: 'not-json', path: null, message: 'the file is not JSON' } };
  }
  return validateIssueTemplate(value);
}

/** The file's bytes (UTF-8 JSON, 2-space indent, LF, one trailing newline). */
export function serializeIssueTemplate(file: IssueTemplateFile): Uint8Array {
  // Built field by field: nothing outside the format (a password, rows) can slip in.
  const out: IssueTemplateFile = {
    format: ISSUE_TEMPLATE_FORMAT,
    version: ISSUE_TEMPLATE_VERSION,
    id: file.id,
    name: file.name,
    kind: file.kind,
    template:
      file.template.type === 'ndef'
        ? { type: 'ndef', records: file.template.records.map((r) => structuredClone(r)) }
        : { type: 'schema', schema: structuredClone(file.template.schema), inputs: { ...file.template.inputs } },
    sequence: { start: file.sequence.start, step: file.sequence.step },
    csv: file.csv ? { columns: [...file.csv.columns] } : null,
    options: { verify: file.options.verify, requireBlank: file.options.requireBlank, skipDuplicateUid: file.options.skipDuplicateUid },
    mifare: file.mifare ? { keyLabels: [...file.mifare.keyLabels] } : null,
    savedAt: file.savedAt,
    appVersion: file.appVersion,
  };
  return utf8ToBytes(`${JSON.stringify(out, null, 2)}\n`);
}

/** The IssueJob to run from a template (verify / skipDuplicateUid as the caller decides). */
export function jobFromTemplate(file: IssueTemplateFile, ctx: JobFromTemplateContext): IssueJob {
  const template: IssueTemplate =
    file.template.type === 'ndef'
      ? { type: 'ndef', records: file.template.records.map((r) => structuredClone(r)) }
      : { type: 'schema', schema: structuredClone(file.template.schema), inputs: { ...file.template.inputs } };
  return {
    id: ctx.idOverride ?? file.id,
    name: file.name,
    kind: file.kind,
    template,
    sequence: { start: file.sequence.start, step: file.sequence.step, next: ctx.next },
    rows: ctx.rows ? ctx.rows.map((r) => ({ ...r })) : null,
    rowIndex: Math.max(0, Math.floor(ctx.rowIndex)),
    options: {
      verify: file.options.verify,
      skipDuplicateUid: file.options.skipDuplicateUid,
      requireBlank: file.options.requireBlank,
      ntagProtect: null, // never in a template (I4 / I5)
      mifareKeyIds: [...ctx.keyIds],
      sound: true,
    },
    limit: null,
  };
}

/**
 * Values for {{input:name}} of an NDEF template, or the schema's input fields,
 * given per call (`request.inputs`). NDEF: the placeholders are replaced in the
 * records (the engine expands schema inputs only); a value holding "{{" or "}}"
 * is refused (it would become another placeholder). Returns null on such a value.
 */
export function applyTemplateInputs(job: IssueJob, inputs: Record<string, string> | null): IssueJob | null {
  if (!inputs || Object.keys(inputs).length === 0) return job;
  for (const v of Object.values(inputs)) if (typeof v !== 'string' || v.includes('{{') || v.includes('}}')) return null;
  const t = job.template;
  if (t.type === 'schema') return { ...job, template: { ...t, inputs: { ...t.inputs, ...inputs } } };
  if (t.type !== 'ndef') return job;
  const sub = (s: string): string =>
    s.replace(/\{\{\s*input\s*:\s*([^{}]+?)\s*\}\}/g, (m, name: string) => (Object.prototype.hasOwnProperty.call(inputs, name.trim()) ? inputs[name.trim()] : m));
  const records = t.records.map((d): NdefRecordDraft => {
    switch (d.kind) {
      case 'uri':
        return { ...d, uri: sub(d.uri) };
      case 'text':
        return { ...d, text: sub(d.text) };
      case 'wifi':
        return { ...d, ssid: sub(d.ssid), password: sub(d.password) };
      case 'vcard': {
        const f = d.fields;
        const opt = (x: string | undefined) => (x === undefined ? undefined : sub(x));
        return {
          ...d,
          fields: { ...f, name: sub(f.name), org: opt(f.org), title: opt(f.title), tel: opt(f.tel), email: opt(f.email), url: opt(f.url), address: opt(f.address), note: opt(f.note) },
        };
      }
      case 'mime':
        return { ...d, mimeType: sub(d.mimeType), payloadText: sub(d.payloadText) };
      case 'aar':
        return { ...d, packageName: sub(d.packageName) };
      case 'external':
        return { ...d, domainType: sub(d.domainType), payloadText: sub(d.payloadText) };
      case 'smartposter':
        return { ...d, uri: sub(d.uri), title: sub(d.title) };
      default:
        return { ...d };
    }
  });
  return { ...job, template: { type: 'ndef', records } };
}

/**
 * The template of the issue screen's current job. The caller refuses first when
 * job.options.ntagProtect is set or the template is an `image` (never saved);
 * this throws for them as a last guard.
 */
export function templateFromJob(job: IssueJob, meta: TemplateFromJobMeta): IssueTemplateFile {
  if (job.options.ntagProtect) throw new Error('templateFromJob: an NTAG password is never saved in a template');
  const t = job.template;
  if (t.type === 'image') throw new Error('templateFromJob: a duplicate (image) job is not a template');
  const template: IssueTemplateContent =
    t.type === 'ndef' ? { type: 'ndef', records: t.records.map((r) => structuredClone(r)) } : { type: 'schema', schema: structuredClone(t.schema), inputs: { ...t.inputs } };
  // The columns the template reads are always listed (the file must parse again).
  const needed = templateCsvColumns(t);
  const columns = [...(meta.csvColumns ?? [])];
  for (const c of needed) if (!columns.includes(c)) columns.push(c);
  return {
    format: ISSUE_TEMPLATE_FORMAT,
    version: ISSUE_TEMPLATE_VERSION,
    id: meta.id,
    name: job.name,
    kind: job.kind,
    template,
    sequence: { start: job.sequence.start, step: job.sequence.step },
    csv: meta.csvColumns || columns.length > 0 ? { columns } : null,
    options: { verify: job.options.verify, requireBlank: job.options.requireBlank, skipDuplicateUid: job.options.skipDuplicateUid },
    mifare: isMifare(job.kind) && meta.keyLabels.length > 0 ? { keyLabels: [...meta.keyLabels] } : null,
    savedAt: meta.savedAt,
    appVersion: meta.appVersion,
  };
}

/** A new template id (12 random hex digits after "tpl-"); `random` is for tests. */
export function newTemplateId(random: (n: number) => Uint8Array = defaultRandom): string {
  const b = random(6);
  return `tpl-${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
}

function defaultRandom(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}
