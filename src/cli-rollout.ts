import * as crypto from 'crypto';

import { CliFlavor } from './cli-location';
import { getJson, GetOptions } from './http-get';

// moving from wakatime-cli to hackatime-cli in stages. each install gets a fixed bucket from
// 0 to 99, and buckets under the percent in this file use hackatime-cli.
export const CLI_ROLLOUT_URL =
  'https://raw.githubusercontent.com/hackclub/vscode-hackatime/main/cli-rollout.json';

export interface CliChoice {
  flavor: CliFlavor;
  reason: string;
  bucket: number;
  percent?: number;
}

export function rolloutBucket(machineId: string): number {
  const hash = crypto.createHash('sha256').update(`cli-rollout:${machineId}`).digest();
  return hash.readUInt32BE(0) % 100;
}

// anything but a number from 0 to 100 is ignored, so a typo in the file can't move everyone
export function validPercent(value: unknown): number | undefined {
  if (typeof value === 'string') {
    if (value.trim() === '') return undefined;
    value = Number(value);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > 100) return undefined;
  return value;
}

export function pickCliFlavor(
  setting: string | undefined,
  percent: number | undefined,
  bucket: number,
): CliChoice {
  if (setting === 'hackatime' || setting === 'wakatime') {
    return { flavor: setting, reason: `hackatime.cli is set to ${setting}`, bucket, percent };
  }
  if (percent === undefined) {
    return { flavor: 'wakatime', reason: 'rollout percent unknown', bucket, percent };
  }
  const flavor = bucket < percent ? 'hackatime' : 'wakatime';
  return { flavor, reason: `rollout at ${percent}%, bucket ${bucket}`, bucket, percent };
}

export async function fetchRolloutPercent(
  opts: GetOptions,
  url: string = CLI_ROLLOUT_URL,
): Promise<number | undefined> {
  const { status, body } = await getJson(url, { idleTimeoutMs: 10000, ...opts });
  if (status !== 200) throw new Error(`cli rollout fetch returned ${status}`);
  const percent = validPercent(body?.hackatimeCliPercent);
  if (percent === undefined) throw new Error('cli rollout file has no valid hackatimeCliPercent');
  return percent;
}
