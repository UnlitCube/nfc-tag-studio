// Batch-issue templates - public API of src/shared/issue (design-cli §5.1).
// Owner of the implementation: agent cli-issue (担当 3). Types: ./types.ts (contract).
export * from './types';
export {
  parseIssueTemplateFile,
  serializeIssueTemplate,
  jobFromTemplate,
  templateFromJob,
  validateIssueTemplate,
  parseNdefDrafts,
  applyTemplateInputs,
  newTemplateId,
} from './template';
export {
  schemaCsvColumns,
  draftTexts,
  draftPlaceholders,
  unknownPlaceholders,
  templateCsvColumns,
  templateInputNames,
  templateUsesSequence,
  dummyUid,
  findBadRows,
  KNOWN_PLACEHOLDERS,
  type RowProblem,
} from './check';
