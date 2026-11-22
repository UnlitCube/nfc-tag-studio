// The command table of `nfcts` (design-cli §2.3). CONTRACT FILE (integrator-owned).
// Each command lives in its own file, owned by one agent (cli-commands: help /
// version / listReaders / listKeys / read / writeNdef / writeUnits; cli-issue: issue /
// checkTemplate), so nobody edits this table to implement a command.
import type { CliCommandName } from '@shared/cli';
import type { CommandModule, CommandTable } from '../types';
import { helpCommand } from './help';
import { versionCommand } from './version';
import { listReadersCommand } from './listReaders';
import { listKeysCommand } from './listKeys';
import { readCommand } from './read';
import { writeNdefCommand } from './writeNdef';
import { writeUnitsCommand } from './writeUnits';
import { issueCommand } from './issue';
import { checkTemplateCommand } from './checkTemplate';

export const COMMANDS: CommandTable = {
  help: helpCommand,
  version: versionCommand,
  'list-readers': listReadersCommand,
  'list-keys': listKeysCommand,
  read: readCommand,
  'write-ndef': writeNdefCommand,
  'write-units': writeUnitsCommand,
  issue: issueCommand,
  'check-template': checkTemplateCommand,
};

export function commandFor<K extends CliCommandName>(name: K): CommandModule<K> {
  return COMMANDS[name];
}
