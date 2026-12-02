const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const configured = () => ({
  webdav_url: 'https://dav.invalid', webdav_user: 'test-user', webdav_password: 'test-only',
  webdav_bookmark_path: '/bookmarks',
  webdav_config: { url: 'https://dav.invalid', username: 'test-user', password: 'test-only', filename: '/bookmarks/custom.xbel' }
});

function harness(initial = {}, mode = 'callback') {
  const store = JSON.parse(JSON.stringify(initial)), writes = [];
  const chrome = { runtime: { lastError: null }, storage: { local: {
    get(keys, cb) {
      const result = {};
      for (const key of keys) if (Object.hasOwn(store, key)) result[key] = store[key];
      if (mode !== 'promise') cb(result);
      if (mode !== 'callback') return Promise.resolve(result);
    },
    set(patch, cb) {
      writes.push(patch); Object.assign(store, patch);
      if (mode !== 'promise') cb();
      if (mode !== 'callback') return Promise.resolve();
    }
  } } };
  const ctx = {
    chrome, console, URL,
    setTimeout: (...args) => setTimeout(...args), clearTimeout: timer => clearTimeout(timer)
  };
  vm.createContext(ctx);
  for (const file of ['lib/constants.js', 'lib/utils.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), ctx, { filename: file });
  }
  return { store, writes, chrome, utils: ctx.MiniSync.utils };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('configuration storage safety', () => {
  test.each(['callback', 'promise', 'dual'])('%s reads resolve legacy configuration without writing it back', async mode => {
    const initial = { webdav_config: { url: 'https://dav.invalid', username: 'test-user', password: 'test-only', filename: '/legacy/custom.xbel' } };
    const h = harness(initial, mode);
    expect(await h.utils.getWebDAVConfig()).toEqual({
      url: 'https://dav.invalid', username: 'test-user', user: 'test-user', password: 'test-only', filename: '/legacy/custom.xbel'
    });
    expect(h.store).toEqual(initial);
    expect(h.writes).toHaveLength(0);
  });

  test('reading an unconfigured installation does not create empty configuration records', async () => {
    const h = harness();
    expect(await h.utils.getWebDAVConfig()).toMatchObject({ url: '', username: '', password: '' });
    expect(h.store).toEqual({});
    expect(h.writes).toHaveLength(0);
  });

  test('explicit empty fields override nested credentials without modifying either format', async () => {
    const initial = { ...configured(), webdav_password: '', webdav_bookmark_path: '/new' };
    const h = harness(initial);
    expect(await h.utils.getWebDAVConfig()).toMatchObject({ password: '', filename: '/new/custom.xbel' });
    expect(h.store).toEqual(initial);
    expect(h.writes).toHaveLength(0);
  });

  test.each(['callback', 'promise'])('%s read timeout rejects and preserves configuration after a late response', async mode => {
    const h = harness(configured());
    h.chrome.storage.local.get = (keys, cb) => {
      const snapshot = { ...h.store };
      if (mode === 'promise') return new Promise(resolve => setTimeout(() => resolve(snapshot), 3250));
      setTimeout(() => cb(snapshot), 3250);
    };
    const outcome = h.utils.getWebDAVConfig().then(value => ({ value }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(3000);
    expect((await outcome).error?.message).toMatch(/storage.*read.*timed out/i);
    await vi.advanceTimersByTimeAsync(250);
    expect(h.store).toEqual(configured());
    expect(h.writes).toHaveLength(0);
  });

  test('a stale empty read cannot overwrite configuration saved while it was pending', async () => {
    const h = harness();
    let respond;
    h.chrome.storage.local.get = (keys, cb) => { respond = cb; };
    const result = h.utils.getWebDAVConfig();
    await h.utils.writeLocalKeys(configured());
    respond({});
    await result;
    expect(h.store).toEqual(configured());
    expect(h.writes).toHaveLength(1);
  });

  test('a stale populated read cannot overwrite a changed endpoint', async () => {
    const h = harness({ webdav_config: configured().webdav_config });
    const snapshot = JSON.parse(JSON.stringify(h.store));
    let respond;
    h.chrome.storage.local.get = (keys, cb) => { respond = cb; };
    const result = h.utils.getWebDAVConfig();
    await h.utils.writeLocalKeys({ webdav_url: 'https://new.invalid' });
    respond(snapshot);
    await result;
    expect(h.store.webdav_url).toBe('https://new.invalid');
    expect(h.writes).toHaveLength(1);
  });

  test('explicit storage read errors reject without writing configuration', async () => {
    const h = harness(configured());
    h.chrome.storage.local.get = (keys, cb) => {
      h.chrome.runtime.lastError = { message: 'read failed' };
      cb(); h.chrome.runtime.lastError = null;
    };
    await expect(h.utils.getWebDAVConfig()).rejects.toThrow('read failed');
    expect(h.store).toEqual(configured());
    expect(h.writes).toHaveLength(0);
  });

  test.each(['callback', 'promise', 'dual'])('%s explicit writes preserve the save API', async mode => {
    const h = harness({}, mode);
    await h.utils.writeLocalKeys(configured());
    expect(h.store).toEqual(configured());
    expect(h.writes).toHaveLength(1);
  });

  test.each(['callback', 'promise'])('%s write timeout does not report an unconfirmed save as successful', async mode => {
    const h = harness(configured());
    h.chrome.storage.local.set = () => mode === 'promise' ? new Promise(() => {}) : undefined;
    const outcome = h.utils.writeLocalKeys({ webdav_url: 'https://new.invalid' })
      .then(value => ({ value }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(3000);
    expect((await outcome).error?.message).toMatch(/storage.*write.*timed out/i);
    expect(h.store).toEqual(configured());
  });
});
