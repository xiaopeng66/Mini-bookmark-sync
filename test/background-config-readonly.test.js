const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const BG_SOURCE = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const MODULES = [...BG_SOURCE.match(/importScripts\(([\s\S]*?)\);/)[1].matchAll(/'([^']+)'/g)]
  .map(match => match[1]);
const ALARM = 'webdav_bookmark_auto_sync';
const clone = value => JSON.parse(JSON.stringify(value));
const nestedConfig = () => ({
  sync_enabled: true,
  sync_interval: 30,
  auto_sync_next_at: Date.now() + 600000,
  webdav_config: {
    url: 'https://dav.invalid/dav/', username: 'test-user', password: 'test-only',
    filename: '/legacy/custom.xbel'
  }
});

// Run the real background and its modules. Only browser APIs and the sync action
// boundary are faked: no browser, network request, or real sync can run here.
function loadBackground(initial, { existingAlarm = false, failCalibration = false } = {}) {
  const store = clone(initial);
  const writes = [];
  const alarms = new Map(existingAlarm ? [[ALARM, { periodInMinutes: 30 }]] : []);
  const events = { alarm: [], startup: [], installed: [], moved: [], removed: [] };
  const event = name => ({ addListener(fn) { events[name].push(fn); } });
  const tree = [{ id: '0', title: '', children: [
    { id: '1', title: 'Bookmarks bar', children: [
      { id: '10', parentId: '1', title: 'Link', url: 'https://bookmark.invalid/' }
    ] },
    { id: '2', title: 'Other bookmarks', children: [] }
  ] }];
  function storageArea(data, recordedWrites = []) {
    return {
      get(keys, cb) {
        const selected = {};
        const list = keys == null ? Object.keys(data)
          : Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
        for (const key of list) if (Object.hasOwn(data, key)) selected[key] = clone(data[key]);
        if (cb) { cb(selected); return; }
        return Promise.resolve(selected);
      },
      set(patch, cb) {
        recordedWrites.push(clone(patch));
        Object.assign(data, clone(patch));
        if (cb) { cb(); return; }
        return Promise.resolve();
      },
      remove(keys, cb) {
        for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
        if (cb) { cb(); return; }
        return Promise.resolve();
      }
    };
  }
  const fetch = vi.fn(() => { throw new Error('Network is forbidden in background config tests'); });
  const chrome = {
    runtime: {
      lastError: null,
      getManifest: () => ({ version: '0.0.0-test', manifest_version: 3 }),
      onInstalled: event('installed'), onStartup: event('startup'),
      onMessage: { addListener() {} }, sendMessage() {}
    },
    storage: {
      local: storageArea(store, writes), session: storageArea({}),
      onChanged: { addListener() {} }
    },
    action: { setIcon() {}, setBadgeText() {}, setBadgeBackgroundColor() {} },
    alarms: {
      get(name, cb) { cb(alarms.has(name) ? { name, ...alarms.get(name) } : null); },
      create(name, info) { alarms.set(name, clone(info)); },
      clear(name) { alarms.delete(name); },
      onAlarm: event('alarm')
    },
    bookmarks: {
      getTree(cb) { cb(clone(tree)); },
      get(id, cb) {
        const find = nodes => nodes.flatMap(node => [node, ...find(node.children || [])]);
        cb(clone(find(tree).filter(node => node.id === id)));
      },
      onRemoved: event('removed'), onMoved: event('moved')
    }
  };
  const sandbox = {
    chrome, fetch, console: { log() {}, info() {}, debug() {}, warn() {}, error() {} },
    URL, TextEncoder, TextDecoder,
    setTimeout: (...args) => setTimeout(...args), clearTimeout: timer => clearTimeout(timer),
    setInterval: (...args) => setInterval(...args), clearInterval: timer => clearInterval(timer),
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    btoa: value => Buffer.from(value, 'binary').toString('base64'),
    Date, addEventListener() {}
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const file of MODULES) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  const actions = {};
  for (const name of ['uploadBookmarks', 'downloadBookmarks', 'mergeSync']) {
    actions[name] = vi.fn(async () => ({ success: true, stats: { added: 0, removed: 0 } }));
    sandbox.MiniSync.actions[name] = actions[name];
  }
  if (failCalibration) {
    const getLocal = sandbox.MiniSync.storage.getLocal;
    let failed = false;
    sandbox.MiniSync.storage.getLocal = keys => {
      if (!failed && keys.includes('sync_interval') && !keys.includes('auto_sync_next_at')) {
        failed = true;
        return Promise.reject(new Error('calibration storage failure'));
      }
      return getLocal(keys);
    };
  }
  vm.runInContext(BG_SOURCE, sandbox, { filename: 'background.js' });
  return { sandbox, store, writes, alarms, events, actions, fetch, tree };
}

