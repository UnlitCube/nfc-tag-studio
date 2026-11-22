// `check-template <x.nfcissue> [--csv <file>]` - no reader, no pipe, writes nothing.
// Owner: cli-issue (担当 3). Checks what `issue` would refuse before a tag is used:
// the file (format, no password / rows / image), the MIFARE key labels, the CSV
// (UTF-8, the columns the template reads) and every row it would issue (the same
// findBadRows as the issue screen). Exit 0 = all fine; 5 = something to fix
// (TEMPLATE_INVALID); 2 / 5 for a file that cannot be read.
import type { CliWarning } from '@shared/cli';
import type { IssueTemplate } from '@shared/types';
import { findBadRows, templateCsvColumns, templateInputNames, templateUsesSequence, type RowProblem } from '@shared/issue';
import { isMifare, type TagKind } from '@shared/tags';
import type { CommandModule, CommandOutcome } from '../types';
import { detailFor, issueText } from '../../issue/messages';
import { loadCsvFile, loadTemplateFile, templateKeyIds, type LoadedCsv } from './issue';

/** What `result` holds for `check-template`. */
export interface CheckTemplateResult {
  template: {
    id: string;
    name: string;
    kind: TagKind;
    type: 'ndef' | 'schema';
    sequence: { start: number; step: number };
    usesSequence: boolean;
    /** The CSV columns the template reads (each row must have them). */
    csvColumns: string[];
    /** {{input:name}} / schema input fields (request.inputs of `issue`). */
    inputs: string[];
    keyLabels: string[];
    options: { verify: boolean; requireBlank: boolean; skipDuplicateUid: boolean };
  };
  /** null without --csv. */
  csv: { rows: number; columns: string[]; missingColumns: string[]; sha256: string } | null;
  /** Rows (1-based) / the template itself (row null) that cannot be turned into tag data. */
  badRows: { count: number; first: RowProblem[] };
}

export const checkTemplateCommand: CommandModule<'check-template'> = {
  name: 'check-template',
  needsReader: () => false,
  writes: () => false,
  run: async (ctx): Promise<CommandOutcome> => {
    const { lang } = ctx;
    const a = ctx.request.args;
    const loaded = await loadTemplateFile(a.template, lang);
    if (!loaded.ok) return loaded.outcome;
    const file = loaded.file;
    const keys = templateKeyIds(ctx, file);
    if (!keys.ok) return keys.outcome;

    const tpl: IssueTemplate = file.template;
    const needed = templateCsvColumns(tpl);
    let csv: LoadedCsv | null = null;
    if (a.csv) {
      const r = await loadCsvFile(a.csv, lang);
      if (!r.ok) return r.outcome;
      csv = r.csv;
    }
    const missing = csv ? needed.filter((c) => !csv!.header.includes(c)) : [];
    const warnings: CliWarning[] = [];
    if (tpl.type === 'ndef' && isMifare(file.kind)) {
      warnings.push({ code: 'ndef-mifare', unit: null, severity: 'warn', message: issueText('cliCheckMifareNdef', lang) });
    }
    // {{input:name}} has no default: `issue` needs each value in request.inputs (else USAGE, missing-input).
    const inputNames = templateInputNames(tpl);
    if (tpl.type === 'ndef' && inputNames.length > 0) {
      warnings.push({ code: 'INPUT_NEEDED', unit: null, severity: 'info', message: issueText('cliCheckInputNeeded', lang, { names: inputNames.join(', ') }) });
    }

    // Without the CSV a template that reads columns cannot be tried row by row.
    const canTry = missing.length === 0 && (needed.length === 0 || csv !== null);
    if (!canTry && !csv) warnings.push({ code: 'CSV_NEEDED', unit: null, severity: 'info', message: issueText('cliRowNeeded', lang, { cols: needed.join(', ') }) });
    const badRows = canTry
      ? findBadRows({ template: tpl, kind: file.kind, rows: csv ? csv.rows : null, rowStart: 0, next: file.sequence.start, step: file.sequence.step, now: new Date(ctx.now()) })
      : { count: 0, first: [] };

    const result: CheckTemplateResult = {
      template: {
        id: file.id,
        name: file.name,
        kind: file.kind,
        type: file.template.type,
        sequence: { ...file.sequence },
        usesSequence: templateUsesSequence(tpl),
        csvColumns: needed,
        inputs: inputNames,
        keyLabels: file.mifare?.keyLabels ?? [],
        options: { ...file.options },
      },
      csv: csv ? { rows: csv.rows.length, columns: [...csv.header], missingColumns: missing, sha256: csv.sha256 } : null,
      badRows,
    };

    if (missing.length > 0) {
      return { code: 'TEMPLATE_INVALID', message: issueText('cliCsvMissingColumns', lang, { cols: missing.join(', ') }), detail: 'csv: missing columns', result, warnings };
    }
    if (badRows.count > 0) {
      const p = badRows.first[0];
      // The shared encoders' texts are Japanese: shown in English only when they are ASCII.
      const detail = p.type === 'too-big' ? issueText('cliCheckTooBig', lang, { bytes: p.bytes, cap: p.cap }) : (detailFor(p.message, lang) ?? '-');
      const message =
        p.row === null ? issueText('cliCheckTemplateBad', lang, { detail }) : issueText('cliCheckBadRows', lang, { n: badRows.count, row: p.row, detail });
      return { code: 'TEMPLATE_INVALID', message, detail: `rows: ${badRows.count}`, result, warnings };
    }
    return { code: null, result, warnings };
  },
};
