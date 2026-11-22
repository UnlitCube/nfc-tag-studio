// `list-readers` - the readers and their ATRs, from the reader list only: NO APDU to
// any reader (the service stays on the sentinel reader name, design-cli §2.4 / I6).
// Owner: cli-commands (担当 2).
import { cardTypeFromAtr } from '@shared/cardType';
import { hexToBytes } from '@shared/hex';
import { autoPick, waitFirstPoll } from '../readerPick';
import { outcomeOfError } from '../output';
import type { CommandModule } from '../types';

function cardTypeOf(atr: string | null) {
  if (!atr) return null;
  try {
    return cardTypeFromAtr(hexToBytes(atr));
  } catch {
    return null;
  }
}

export const listReadersCommand: CommandModule<'list-readers'> = {
  name: 'list-readers',
  needsReader: () => true,
  writes: () => false,
  run: async (ctx) => {
    let s;
    try {
      s = await waitFirstPoll(ctx);
    } catch (e) {
      return outcomeOfError(e, ctx.signal);
    }
    const readers = s.readers.map((r) => ({
      name: r.name,
      likelyContactless: r.likelyContactless,
      virtual: r.virtual,
      cardPresent: r.cardPresent,
      inUse: r.inUse,
      rawSession: r.rawSession === true,
      atr: r.atr,
      cardType: cardTypeOf(r.atr),
    }));
    const pick = autoPick(s.readers);
    return {
      code: null,
      result: { service: s.service, serviceMessage: s.serviceMessage, readers, autoPick: pick ? pick.reader.name : null, autoReason: pick ? pick.reason : null },
    };
  },
};
