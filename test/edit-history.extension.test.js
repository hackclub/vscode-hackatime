'use strict';

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  EditCounter,
  EditHistory,
  emptyActivity,
  entryHash,
  receiptRoot,
  requestReceipt,
  historyFolderName,
  localHistoryHome,
  RETENTION_MS,
  MAX_SNAPSHOT_BYTES,
  PATCH_SUFFIX,
  readCopy,
} = require('../out/src/edit-history');

const DAY = 24 * 60 * 60 * 1000;

function editor(seed) {
  let state = seed;
  const rnd = () => (state = (state * 16807) % 2147483647) / 2147483647;
  const pieces = ['const ', 'let x = ', '😀 ', 'ñandú ', '\r\n', '\n', '\t', '}', '𝄞', 'é'];
  let text = Array.from({ length: 200 }, (_, i) => `line ${i} ${pieces[i % pieces.length]}`).join(
    '\n',
  );
  return () => {
    for (let n = 1 + Math.floor(rnd() * 3); n > 0; n--) {
      const at = Math.floor(rnd() * text.length);
      const cut = rnd() < 0.3 ? Math.floor(rnd() * 40) : 0;
      const add =
        rnd() < 0.8
          ? pieces[Math.floor(rnd() * pieces.length)].repeat(1 + Math.floor(rnd() * 3))
          : '';
      text = text.slice(0, at) + add + text.slice(at + cut);
    }
    return text;
  };
}

const onDisk = (text) => Buffer.from(text, 'utf8').toString('utf8');
const folderBytes = (folder) =>
  fs.readdirSync(folder).reduce((n, name) => n + fs.statSync(path.join(folder, name)).size, 0);
const resource = 'file:///Users/ana/proj/src/main.ts';

function listing(root, res = resource) {
  const folder = path.join(root, historyFolderName(res));
  const file = JSON.parse(fs.readFileSync(path.join(folder, 'entries.json'), 'utf8'));
  return { folder, file };
}

