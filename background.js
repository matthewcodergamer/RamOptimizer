const STORAGE_KEY = 'ramOptimizerSettings';
const ALARM_NAME = 'ram-optimizer-memory-check';

const DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'smart',
  protectedHosts: [],
  stats: {
    cycles: 0,
    tabsDiscarded: 0,
    manualRuns: 0
  },
  lastResult: null
});

const MODES = Object.freeze({
  balanced: {
    label: 'Balanced',
    triggerPercent: 88,
    minimumAgeMinutes: 180,
    maxPerCycle: 3
  },
  smart: {
    label: 'Smart',
    triggerPercent: 82,
    minimumAgeMinutes: 60,
    maxPerCycle: 6
  },
  maximum: {
    label: 'Maximum Saver',
    triggerPercent: 75,
    minimumAgeMinutes: 20,
    maxPerCycle: 10
  }
});

function normalizeSettings(value) {
  const raw = value && typeof value === 'object' ? value : {};
  const stats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};

  return {
    ...DEFAULTS,
    ...raw,
    mode: MODES[raw.mode] ? raw.mode : DEFAULTS.mode,
    protectedHosts: Array.isArray(raw.protectedHosts)
      ? [...new Set(raw.protectedHosts.map(normalizeHost).filter(Boolean))]
      : [],
    stats: {
      ...DEFAULTS.stats,
      ...stats
    }
  };
}

async function getSettings() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  return normalizeSettings(stored[STORAGE_KEY]);
}

let settingsWriteChain = Promise.resolve();

// Serialize read-modify-write updates so concurrent actions cannot overwrite
// each other with a stale settings or statistics snapshot.
function updateSettings(mutator) {
  const operation = settingsWriteChain.then(async () => {
    const current = await getSettings();
    const next = normalizeSettings(await mutator(current));
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
    return next;
  });

  settingsWriteChain = operation.then(
    () => undefined,
    () => undefined
  );

  return operation;
}

async function patchSettings(patch) {
  return updateSettings((current) => ({ ...current, ...patch }));
}

function normalizeHost(input) {
  if (!input || typeof input !== 'string') return '';
  let value = input.trim().toLowerCase();
  if (!value) return '';

  try {
    if (value.includes('://')) value = new URL(value).hostname;
  } catch (_) {
    return '';
  }

  value = value.replace(/^www\./, '').replace(/^\.+|\.+$/g, '');
  if (!value || value.includes('/') || value.includes(' ')) return '';
  return value;
}

function hostFromUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return normalizeHost(parsed.hostname);
  } catch (_) {
    return '';
  }
}

function hostIsProtected(host, protectedHosts) {
  if (!host) return false;
  return protectedHosts.some((saved) => host === saved || host.endsWith(`.${saved}`));
}

function isNeverDiscard(tab, settings) {
  const host = hostFromUrl(tab.url || tab.pendingUrl || '');

  return Boolean(
    tab.active ||
      tab.pinned ||
      tab.audible ||
      tab.discarded ||
      tab.autoDiscardable === false ||
      tab.status === 'loading' ||
      !host ||
      hostIsProtected(host, settings.protectedHosts)
  );
}

function ageMinutes(tab) {
  const lastAccessed = Number(tab.lastAccessed);
  if (!Number.isFinite(lastAccessed) || lastAccessed <= 0) return 0;
  return Math.max(0, (Date.now() - lastAccessed) / 60000);
}

function pressureLabel(usedPercent) {
  if (usedPercent >= 92) return 'critical';
  if (usedPercent >= 84) return 'high';
  if (usedPercent >= 74) return 'moderate';
  return 'healthy';
}

async function getMemorySnapshot() {
  const info = await chrome.system.memory.getInfo();
  const capacity = Number(info.capacity || 0);
  const available = Number(info.availableCapacity || 0);
  const used = Math.max(0, capacity - available);
  const usedPercent = capacity > 0 ? Math.round((used / capacity) * 1000) / 10 : 0;

  return {
    capacity,
    available,
    used,
    usedPercent,
    pressure: pressureLabel(usedPercent)
  };
}

