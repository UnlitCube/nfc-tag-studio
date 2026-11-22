// `help [command]` - no reader, no keys, no PC/SC. Owner: cli-commands (担当 2).
import { CLI_COMMANDS } from '@shared/cli';
import { helpText } from '../messages';
import type { CommandModule } from '../types';

export const helpCommand: CommandModule<'help'> = {
  name: 'help',
  needsReader: () => false,
  writes: () => false,
  run: async (ctx) => {
    const topic = ctx.request.args.topic;
    return { code: null, result: { topic, commands: [...CLI_COMMANDS], text: helpText(topic, ctx.lang) } };
  },
};
