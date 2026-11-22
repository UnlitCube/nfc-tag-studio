// Run one request with the same checks locally and in the app's window
// (design-cli-delta 変更 C.3). run.ts and gui-server.ts call it.
// Owner: cli-commands (担当 2).
//
//  1. stopped already -> CANCELLED (nothing touched)
//  2. a tag command (read / write-ndef / write-units / issue except --preview):
//     pickReader first (I6: locally nothing is selected - so no APDU - until here)
//  3. the command's run(); anything thrown -> its outcome (INTERNAL for a non-OpError)
//  4. one line in cli-history.jsonl for a tag command (unit numbers only, never bytes)
//  5. progress 'done'
// It never writes stdout and never exits: run.ts renders and prints the outcome.
import { exitCodeOf } from '@shared/cli';
import type { CliCommandName } from '@shared/cli';
import { commandFor } from './commands';
import { abortOutcome, outcomeOfError } from './output';
import { pickReader } from './readerPick';
import type { CliContext, CliRequest, CommandModule, CommandOutcome, ExecuteCliRequest } from './types';

/** Commands that use a tag (and so choose a reader first); list-readers only lists. */
const TAG_COMMANDS: ReadonlySet<CliCommandName> = new Set(['read', 'write-ndef', 'write-units', 'issue']);

export function usesTag(req: CliRequest): boolean {
  if (!TAG_COMMANDS.has(req.command)) return false;
  return (commandFor(req.command) as CommandModule).needsReader(req as never);
}

export const executeCliRequest: ExecuteCliRequest = async (req, ctx) => {
  const started = ctx.now();
  let outcome: CommandOutcome;
  const tagCommand = usesTag(req);
  if (ctx.signal.aborted) {
    outcome = abortOutcome(ctx.signal);
  } else {
    try {
      outcome = await runCommand(req, ctx, tagCommand);
    } catch (e) {
      outcome = outcomeOfError(e, ctx.signal);
    } finally {
      ctx.owner?.setState('idle');
    }
  }
  if (tagCommand) await record(req, ctx, outcome, started);
  ctx.progress({ type: 'done', ok: outcome.code === null, exitCode: exitCodeOf(outcome.code) });
  return outcome;
};

async function runCommand(req: CliRequest, ctx: CliContext, tagCommand: boolean): Promise<CommandOutcome> {
  const mod = commandFor(req.command) as CommandModule;
  if (!tagCommand) return mod.run(ctx as never);
  const pick = await pickReader(ctx);
  if (!pick.ok) return writesLike(req) ? { wrote: 'none', write: null, ...pick.outcome } : pick.outcome;
  ctx.owner?.setState('waiting');
  const outcome = await mod.run(ctx as never);
  return { ...outcome, reader: outcome.reader ?? pick.info };
}

/** The write commands say `wrote` even when they stop before reaching the tag. */
function writesLike(req: CliRequest): boolean {
  return req.command === 'write-ndef' || req.command === 'write-units' || (req.command === 'issue' && !req.args.preview);
}

async function record(req: CliRequest, ctx: CliContext, outcome: CommandOutcome, at: number): Promise<void> {
  try {
    await ctx.history.append({
      at,
      command: req.command,
      via: ctx.via,
      readerName: outcome.reader?.name ?? null,
      uid: outcome.tag?.uid ?? null,
      kind: outcome.tag?.kind ?? null,
      ok: outcome.code === null,
      code: outcome.code,
      wrote: outcome.wrote ?? null,
      units: outcome.units ?? outcome.write?.written ?? [],
    });
  } catch (e) {
    ctx.log(`cli-history: not written (${e instanceof Error ? e.name : 'error'})`);
  }
}
