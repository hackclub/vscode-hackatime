'use strict';

const assert = require('assert');
const fs = require('fs');
const vscode = require('vscode');
const { ALLOWED_SCHEMES } = require('../out/src/constants');
const { Hackatime } = require('../out/src/wakatime');

// remote repositories (the github repositories extension) serves files over vscode-vfs://
suite('Remote Repositories support (extension host)', () => {
  const registrations = [];
  const content = '# hello from github\n';

  suiteSetup(() => {
    const changes = new vscode.EventEmitter();
    registrations.push(changes);
    registrations.push(
      vscode.workspace.registerFileSystemProvider(
        'vscode-vfs',
        {
          onDidChangeFile: changes.event,
          watch: () => new vscode.Disposable(() => {}),
          stat: () => ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: content.length }),
          readDirectory: () => [],
          createDirectory: () => {},
          readFile: () => Buffer.from(content),
          writeFile: () => {},
          delete: () => {},
          rename: () => {},
        },
        { isReadonly: true },
      ),
    );
  });

  suiteTeardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    registrations.forEach((registration) => registration.dispose());
  });

  function createHarness() {
    const harness = Object.create(Hackatime.prototype);
    return Object.assign(harness, {
      dependencies: { isCliInstalled: () => true },
      logger: {
        debug: () => {},
        debugException: (error) => {
          throw error;
        },
      },
      heartbeats: [],
      lineChanges: { ai: {}, human: {} },
      filesWithHumanTyping: {},
      dedupe: {},
      lastSent: Date.now(),
      lastCodeReviewing: false,
      sendHeartbeatsIfNecessary: async () => {},
    });
  }

  async function heartbeatFor(harness, document) {
    const position = new vscode.Position(0, 0);
    await harness.appendHeartbeat(document, Date.now(), position, true, false, false, false);
    return harness.heartbeats.pop();
  }

  test('heartbeats need no local copy and never ask to initialise a git repo', async () => {
    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.parse('vscode-vfs://github/hackclub/hackatime/Dockerfile'),
    );
    await vscode.window.showTextDocument(document);
    assert.ok(ALLOWED_SCHEMES.includes('vscode-vfs'), 'vscode-vfs is missing from ALLOWED_SCHEMES');

    const prompts = [];
    const { showInformationMessage, showWarningMessage } = vscode.window;
    vscode.window.showInformationMessage = async (message) => prompts.push(message);
    vscode.window.showWarningMessage = async (message) => prompts.push(message);

    let heartbeat;
    try {
      heartbeat = await heartbeatFor(createHarness(), document);
      // the git prompt isn't awaited by appendHeartbeat
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      vscode.window.showInformationMessage = showInformationMessage;
      vscode.window.showWarningMessage = showWarningMessage;
    }

    assert.deepStrictEqual(prompts, []);
    assert.strictEqual(heartbeat.entity, document.fileName);
    assert.strictEqual(heartbeat.is_unsaved_entity, true);
    assert.strictEqual(heartbeat.local_file, undefined);
    assert.strictEqual(heartbeat.project_folder, undefined);
  });

  test('files with an ambiguous extension carry their content', async () => {
    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.parse('vscode-vfs://github/hackclub/hackatime/main.h'),
    );
    const heartbeat = await heartbeatFor(createHarness(), document);
    assert.strictEqual(heartbeat.is_unsaved_entity, true);
    assert.ok(heartbeat.local_file.endsWith('.h'), `wrong extension: ${heartbeat.local_file}`);
    assert.strictEqual(fs.readFileSync(heartbeat.local_file, 'utf8'), content);
    fs.unlinkSync(heartbeat.local_file);
  });

  test('local files in a virtual workspace have no project folder', () => {
    const { getWorkspaceFolder } = vscode.workspace;
    try {
      for (const uri of ['vscode-vfs://github/hackclub/hackatime', 'vsls:/project']) {
        vscode.workspace.getWorkspaceFolder = () => ({ uri: vscode.Uri.parse(uri) });
        const local = vscode.Uri.file('/tmp/notes.md');
        assert.strictEqual(createHarness().getProjectFolder(local), '');
      }
    } finally {
      vscode.workspace.getWorkspaceFolder = getWorkspaceFolder;
    }
  });
});
