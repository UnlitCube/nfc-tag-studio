// Batch-issue template file (`*.nfcissue`, UTF-8 JSON): what the issue screen saves
// and opens, and what `nfcts issue --template` reads (design-cli §5.1 / §5.2).
// CONTRACT FILE (integrator-owned, phase 0 of the CLI work). Pure TypeScript.
// Read / write: ./template.ts (agent cli-issue, 担当 3), exported from ./index.ts.
//
// Never in the file: ntagProtect (an NTAG password), the CSV rows, an `image`
// (duplicate) template, `limit`, `sound`. The NDEF records may hold a Wi-Fi
// password, so the file is the operator's secret material (not encrypted; said in
// the docs).
import type { TagKind } from '../tags';
import type { NdefRecordDraft } from '../ndef/types';
import type { DataSchema } from '../schema/types';

export const ISSUE_TEMPLATE_FORMAT = 'nfc-tag-studio/issue-template' as const;
export const ISSUE_TEMPLATE_VERSION = 1 as const;

/** Template ids (= the issue job id: issue log, sequence continuation, CLI progress). */
export const ISSUE_TEMPLATE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** What a template writes: NDEF records, or bytes laid out by a data schema (no `image` type). */
export type IssueTemplateContent =
  | { type: 'ndef'; records: NdefRecordDraft[] }
  | { type: 'schema'; schema: DataSchema; inputs: Record<string, string> };

export interface IssueTemplateFile {
  format: typeof ISSUE_TEMPLATE_FORMAT;
  version: typeof ISSUE_TEMPLATE_VERSION;
  /** ISSUE_TEMPLATE_ID_RE. The job id: the screen's "continue" with an opened template uses it too. */
  id: string;
  name: string;
  kind: TagKind;
  template: IssueTemplateContent;
  sequence: { start: number; step: number };
  /** The CSV columns the template needs (never the rows). null = no CSV. */
  csv: { columns: string[] } | null;
  /** The CLI always refuses duplicates and always verifies, whatever these say (design-cli §5.1). */
  options: { verify: boolean; requireBlank: boolean; skipDuplicateUid: boolean };
  /** MIFARE keys by key-store LABEL (ids differ per PC). null = none named. */
  mifare: { keyLabels: string[] } | null;
  /** ISO 8601. */
  savedAt: string;
  appVersion: string;
}

export type IssueTemplateErrorReason =
  /** Not UTF-8 / not JSON. */
  | 'not-json'
  /** `format` is not ISSUE_TEMPLATE_FORMAT. */
  | 'format'
  /** `version` is newer than this app understands. */
  | 'version'
  /** A field is missing or has the wrong type / range (`path` says which). */
  | 'invalid'
  /** The file holds ntagProtect (an NTAG password): refused. */
  | 'ntag-protect'
  /** An `image` (duplicate) template: not a template type. */
  | 'image'
  /** The file holds CSV rows: refused (rows are passed per call). */
  | 'rows'
  /** The schema does not validate (validateSchema). */
  | 'schema';

export interface IssueTemplateError {
  reason: IssueTemplateErrorReason;
  /** JSON path of the offending field ('template.records[0].uri'), null for the whole file. */
  path: string | null;
  /** Diagnostic text (English; the screens / CLI show their own ja / en text per reason). */
  message: string;
}

export type ParseIssueTemplateResult = { ok: true; file: IssueTemplateFile } | { ok: false; error: IssueTemplateError };

/** What jobFromTemplate needs besides the file. */
export interface JobFromTemplateContext {
  /** CSV rows (rows = [row] when the caller passes one row), null = none. */
  rows: Record<string, string>[] | null;
  rowIndex: number;
  /** The next sequence number (design-cli §5.5: max of start, progress.next, log max + step). */
  next: number;
  /** Key ids resolved from file.mifare.keyLabels (built-in public keys first). */
  keyIds: string[];
  /** Use this job id instead of file.id (the screen's "start over"). */
  idOverride?: string;
}

/** What templateFromJob needs besides the job. */
export interface TemplateFromJobMeta {
  /** The template id: kept when re-saving an opened template, new on the first save. */
  id: string;
  savedAt: string;
  appVersion: string;
  /** Labels of job.options.mifareKeyIds (the file never holds ids). */
  keyLabels: string[];
  /** Columns of the CSV the job was built with (never the rows). null = no CSV. */
  csvColumns: string[] | null;
}
