'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const BACKGROUND_SOURCE = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const STORAGE_KEY = 'ramOptimizerSettings';
const GiB = 1024 ** 3;
const MINUTE = 60 * 1000;

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createGate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function makeTab(overrides = {}) {
  return {
    id: 1,
    url: 'https://example.com/',
    title: 'Example',
    active: false,
    pinned: false,
    audible: false,
    discarded: false,
    autoDiscardable: true,
    status: 'complete',
    groupId: -1,
    highlighted: false,
    lastAccessed: Date.now() - 2 * 60 * MINUTE,
    ...overrides
  };
}

/**
 * Loads the real background service worker in a VM with a minimal Chrome mock.
 * Messages go through the production onMessage listener, so the tests cover the
 * same path the popup and options page use.
 */
function createHarness({
  tabs = [],
  settings,
  memory = { capacity: 16 * GiB, availableCapacity: 8 * GiB },
  discardGate = null,
  onDiscard = null,
  onGet = null
} = {}) {
  const store = new Map();
  if (settings) store.set(STORAGE_KEY, plain(settings));

  const discardCalls = [];
  let messageListener = null;

  const chrome = {
    storage: {
      local: {
        async get(key) {
          if (typeof key === 'string') {
            if (!store.has(key)) return {};
            return { [key]: plain(store.get(key)) };
          }
          return {};
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) {
            store.set(key, plain(value));
          }
        }
      }
    },
    system: {
      memory: {
        async getInfo() {
          return plain(memory);
        }
      }
    },
    tabs: {
      async query(queryInfo = {}) {
        let matches = tabs;
        if (queryInfo.active) matches = matches.filter((tab) => tab.active);
        return plain(matches);
      },
      async get(id) {
        const target = tabs.find((tab) => tab.id === id);
        if (!target) throw new Error(`No tab with id ${id}.`);
        if (onGet) onGet(id);
        return plain(target);
      },
      async discard(id) {
        discardCalls.push(id);
        if (onDiscard) onDiscard(id);
        if (discardGate) await discardGate.promise;

        const target = tabs.find((tab) => tab.id === id);
        if (!target) throw new Error(`No tab with id ${id}.`);
        // Chromium reports an error when the tab is already discarded.
        if (target.discarded) throw new Error(`Cannot discard tab ${id}.`);

        target.discarded = true;
        target.status = 'unloaded';
        return plain(target);
      },
      onRemoved: { addListener() {} },
      onActivated: { addListener() {} }
    },
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {}
    },
    alarms: {
      async create() {},
      onAlarm: { addListener() {} }
    },
    commands: {
      onCommand: { addListener() {} }
    },
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(listener) {
          messageListener = listener;
        }
      },
      async openOptionsPage() {}
    }
  };

  const context = vm.createContext({
    chrome,
    console,
    URL,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Map,
    Set,
    Promise,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(BACKGROUND_SOURCE, context, { filename: 'background.js' });

  function send(message) {
    return new Promise((resolve, reject) => {
      if (!messageListener) {
        reject(new Error('background.js did not register an onMessage listener'));
        return;
      }

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Timed out handling ${message.type}`));
        }
      }, 2000);

      const returned = messageListener(message, {}, (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(plain(response));
      });

      if (returned !== true) {
        settled = true;
        clearTimeout(timer);
        reject(new Error('onMessage listener did not keep the response channel open'));
      }
    });
  }

  return { chrome, store, tabs, discardCalls, send };
}

test('manual optimization only unloads old, unprotected background tabs', async () => {
  const tabs = [
    makeTab({ id: 1, url: 'https://active.test/', active: true }),
    makeTab({ id: 2, url: 'https://pinned.test/', pinned: true }),
    makeTab({ id: 3, url: 'https://audible.test/', audible: true }),
    makeTab({ id: 4, url: 'https://loading.test/', status: 'loading' }),
    makeTab({ id: 5, url: 'https://discarded.test/', discarded: true }),
    makeTab({ id: 6, url: 'chrome://settings/' }),
    makeTab({ id: 7, url: 'https://protected.test/' }),
    makeTab({ id: 8, url: 'https://safe.test/' }),
    makeTab({ id: 9, url: 'https://safe2.test/' }),
    makeTab({ id: 10, url: 'https://young.test/', lastAccessed: Date.now() - 10 * MINUTE })
  ];

  const harness = createHarness({
    tabs,
    settings: { mode: 'smart', protectedHosts: ['protected.test'] }
  });

  const response = await harness.send({ type: 'RUN_OPTIMIZATION' });
  assert.equal(response.ok, true);
  assert.equal(response.discarded.length, 2);
  assert.deepEqual(harness.discardCalls.slice().sort((a, b) => a - b), [8, 9]);

  const dashboard = await harness.send({ type: 'GET_DASHBOARD' });
  assert.equal(dashboard.data.settings.stats.tabsDiscarded, 2);
  assert.equal(dashboard.data.settings.stats.manualRuns, 1);
  assert.equal(dashboard.data.settings.stats.cycles, 0);
});

test('a tab that becomes audible after scoring is not discarded', async () => {
  const target = makeTab({ id: 1, url: 'https://quiet.test/' });
  const harness = createHarness({
    tabs: [target],
    settings: { mode: 'smart' },
    onGet: (id) => {
      if (id === 1) target.audible = true;
    }
  });

  const response = await harness.send({ type: 'RUN_OPTIMIZATION' });
  assert.equal(response.ok, true);
  assert.equal(response.discarded.length, 0);
  assert.deepEqual(harness.discardCalls, []);

  const dashboard = await harness.send({ type: 'GET_DASHBOARD' });
  assert.equal(dashboard.data.settings.stats.tabsDiscarded, 0);
  assert.equal(dashboard.data.settings.stats.manualRuns, 1);
});

test('a settings change made while a run is in flight is not overwritten', async () => {
  const gate = createGate();
  let markDiscardStarted;
  const discardStarted = new Promise((resolve) => {
    markDiscardStarted = resolve;
  });

  const harness = createHarness({
    tabs: [makeTab({ id: 1, url: 'https://safe.test/' })],
    settings: { mode: 'smart', protectedHosts: [] },
    discardGate: gate,
    onDiscard: markDiscardStarted
  });

  const run = harness.send({ type: 'RUN_OPTIMIZATION' });
  await discardStarted;

  const modeResponse = await harness.send({ type: 'SET_MODE', mode: 'balanced' });
  assert.equal(modeResponse.ok, true);
  const protectResponse = await harness.send({ type: 'PROTECT_HOST', host: 'example.org' });
  assert.equal(protectResponse.ok, true);

  gate.release();
  const result = await run;
  assert.equal(result.ok, true);

  const dashboard = await harness.send({ type: 'GET_DASHBOARD' });
  assert.equal(dashboard.data.settings.mode, 'balanced');
  assert.deepEqual(dashboard.data.settings.protectedHosts, ['example.org']);
});

test('resetting statistics during a run is not resurrected by the run', async () => {
  const gate = createGate();
  let markDiscardStarted;
  const discardStarted = new Promise((resolve) => {
    markDiscardStarted = resolve;
  });

  const harness = createHarness({
    tabs: [makeTab({ id: 1, url: 'https://safe.test/' })],
    settings: {
      mode: 'smart',
      stats: { cycles: 7, tabsDiscarded: 5, manualRuns: 2 }
    },
    discardGate: gate,
    onDiscard: markDiscardStarted
  });

  const run = harness.send({ type: 'RUN_OPTIMIZATION' });
  await discardStarted;
  const reset = await harness.send({ type: 'RESET_STATS' });
  assert.equal(reset.ok, true);

  gate.release();
  await run;

  const dashboard = await harness.send({ type: 'GET_DASHBOARD' });
  assert.equal(dashboard.data.settings.stats.tabsDiscarded, 1);
  assert.equal(dashboard.data.settings.stats.manualRuns, 1);
  assert.equal(dashboard.data.settings.stats.cycles, 0);
});

test('concurrent optimizations are serialized and discard a tab once', async () => {
  const gate = createGate();
  let markDiscardStarted;
  const discardStarted = new Promise((resolve) => {
    markDiscardStarted = resolve;
  });

  const harness = createHarness({
    tabs: [makeTab({ id: 1, url: 'https://safe.test/' })],
    settings: { mode: 'smart' },
    discardGate: gate,
    onDiscard: markDiscardStarted
  });

  const first = harness.send({ type: 'RUN_OPTIMIZATION' });
  await discardStarted;

  const second = harness.send({ type: 'RUN_OPTIMIZATION' });
  await new Promise((resolve) => setTimeout(resolve, 25));

  gate.release();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.ok, true);
  assert.equal(secondResult.ok, true);
  assert.equal(harness.discardCalls.length, 1);

  const dashboard = await harness.send({ type: 'GET_DASHBOARD' });
  assert.equal(dashboard.data.settings.stats.tabsDiscarded, 1);
  assert.equal(dashboard.data.settings.stats.manualRuns, 2);
});

test('duplicate sleeper keeps active and protected copies', async () => {
  const now = Date.now();
  const tabs = [
    makeTab({ id: 1, url: 'https://dup.test/', active: true, lastAccessed: now - 1 * MINUTE }),
    makeTab({ id: 2, url: 'https://dup.test/', lastAccessed: now - 2 * MINUTE }),
    makeTab({ id: 3, url: 'https://dup.test/', pinned: true, lastAccessed: now - 3 * MINUTE }),
    makeTab({ id: 4, url: 'https://unique.test/', lastAccessed: now - 4 * MINUTE })
  ];

  const harness = createHarness({ tabs, settings: { mode: 'smart' } });
  const response = await harness.send({ type: 'SLEEP_DUPLICATES' });
  assert.equal(response.ok, true);
  assert.equal(response.discarded, 1);
  assert.deepEqual(harness.discardCalls, [2]);

  const dashboard = await harness.send({ type: 'GET_DASHBOARD' });
  assert.equal(dashboard.data.settings.stats.tabsDiscarded, 1);
  assert.equal(dashboard.data.settings.lastResult.reason, 'duplicates');
});

test('concurrent protection requests both survive', async () => {
  const harness = createHarness({ settings: { protectedHosts: [] } });

  const [first, second] = await Promise.all([
    harness.send({ type: 'PROTECT_HOST', host: 'alpha.test' }),
    harness.send({ type: 'PROTECT_HOST', host: 'beta.test' })
  ]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);

  const dashboard = await harness.send({ type: 'GET_DASHBOARD' });
  assert.deepEqual(dashboard.data.settings.protectedHosts, ['alpha.test', 'beta.test']);
});

test('a tab used again after scoring is not discarded', async () => {
  const target = makeTab({
    id: 1,
    url: 'https://reused.test/',
    lastAccessed: Date.now() - 3 * 60 * MINUTE
  });
  const harness = createHarness({
    tabs: [target],
    settings: { mode: 'smart' },
    onGet: (id) => {
      if (id === 1) target.lastAccessed = Date.now();
    }
  });

  const response = await harness.send({ type: 'RUN_OPTIMIZATION' });
  assert.equal(response.ok, true);
  assert.equal(response.discarded.length, 0);
  assert.deepEqual(harness.discardCalls, []);
});

test('protecting a site during a run skips its later candidates', async () => {
  const gate = createGate();
  let markDiscardStarted;
  const discardStarted = new Promise((resolve) => {
    markDiscardStarted = resolve;
  });

  const tabs = [
    makeTab({ id: 1, url: 'https://first.test/', lastAccessed: Date.now() - 4 * 60 * MINUTE }),
    makeTab({ id: 2, url: 'https://second.test/', lastAccessed: Date.now() - 3 * 60 * MINUTE })
  ];
  const harness = createHarness({
    tabs,
    settings: { mode: 'smart', protectedHosts: [] },
    discardGate: gate,
    onDiscard: (id) => {
      if (id === 1) markDiscardStarted();
    }
  });

  const run = harness.send({ type: 'RUN_OPTIMIZATION' });
  await discardStarted;
  const protect = await harness.send({ type: 'PROTECT_HOST', host: 'second.test' });
  assert.equal(protect.ok, true);
  gate.release();

  const result = await run;
  assert.equal(result.discarded.length, 1);
  assert.deepEqual(harness.discardCalls, [1]);

  const dashboard = await harness.send({ type: 'GET_DASHBOARD' });
  assert.deepEqual(dashboard.data.settings.protectedHosts, ['second.test']);
});

test('duplicate cleanup rechecks protection before each discard', async () => {
  const now = Date.now();
  const gate = createGate();
  let markDiscardStarted;
  const discardStarted = new Promise((resolve) => {
    markDiscardStarted = resolve;
  });

  const tabs = [
    makeTab({ id: 1, url: 'https://dup.test/', lastAccessed: now - 1 * MINUTE }),
    makeTab({ id: 2, url: 'https://dup.test/', lastAccessed: now - 2 * MINUTE }),
    makeTab({ id: 3, url: 'https://dup.test/', lastAccessed: now - 3 * MINUTE })
  ];
  const harness = createHarness({
    tabs,
    settings: { mode: 'smart', protectedHosts: [] },
    discardGate: gate,
    onDiscard: (id) => {
      if (id === 2) markDiscardStarted();
    }
  });

  const run = harness.send({ type: 'SLEEP_DUPLICATES' });
  await discardStarted;
  const protect = await harness.send({ type: 'PROTECT_HOST', host: 'dup.test' });
  assert.equal(protect.ok, true);
  gate.release();

  const result = await run;
  assert.equal(result.discarded, 1);
  assert.deepEqual(harness.discardCalls, [2]);
});

test('duplicate cleanup keeps a copy loaded when the keeper closes', async () => {
  const now = Date.now();
  const tabs = [
    makeTab({ id: 1, url: 'https://dup.test/', lastAccessed: now - 1 * MINUTE }),
    makeTab({ id: 2, url: 'https://dup.test/', lastAccessed: now - 2 * MINUTE }),
    makeTab({ id: 3, url: 'https://dup.test/', lastAccessed: now - 3 * MINUTE })
  ];
  const harness = createHarness({
    tabs,
    settings: { mode: 'smart' },
    onDiscard: (id) => {
      if (id === 2) {
        const keeper = tabs.findIndex((tab) => tab.id === 1);
        if (keeper >= 0) tabs.splice(keeper, 1);
      }
    }
  });

  const result = await harness.send({ type: 'SLEEP_DUPLICATES' });
  assert.equal(result.discarded, 1);
  assert.deepEqual(harness.discardCalls, [2]);
});

test('manifest requires the first Chrome version with Tab.lastAccessed', () => {
  assert.ok(
    Number(MANIFEST.minimum_chrome_version) >= 121,
    'Tab.lastAccessed was added in Chrome 121; older versions never unload anything.'
  );
});
