// `list-keys` - the MIFARE keys' ids, labels and masks (never the keys, I4).
// Owner: cli-commands (担当 2). No reader, no pipe.
import type { CommandModule } from '../types';

export const listKeysCommand: CommandModule<'list-keys'> = {
  name: 'list-keys',
  needsReader: () => false,
  writes: () => false,
  run: async (ctx) => {
    const keys = ctx.keys.list().map((k) => ({ id: k.id, label: k.label, masked: k.masked, builtin: k.builtin }));
    return { code: null, result: { keys } };
  },
};
