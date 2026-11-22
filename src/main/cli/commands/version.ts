// `version` - no reader, no keys, no PC/SC. Owner: cli-commands (担当 2).
// --diagnostics adds the runtime (no window is created on the command path; the
// packaged smoke checks that from the OS process list).
import { CLI_RESULT_FORMAT, CLI_RESULT_VERSION } from '@shared/cli';
import type { CommandModule } from '../types';

export const versionCommand: CommandModule<'version'> = {
  name: 'version',
  needsReader: () => false,
  writes: () => false,
  run: async (ctx) => {
    const v = process.versions as NodeJS.ProcessVersions & { electron?: string; chrome?: string };
    const result: Record<string, unknown> = {
      app: ctx.app.version,
      electron: v.electron ?? null,
      isPackaged: ctx.app.isPackaged,
      cliFormat: CLI_RESULT_FORMAT,
      cliFormatVersion: CLI_RESULT_VERSION,
    };
    if (ctx.request.common.diagnostics) {
      result.node = v.node;
      result.chrome = v.chrome ?? null;
      result.platform = process.platform;
      result.arch = process.arch;
      result.pid = process.pid;
      result.via = ctx.via;
    }
    return { code: null, result };
  },
};
