import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const EDIT_HISTORY_FOLDER = 'hackatime';
export const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_SNAPSHOT_BYTES = 400 * 1024;
export const MAX_HISTORY_BYTES = 3 * 1024 * 1024 * 1024;
export const PATCH_SUFFIX = '.patch';
export const SAVE_SOURCE = 'Hackatime: save';
export const HEARTBEAT_SOURCE = 'Hackatime: heartbeat';
export const AI_HEARTBEAT_SOURCE = 'Hackatime: AI coding heartbeat';

export const RECEIPT_URL = 'https://telescreen.hackclub.com/api/v1/history/receipts';
export const RECEIPT_INTERVAL_MS = 5 * 60 * 1000;

const ENTRIES_FILE = 'entries.json';
const RECEIPTS_DIR = 'receipts';
const RECEIPTS_FILE = 'receipts.jsonl';
const REQUESTS_FILE = 'requests.jsonl';
const INSTALL_FILE = 'install';
const INSTALL_PATTERN = /^[0-9a-f]{32}$/;
const LOCK_FILE = 'entries.lock';
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
const ID_PATTERN = /^hk[0-9a-z]+[A-Za-z0-9]{4}(\.[^\\/]*)?$/;
const TMP_PATTERN = /^entries\.json\.\d+\.\d+(\.[a-z0-9]+)?\.tmp$/;
const CAP_TARGET = 0.9;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface EditActivity {
  edits: number;
  charsAdded: number;
  charsRemoved: number;
  undos: number;
  focused?: boolean;
}

export const emptyActivity = (): EditActivity => ({
  edits: 0,
  charsAdded: 0,
  charsRemoved: 0,
  undos: 0,
});

export class EditCounter {
  private readonly activity = new Map<string, EditActivity>();

  public record(
    key: string,
    changes: readonly { text: string; rangeLength: number }[],
    undo: boolean,
  ): void {
    if (changes.length === 0) return;
    const activity = this.activity.get(key) ?? emptyActivity();
    for (const change of changes) {
      activity.edits++;
      activity.charsAdded += change.text.length;
      activity.charsRemoved += change.rangeLength;
    }
    if (undo) activity.undos++;
    this.activity.set(key, activity);
  }

  public take(key: string): EditActivity {
    const activity = this.activity.get(key) ?? emptyActivity();
    this.activity.delete(key);
    return activity;
  }
}

export interface EditHistoryEntry {
  id: string;
  source?: string;
  timestamp: number;
  edits?: number;
  charsAdded?: number;
  charsRemoved?: number;
  focused?: boolean;
  undos?: number;
  sha256?: string;
  prev?: string;
  hash?: string;
}

interface EntriesFile {
  version: 1;
  resource: string;
  entries: EditHistoryEntry[];
}

export function historyFolderName(resource: string): string {
  const step = (value: number, hash: number) => ((hash << 5) - hash + value) | 0;
  let hash = step(149417, 0);
  for (let i = 0; i < resource.length; i++) hash = step(resource.charCodeAt(i), hash);
  return hash.toString(16);
}

export function localHistoryHome(globalStoragePath: string): string {
  let dir = path.resolve(globalStoragePath);
  while (path.basename(dir) !== 'User') {
    const parent = path.dirname(dir);
    if (parent === dir) return path.join(path.dirname(path.dirname(globalStoragePath)), 'History');
    dir = parent;
  }
  return path.join(dir, 'History');
}

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function newId(now: number, extension: string): string {
  let suffix = '';
  for (let i = 0; i < 4; i++) suffix += ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)];
  return `hk${now.toString(36)}${suffix}${extension}`;
}

const sha256 = (value: string) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

export function entryHash(entry: EditHistoryEntry): string {
  return sha256(
    JSON.stringify([
      entry.prev ?? null,
      entry.id,
      entry.source ?? null,
      entry.timestamp,
      entry.sha256 ?? null,
      entry.edits ?? null,
      entry.charsAdded ?? null,
      entry.charsRemoved ?? null,
      entry.focused ?? null,
      entry.undos ?? null,
    ]),
  );
}

export interface HistoryReceipt {
  payload: string;
  signature: string;
}

