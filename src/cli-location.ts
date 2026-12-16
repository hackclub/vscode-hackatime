import * as os from 'os';
import * as path from 'path';
import * as which from 'which';

import { Desktop } from './desktop';
import { Logger } from './logger';

export type CliFlavor = 'hackatime' | 'wakatime';

// picked once at startup, before anything runs the cli
let cliFlavor: CliFlavor = 'hackatime';
const cliLocationGlobal: Partial<Record<CliFlavor, string>> = {};

export function setCliFlavor(flavor: CliFlavor): void {
  cliFlavor = flavor;
}

export function getCliFlavor(): CliFlavor {
  return cliFlavor;
}

export function cliName(flavor: CliFlavor = cliFlavor): string {
  return `${flavor}-cli`;
}

function architecture(): string {
  const arch = os.arch();
  if (arch.indexOf('32') > -1) return '386';
  if (arch.indexOf('x64') > -1) return 'amd64';
  return arch;
}

function osName(): string {
  let name = os.platform() as string;
  if (name == 'win32') name = 'windows';
  return name;
}

export function getCliLocationGlobal(
  logger?: Logger,
  flavor: CliFlavor = cliFlavor,
): string | undefined {
  if (cliLocationGlobal[flavor]) return cliLocationGlobal[flavor];

  const binaryName = `${cliName(flavor)}${Desktop.isWindows() ? '.exe' : ''}`;
  const found = which.sync(binaryName, { nothrow: true });
  if (found) {
    cliLocationGlobal[flavor] = found;
    logger?.debug(`Using global ${cliName(flavor)} location: ${found}`);
  }

  return cliLocationGlobal[flavor];
}

export function getCliLocation(
  resourcesFolder: string,
  logger?: Logger,
  flavor: CliFlavor = cliFlavor,
): string {
  const global = getCliLocationGlobal(logger, flavor);
  if (global) return global;

  const ext = Desktop.isWindows() ? '.exe' : '';
  const binary = `${cliName(flavor)}-${osName()}-${architecture()}${ext}`;
  return path.join(resourcesFolder, binary);
}
