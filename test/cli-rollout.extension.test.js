'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {
  fetchRolloutPercent,
  pickCliFlavor,
  rolloutBucket,
  validPercent,
} = require('../out/src/cli-rollout');
const { getCliFlavor, getCliLocationGlobal, setCliFlavor } = require('../out/src/cli-location');
const { Dependencies } = require('../out/src/dependencies');

// these tests never run a cli, they only check which one would be picked
suite('cli rollout', function () {
  teardown(() => setCliFlavor('hackatime'));

  test('a machine always lands in the same bucket', () => {
    const buckets = new Set();
    for (let i = 0; i < 500; i++) {
      const bucket = rolloutBucket(`machine-${i}`);
      assert.ok(Number.isInteger(bucket) && bucket >= 0 && bucket < 100, String(bucket));
      assert.strictEqual(rolloutBucket(`machine-${i}`), bucket);
      buckets.add(bucket);
    }
    assert.ok(buckets.size > 90, `only ${buckets.size} buckets used`);
  });

  test('only a number from 0 to 100 counts as a percent', () => {
    assert.strictEqual(validPercent(25), 25);
    assert.strictEqual(validPercent('25'), 25);
    assert.strictEqual(validPercent(0), 0);
    assert.strictEqual(validPercent(100), 100);
    for (const bad of ['', '  ', 'abc', -1, 101, NaN, Infinity, null, undefined, {}, [50]]) {
      assert.strictEqual(validPercent(bad), undefined, String(bad));
    }
  });

  test('the setting wins over the rollout', () => {
    assert.strictEqual(pickCliFlavor('wakatime', 100, 0).flavor, 'wakatime');
    assert.strictEqual(pickCliFlavor('hackatime', 0, 99).flavor, 'hackatime');
  });

  test('buckets under the percent get hackatime-cli', () => {
    assert.strictEqual(pickCliFlavor('auto', 25, 24).flavor, 'hackatime');
    assert.strictEqual(pickCliFlavor('auto', 25, 25).flavor, 'wakatime');
    assert.strictEqual(pickCliFlavor(undefined, 0, 0).flavor, 'wakatime');
    assert.strictEqual(pickCliFlavor(undefined, 100, 99).flavor, 'hackatime');
  });

  test('an unknown percent stays on wakatime-cli', () => {
    assert.strictEqual(pickCliFlavor('auto', undefined, 0).flavor, 'wakatime');
  });

  test('a first start waits at most 2s for the percent, then uses wakatime-cli', async () => {
    const { Hackatime } = require('../out/src/wakatime');
    const h = Object.create(Hackatime.prototype);
    h.options = { getSetting: (_s, key, _i, cb) => cb({ key, value: '' }) };
    h.refreshRolloutPercent = () => new Promise(() => {});
    const started = Date.now();
    await new Promise((resolve) => h.resolveCliFlavor(resolve));
    assert.ok(Date.now() - started < 4000, 'waited too long');
    assert.strictEqual(getCliFlavor(), 'wakatime');
    assert.strictEqual(h.cliChoice.reason, 'rollout percent unknown');
  });

  test('a stored percent is used right away', async () => {
    const { Hackatime } = require('../out/src/wakatime');
    const h = Object.create(Hackatime.prototype);
    h.options = { getSetting: (_s, key, _i, cb) => cb({ key, value: '100' }) };
    h.refreshRolloutPercent = () => new Promise(() => {});
    await new Promise((resolve) => h.resolveCliFlavor(resolve));
    assert.strictEqual(getCliFlavor(), 'hackatime');
  });

  suite('beta notice', function () {
    const vscode = require('vscode');
    let shown, original;

    setup(() => {
      shown = [];
      original = vscode.window.showInformationMessage;
      vscode.window.showInformationMessage = async (message) => {
        shown.push(message);
        return undefined;
      };
    });
    teardown(() => (vscode.window.showInformationMessage = original));

    function hackatime(choice, stored = {}) {
      const { Hackatime } = require('../out/src/wakatime');
      const h = Object.create(Hackatime.prototype);
      h.logger = { debug: () => {} };
      h.cliChoice = choice;
      h.options = {
        getSetting: (_s, key, _i, cb) => cb({ key, value: stored[key] || '' }),
        setSetting: (_s, key, value) => (stored[key] = value),
      };
      return h;
    }

    const tick = () => new Promise((resolve) => setImmediate(resolve));

    test('shows once to installs the rollout moved', async () => {
      const stored = {};
      const choice = pickCliFlavor('auto', 20, 5);
      hackatime(choice, stored).useCliFlavor('hackatime');
      await tick();
      assert.strictEqual(shown.length, 1);
      assert.match(shown[0], /#hackatime-cli/);
      assert.strictEqual(stored.cli_beta_notice_shown, 'true');

      hackatime(choice, stored).useCliFlavor('hackatime');
      await tick();
      assert.strictEqual(shown.length, 1);
    });

    test('stays quiet outside the rollout group', async () => {
      hackatime(pickCliFlavor('auto', 20, 50)).useCliFlavor('wakatime');
      hackatime(pickCliFlavor('hackatime', undefined, 50)).useCliFlavor('hackatime');
      // picked wakatime-cli but fell back to hackatime-cli
      hackatime(pickCliFlavor('auto', 20, 50)).useCliFlavor('hackatime');
      hackatime(pickCliFlavor('auto', 20, 5)).useCliFlavor('wakatime');
      await tick();
      assert.deepStrictEqual(shown, []);
    });
  });

  suite('fetching the percent', function () {
    let server, url, reply;

    suiteSetup(async () => {
      server = http.createServer((_req, res) => {
        res.writeHead(reply.status, { 'Content-Type': 'text/plain' });
        res.end(reply.body);
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = `http://127.0.0.1:${server.address().port}/cli-rollout.json`;
    });

    suiteTeardown(() => server && server.close());

    test('reads hackatimeCliPercent', async () => {
      reply = { status: 200, body: '{ "hackatimeCliPercent": 40 }\n' };
      assert.strictEqual(await fetchRolloutPercent({}, url), 40);
    });

    test('a broken file or a failed request is an error, not a percent', async () => {
      for (const r of [
        { status: 200, body: '{ "hackatimeCliPercent": "lots" }' },
        { status: 200, body: '{ "hackatimeCliPercent": 400 }' },
        { status: 200, body: 'not json' },
        { status: 404, body: '{ "hackatimeCliPercent": 40 }' },
      ]) {
        reply = r;
        await assert.rejects(fetchRolloutPercent({}, url), JSON.stringify(r));
      }
    });
  });

  suite('installing by flavor', function () {
    let home;

    setup(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'hackatime-rollout-'));
    });

    teardown(() => {
      if (home) fs.rmSync(home, { recursive: true, force: true });
    });

    const logger = { debug: () => {}, warn: () => {}, warnException: () => {} };
    const ext = process.platform === 'win32' ? '.exe' : '';
    const local = (flavor) => {
      const arch = { x64: 'amd64', ia32: '386' }[os.arch()] || os.arch();
      const platform = process.platform === 'win32' ? 'windows' : process.platform;
      return path.join(home, `${flavor}-cli-${platform}-${arch}${ext}`);
    };

    test('each flavor has its own binary', () => {
      const d = new Dependencies({}, logger, home);
      for (const flavor of ['hackatime', 'wakatime']) {
        if (getCliLocationGlobal(logger, flavor)) continue;
        assert.strictEqual(d.getCliLocation(flavor), local(flavor));
      }
      setCliFlavor('wakatime');
      assert.strictEqual(getCliFlavor(), 'wakatime');
      if (!getCliLocationGlobal(logger, 'wakatime')) {
        assert.strictEqual(d.getCliLocation(), local('wakatime'));
      }
    });

    test('falls back to the other cli when the chosen one fails to install', async function () {
      if (getCliLocationGlobal(logger, 'hackatime')) this.skip();
      fs.writeFileSync(local('wakatime'), '');
      const d = new Dependencies({}, logger, home);
      d.installCli = (done) => done();
      setCliFlavor('hackatime');
      const picked = await new Promise((resolve) => d.checkAndInstallCli(resolve));
      assert.strictEqual(picked, 'wakatime');
    });

    test('keeps the chosen cli when neither is installed', async function () {
      if (getCliLocationGlobal(logger, 'hackatime') || getCliLocationGlobal(logger, 'wakatime')) {
        this.skip();
      }
      const d = new Dependencies({}, logger, home);
      d.installCli = (done) => done();
      setCliFlavor('hackatime');
      const picked = await new Promise((resolve) => d.checkAndInstallCli(resolve));
      assert.strictEqual(picked, 'hackatime');
    });
  });
});