export function receiptRoot(heads: Record<string, string>): string {
  return sha256(
    JSON.stringify(Object.entries(heads).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  );
}

export async function requestReceipt(
  apiKey: string,
  root: string,
  install: string,
  url: string = RECEIPT_URL,
  timeoutMs: number = 15_000,
): Promise<HistoryReceipt> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ root, install }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`edit history receipt request failed: ${res.status}`);
  const body = (await res.json()) as Partial<HistoryReceipt> | null;
  if (typeof body?.payload !== 'string' || typeof body.signature !== 'string') {
    throw new Error('edit history receipt response was malformed');
  }
  return { payload: body.payload, signature: body.signature };
}

export type PatchHunk = [start: number, end: number, text: string];

export interface ReversePatch {
  base: string;
  hunks: PatchHunk[];
}

const MAX_DIFF_STEPS = 500;

const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

function matchingLines(a: number[], b: number[]): [number, number][] | undefined {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_DIFF_STEPS);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
          ? v[offset + k + 1]
          : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x < n || y < m) continue;
      const pairs: [number, number][] = [];
      let px = n;
      let py = m;
      for (let step = d; step > 0; step--) {
        const before = trace[step];
        const kk = px - py;
        const prev =
          kk === -step || (kk !== step && before[offset + kk - 1] < before[offset + kk + 1])
            ? kk + 1
            : kk - 1;
        const prevX = before[offset + prev];
        const prevY = prevX - prev;
        while (px > prevX && py > prevY) pairs.push([--px, --py]);
        px = prevX;
        py = prevY;
      }
      while (px > 0 && py > 0) pairs.push([--px, --py]);
      return pairs.reverse();
    }
  }
  return undefined;
}

export function reversePatch(newer: string, older: string, base: string): ReversePatch {
  const a = splitLines(newer);
  const b = splitLines(older);
  const ids = new Map<string, number>();
  const id = (line: string) => {
    let found = ids.get(line);
    if (found === undefined) ids.set(line, (found = ids.size));
    return found;
  };
  const offsets = [0];
  for (const line of a) offsets.push(offsets[offsets.length - 1] + line.length);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const middleA = a.slice(head, a.length - tail).map(id);
  const middleB = b.slice(head, b.length - tail).map(id);
  const pairs = (matchingLines(middleA, middleB) ?? []).map(
    ([x, y]) => [x + head, y + head] as [number, number],
  );
  pairs.push([a.length - tail, b.length - tail]);
  const hunks: PatchHunk[] = [];
  let x = head;
  let y = head;
  for (const [nextX, nextY] of pairs) {
    if (nextX > x || nextY > y) {
      hunks.push([offsets[x], offsets[nextX], b.slice(y, nextY).join('')]);
    }
    x = nextX + 1;
    y = nextY + 1;
  }
  return { base, hunks };
}

export function applyPatch(newer: string, patch: ReversePatch): string | undefined {
  if (!Array.isArray(patch.hunks)) return undefined;
  let out = '';
  let at = 0;
  for (const hunk of patch.hunks) {
    if (!Array.isArray(hunk)) return undefined;
    const [start, end, text] = hunk;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < at ||
      end < start ||
      end > newer.length ||
      typeof text !== 'string'
    )
      return undefined;
    out += newer.slice(at, start) + text;
    at = end;
  }
  return out + newer.slice(at);
}

function parsePatch(text: string | undefined): ReversePatch | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text);
    return value && typeof value.base === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function readCopy(
  folder: string,
  entries: EditHistoryEntry[],
  id: string,
): Promise<string | undefined> {
  const position = new Map(entries.map((entry, index) => [entry.id, index]));
  const chain: ReversePatch[] = [];
  let current = id;
  for (;;) {
    const full = await fs.promises
      .readFile(path.join(folder, current), 'utf8')
      .catch(() => undefined);
    if (full !== undefined) {
      let text: string | undefined = full;
      for (let i = chain.length - 1; i >= 0 && text !== undefined; i--)
        text = applyPatch(text, chain[i]!);
      return text;
    }
    const patch = parsePatch(
      await fs.promises
        .readFile(path.join(folder, current + PATCH_SUFFIX), 'utf8')
        .catch(() => undefined),
    );
    if (!patch || (position.get(patch.base) ?? -1) <= (position.get(current) ?? Infinity)) {
      return undefined;
    }
    chain.push(patch);
    current = patch.base;
  }
}

const isEntry = (value: unknown): value is EditHistoryEntry => {
  if (!value || typeof value !== 'object') return false;
  const entry = value as EditHistoryEntry;
  return (
    typeof entry.id === 'string' && ID_PATTERN.test(entry.id) && Number.isFinite(entry.timestamp)
  );
};

