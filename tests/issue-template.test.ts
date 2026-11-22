// The batch-issue template file `*.nfcissue` (design-cli §5.1, src/shared/issue).
// What it refuses (an NTAG password, CSV rows, a duplicate image, bad labels /
// columns / placeholders), the round trip through the screen's job, and the job
// the command builds from it.
import { describe, expect, it } from 'vitest';
import {
  ISSUE_TEMPLATE_FORMAT,
  applyTemplateInputs,
  jobFromTemplate,
  newTemplateId,
  parseIssueTemplateFile,
  parseNdefDrafts,
  serializeIssueTemplate,
  templateCsvColumns,
  templateFromJob,
  templateInputNames,
  validateIssueTemplate,
  type IssueTemplateFile,
} from '../src/shared/issue';
import type { IssueJob } from '../src/shared/types';
import type { DataSchema } from '../src/shared/schema/types';
import { SCHEMA_FORMAT, SCHEMA_VERSION } from '../src/shared/schema/types';

const enc = (v: unknown) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));

function base(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: ISSUE_TEMPLATE_FORMAT,
    version: 1,
    id: 'tpl-6f1c2a9e4b7d',
    name: '会員証 2026',
    kind: 'NTAG215',
    template: { type: 'ndef', records: [{ kind: 'uri', uri: 'https://example.com/m/{{seq:6}}?n={{csv:member_no}}' }] },
    sequence: { start: 1, step: 1 },
    csv: { columns: ['member_no'] },
    options: { verify: true, requireBlank: true, skipDuplicateUid: true },
    mifare: null,
    savedAt: '2026-11-22T00:00:00Z',
    appVersion: '0.1.3',
    ...over,
  };
}

function schema(over: Partial<DataSchema> = {}): DataSchema {
  return {
    format: SCHEMA_FORMAT,
    version: SCHEMA_VERSION,
    id: 'emp',
    name: '社員ID',
    description: '',
    tagKinds: ['NTAG215'],
    area: { mode: 'raw', startUnit: 4 },
    size: 8,
    fields: [
      { id: 'emp', label: '社員ID', type: 'uint', offset: 0, length: 4, source: { kind: 'sequence', offset: 0 }, endian: 'be' },
      { id: 'dept', label: '部署', type: 'ascii', offset: 4, length: 2, source: { kind: 'input', defaultValue: 'AA' } },
      { id: 'grp', label: '班', type: 'ascii', offset: 6, length: 2, source: { kind: 'csv', column: 'group' } },
    ],
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
    ...over,
  };
}

function reasonOf(v: unknown): string | null {
  const r = validateIssueTemplate(v);
  return r.ok ? null : r.error.reason;
}

