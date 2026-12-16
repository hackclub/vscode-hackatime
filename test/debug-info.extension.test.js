'use strict';

const assert = require('assert');
const os = require('os');
const path = require('path');
const { Hackatime } = require('../out/src/wakatime');

suite('"Hackatime: Copy Debug Information"', function () {
  const harness = (settings) => {
    const h = Object.create(Hackatime.prototype);
    Object.assign(h, {
      extension: { version: '1.2.3' },
      cliChoice: { flavor: 'hackatime', reason: 'rollout at 25%, bucket 7', bucket: 7 },
      dependencies: {
        getCliLocation: () => path.join(os.homedir(), '.wakatime', 'hackatime-cli-linux-amd64'),
        getCliLocationGlobal: () => undefined,
        isCliInstalled: () => false,
      },
      options: {
        getSetting: (_section, key, _internal, cb) => cb({ key, value: settings[key] || '' }),
        getApiUrl: async () => 'https://hackatime.example.com/api/hackatime/v1?api_key=nope',
        getApiKey: async () => 'waka_secret_key',
      },
      isAiTranscriptSyncEnabled: () => false,
      disabled: false,
      lastHeartbeat: 0,
      lastSent: 0,
    });
    return h;
  };

  test('shows hosts only, never keys or proxy credentials', async () => {
    const info = await harness({ proxy: 'https://alice:hunter2@proxy.example:8080' }).debugInfo();
    assert.match(info, /^Hackatime 1\.2\.3$/m);
    assert.match(info, /^CLI: hackatime-cli \(not installed\) \(rollout at 25%, bucket 7\)$/m);
    assert.match(info, /^API URL: hackatime\.example\.com$/m);
    assert.match(info, /^Proxy: proxy\.example:8080$/m);
    assert.match(info, /^CLI path: ~[\\/]\.wakatime[\\/]hackatime-cli-linux-amd64$/m);
    for (const secret of ['waka_secret_key', 'hunter2', 'alice', 'api_key', os.homedir()]) {
      assert.ok(!info.includes(secret), `leaked ${secret}`);
    }
  });

  test('names the cli in use with its version', async () => {
    const { setCliFlavor } = require('../out/src/cli-location');
    const h = harness({});
    h.dependencies.isCliInstalled = () => true;
    h.dependencies.getCliLocation = () => path.join(os.tmpdir(), 'no-such-dir', 'hackatime-cli');
    h.cliVersion = async () => 'v2.28.4';
    h.cliChoice = { flavor: 'wakatime', reason: 'rollout at 25%, bucket 60', bucket: 60 };
    setCliFlavor('wakatime');
    try {
      const info = await h.debugInfo();
      assert.strictEqual(
        info.split('\n')[1],
        'CLI: wakatime-cli v2.28.4 (rollout at 25%, bucket 60)',
      );
    } finally {
      setCliFlavor('hackatime');
    }
  });

  test('works with nothing set up yet', async () => {
    const h = harness({});
    h.dependencies = undefined;
    h.cliChoice = undefined;
    const info = await h.debugInfo();
    assert.match(info, /^Proxy: not set$/m);
    assert.match(info, /^Rollout bucket: unknown$/m);
    assert.match(info, /^Last heartbeat: never$/m);
    assert.match(info, /^CLI: hackatime-cli \(not installed\)$/m);
  });
});