async function getTabsSnapshot(settings) {
  const tabs = await chrome.tabs.query({});
  let protectedCount = 0;
  let eligibleCount = 0;

  for (const tab of tabs) {
    if (isNeverDiscard(tab, settings)) protectedCount += 1;
    else eligibleCount += 1;
  }

  return {
    total: tabs.length,
    active: tabs.filter((tab) => tab.active).length,
    discarded: tabs.filter((tab) => tab.discarded).length,
    protected: protectedCount,
    eligible: eligibleCount
  };
}

function candidateScore(tab, duplicateUrls) {
  const age = ageMinutes(tab);
  let score = Math.min(age, 720);

  if (duplicateUrls.has(tab.url)) score += 90;
  if (typeof tab.groupId === 'number' && tab.groupId >= 0) score -= 25;
  if (tab.highlighted) score -= 20;

  return score;
}

async function buildCandidates(settings, manual = false) {
  const tabs = await chrome.tabs.query({});
  const mode = MODES[settings.mode];
  const frequency = new Map();

  for (const tab of tabs) {
    if (tab.url) frequency.set(tab.url, (frequency.get(tab.url) || 0) + 1);
  }

  const duplicateUrls = new Set(
    [...frequency.entries()].filter(([, count]) => count > 1).map(([url]) => url)
  );

  const minimumAge = manual ? Math.min(mode.minimumAgeMinutes, 30) : mode.minimumAgeMinutes;

  return tabs
    .filter((tab) => !isNeverDiscard(tab, settings))
    .filter((tab) => ageMinutes(tab) >= minimumAge)
    .map((tab) => ({
      tab,
      score: candidateScore(tab, duplicateUrls),
      ageMinutes: Math.round(ageMinutes(tab))
    }))
    .sort((a, b) => b.score - a.score);
}

function chooseDiscardCount(memory, mode, manual, candidateCount) {
  if (!candidateCount) return 0;
  if (manual) return Math.min(mode.maxPerCycle, candidateCount);
  if (memory.usedPercent < mode.triggerPercent) return 0;

  const pressureOverage = Math.max(0, memory.usedPercent - mode.triggerPercent);
  const desired = 1 + Math.floor(pressureOverage / 3);
  return Math.min(Math.max(1, desired), mode.maxPerCycle, candidateCount);
}

let operationChain = Promise.resolve();

