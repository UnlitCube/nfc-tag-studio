// One tag per call of the batch-issue engine: the `nfcts issue` command (design-cli
// §5.3 / §5.4). CONTRACT FILE (integrator-owned, phase 0 of the CLI work).
// Implementation: IssueEngine.issueOnce in ./engine.ts (agent cli-issue, 担当 3).
// The engine's start / run behaviour does not change.
import type { ErrorCode, IssueEvent, IssueJob, IssueLogEntry, IssuePreview, WriteResult } from '@shared/types';
import type { TagKind } from '@shared/tags';

export interface IssueOnceOptions {
  /** Abort = stop before writing (a write in progress is finished first; engine.ts:603 / 658). */
  signal: AbortSignal;
  /**
   * 'present-or-next': the tag on the reader now, else the next one placed within waitMs.
   * 'new': a tag already on the reader is never written; wait for it to leave, then
   * use the next one (the screen's behaviour, engine.ts:728-737).
   */
  placement: 'present-or-next' | 'new';
  /** 0 = only a tag on the reader now. */
  waitMs: number;
  /** Uppercase hex. Another UID: nothing is written and nothing is logged (reason 'expect-uid'). */
  expectUid?: string | null;
  /** Progress (started / stopped carry the job through summarizeJob first: no secrets). */
  onEvent?: (e: IssueEvent) => void;
  /**
   * Called right before the first unit is sent (after the stop check). A rejection
   * writes nothing (the command reports FILE_ERROR): the CLI records the pending
   * reservation here (design-cli §5.5).
   */
  onBeforeWrite?: (p: { uid: string; seq: number | null; rowIndex: number | null }) => Promise<void>;
}

export type IssueOnceReason = 'duplicate' | 'not-blank' | 'wrong-kind' | 'expect-uid' | 'row-invalid' | 'rows-exhausted';

export interface IssueOnceResult {
  outcome: 'issued' | 'skipped' | 'error';
  reason: IssueOnceReason | null;
  /** The code of the failure (not only the text). null when issued. */
  code: ErrorCode | null;
  /** The writeTag result when a write was attempted. */
  write: WriteResult | null;
  /** writeTag rejected with an OpError (by contract before the first unit: nothing written). */
  rejectedBeforeWrite: boolean;
  /** An exception that is not an OpError while writing (WRITE_UNKNOWN, engine.ts:675-683). */
  unknownWriteError: boolean;
  entry: IssueLogEntry | null;
  /** Numbers retired ("欠番") during this call. */
  voided: number[];
  tag: { uid: string; kind: TagKind | null } | null;
  /** The job afterwards (sequence.next / rowIndex). */
  job: IssueJob;
  message: string | null;
}

/**
 * What the CLI needs from an issue engine (CliContext.issue). IssueEngine (engine.ts)
 * implements it: locally a fresh engine without a runStore, in the app's window
 * the window's own engine (shared issue log and duplicate index, 変更 C.3).
 */
export interface IssueOnceRunner {
  issueOnce(job: IssueJob, opts: IssueOnceOptions): Promise<IssueOnceResult>;
  /** The value the next tag will receive, without a tag (engine.preview). */
  preview(job: IssueJob): IssuePreview;
}
