const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const popup = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
function section(start, end) {
  const a = popup.indexOf(start), b = popup.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error('Popup section not found: ' + start);
  return popup.slice(a, b);
}
const legacy = () => ({ webdav_config: {
  url: 'https://dav.invalid/base', username: 'test-user', password: 'test-only', filename: '/custom/own.xbel'
} });
function harness(initial = legacy()) {
  const state = structuredClone(initial), writes = [], messages = [], elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      const flags = new Set();
      elements.set(id, { value: '', checked: false, disabled: false, innerText: '', textContent: '', classList: {
        add(...names) { names.forEach(name => flags.add(name)); },
        remove(...names) { names.forEach(name => flags.delete(name)); },
        contains(name) { return flags.has(name); }
      } });
    }
    return elements.get(id);
  }
  const local = {
    async get(keys) { return Object.fromEntries(keys.filter(key => Object.hasOwn(state, key)).map(key => [key, structuredClone(state[key])])); },
    async set(patch) { writes.push(structuredClone(patch)); Object.assign(state, structuredClone(patch)); }
  };
  const ctx = {
    console, URL, setTimeout, clearTimeout,
    chrome: { storage: { local }, runtime: { lastError: null, async sendMessage(message) { messages.push(structuredClone(message)); return { ok: false }; } } },
    document: { getElementById: element },
    parseHost: url => url ? new URL(url).host : '',
    renderLastSync() {}, renderAutoSync() {}, renderBadge() {}, updateHomeStatus() {}, syncEndpointsFromCloud() {},
    DRAFT_KEY: 'webdav_config_draft', draftDiffersFromSaved: () => false,
    updateInsecureUrlHint() {}, updateDirtyUI() {}, setConfigStatus() {}, clearDraft: async () => {}, clearConfigBtn: {},
    openConfirm: async () => null,
    sanitizeFolderPathInput: value => ({ path: value, corrected: false })
  };
  for (const name of ['homeCard', 'emptyHero', 'footerRow', 'uploadBtn', 'downloadBtn', 'syncBtn', 'domainText', 'subInfo',
    'syncEnabledCb', 'intervalSelect', 'syncTypeSelect', 'syncOptions']) ctx[name] = element(name);
  vm.createContext(ctx);
  for (const file of ['lib/constants.js', 'lib/utils.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), ctx, { filename: file });
  }
  const run = code => vm.runInContext(code, ctx, { filename: 'popup.js' });
  return { ctx, state, writes, messages, element, run };
}

describe('popup legacy configuration without migration writes', () => {
  test.each([false, true])('home recognizes nested configuration and honors explicit empty URL: %s', async cleared => {
    const initial = cleared ? { ...legacy(), webdav_url: '' } : legacy();
    const h = harness(initial);
    h.run(section('function renderHome(cfg)', 'function setStatus('));
    h.run(section('async function loadAll()', '// ========== 配置表单草稿'));
    await h.ctx.loadAll();
    expect(h.ctx.homeCard.classList.contains('hide')).toBe(cleared);
    expect(h.ctx.syncBtn.disabled).toBe(cleared);
    if (!cleared) expect(h.ctx.subInfo.innerText).toBe('test-user@dav.invalid');
    expect(h.state).toEqual(initial);
    expect(h.writes).toHaveLength(0);
  });

  test('opening the form displays nested credentials and folder without writing storage', async () => {
    const h = harness();
    h.run(section('async function loadConfigForm()', '// ========== 配置页动作'));
    await h.ctx.loadConfigForm();
    expect(h.element('webdav_url').value).toBe('https://dav.invalid/base');
    expect(h.element('webdav_user').value).toBe('test-user');
    expect(h.element('webdav_password').value).toBe('test-only');
    expect(h.element('webdav_path').value).toBe('/custom');
    expect(h.state).toEqual(legacy());
    expect(h.writes).toHaveLength(0);
  });

  test('opening a form with a corrected folder never persists its stale normalization', async () => {
    const h = harness({ webdav_bookmark_path: '/custom/own.xbel' });
    h.ctx.sanitizeFolderPathInput = () => ({ path: '/custom', corrected: true });
    h.run(section('async function loadConfigForm()', '// ========== 配置页动作'));
    await h.ctx.loadConfigForm();
    expect(h.element('webdav_path').value).toBe('/custom');
    expect(h.state.webdav_bookmark_path).toBe('/custom/own.xbel');
    expect(h.writes).toHaveLength(0);
  });

  test('endpoint lookup uses nested credentials without saving normalized configuration', async () => {
    const h = harness();
    h.run(section('const ENDPOINT_MIRROR_KEYS', '// 根据配置完整度切换主页展示'));
    await h.ctx.syncEndpointsFromCloud();
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]).toMatchObject({ action: 'getEndpoints', webdavUrl: 'https://dav.invalid/base',
      webdavUser: 'test-user', webdavPassword: 'test-only', webdavPath: '/custom' });
    expect(h.state).toEqual(legacy());
    expect(h.writes).toHaveLength(0);
  });

  test('nested configuration enters the saved-config reset flow instead of clearing the form', async () => {
    const h = harness();
    const confirms = [];
    h.ctx.openConfirm = async options => { confirms.push(options); return null; };
    h.run(section('clearConfigBtn.onclick =', '// ========== 清空配置'));
    await h.ctx.clearConfigBtn.onclick();
    expect(confirms).toHaveLength(1);
    expect(h.state).toEqual(legacy());
    expect(h.writes).toHaveLength(0);
  });
});