describe('issue template: parse', () => {
  it('reads a valid file (BOM allowed) and fills the defaults of optional record fields', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc(base({ template: { type: 'ndef', records: [{ kind: 'text', text: 'ID {{seq}}' }] }, csv: null }))]);
    const r = parseIssueTemplateFile(bom);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.file.template).toEqual({ type: 'ndef', records: [{ kind: 'text', text: 'ID {{seq}}', lang: 'en', encoding: 'utf8' }] });
    expect(r.file.csv).toBeNull();
  });

  it('refuses what a template never holds: an NTAG password, CSV rows, a duplicate image', () => {
    expect(reasonOf(base({ options: { verify: true, requireBlank: false, skipDuplicateUid: true, ntagProtect: { password: '12345678', pack: '0000', protectRead: false } } }))).toBe(
      'ntag-protect',
    );
    expect(reasonOf(base({ ntagProtect: { password: 'x' } }))).toBe('ntag-protect');
    expect(reasonOf(base({ rows: [{ member_no: '1' }] }))).toBe('rows');
    expect(reasonOf(base({ csv: { columns: ['member_no'], rows: [{ member_no: '1' }] } }))).toBe('rows');
    expect(reasonOf(base({ template: { type: 'image', kind: 'NTAG215', data: [], units: [] } }))).toBe('image');
  });

  it('refuses a wrong format / version / non-JSON / non-UTF-8 file', () => {
    expect(reasonOf(base({ format: 'nfc-tag-studio/schema' }))).toBe('format');
    expect(reasonOf(base({ version: 2 }))).toBe('version');
    const notJson = parseIssueTemplateFile(enc('{ not json'));
    expect(!notJson.ok && notJson.error.reason).toBe('not-json');
    // "会員" in Shift_JIS inside a JSON string: not UTF-8
    const sjis = new Uint8Array([...enc('{"name":"'), 0x89, 0xef, 0x88, 0xf5, ...enc('"}')]);
    const r = parseIssueTemplateFile(sjis);
    expect(!r.ok && r.error.reason).toBe('not-json');
  });

  it('checks ids, kinds, sequence, labels, columns and placeholders', () => {
    expect(reasonOf(base({ id: 'has space' }))).toBe('invalid');
    expect(reasonOf(base({ id: 'x'.repeat(65) }))).toBe('invalid');
    expect(reasonOf(base({ kind: 'NTAG999' }))).toBe('invalid');
    expect(reasonOf(base({ sequence: { start: 1.5, step: 1 } }))).toBe('invalid');
    expect(reasonOf(base({ mifare: { keyLabels: ['店の鍵', '店の鍵'] } }))).toBe('invalid');
    // the template reads member_no: it must be listed (and the CSV is then required)
    const r1 = validateIssueTemplate(base({ csv: null }));
    expect(!r1.ok && r1.error.path).toBe('csv');
    const r2 = validateIssueTemplate(base({ csv: { columns: ['other'] } }));
    expect(!r2.ok && r2.error.path).toBe('csv.columns');
    // an unknown placeholder would fail on every tag
    const r3 = validateIssueTemplate(base({ template: { type: 'ndef', records: [{ kind: 'uri', uri: 'https://example.com/{{serial}}' }] }, csv: null }));
    expect(!r3.ok && r3.error.message).toContain('{{serial}}');
    // FeliCa cannot take an NDEF template
    expect(reasonOf(base({ kind: 'FELICA_LITE_S' }))).toBe('invalid');
    // no records / an unknown record kind
    expect(reasonOf(base({ template: { type: 'ndef', records: [] }, csv: null }))).toBe('invalid');
    expect(reasonOf(base({ template: { type: 'ndef', records: [{ kind: 'nope' }] }, csv: null }))).toBe('invalid');
  });

  it('validates a schema template with validateSchema and the tag kind', () => {
    const ok = validateIssueTemplate(base({ template: { type: 'schema', schema: schema(), inputs: { dept: 'HQ' } }, csv: { columns: ['group'] } }));
    expect(ok.ok).toBe(true);
    const bad = schema({ fields: [{ id: 'emp', label: 'x', type: 'uint', offset: 0, length: 4, source: { kind: 'sequence', offset: 0 } }], size: 2 });
    expect(reasonOf(base({ template: { type: 'schema', schema: bad, inputs: {} }, csv: null }))).toBe('schema');
    expect(reasonOf(base({ kind: 'NTAG213', template: { type: 'schema', schema: schema(), inputs: {} }, csv: { columns: ['group'] } }))).toBe('invalid');
    expect(reasonOf(base({ template: { type: 'schema', schema: schema(), inputs: { dept: 3 } }, csv: { columns: ['group'] } }))).toBe('invalid');
  });

  it('parseNdefDrafts checks record JSON for other callers too', () => {
    expect(parseNdefDrafts([{ kind: 'wifi', ssid: 'office' }]).ok).toBe(true);
    const r = parseNdefDrafts([{ kind: 'wifi', ssid: 'office', auth: 'wep' }]);
    expect(!r.ok && r.error.path).toBe('records[0].auth');
  });
});