// Tab scans and discards are multi-step. Running two cycles at once makes both
// act on the same stale tab list, so queue every destructive operation.
function runExclusive(operation) {
  const result = operationChain.then(operation, operation);
  operationChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

async function discardCandidates(candidates, count, { manual = false, usedPercent = 0 } = {}) {
  const discarded = [];

  for (const candidate of candidates.slice(0, count)) {
    try {
      // Re-read the tab and settings immediately before unloading it. A tab can
      // become audible, pinned, active, navigate to a protected host, or be used
      // while the scan runs, and settings can change mid-run. The tabs API only
      // promises to refuse active and already-discarded tabs, so every safety
      // condition is verified again here.
      const tab = await chrome.tabs.get(candidate.tab.id);
      const liveSettings = await getSettings();
      const liveMode = MODES[liveSettings.mode];

      if (!manual && (!liveSettings.enabled || usedPercent < liveMode.triggerPercent)) break;
      if (isNeverDiscard(tab, liveSettings)) continue;

      const minimumAge = manual
        ? Math.min(liveMode.minimumAgeMinutes, 30)
        : liveMode.minimumAgeMinutes;
      if (ageMinutes(tab) < minimumAge) continue;

      const result = await chrome.tabs.discard(tab.id);
      if (result?.discarded) {
        discarded.push({
          id: tab.id,
          title: tab.title || 'Inactive tab',
          host: hostFromUrl(tab.url || ''),
          ageMinutes: Math.round(ageMinutes(tab))
        });
      }
    } catch (_) {
      // Tabs can become active/close between scoring and discard. Skip safely.
    }
  }

  return discarded;
}

async function recordOptimization({ manual, discarded, result }) {
  // Re-read settings at write time. The user may have changed the mode, added
  // a protected site, or reset stats while this cycle was scanning tabs.
  return updateSettings((current) => ({
    ...current,
    stats: {
      ...current.stats,
      cycles: current.stats.cycles + (manual ? 0 : 1),
      manualRuns: current.stats.manualRuns + (manual ? 1 : 0),
      tabsDiscarded: current.stats.tabsDiscarded + discarded
    },
    lastResult: result
  }));
}

async function runOptimization(options = {}) {
  return runExclusive(() => optimizeNow(options));
}

async function optimizeNow({ manual = false, reason = 'automatic' } = {}) {
  const settings = await getSettings();
  const memory = await getMemorySnapshot();
  const mode = MODES[settings.mode];

  if (!settings.enabled && !manual) {
    return { ok: true, skipped: true, skipReason: 'disabled', memory, discarded: [] };
  }

  const candidates = await buildCandidates(settings, manual);
  const discardCount = chooseDiscardCount(memory, mode, manual, candidates.length);

  if (discardCount === 0) {
    const result = {
      timestamp: Date.now(),
      reason,
      discarded: 0,
      beforeUsedPercent: memory.usedPercent,
      message: memory.usedPercent < mode.triggerPercent && !manual
        ? 'Memory pressure is below the current trigger.'
        : 'No safe inactive tabs are old enough to unload.'
    };

    await recordOptimization({ manual, discarded: 0, result });
    return { ok: true, memory, discarded: [], result };
  }

  const discarded = await discardCandidates(candidates, discardCount, {
    manual,
    usedPercent: memory.usedPercent
  });
  const result = {
    timestamp: Date.now(),
    reason,
    discarded: discarded.length,
    beforeUsedPercent: memory.usedPercent,
    message: discarded.length
      ? `${discarded.length} inactive ${discarded.length === 1 ? 'tab was' : 'tabs were'} unloaded.`
      : 'Chrome kept all candidate tabs active.'
  };

  await recordOptimization({ manual, discarded: discarded.length, result });
  return { ok: true, memory, discarded, result };
}

async function sleepDuplicateTabs() {
  return runExclusive(sleepDuplicateTabsNow);
}

async function sleepDuplicateTabsNow() {
  const settings = await getSettings();
  const tabs = await chrome.tabs.query({});
  const buckets = new Map();

  // Group every normal web tab first so an active or pinned copy can serve as
  // the keeper while older safe copies are still eligible to be unloaded.
  for (const tab of tabs) {
    const host = hostFromUrl(tab.url || '');
    if (!tab.url || !host) continue;
    if (!buckets.has(tab.url)) buckets.set(tab.url, []);
    buckets.get(tab.url).push(tab);
  }

  const plans = [];
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;

    bucket.sort((a, b) => {
      const aProtected = isNeverDiscard(a, settings) ? 1 : 0;
      const bProtected = isNeverDiscard(b, settings) ? 1 : 0;
      if (aProtected !== bProtected) return bProtected - aProtected;
      return Number(b.lastAccessed || 0) - Number(a.lastAccessed || 0);
    });

    const [keeper, ...rest] = bucket;
    const duplicates = rest
      .filter((tab) => !isNeverDiscard(tab, settings))
      .map((tab) => ({ id: tab.id, url: tab.url }));
    if (duplicates.length) {
      plans.push({ keeperId: keeper.id, url: keeper.url, duplicates });
    }
  }

  let discarded = 0;
  for (const plan of plans) {
    let keeperId = plan.keeperId;

    for (const duplicate of plan.duplicates) {
      try {
        // Settings and tab state can change while earlier duplicates are being
        // unloaded, so re-check both for every candidate.
        const liveSettings = await getSettings();
        const tab = await chrome.tabs.get(duplicate.id);
        if (!tab.url || tab.url !== plan.url) continue;
        if (isNeverDiscard(tab, liveSettings)) continue;

        // Keep at least one loaded copy of the URL. If the original keeper
        // closed or navigated away, this candidate becomes the new keeper.
        let keeperAlive = false;
        try {
          const keeper = await chrome.tabs.get(keeperId);
          keeperAlive = keeper.url === plan.url && !keeper.discarded;
        } catch (_) {}
        if (!keeperAlive) {
          keeperId = tab.id;
          continue;
        }

        const result = await chrome.tabs.discard(tab.id);
        if (result?.discarded) discarded += 1;
      } catch (_) {}
    }
  }

  if (discarded) {
    await updateSettings((current) => ({
      ...current,
      stats: {
        ...current.stats,
        tabsDiscarded: current.stats.tabsDiscarded + discarded
      },
      lastResult: {
        timestamp: Date.now(),
        reason: 'duplicates',
        discarded,
        message: `${discarded} duplicate ${discarded === 1 ? 'tab was' : 'tabs were'} unloaded.`
      }
    }));
  }

  return { ok: true, discarded };
}