function expectConfigUnchanged(bg, initial) {
  const isConfig = key => key.startsWith('webdav_') || ['sync_enabled', 'sync_interval', 'sync_type'].includes(key);
  expect(bg.writes.flatMap(patch => Object.keys(patch).filter(isConfig))).toEqual([]);
  expect(Object.fromEntries(Object.entries(bg.store).filter(([key]) => isConfig(key))))
    .toEqual(Object.fromEntries(Object.entries(initial).filter(([key]) => isConfig(key))));
  expect(bg.fetch).not.toHaveBeenCalled();
}

const settle = () => vi.advanceTimersByTimeAsync(100);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-02T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('background WebDAV compatibility without read-time migration writes', () => {
  test('nested-only config arms the alarm and is reported consistently without normalization writes', async () => {
    const initial = nestedConfig();
    const bg = loadBackground(initial);
    await settle();
    expect(bg.alarms.get(ALARM)).toEqual({ periodInMinutes: 30 });
    expect(bg.store.auto_sync_report).toMatchObject({ syncEnabled: true, hasUrl: true, interval: 30 });
    expect(await bg.sandbox.describeAutoAlarm()).toMatchObject({ wanted: true, hasUrl: true, exists: true });
    const diagnostic = await bg.sandbox.__MiniSyncDispatchDirect({ action: 'diagnose' });
    expect(diagnostic.webdavUrl).toBe('https://dav.invalid/dav/');
    expect(bg.actions.mergeSync).not.toHaveBeenCalled();
    expectConfigUnchanged(bg, initial);
  });

  test.each([
    ['upload', 'uploadBookmarks'], ['download', 'downloadBookmarks'], ['merge', 'mergeSync']
  ])('scheduled %s recognizes nested-only config and retains the selected mode', async (mode, action) => {
    const initial = { ...nestedConfig(), sync_type: mode };
    const bg = loadBackground(initial);
    await settle();
    await bg.events.alarm[0]({ name: ALARM });
    expect(bg.actions[action]).toHaveBeenCalledTimes(1);
    expect(bg.actions[action]).toHaveBeenCalledWith({ auto: true });
    expect(Object.values(bg.actions).filter(fn => fn.mock.calls.length)).toHaveLength(1);
    expect(bg.store.auto_sync_report.alarm.fireCount).toBe(1);
    expectConfigUnchanged(bg, initial);
  });

  test('overdue nested-only config catches up on wake without writing normalized config', async () => {
    const initial = { ...nestedConfig(), auto_sync_next_at: Date.now() - 1000 };
    const bg = loadBackground(initial);
    await settle();
    expect(bg.actions.mergeSync).toHaveBeenCalledTimes(1);
    expect(bg.actions.mergeSync).toHaveBeenCalledWith({ auto: true });
    expect(bg.store.auto_sync_report.alarm.lastCatchUp).toMatchObject({ ran: true, reason: '到点补跑' });
    expect(bg.store.auto_sync_next_at).toBeGreaterThan(Date.now());
    expectConfigUnchanged(bg, initial);
  });

  test('browser startup accepts nested URL/auth but still owns its sync_enabled setting', async () => {
    const initial = nestedConfig();
    initial.webdav_config.enabled = false;
    const bg = loadBackground(initial);
    await settle();
    expect(bg.actions.mergeSync).not.toHaveBeenCalled();
    await bg.events.startup[0]();
    expect(bg.actions.mergeSync).toHaveBeenCalledTimes(1);
    expect(bg.actions.mergeSync).toHaveBeenCalledWith({ auto: true });
    expect(bg.store.auto_sync_report.alarm.lastStartupSync).toMatchObject({ ran: true });
    expectConfigUnchanged(bg, initial);
  });

  test('an explicitly empty flat URL disables alarms, catch-up, startup and scheduled sync', async () => {
    const initial = { ...nestedConfig(), webdav_url: '', auto_sync_next_at: Date.now() - 1000 };
    const bg = loadBackground(initial, { existingAlarm: true });
    await settle();
    expect(bg.alarms.has(ALARM)).toBe(false);
    expect(bg.store.auto_sync_report.alarm.lastCatchUp).toMatchObject({ ran: false, hasUrl: false });
    await bg.events.startup[0]();
    await bg.events.alarm[0]({ name: ALARM });
    expect(bg.actions.mergeSync).not.toHaveBeenCalled();
    expect(bg.store.auto_sync_report).toMatchObject({ syncEnabled: true, hasUrl: false });
    expect(await bg.sandbox.describeAutoAlarm()).toMatchObject({ wanted: false, hasUrl: false });
    expectConfigUnchanged(bg, initial);
  });

  test.each(['webdav_user', 'webdav_password'])('explicitly empty %s blocks startup instead of reviving nested auth', async key => {
    const initial = { ...nestedConfig(), [key]: '' };
    const bg = loadBackground(initial);
    await settle();
    await bg.events.startup[0]();
    expect(bg.alarms.has(ALARM)).toBe(true); // The ordinary alarm gate still requires only URL + enabled.
    expect(bg.actions.mergeSync).not.toHaveBeenCalled();
    expect(bg.store.auto_sync_report.alarm.lastStartupSync)
      .toMatchObject({ ran: false, configComplete: false, reason: 'WebDAV 配置不完整' });
    expectConfigUnchanged(bg, initial);
  });

  test.each([false, undefined])('nested enabled cannot override sync_enabled=%s', async enabled => {
    const initial = nestedConfig();
    initial.webdav_config.enabled = true;
    if (enabled === undefined) delete initial.sync_enabled;
    else initial.sync_enabled = enabled;
    const bg = loadBackground(initial);
    await settle();
    await bg.events.startup[0]();
    await bg.events.alarm[0]({ name: ALARM });
    expect(bg.alarms.has(ALARM)).toBe(false);
    expect(bg.actions.mergeSync).not.toHaveBeenCalled();
    expect(bg.store.auto_sync_report.alarm.lastStartupSync).toMatchObject({ ran: false, syncEnabled: false });
    expectConfigUnchanged(bg, initial);
  });

  test('populated flat URL/auth still override incomplete nested fields at startup', async () => {
    const initial = {
      ...nestedConfig(), webdav_url: 'https://flat.invalid/', webdav_user: 'flat-user',
      webdav_password: 'test-only',
      webdav_config: { url: '', username: '', password: '' }
    };
    const bg = loadBackground(initial);
    await settle();
    await bg.events.startup[0]();
    expect(bg.actions.mergeSync).toHaveBeenCalledTimes(1);
    expect(bg.actions.mergeSync).toHaveBeenCalledWith({ auto: true });
    const diagnostic = await bg.sandbox.__MiniSyncDispatchDirect({ action: 'diagnose' });
    expect(diagnostic.webdavUrl).toBe('https://flat.invalid/');
    expectConfigUnchanged(bg, initial);
  });

  test('calibration read failure does not prevent nested-only catch-up or its normal report writes', async () => {
    const initial = { ...nestedConfig(), auto_sync_next_at: Date.now() - 1000 };
    const bg = loadBackground(initial, { failCalibration: true });
    await settle();
    expect(bg.actions.mergeSync).toHaveBeenCalledTimes(1);
    expect(bg.actions.mergeSync).toHaveBeenCalledWith({ auto: true });
    expect(bg.store.auto_sync_report.alarm).toMatchObject({ catchUpCount: 1 });
    expect(bg.store.auto_sync_report.alarm.lastError).toContain('ensure: calibration storage failure');
    expectConfigUnchanged(bg, initial);
  });

  test.each([
    ['moved', false], ['removed', false], ['moved', true], ['removed', true]
  ])('%s debounce recognizes nested config and respects flat URL clearing=%s', async (eventName, cleared) => {
    const initial = { ...nestedConfig(), ...(cleared ? { webdav_url: '' } : {}) };
    const bg = loadBackground(initial);
    await settle();
    bg.store.sync_snapshots = { localTree: bg.sandbox.MiniSync.merger.chromeTreeToList(bg.tree) };
    const node = bg.tree[0].children[0].children.pop();
    if (eventName === 'moved') {
      node.parentId = '2';
      bg.tree[0].children[1].children.push(node);
      bg.events.moved[0](node.id, { parentId: '2', oldParentId: '1', index: 0, oldIndex: 0 });
    } else {
      bg.events.removed[0](node.id, { parentId: '1', node });
    }
    await vi.advanceTimersByTimeAsync(3100);
    expect(bg.actions.mergeSync).toHaveBeenCalledTimes(cleared ? 0 : 1);
    expectConfigUnchanged(bg, initial);
  });
});