describe('issue template: write and the job', () => {
  const job: IssueJob = {
    id: 'job-screen',
    name: '社員証',
    kind: 'NTAG215',
    template: { type: 'schema', schema: schema(), inputs: { dept: 'HQ' } },
    sequence: { start: 100, step: 2, next: 140 },
    rows: [{ group: 'A1', name: 'secret person' }],
    rowIndex: 0,
    options: { verify: false, skipDuplicateUid: false, requireBlank: true, ntagProtect: null, mifareKeyIds: ['k1'], sound: true },
    limit: 10,
  };

  it('templateFromJob -> serialize -> parse is the same file, without rows / next / limit / ids', () => {
    const file = templateFromJob(job, { id: 'tpl-1', savedAt: '2026-11-22T01:02:03Z', appVersion: '0.1.3', keyLabels: [], csvColumns: ['group'] });
    const bytes = serializeIssueTemplate(file);
    const textOut = new TextDecoder().decode(bytes);
    expect(textOut.endsWith('}\n')).toBe(true);
    expect(textOut).not.toContain('secret person');
    expect(textOut).not.toContain('"next"');
    expect(textOut).not.toContain('"limit"');
    expect(textOut).not.toContain('k1');
    const back = parseIssueTemplateFile(bytes);
    expect(back.ok).toBe(true);
    if (back.ok) expect(back.file).toEqual(file);
    expect(file.sequence).toEqual({ start: 100, step: 2 });
    expect(file.csv).toEqual({ columns: ['group'] });
  });

  it('templateFromJob lists the columns the template reads even when the caller passed none', () => {
    const file = templateFromJob(job, { id: 'tpl-1', savedAt: '', appVersion: '', keyLabels: [], csvColumns: null });
    expect(file.csv).toEqual({ columns: ['group'] });
    expect(parseIssueTemplateFile(serializeIssueTemplate(file)).ok).toBe(true);
  });

  it('templateFromJob refuses a password and a duplicate image (last guard)', () => {
    expect(() => templateFromJob({ ...job, options: { ...job.options, ntagProtect: { password: '12345678', pack: '0000', protectRead: false } } }, { id: 'a', savedAt: '', appVersion: '', keyLabels: [], csvColumns: null })).toThrow();
    expect(() =>
      templateFromJob({ ...job, template: { type: 'image', kind: 'NTAG215', data: new Uint8Array(0), units: [] } }, { id: 'a', savedAt: '', appVersion: '', keyLabels: [], csvColumns: null }),
    ).toThrow();
  });

  it('serialize never writes a field outside the format (e.g. a password smuggled into the object)', () => {
    const file = templateFromJob(job, { id: 'tpl-1', savedAt: '', appVersion: '', keyLabels: [], csvColumns: ['group'] });
    const smuggled = { ...file, ntagProtect: { password: 'DEADBEEF' }, options: { ...file.options, ntagProtect: { password: 'DEADBEEF' } } } as unknown as IssueTemplateFile;
    expect(new TextDecoder().decode(serializeIssueTemplate(smuggled))).not.toContain('DEADBEEF');
  });

  it('jobFromTemplate: the file id (or the override), the given next / rows / keys, no password', () => {
    const file = templateFromJob(job, { id: 'tpl-1', savedAt: '', appVersion: '', keyLabels: [], csvColumns: ['group'] });
    const j = jobFromTemplate(file, { rows: [{ group: 'B2' }], rowIndex: 0, next: 7, keyIds: ['builtin-factory'] });
    expect(j.id).toBe('tpl-1');
    expect(j.sequence).toEqual({ start: 100, step: 2, next: 7 });
    expect(j.rows).toEqual([{ group: 'B2' }]);
    expect(j.options).toMatchObject({ ntagProtect: null, mifareKeyIds: ['builtin-factory'], requireBlank: true });
    expect(j.limit).toBeNull();
    expect(jobFromTemplate(file, { rows: null, rowIndex: 0, next: 1, keyIds: [], idOverride: 'job-new' }).id).toBe('job-new');
  });

  it('applyTemplateInputs: schema inputs merge; NDEF {{input:x}} is replaced; "{{" in a value is refused', () => {
    const file = templateFromJob(job, { id: 'tpl-1', savedAt: '', appVersion: '', keyLabels: [], csvColumns: ['group'] });
    const j = jobFromTemplate(file, { rows: null, rowIndex: 0, next: 1, keyIds: [] });
    const s = applyTemplateInputs(j, { dept: 'BR' });
    expect(s?.template.type === 'schema' && s.template.inputs).toEqual({ dept: 'BR' });
    const ndefJob: IssueJob = { ...j, template: { type: 'ndef', records: [{ kind: 'uri', uri: 'https://example.com/{{input:site}}/{{seq}}' }] } };
    const n = applyTemplateInputs(ndefJob, { site: 'site-a' });
    expect(n?.template.type === 'ndef' && n.template.records[0]).toEqual({ kind: 'uri', uri: 'https://example.com/site-a/{{seq}}' });
    expect(applyTemplateInputs(ndefJob, { site: '{{uid}}' })).toBeNull();
    expect(templateInputNames(ndefJob.template)).toEqual(['site']);
    expect(templateCsvColumns(ndefJob.template)).toEqual([]);
  });

  it('the examples in docs/ISSUE-TEMPLATE-FORMAT.md parse', async () => {
    const { readFileSync } = await import('node:fs');
    const md = readFileSync(new URL('../docs/ISSUE-TEMPLATE-FORMAT.md', import.meta.url), 'utf8');
    const blocks = [...md.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
    expect(blocks.length).toBeGreaterThan(0);
    for (const b of blocks) {
      const r = parseIssueTemplateFile(enc(b));
      expect(r.ok ? 'ok' : `${r.error.reason} ${r.error.path} ${r.error.message}`).toBe('ok');
    }
  });

  it('newTemplateId matches the id rule', () => {
    const id = newTemplateId(() => new Uint8Array([1, 2, 3, 4, 5, 255]));
    expect(id).toBe('tpl-0102030405ff');
    expect(newTemplateId()).toMatch(/^tpl-[0-9a-f]{12}$/);
  });
});

// 2026-11-22 review of the command: a placeholder with a space next to its name
// ('{{seq :6}}') used to pass the file check (the name was trimmed) and then failed on
// every tag (the expander does not trim it). The file check now splits a token like
// the expander does.
describe('issue template: placeholders are checked like the expander reads them', async () => {
  const { findBadRows, unknownPlaceholders } = await import('../src/shared/issue');
  const ndef = (uri: string) => base({ template: { type: 'ndef', records: [{ kind: 'uri', uri }] }, csv: null });

  it("'{{seq :6}}' / '{{ csv : x }}' / '{{csv: x}}' / '{{input :x}}' are refused when the file is opened", () => {
    for (const uri of ['https://example.com/{{seq :6}}', 'https://example.com/{{ csv : x }}', 'https://example.com/{{csv: x}}', 'https://example.com/{{input :x}}', 'https://example.com/{{input: x}}']) {
      const r = validateIssueTemplate(base({ template: { type: 'ndef', records: [{ kind: 'uri', uri }] }, csv: { columns: ['x', ' x'] } }));
      expect(r.ok ? 'opened' : `${r.error.reason} ${r.error.path}`, uri).toBe('invalid template.records');
    }
  });

  it('the spaces just inside the braces are fine (the expander trims the token): {{ seq:6 }}, {{ csv:member_no }}, {{csv:c }}', () => {
    const r = validateIssueTemplate(base({ template: { type: 'ndef', records: [{ kind: 'uri', uri: 'https://example.com/{{ seq:6 }}/{{ csv:member_no }}' }] } }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const bad = findBadRows({ template: r.file.template, kind: 'NTAG215', rows: [{ member_no: 'M1' }], rowStart: 0, next: 1, step: 1, now: new Date(0) });
    expect(bad.count).toBe(0);
  });

  it('whatever the file check lets through, the expander can expand (no "unknown placeholder" on a tag)', () => {
    const accepted = ['seq', 'seq:6', 'uid', 'uid:last4', 'date', 'date:YYYY-MM-DD', 'time:hhmm', 'csv:c', 'input:i'];
    // refused: the expander throws on them ('seq :6', 'input :i', 'sq'), or reads a column / input
    // name with the spaces (' c') and silently writes "" while the inputs of a call are matched trimmed
    const refusedTokens = ['seq :6', 'input :i', 'sq', 'csv: c', 'input: i'];
    const records = (tok: string) => [{ kind: 'text' as const, text: `{{${tok}}}`, lang: 'en', encoding: 'utf8' as const }];
    for (const tok of accepted) {
      expect(unknownPlaceholders(records(tok)), tok).toEqual([]);
      const bad = findBadRows({ template: { type: 'ndef', records: records(tok) }, kind: 'NTAG215', rows: [{ c: 'v' }], rowStart: 0, next: 1, step: 1, now: new Date(0) });
      expect(bad.count, tok).toBe(0);
    }
    for (const tok of refusedTokens) expect(unknownPlaceholders(records(tok)), tok).toEqual([tok]);
    void ndef;
  });
});

// tests/hw/cli-hw.cjs step 7 (2026-11-22 review: it skipped issue silently on FeliCa).
describe('hw:cli: the issue template per tag kind', async () => {
  const { createRequire } = await import('node:module');
  const { findBadRows: badRows } = await import('../src/shared/issue');
  const hw = createRequire(import.meta.url)('./hw/cli-hw.cjs') as { issueTemplateFor(kind: string, id: string): { template?: unknown; skip?: string } };

  it('NTAG: an NDEF template; FeliCa Lite-S: a data schema on S_PAD0 that opens and builds; MIFARE: said to be skipped', () => {
    for (const kind of ['NTAG213', 'NTAG215', 'NTAG216', 'FELICA_LITE_S']) {
      const plan = hw.issueTemplateFor(kind, 'tpl-hw-1');
      expect(plan.skip, kind).toBeUndefined();
      const r = validateIssueTemplate(plan.template);
      expect(r.ok ? 'ok' : `${r.error.reason} ${r.error.path} ${r.error.message}`, kind).toBe('ok');
      if (!r.ok) continue;
      expect(r.file.template.type).toBe(kind === 'FELICA_LITE_S' ? 'schema' : 'ndef');
      expect(badRows({ template: r.file.template, kind: r.file.kind, rows: null, rowStart: 0, next: 1, step: 1, now: new Date(0) }).count, kind).toBe(0);
    }
    const felica = validateIssueTemplate(hw.issueTemplateFor('FELICA_LITE_S', 'tpl-hw-1').template);
    // the one user block the script writes and restores (S_PAD0 = unit 0)
    expect(felica.ok && felica.file.template.type === 'schema' && felica.file.template.schema.area).toEqual({ mode: 'raw', startUnit: 0 });
    expect(hw.issueTemplateFor('MIFARE_CLASSIC_1K', 'tpl-hw-1').skip).toMatch(/MIFARE_CLASSIC_1K/);
  });
});
