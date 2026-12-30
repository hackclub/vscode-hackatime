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

  test('heartbeats carry the file content and never ask to initialise a git repo', async () => {
    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.parse('vscode-vfs://github/hackclub/hackatime/README.md'),
    );
    await vscode.window.showTextDocument(document);
    assert.ok(ALLOWED_SCHEMES.includes('vscode-vfs'), 'vscode-vfs is missing from ALLOWED_SCHEMES');

    const prompts = [];
    const { showInformationMessage, showWarningMessage } = vscode.window;
    vscode.window.showInformationMessage = async (message) => prompts.push(message);
    vscode.window.showWarningMessage = async (message) => prompts.push(message);

    const harness = Object.create(Hackatime.prototype);
    Object.assign(harness, {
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

    try {
      await harness.appendHeartbeat(
        document,
        Date.now(),
        new vscode.Position(0, 0),
        true,
        false,
        false,
        false,
      );
      // the git prompt isn't awaited by appendHeartbeat
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      vscode.window.showInformationMessage = showInformationMessage;
      vscode.window.showWarningMessage = showWarningMessage;
    }

    assert.deepStrictEqual(prompts, []);
    assert.strictEqual(harness.heartbeats.length, 1);
    const heartbeat = harness.heartbeats[0];
    assert.strictEqual(heartbeat.entity, document.fileName);
    assert.ok(
      !heartbeat.project_folder,
      `unexpected local project_folder: ${heartbeat.project_folder}`,
    );
    assert.ok(heartbeat.local_file, 'remote repository content was not copied to local_file');
    assert.ok(
      heartbeat.local_file.endsWith('.md'),
      `local_file lost its extension: ${heartbeat.local_file}`,
    );
    assert.strictEqual(fs.readFileSync(heartbeat.local_file, 'utf8'), content);
    fs.unlinkSync(heartbeat.local_file);
  });
});