suite('edit history', () => {
  let root;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hackatime-history-'));
  });

  teardown(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('folder names match the ones VS Code gives the same file', () => {
    assert.strictEqual(historyFolderName('file:///Users/ana/proj/src/main.ts'), '5d345813');
    assert.strictEqual(historyFolderName('file:///c%3A/Users/Ana/proj/index.html'), '5bcda172');
    assert.strictEqual(
      historyFolderName('vscode-remote://ssh-remote%2Bbox/home/ana/app.py'),
      '3912ded',
    );
  });

  test('finds the History folder from any profile, portable or remote install', () => {
    const user = path.join('/home/ana/.config/Code/User');
    assert.strictEqual(
      localHistoryHome(path.join(user, 'globalStorage', 'hackatime.hackatime-time-tracker')),
      path.join(user, 'History'),
    );
    assert.strictEqual(
      localHistoryHome(path.join(user, 'profiles', '-4f1a', 'globalStorage', 'hackatime.x')),
      path.join(user, 'History'),
    );
    const server = path.join('/home/ana/.vscode-server/data/User');
    assert.strictEqual(
      localHistoryHome(path.join(server, 'globalStorage', 'hackatime.x')),
      path.join(server, 'History'),
    );
  });

  test('writes snapshots in the layout VS Code uses, with no cap on how many', async () => {
    const history = new EditHistory(root);
    const start = Date.now() - 1000;
    for (let i = 0; i < 120; i++) {
      await history.snapshot(
        resource,
        '.ts',
        `const a = ${i}`,
        'Hackatime: heartbeat',
        undefined,
        start + i,
      );
    }
    const { folder, file } = listing(root);
    assert.strictEqual(file.version, 1);
    assert.strictEqual(file.resource, resource);
    assert.strictEqual(file.entries.length, 120);
    const last = file.entries[119];
    assert.strictEqual(last.source, 'Hackatime: heartbeat');
    assert.strictEqual(last.timestamp, start + 119);
    assert.ok(last.id.endsWith('.ts'));
    assert.strictEqual(fs.readFileSync(path.join(folder, last.id), 'utf8'), 'const a = 119');
  });

  test('the same text from the same source is not kept twice, a save of it is', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: heartbeat', undefined, now);
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: heartbeat', undefined, now + 1);
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: save', undefined, now + 2);
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: save', undefined, now + 3);
    await history.snapshot(resource, '.ts', 'b', 'Hackatime: save', undefined, now + 4);
    const { file } = listing(root);
    assert.deepStrictEqual(
      file.entries.map((e) => [e.source, e.timestamp]),
      [
        ['Hackatime: heartbeat', now],
        ['Hackatime: save', now + 2],
        ['Hackatime: save', now + 4],
      ],
    );
  });

  test('a save and a heartbeat at the same moment are both kept', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    await Promise.all([
      history.snapshot(resource, '.ts', 'one', 'Hackatime: heartbeat', undefined, now),
      history.snapshot(resource, '.ts', 'two', 'Hackatime: save', undefined, now + 1),
      history.snapshot(resource, '.ts', 'three', 'Hackatime: heartbeat', undefined, now + 2),
    ]);
    assert.strictEqual(listing(root).file.entries.length, 3);
  });

  test('keeps 90 days: older snapshots are deleted, newer ones stay', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    await history.snapshot(
      resource,
      '.ts',
      'old',
      'Hackatime: save',
      undefined,
      now - RETENTION_MS - DAY,
    );
    await history.snapshot(
      resource,
      '.ts',
      'recent',
      'Hackatime: save',
      undefined,
      now - RETENTION_MS + DAY,
    );
    const other = 'file:///Users/ana/proj/old.ts';
    await history.snapshot(
      other,
      '.ts',
      'gone',
      'Hackatime: save',
      undefined,
      now - RETENTION_MS - DAY,
    );
    const oldId = listing(root).file.entries[0].id;

    await history.prune(now);

    const { folder, file } = listing(root);
    assert.deepStrictEqual(
      file.entries.map((e) => e.timestamp),
      [now - RETENTION_MS + DAY],
    );
    assert.ok(!fs.existsSync(path.join(folder, oldId)));
    assert.ok(!fs.existsSync(path.join(root, historyFolderName(other))));
  });

  test('expired snapshots of a file are also dropped when it is snapshotted again', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    await history.snapshot(
      resource,
      '.ts',
      'old',
      'Hackatime: save',
      undefined,
      now - RETENTION_MS - DAY,
    );
    await history.snapshot(resource, '.ts', 'new', 'Hackatime: save', undefined, now);
    assert.deepStrictEqual(
      listing(root).file.entries.map((e) => e.timestamp),
      [now],
    );
  });

  test('a save and an edit heartbeat in VS Code each keep a snapshot', async () => {
    const vscode = require('vscode');
    const { Hackatime } = require('../out/src/wakatime');
    const { Logger } = require('../out/src/logger');
    const user = path.join(root, 'User');
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    const file = path.join(project, 'main.ts');
    fs.writeFileSync(file, 'const a = 1\n');
    const tracker = new Hackatime(
      {
        extensionPath: root,
        globalStorageUri: vscode.Uri.file(path.join(user, 'globalStorage', 'hackatime.x')),
        globalState: { get: () => Date.now(), update: async () => undefined },
      },
      new Logger(0),
    );
    tracker.dependencies = { isCliInstalled: () => false };
    tracker.sendEditHistoryReceipt = async () => undefined;
    const doc = await vscode.workspace.openTextDocument(file);
    const listener = vscode.workspace.onDidChangeTextDocument(
      tracker.onChangeTextDocument,
      tracker,
    );
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(1, 0), 'const b = 2\n');
    await vscode.workspace.applyEdit(edit);
    listener.dispose();
    await tracker.appendHeartbeat(
      doc,
      Date.now(),
      new vscode.Position(1, 0),
      false,
      false,
      false,
      false,
    );
    await doc.save();
    tracker.onSave(doc);
    tracker.dispose();

    const history = path.join(user, 'History', 'hackatime');
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 20));
      try {
        if (listing(history, doc.uri.toString()).file.entries.length >= 2) break;
      } catch {}
    }
    const { folder, file: listed } = listing(history, doc.uri.toString());
    assert.strictEqual(listed.resource, doc.uri.toString());
    assert.deepStrictEqual(
      listed.entries.map((e) => e.source),
      ['Hackatime: heartbeat', 'Hackatime: save'],
    );
    for (const entry of listed.entries) {
      assert.strictEqual(
        fs.readFileSync(path.join(folder, entry.id), 'utf8'),
        'const a = 1\nconst b = 2\n',
      );
    }
    const [heartbeat, save] = listed.entries;
    assert.deepStrictEqual(
      [heartbeat.edits, heartbeat.charsAdded, heartbeat.charsRemoved, typeof heartbeat.focused],
      [1, 12, 0, 'boolean'],
    );
    assert.deepStrictEqual([save.edits, save.charsAdded, 'focused' in save], [0, 0, false]);
  });

  test('records edit counts, focus and a hash chain over each copy', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    const activity = {
      ...emptyActivity(),
      edits: 7,
      charsAdded: 30,
      charsRemoved: 4,
      undos: 2,
      focused: false,
    };
    await history.snapshot(resource, '.ts', 'one', 'Hackatime: heartbeat', activity, now);
    await history.snapshot(resource, '.ts', 'two', 'Hackatime: save', undefined, now + 1);
    const { folder, file } = listing(root);
    const [first, second] = file.entries;
    assert.deepStrictEqual(
      [first.edits, first.charsAdded, first.charsRemoved, first.focused, first.prev],
      [7, 30, 4, false, ''],
    );
    assert.strictEqual(first.undos, 2);
    assert.strictEqual(second.prev, first.hash);
    assert.ok(!('focused' in second));
    for (const entry of file.entries) {
      const content = fs.readFileSync(path.join(folder, entry.id), 'utf8');
      assert.strictEqual(entry.sha256, crypto.createHash('sha256').update(content).digest('hex'));
      assert.strictEqual(entry.hash, entryHash(entry));
    }
    assert.notStrictEqual(entryHash({ ...second, edits: 8 }), second.hash);
    assert.notStrictEqual(entryHash({ ...first, undos: 3 }), first.hash);
  });

  test('a heartbeat with edits is kept even when the text ended up unchanged', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    const typed = { ...emptyActivity(), edits: 6, charsAdded: 3, charsRemoved: 3 };
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: heartbeat', undefined, now);
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: heartbeat', typed, now + 1);
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: heartbeat', undefined, now + 2);
    assert.deepStrictEqual(
      listing(root).file.entries.map((e) => e.edits),
      [0, 6],
    );
  });

  test('two windows writing the same file at once keep every entry in one chain', async () => {
    const windows = [new EditHistory(root), new EditHistory(root)];
    const now = Date.now();
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        windows[i % 2].snapshot(
          resource,
          '.ts',
          `v${i}`,
          'Hackatime: heartbeat',
          undefined,
          now + i,
        ),
      ),
    );
    const { file } = listing(root);
    assert.strictEqual(file.entries.length, 40);
    file.entries.forEach((entry, i) => {
      assert.strictEqual(entry.prev, i ? file.entries[i - 1].hash : '');
    });
    assert.ok(!fs.existsSync(path.join(root, historyFolderName(resource), 'entries.lock')));
  });

  test('a lock left behind by a crashed window is taken over', async () => {
    const history = new EditHistory(root);
    const folder = path.join(root, historyFolderName(resource));
    fs.mkdirSync(folder);
    const lock = path.join(folder, 'entries.lock');
    fs.writeFileSync(lock, '');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: save');
    assert.strictEqual(listing(root).file.entries.length, 1);
  });

  test('a tampered listing cannot make pruning delete anything outside its folder', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    await history.snapshot(resource, '.ts', 'keep', 'Hackatime: save', undefined, now);
    const other = 'file:///Users/ana/proj/other.ts';
    const folder = path.join(root, historyFolderName(other));
    fs.mkdirSync(folder);
    fs.writeFileSync(
      path.join(folder, 'entries.json'),
      JSON.stringify({
        version: 1,
        resource: other,
        entries: [{ id: '..', timestamp: 0 }, { id: '.', timestamp: 0 }, null],
      }),
    );

    await history.prune(now);

    assert.strictEqual(listing(root).file.entries.length, 1);
  });

  test('one folder that fails to prune does not stop the rest', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    const stuck = 'file:///Users/ana/proj/a-stuck.ts';
    await history.snapshot(
      stuck,
      '.ts',
      'old',
      'Hackatime: save',
      undefined,
      now - RETENTION_MS - DAY,
    );
    await history.snapshot(stuck, '.ts', 'new', 'Hackatime: save', undefined, now - 30 * DAY);
    await history.snapshot(
      resource,
      '.ts',
      'old',
      'Hackatime: save',
      undefined,
      now - RETENTION_MS - DAY,
    );
    const stuckFolder = path.join(root, historyFolderName(stuck));
    const errors = [];
    fs.chmodSync(stuckFolder, 0o555);
    try {
      await history.prune(now, (e) => errors.push(e));
    } finally {
      fs.chmodSync(stuckFolder, 0o755);
    }
    assert.strictEqual(errors.length, 1);
    assert.ok(!fs.existsSync(path.join(root, historyFolderName(resource))));
  });

  test('copies left out of the listing are still deleted after 90 days', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    await history.snapshot(resource, '.ts', 'listed', 'Hackatime: save', undefined, now);
    const { folder } = listing(root);
    const orphan = path.join(folder, 'hkabc123XYZ9.ts');
    const fresh = path.join(folder, 'hkabc124XYZ9.ts');
    const tmp = path.join(folder, 'entries.json.42.1700000000000.tmp');
    for (const file of [orphan, fresh, tmp]) fs.writeFileSync(file, 'x');
    const old = (now - RETENTION_MS - DAY) / 1000;
    fs.utimesSync(orphan, old, old);
    fs.utimesSync(tmp, old, old);

    await history.prune(now);

    assert.ok(!fs.existsSync(orphan));
    assert.ok(!fs.existsSync(tmp));
    assert.ok(fs.existsSync(fresh));
    assert.strictEqual(listing(root).file.entries.length, 1);
  });

  test('skips files over 400 KB', async () => {
    const history = new EditHistory(root);
    await history.snapshot(resource, '.ts', 'x'.repeat(MAX_SNAPSHOT_BYTES + 1), 'Hackatime: save');
    assert.ok(!fs.existsSync(path.join(root, historyFolderName(resource))));
  });

  test('counts edits, characters and undos per file until they are taken', () => {
    const counter = new EditCounter();
    const other = 'file:///Users/ana/proj/src/other.ts';
    counter.record(resource, [{ text: 'abc', rangeLength: 0 }], false);
    counter.record(resource, [{ text: '', rangeLength: 2 }], true);
    counter.record(
      resource,
      [
        { text: 'y', rangeLength: 1 },
        { text: 'y', rangeLength: 1 },
      ],
      false,
    );
    counter.record(other, [{ text: 'z', rangeLength: 0 }], false);
    counter.record(resource, [], true);
    assert.deepStrictEqual(counter.take(resource), {
      edits: 4,
      charsAdded: 5,
      charsRemoved: 4,
      undos: 1,
    });
    assert.deepStrictEqual(counter.take(resource), emptyActivity());
    assert.strictEqual(counter.take(other).edits, 1);
  });

  test('a receipt covers the newest copy of every file changed since the last one', async () => {
    const history = new EditHistory(root);
    const other = 'file:///Users/ana/proj/src/other.ts';
    const now = Date.now();
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: save', undefined, now);
    await history.snapshot(resource, '.ts', 'ab', 'Hackatime: save', undefined, now + 1);
    await history.snapshot(other, '.ts', 'x', 'Hackatime: save', undefined, now + 2);
    const heads = {
      [historyFolderName(resource)]: listing(root).file.entries[1].hash,
      [historyFolderName(other)]: listing(root, other).file.entries[0].hash,
    };
    const roots = [];
    const installs = [];
    const sign = async (r, install) => {
      roots.push(r);
      installs.push(install);
      if (roots.length === 1) {
        await history.snapshot(resource, '.ts', 'abc', 'Hackatime: save', undefined, now + 3);
      }
      return { payload: `p${roots.length}`, signature: `s${roots.length}` };
    };
    assert.strictEqual(await history.sendReceipt(sign), true);
    assert.strictEqual(roots[0], receiptRoot(heads));
    assert.strictEqual(
      roots[0],
      crypto
        .createHash('sha256')
        .update(JSON.stringify(Object.entries(heads).sort()))
        .digest('hex'),
    );
    assert.strictEqual(await history.sendReceipt(sign), true);
    assert.strictEqual(await history.sendReceipt(sign), false);
    assert.match(installs[0], /^[0-9a-f]{32}$/);
    assert.strictEqual(installs[1], installs[0]);
    assert.strictEqual(await new EditHistory(root).installId(), installs[0]);
    assert.notStrictEqual(
      await new EditHistory(fs.mkdtempSync(path.join(os.tmpdir(), 'hackatime-other-'))).installId(),
      installs[0],
    );
    const lines = fs
      .readFileSync(path.join(root, 'receipts', 'receipts.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepStrictEqual(lines[0], { payload: 'p1', signature: 's1', heads });
    assert.deepStrictEqual(lines[1].heads, {
      [historyFolderName(resource)]: listing(root).file.entries[2].hash,
    });
  });

  test('a failed receipt request keeps the files pending for the next one', async () => {
    const history = new EditHistory(root);
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: save');
    await assert.rejects(history.sendReceipt(async () => Promise.reject(new Error('offline'))));
    assert.ok(!fs.existsSync(path.join(root, 'receipts', 'receipts.jsonl')));
    assert.strictEqual(
      await history.sendReceipt(async () => ({ payload: 'p', signature: 's' })),
      true,
    );
  });

  test('asks the receipt endpoint with the Hackatime key and reads its answer', async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push([req.method, req.headers.authorization, JSON.parse(body)]);
        if (seen.length === 2) {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ payload: '{"v":1}', signature: 'c2ln' }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/v1/history/receipts`;
    try {
      const root = 'a'.repeat(64);
      const install = 'b'.repeat(32);
      assert.deepStrictEqual(await requestReceipt('waka_key', root, install, url), {
        payload: '{"v":1}',
        signature: 'c2ln',
      });
      await assert.rejects(requestReceipt('waka_key', root, install, url), /401/);
      assert.deepStrictEqual(seen[0], ['POST', 'Bearer waka_key', { root, install }]);
    } finally {
      server.close();
    }
  });

  test('pruning drops receipts older than 90 days and keeps the receipts folder', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    const dir = path.join(root, 'receipts');
    fs.mkdirSync(dir, { recursive: true });
    const line = (time) =>
      JSON.stringify({ payload: JSON.stringify({ v: 1, time }), signature: 's', heads: {} });
    fs.writeFileSync(
      path.join(dir, 'receipts.jsonl'),
      `${line(now - RETENTION_MS - DAY)}\n${line(now - DAY)}\n`,
    );
    await history.prune(now);
    assert.deepStrictEqual(
      fs.readFileSync(path.join(dir, 'receipts.jsonl'), 'utf8'),
      `${line(now - DAY)}\n`,
    );
  });

  test('logs each request before sending it and resends unanswered ones after a restart', async () => {
    const other = 'file:///Users/ana/proj/src/other.ts';
    const first = new EditHistory(root);
    await first.snapshot(resource, '.ts', 'a', 'Hackatime: save');
    await first.snapshot(other, '.ts', 'x', 'Hackatime: save');
    const requests = path.join(root, 'receipts', 'requests.jsonl');
    let loggedFirst = false;
    await assert.rejects(
      first.sendReceipt(async (r) => {
        loggedFirst = fs.readFileSync(requests, 'utf8').includes(r);
        throw new Error('closed before the answer');
      }),
    );
    assert.ok(loggedFirst);

    const second = new EditHistory(root);
    const roots = [];
    const sign = async (r) => {
      roots.push(r);
      return { payload: JSON.stringify({ v: 1, root: r, time: Date.now() }), signature: 's' };
    };
    assert.strictEqual(await second.sendReceipt(sign), true);
    assert.strictEqual(
      roots[0],
      receiptRoot({
        [historyFolderName(resource)]: listing(root).file.entries[0].hash,
        [historyFolderName(other)]: listing(root, other).file.entries[0].hash,
      }),
    );
    assert.strictEqual(await new EditHistory(root).sendReceipt(sign), false);
  });

  test('does not resend a request whose files a later receipt already covered', async () => {
    const history = new EditHistory(root);
    await history.snapshot(resource, '.ts', 'a', 'Hackatime: save');
    await assert.rejects(history.sendReceipt(async () => Promise.reject(new Error('down'))));
    await history.snapshot(resource, '.ts', 'ab', 'Hackatime: save');
    const sign = async (r) => ({
      payload: JSON.stringify({ v: 1, root: r, time: Date.now() + 1000 }),
      signature: 's',
    });
    assert.strictEqual(await history.sendReceipt(sign), true);
    assert.strictEqual(await new EditHistory(root).sendReceipt(sign), false);
  });

  test('pruning drops requests older than 90 days', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    const dir = path.join(root, 'receipts');
    fs.mkdirSync(dir, { recursive: true });
    const line = (time) => JSON.stringify({ root: 'r', install: 'i', heads: {}, time });
    fs.writeFileSync(
      path.join(dir, 'requests.jsonl'),
      `${line(now - RETENTION_MS - DAY)}\n${line(now - DAY)}\n`,
    );
    await history.prune(now);
    assert.deepStrictEqual(
      fs.readFileSync(path.join(dir, 'requests.jsonl'), 'utf8'),
      `${line(now - DAY)}\n`,
    );
  });

  test('keeps the newest copy in full and rebuilds every older one exactly from patches', async () => {
    const history = new EditHistory(root);
    const next = editor(7);
    const start = Date.UTC(2026, 11, 20, 9) - DAY;
    const written = [];
    for (let i = 0; i < 150; i++) {
      const text = next();
      const at = start + i * 20 * 60 * 1000;
      await history.snapshot(
        resource,
        '.ts',
        text,
        'Hackatime: save',
        { ...emptyActivity(), edits: 1 },
        at,
      );
      written.push(onDisk(text));
    }
    const { folder, file } = listing(root);
    assert.strictEqual(file.entries.length, written.length);
    for (const [i, entry] of file.entries.entries()) {
      const text = await readCopy(folder, file.entries, entry.id);
      assert.strictEqual(text, written[i], `copy ${i} differs`);
      assert.strictEqual(entry.sha256, crypto.createHash('sha256').update(text).digest('hex'));
    }
    const full = file.entries.filter((entry) => fs.existsSync(path.join(folder, entry.id)));
    const days = new Set(file.entries.map((entry) => Math.floor(entry.timestamp / DAY)));
    assert.strictEqual(full.length, days.size + 1);
    for (const day of days) {
      const first = file.entries.find((entry) => Math.floor(entry.timestamp / DAY) === day);
      assert.ok(full.includes(first), 'the first copy of each day stays in full');
    }
    assert.ok(full.includes(file.entries.at(-1)));
    const plain = written.reduce((n, text) => n + Buffer.byteLength(text), 0);
    const copies = folderBytes(folder) - fs.statSync(path.join(folder, 'entries.json')).size;
    assert.ok(copies * 10 < plain, `${copies} of ${plain} bytes`);
  });

  test('pruning old copies leaves every newer copy readable', async () => {
    const history = new EditHistory(root);
    const next = editor(11);
    const now = Date.now();
    const written = [];
    for (let i = 0; i < 40; i++) {
      const text = next();
      const at = now - RETENTION_MS - 20 * 60 * 1000 + i * 60 * 1000;
      await history.snapshot(
        resource,
        '.ts',
        text,
        'Hackatime: save',
        { ...emptyActivity(), edits: 1 },
        at,
      );
      written.push({ at, text: onDisk(text) });
    }
    await history.prune(now);
    const { folder, file } = listing(root);
    const kept = written.filter((copy) => copy.at >= now - RETENTION_MS);
    assert.strictEqual(file.entries.length, kept.length);
    for (const [i, entry] of file.entries.entries()) {
      assert.strictEqual(await readCopy(folder, file.entries, entry.id), kept[i].text);
    }
    const names = new Set(file.entries.flatMap((e) => [e.id, e.id + PATCH_SUFFIX]));
    assert.deepStrictEqual(
      fs.readdirSync(folder).filter((name) => name !== 'entries.json' && !names.has(name)),
      [],
    );
  });

  test('over the size cap, the oldest copies across all files go first', async () => {
    const history = new EditHistory(root);
    const now = Date.now();
    const files = ['a', 'b', 'c'].map((name) => `file:///Users/ana/proj/${name}.ts`);
    for (let i = 0; i < 30; i++) {
      const res = files[i % 3];
      await history.snapshot(
        res,
        '.ts',
        `${i}`.repeat(4000),
        'Hackatime: save',
        undefined,
        now - DAY + i * 1000,
      );
    }
    const total = () =>
      files.reduce((n, res) => {
        const folder = path.join(root, historyFolderName(res));
        return fs.existsSync(folder) ? n + folderBytes(folder) : n;
      }, 0);
    const before = total();
    const cap = Math.floor(before / 2);
    await history.prune(now, undefined, cap);
    assert.ok(total() <= cap, `${total()} > ${cap}`);
    const times = files.flatMap((res) => listing(root, res).file.entries.map((e) => e.timestamp));
    const oldest = Math.min(...times);
    assert.ok(times.length < 30 && times.length > 0);
    assert.deepStrictEqual(
      times.sort((a, b) => a - b),
      Array.from({ length: 30 }, (_, i) => now - DAY + i * 1000).filter((t) => t >= oldest),
    );
  });
});