async function readEntries(folder: string): Promise<EntriesFile | undefined> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(path.join(folder, ENTRIES_FILE), 'utf8'));
    if (!parsed || typeof parsed.resource !== 'string' || !Array.isArray(parsed.entries)) {
      return undefined;
    }
    return { version: 1, resource: parsed.resource, entries: parsed.entries.filter(isEntry) };
  } catch {
    return undefined;
  }
}

async function unlinkQuietly(file: string): Promise<void> {
  await fs.promises.unlink(file).catch(() => undefined);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withFolderLock<T>(
  folder: string,
  create: boolean,
  work: () => Promise<T>,
): Promise<T | undefined> {
  const lock = path.join(folder, LOCK_FILE);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await (await fs.promises.open(lock, 'wx')).close();
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        if (!create) return undefined;
        await fs.promises.mkdir(folder, { recursive: true });
        continue;
      }
      if (code !== 'EEXIST') throw e;
      const stat = await fs.promises.stat(lock).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        await unlinkQuietly(lock);
        continue;
      }
      if (Date.now() > deadline) throw new Error(`edit history is locked: ${folder}`);
      await sleep(20 + Math.random() * 30);
    }
  }
  try {
    return await work();
  } finally {
    await unlinkQuietly(lock);
  }
}

async function writeEntries(folder: string, file: EntriesFile): Promise<void> {
  const tmp = path.join(
    folder,
    `${ENTRIES_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  await fs.promises.writeFile(tmp, JSON.stringify(file));
  try {
    await fs.promises.rename(tmp, path.join(folder, ENTRIES_FILE));
  } catch (e) {
    await unlinkQuietly(tmp);
    throw e;
  }
}

export class EditHistory {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, string>();
  private install?: string;
  private restored = false;

  constructor(private readonly root: string) {}

  private enqueue(key: string, work: () => Promise<void>): Promise<void> {
    const next = (this.queues.get(key) ?? Promise.resolve()).then(work);
    const settled = next.catch(() => undefined);
    this.queues.set(key, settled);
    settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return next;
  }

  public snapshot(
    resource: string,
    extension: string,
    content: string,
    source: string,
    activity: EditActivity = emptyActivity(),
    now: number = Date.now(),
  ): Promise<void> {
    if (Buffer.byteLength(content, 'utf8') > MAX_SNAPSHOT_BYTES) return Promise.resolve();
    const folder = path.join(this.root, historyFolderName(resource));
    return this.enqueue(folder, async () => {
      await withFolderLock(folder, true, async () => {
        const existing = await readEntries(folder);
        const entries = await this.dropExpired(folder, existing?.entries ?? [], now - RETENTION_MS);
        const last = entries[entries.length - 1];
        const previous = last
          ? await fs.promises.readFile(path.join(folder, last.id), 'utf8').catch(() => undefined)
          : undefined;
        if (last?.source === source && activity.edits === 0 && previous === content) {
          if (entries.length !== existing?.entries.length) {
            await writeEntries(folder, { version: 1, resource, entries });
          }
          return;
        }
        const id = newId(now, extension);
        await fs.promises.writeFile(path.join(folder, id), content, 'utf8');
        const entry: EditHistoryEntry = {
          id,
          source,
          timestamp: now,
          edits: activity.edits,
          charsAdded: activity.charsAdded,
          charsRemoved: activity.charsRemoved,
          ...(activity.focused === undefined ? {} : { focused: activity.focused }),
          undos: activity.undos,
          sha256: sha256(content),
          prev: last?.hash ?? '',
        };
        entry.hash = entryHash(entry);
        entries.push(entry);
        await writeEntries(folder, { version: 1, resource, entries });
        this.pending.set(path.basename(folder), entry.hash);
        if (last && previous !== undefined) {
          await this.shrink(folder, entries, last, previous, content, id);
        }
      });
    });
  }

  private async shrink(
    folder: string,
    entries: EditHistoryEntry[],
    older: EditHistoryEntry,
    olderText: string,
    newerText: string,
    newerId: string,
  ): Promise<void> {
    const before = entries[entries.length - 3];
    if (!before || Math.floor(before.timestamp / DAY_MS) !== Math.floor(older.timestamp / DAY_MS)) {
      return;
    }
    const stored = Buffer.from(newerText, 'utf8').toString('utf8');
    const patch = JSON.stringify(reversePatch(stored, olderText, newerId));
    if (Buffer.byteLength(patch, 'utf8') * 2 >= Buffer.byteLength(olderText, 'utf8')) return;
    const target = path.join(folder, older.id + PATCH_SUFFIX);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, patch, 'utf8');
    try {
      await fs.promises.rename(tmp, target);
    } catch (e) {
      await unlinkQuietly(tmp);
      throw e;
    }
    await unlinkQuietly(path.join(folder, older.id));
  }

  public async installId(): Promise<string> {
    if (this.install) return this.install;
    const dir = path.join(this.root, RECEIPTS_DIR);
    const file = path.join(dir, INSTALL_FILE);
    const id = await withFolderLock(dir, true, async () => {
      const existing = (await fs.promises.readFile(file, 'utf8').catch(() => '')).trim();
      if (INSTALL_PATTERN.test(existing)) return existing;
      const created = crypto.randomBytes(16).toString('hex');
      await fs.promises.writeFile(file, created);
      return created;
    });
    if (!id) throw new Error('could not create the edit history install id');
    this.install = id;
    return id;
  }

  private async restorePending(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    const dir = path.join(this.root, RECEIPTS_DIR);
    const read = async (name: string) =>
      (await fs.promises.readFile(path.join(dir, name), 'utf8').catch(() => ''))
        .split('\n')
        .flatMap((line) => {
          try {
            return line ? [JSON.parse(line)] : [];
          } catch {
            return [];
          }
        });
    const receiptedAt = new Map<string, number>();
    const signed = new Set<string>();
    for (const line of await read(RECEIPTS_FILE)) {
      try {
        const payload = JSON.parse(line.payload);
        signed.add(payload.root);
        for (const folder of Object.keys(line.heads ?? {})) {
          receiptedAt.set(folder, Math.max(receiptedAt.get(folder) ?? 0, payload.time));
        }
      } catch {}
    }
    for (const request of await read(REQUESTS_FILE)) {
      if (signed.has(request.root) || typeof request.time !== 'number') continue;
      for (const [folder, hash] of Object.entries(request.heads ?? {})) {
        if (typeof hash !== 'string' || this.pending.has(folder)) continue;
        if ((receiptedAt.get(folder) ?? 0) >= request.time) continue;
        if (!folder.match(/^-?[0-9a-f]+$/)) continue;
        const listed = await readEntries(path.join(this.root, folder));
        if (listed?.entries.some((entry) => entry.hash === hash)) this.pending.set(folder, hash);
      }
    }
  }

  public async sendReceipt(
    sign: (root: string, install: string) => Promise<HistoryReceipt>,
  ): Promise<boolean> {
    await this.restorePending();
    if (this.pending.size === 0) return false;
    const heads = Object.fromEntries(this.pending);
    const root = receiptRoot(heads);
    const install = await this.installId();
    const dir = path.join(this.root, RECEIPTS_DIR);
    await withFolderLock(dir, true, () =>
      fs.promises.appendFile(
        path.join(dir, REQUESTS_FILE),
        `${JSON.stringify({ root, install, heads, time: Date.now() })}\n`,
      ),
    );
    const receipt = await sign(root, install);
    await withFolderLock(dir, true, () =>
      fs.promises.appendFile(
        path.join(dir, RECEIPTS_FILE),
        `${JSON.stringify({ payload: receipt.payload, signature: receipt.signature, heads })}\n`,
      ),
    );
    for (const [folder, hash] of Object.entries(heads)) {
      if (this.pending.get(folder) === hash) this.pending.delete(folder);
    }
    return true;
  }

  public async prune(
    now: number = Date.now(),
    onError?: (e: unknown) => void,
    cap: number = MAX_HISTORY_BYTES,
  ): Promise<void> {
    let folders: string[];
    try {
      folders = await fs.promises.readdir(this.root);
    } catch {
      return;
    }
    folders = folders.filter((name) => name !== RECEIPTS_DIR);
    let cutoff = now - RETENTION_MS;
    try {
      cutoff = Math.max(cutoff, await this.capCutoff(folders, cap));
    } catch (e) {
      onError?.(e);
    }
    for (const name of folders) {
      const folder = path.join(this.root, name);
      await this.enqueue(folder, async () => {
        const empty = await withFolderLock(folder, false, () =>
          this.pruneFolder(folder, now, cutoff),
        );
        if (empty) await fs.promises.rmdir(folder).catch(() => undefined);
      }).catch((e) => onError?.(e));
    }
    await this.pruneReceipts(now).catch((e) => onError?.(e));
  }

  private async capCutoff(folders: string[], cap: number): Promise<number> {
    const copies: { time: number; bytes: number }[] = [];
    let total = 0;
    for (const name of folders) {
      const folder = path.join(this.root, name);
      const files = await fs.promises.readdir(folder).catch(() => [] as string[]);
      const sizes = new Map<string, number>();
      for (const file of files) {
        const stat = await fs.promises.stat(path.join(folder, file)).catch(() => undefined);
        if (!stat?.isFile()) continue;
        sizes.set(file, stat.size);
        total += stat.size;
      }
      for (const entry of (await readEntries(folder))?.entries ?? []) {
        copies.push({
          time: entry.timestamp,
          bytes: (sizes.get(entry.id) ?? 0) + (sizes.get(entry.id + PATCH_SUFFIX) ?? 0),
        });
      }
    }
    if (total <= cap) return -Infinity;
    copies.sort((a, b) => a.time - b.time);
    let excess = total - cap * CAP_TARGET;
    for (const copy of copies) {
      excess -= copy.bytes;
      if (excess <= 0) return copy.time + 1;
    }
    return Infinity;
  }

  private async pruneReceipts(now: number): Promise<void> {
    const dir = path.join(this.root, RECEIPTS_DIR);
    const timeOf: Record<string, (line: { payload?: string; time?: number }) => number> = {
      [RECEIPTS_FILE]: (line) => JSON.parse(line.payload ?? '').time,
      [REQUESTS_FILE]: (line) => line.time ?? NaN,
    };
    await withFolderLock(dir, false, async () => {
      for (const [name, time] of Object.entries(timeOf)) {
        const file = path.join(dir, name);
        const text = await fs.promises.readFile(file, 'utf8').catch(() => undefined);
        if (text === undefined) continue;
        const lines = text.split('\n').filter(Boolean);
        const kept = lines.filter((line) => {
          try {
            return time(JSON.parse(line)) >= now - RETENTION_MS;
          } catch {
            return false;
          }
        });
        if (kept.length === lines.length) continue;
        const tmp = path.join(dir, `${name}.${process.pid}.${Date.now()}.tmp`);
        await fs.promises.writeFile(tmp, kept.map((line) => `${line}\n`).join(''));
        try {
          await fs.promises.rename(tmp, file);
        } catch (e) {
          await unlinkQuietly(tmp);
          throw e;
        }
      }
    });
  }

  private async pruneFolder(folder: string, now: number, cutoff: number): Promise<boolean> {
    const existing = await readEntries(folder);
    const entries = existing ? await this.dropExpired(folder, existing.entries, cutoff) : [];
    const listed = new Set(entries.flatMap((entry) => [entry.id, entry.id + PATCH_SUFFIX]));
    let names: string[];
    try {
      names = await fs.promises.readdir(folder);
    } catch {
      return false;
    }
    for (const name of names) {
      if (name === ENTRIES_FILE || listed.has(name)) continue;
      if (!ID_PATTERN.test(name) && !TMP_PATTERN.test(name)) continue;
      const stat = await fs.promises.stat(path.join(folder, name)).catch(() => undefined);
      if (stat && stat.mtimeMs < now - RETENTION_MS) await unlinkQuietly(path.join(folder, name));
    }
    if (entries.length > 0) {
      if (existing && entries.length !== existing.entries.length) {
        await writeEntries(folder, { ...existing, entries });
      }
      return false;
    }
    if (existing) await unlinkQuietly(path.join(folder, ENTRIES_FILE));
    return true;
  }

  private async dropExpired(
    folder: string,
    entries: EditHistoryEntry[],
    cutoff: number,
  ): Promise<EditHistoryEntry[]> {
    const kept: EditHistoryEntry[] = [];
    for (const entry of entries) {
      if (entry.timestamp >= cutoff) {
        kept.push(entry);
        continue;
      }
      await unlinkQuietly(path.join(folder, entry.id));
      await unlinkQuietly(path.join(folder, entry.id + PATCH_SUFFIX));
    }
    return kept;
  }
}