async function getDashboard() {
  const settings = await getSettings();
  const [memory, tabs, activeTabs] = await Promise.all([
    getMemorySnapshot(),
    getTabsSnapshot(settings),
    chrome.tabs.query({ active: true, currentWindow: true })
  ]);

  const active = activeTabs[0];
  const currentHost = hostFromUrl(active?.url || '');

  return {
    settings,
    modeConfig: MODES[settings.mode],
    memory,
    tabs,
    currentSite: {
      host: currentHost,
      protected: hostIsProtected(currentHost, settings.protectedHosts)
    }
  };
}

async function setBadgeFromMemory() {
  try {
    const settings = await getSettings();
    if (!settings.enabled) {
      await chrome.action.setBadgeText({ text: 'OFF' });
      await chrome.action.setBadgeBackgroundColor({ color: '#6b7280' });
      return;
    }

    const memory = await getMemorySnapshot();
    if (memory.pressure === 'critical') {
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setBadgeBackgroundColor({ color: '#b42318' });
    } else if (memory.pressure === 'high') {
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setBadgeBackgroundColor({ color: '#b54708' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (_) {}
}

async function ensureInitialized() {
  await updateSettings((current) => current);
  await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 2 });
  await setBadgeFromMemory();
}

chrome.runtime.onInstalled.addListener(() => {
  ensureInitialized();
});

chrome.runtime.onStartup.addListener(() => {
  ensureInitialized();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  runOptimization({ reason: 'memory-pressure-check' })
    .catch(() => null)
    .finally(() => setBadgeFromMemory());
});

chrome.commands.onCommand.addListener((command) => {
  if (command === 'optimize-now') {
    runOptimization({ manual: true, reason: 'keyboard-shortcut' })
      .catch(() => null)
      .finally(() => setBadgeFromMemory());
  }
});

chrome.tabs.onRemoved.addListener(() => setBadgeFromMemory());
chrome.tabs.onActivated.addListener(() => setBadgeFromMemory());

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case 'GET_DASHBOARD':
        return { ok: true, data: await getDashboard() };

      case 'RUN_OPTIMIZATION':
        return await runOptimization({ manual: true, reason: 'manual' });

      case 'SET_ENABLED': {
        const settings = await patchSettings({ enabled: Boolean(message.enabled) });
        await setBadgeFromMemory();
        return { ok: true, settings };
      }

      case 'SET_MODE': {
        if (!MODES[message.mode]) throw new Error('Unknown optimizer mode.');
        const settings = await patchSettings({ mode: message.mode });
        return { ok: true, settings };
      }

      case 'PROTECT_HOST': {
        const host = normalizeHost(message.host);
        if (!host) throw new Error('Enter a valid website hostname.');
        return {
          ok: true,
          settings: await updateSettings((current) => ({
            ...current,
            protectedHosts: [...new Set([...current.protectedHosts, host])].sort()
          }))
        };
      }

      case 'UNPROTECT_HOST': {
        const host = normalizeHost(message.host);
        return {
          ok: true,
          settings: await updateSettings((current) => ({
            ...current,
            protectedHosts: current.protectedHosts.filter((saved) => saved !== host)
          }))
        };
      }

      case 'SLEEP_DUPLICATES':
        return await sleepDuplicateTabs();

      case 'RESET_STATS':
        return {
          ok: true,
          settings: await updateSettings((current) => ({
            ...current,
            stats: { ...DEFAULTS.stats },
            lastResult: null
          }))
        };

      default:
        return { ok: false, error: 'Unknown request.' };
    }
  })()
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: error?.message || 'RamOptimizer error.' }));

  return true;
});
