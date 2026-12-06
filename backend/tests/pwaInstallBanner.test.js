const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createPwaFrontendHarness({
  standalone = false,
  iosStandalone = false,
  userAgent = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  initialStorage = {},
} = {}) {
  const elements = new Map();
  const toasts = [];
  const listeners = new Map();
  const storage = new Map(Object.entries(initialStorage));
  let _standalone = standalone;
  let _iosStandalone = iosStandalone;
  let _swRegisteredUrl = null;
  const mediaChangeListeners = [];

  function makeEl(id, initialDisplay = '') {
    const el = {
      id,
      value: '',
      checked: false,
      disabled: false,
      innerHTML: '',
      textContent: '',
      title: '',
      style: { display: initialDisplay },
      dataset: {},
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        contains(c) { return this._set.has(c); },
        toggle(c, force) {
          if (force === undefined) {
            if (this._set.has(c)) this._set.delete(c); else this._set.add(c);
          } else if (force) {
            this._set.add(c);
          } else {
            this._set.delete(c);
          }
        },
      },
      focus() {},
      scrollIntoView() {},
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getAttribute() { return null; },
      setAttribute() {},
    };
    elements.set(id, el);
    return el;
  }

  [
    'deliveryLocationBar',
    'selectedLocationLabel',
    'locationServicePill',
    'installPromoBanner',
    'installPromoSub',
    'installPromoBtn',
    'installPromoBtnLabel',
    'installPromoDismissBtn',
    'installPromoGuide',
    'desktopInstallBtn',
    'desktopInstallLabel',
    'mobileMenuInstallLabel',
    'installSheetModal',
    'installSheetIosGuide',
    'installSheetFallbackNote',
    'installSheetCta',
    'notifyOnboardModal',
    'notifyOnboardDeniedBox',
    'notifyOnboardCta',
    'loginModal',
    'loginRequiredModal',
    'locationModal',
    'productModal',
    'toast',
  ].forEach(id => makeEl(id, id === 'installPromoBanner' || id === 'installPromoGuide' ? 'none' : ''));

  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    URL,
    URLSearchParams,
    RegExp,
    Error,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    parseInt,
    parseFloat,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    AbortController,
    crypto: crypto.webcrypto,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => fn(),
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: (tag) => makeEl(`__tmp_${tag}_${Math.random()}`),
      body: { classList: { add() {}, remove() {}, toggle() {} }, appendChild() {} },
      documentElement: { style: {} },
      title: 'Swamy Bakery',
    },
    navigator: {
      onLine: true,
      userAgent,
      get standalone() { return _iosStandalone; },
      serviceWorker: {
        register: async (url) => {
          _swRegisteredUrl = url;
          return { pushManager: { getSubscription: async () => null } };
        },
      },
    },
    location: { origin: 'https://swamybakery.in', hostname: 'swamybakery.in', pathname: '/', hash: '', search: '' },
    history: { pushState() {}, replaceState() {} },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    DOMPurify: { sanitize: (v) => String(v ?? '') },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }),
    innerWidth: 390,
    scrollTo: () => {},
    matchMedia: (query) => ({
      get matches() {
        return query === '(display-mode: standalone)' ? _standalone : false;
      },
      addEventListener: (_evt, fn) => {
        if (query === '(display-mode: standalone)') mediaChangeListeners.push(fn);
      },
      removeEventListener: () => {},
    }),
    addEventListener: (evt, fn) => {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
    },
    removeEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;

  const appSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/app.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(appSrc, sandbox, { filename: 'frontend/app.js' });
  vm.runInContext(`
    showToast = (msg) => { __toasts.push(String(msg)); };
    openNotifyOnboard = () => { __notifyOnboardOpened.count += 1; };
  `, Object.assign(sandbox, { __toasts: toasts, __notifyOnboardOpened: { count: 0 } }));

  return {
    sandbox,
    elements,
    toasts,
    storage,
    dispatch(evt, payload = {}) {
      for (const fn of (listeners.get(evt) || [])) fn(payload);
    },
    setStandalone(val) {
      _standalone = val;
      for (const fn of mediaChangeListeners) fn({ matches: val });
    },
    setIosStandalone(val) {
      _iosStandalone = val;
    },
    getRegisteredSwUrl() {
      return _swRegisteredUrl;
    },
  };
}

describe('Smart PWA Install Promotion Banner & PWA Verification', () => {
  it('satisfies all PWA manifest, icon, iOS meta, and service worker installability requirements', () => {
    const manifestPath = path.resolve(__dirname, '../../frontend/manifest.webmanifest');
    const indexPath = path.resolve(__dirname, '../../frontend/index.html');
    const swPath = path.resolve(__dirname, '../../frontend/sw.js');

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.name, 'Swamy Bakery');
    assert.equal(manifest.short_name, 'Swamy');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.theme_color, '#1F2A44');
    assert.equal(manifest.background_color, '#FFFCF7');

    const icon192 = manifest.icons.find(i => i.sizes === '192x192' && i.src === '/assets/icon-192.png');
    const icon512 = manifest.icons.find(i => i.sizes === '512x512' && i.src === '/assets/icon-512.png');
    assert.ok(icon192, '192x192 icon must be declared in manifest');
    assert.ok(icon512, '512x512 icon must be declared in manifest');

    // Verify real PNG dimensions on disk
    const buf192 = fs.readFileSync(path.resolve(__dirname, '../../frontend/assets/icon-192.png'));
    const buf512 = fs.readFileSync(path.resolve(__dirname, '../../frontend/assets/icon-512.png'));
    assert.equal(buf192.readUInt32BE(16), 192);
    assert.equal(buf192.readUInt32BE(20), 192);
    assert.equal(buf512.readUInt32BE(16), 512);
    assert.equal(buf512.readUInt32BE(20), 512);

    // Verify index.html PWA markup & install promotion banner alongside delivery location banner
    const html = fs.readFileSync(indexPath, 'utf8');
    assert.match(html, /<link[^>]+rel="manifest"[^>]+href="\/manifest\.webmanifest"/i);
    assert.match(html, /<meta[^>]+name="apple-mobile-web-app-capable"[^>]+content="yes"/i);
    assert.match(html, /id="deliveryLocationBar"/);
    assert.match(html, /id="installPromoBanner"/);
    assert.match(html, /GET THE SWAMY BAKERY APP/);
    assert.match(html, /Install our app for a faster, smoother shopping experience\./);
    assert.match(html, /id="installPromoBtn"/);
    assert.match(html, /id="installPromoDismissBtn"/);

    // Verify single service worker (no duplicate SW)
    const swSrc = fs.readFileSync(swPath, 'utf8');
    assert.match(swSrc, /self\.addEventListener\('install'/);
    assert.match(swSrc, /self\.addEventListener\('activate'/);
    assert.match(swSrc, /self\.addEventListener\('fetch'/);
  });

  it('shows install promotion banner instead of delivery location banner for non-installed Chrome visitors and triggers native prompt on click', async () => {
    const h = createPwaFrontendHarness({ standalone: false });

    // Initially non-installed -> install promo banner replaces delivery location bar
    assert.notEqual(h.elements.get('installPromoBanner').style.display, 'none', 'Install promo banner must be visible when app is not installed');
    assert.equal(h.elements.get('deliveryLocationBar').style.display, 'none', 'Delivery location bar must be hidden while install promo banner is active');

    // Simulate Chrome firing beforeinstallprompt
    let preventDefaultCalled = false;
    let promptCalled = false;
    let resolveChoice;
    const fakeEvent = {
      preventDefault() { preventDefaultCalled = true; },
      prompt() { promptCalled = true; },
      userChoice: new Promise((res) => { resolveChoice = res; }),
    };
    h.dispatch('beforeinstallprompt', fakeEvent);
    assert.equal(preventDefaultCalled, true, 'beforeinstallprompt must call preventDefault()');

    // Click Install App button -> triggers native browser prompt
    const installPromise = vm.runInContext("triggerPwaInstall('banner')", h.sandbox);
    assert.equal(promptCalled, true, 'Clicking Install App must call deferredPrompt.prompt()');

    // User accepts installation -> UI switches immediately to Delivery Location Banner
    resolveChoice({ outcome: 'accepted' });
    await installPromise;

    assert.equal(h.elements.get('installPromoBanner').style.display, 'none', 'Install banner must hide after installation');
    assert.notEqual(h.elements.get('deliveryLocationBar').style.display, 'none', 'Delivery location banner must appear after installation');
    assert.equal(h.storage.get('swamy_pwa_installed'), '1');

    // appinstalled event keeps delivery location banner active and does not duplicate install UI
    h.dispatch('appinstalled');
    assert.equal(h.elements.get('installPromoBanner').style.display, 'none');
    assert.notEqual(h.elements.get('deliveryLocationBar').style.display, 'none');
  });

  it('always shows delivery location banner when opened in standalone installed PWA (Chrome display-mode or iOS navigator.standalone)', () => {
    const chromeStandalone = createPwaFrontendHarness({ standalone: true });
    assert.equal(chromeStandalone.elements.get('installPromoBanner').style.display, 'none');
    assert.notEqual(chromeStandalone.elements.get('deliveryLocationBar').style.display, 'none');
    assert.equal(chromeStandalone.elements.get('selectedLocationLabel').textContent, 'Where should we deliver?');

    const iosStandalone = createPwaFrontendHarness({
      standalone: false,
      iosStandalone: true,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    });
    assert.equal(iosStandalone.elements.get('installPromoBanner').style.display, 'none');
    assert.notEqual(iosStandalone.elements.get('deliveryLocationBar').style.display, 'none');
  });

  it('remembers dismissal for 7 days, restores delivery location banner immediately, and prioritizes delivery location if later installed', () => {
    const h = createPwaFrontendHarness({ standalone: false });
    assert.notEqual(h.elements.get('installPromoBanner').style.display, 'none');

    // Dismiss banner
    vm.runInContext('dismissInstallPromoBanner()', h.sandbox);
    assert.equal(h.elements.get('installPromoBanner').style.display, 'none', 'Dismissed install banner must hide');
    assert.notEqual(h.elements.get('deliveryLocationBar').style.display, 'none', 'Dismissing install banner must restore delivery location bar');
    const dismissedAt = Number(h.storage.get('swamy_pwa_dismissed_at'));
    assert.ok(dismissedAt > 0, 'Dismissal timestamp must be persisted');

    // Revisit 3 days later -> still hidden (within 7 days)
    const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
    const revisitSoon = createPwaFrontendHarness({
      standalone: false,
      initialStorage: { swamy_pwa_dismissed_at: String(threeDaysAgo) },
    });
    assert.equal(revisitSoon.elements.get('installPromoBanner').style.display, 'none');
    assert.notEqual(revisitSoon.elements.get('deliveryLocationBar').style.display, 'none');

    // Revisit 8 days later -> cooldown expired, banner may show again if still not installed
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const revisitLater = createPwaFrontendHarness({
      standalone: false,
      initialStorage: { swamy_pwa_dismissed_at: String(eightDaysAgo) },
    });
    assert.notEqual(revisitLater.elements.get('installPromoBanner').style.display, 'none');

    // If user later installs app after dismissing, appinstalled prioritizes delivery location bar
    revisitSoon.dispatch('appinstalled');
    assert.equal(revisitSoon.elements.get('installPromoBanner').style.display, 'none');
    assert.notEqual(revisitSoon.elements.get('deliveryLocationBar').style.display, 'none');
    assert.equal(revisitSoon.storage.get('swamy_pwa_installed'), '1');
  });

  it('shows iOS Safari Add to Home Screen instructions and never shows fake install success on iOS or unsupported browsers', async () => {
    const iosHarness = createPwaFrontendHarness({
      standalone: false,
      iosStandalone: false,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    });

    assert.notEqual(iosHarness.elements.get('installPromoBanner').style.display, 'none');
    const guide = iosHarness.elements.get('installPromoGuide');
    assert.notEqual(guide.style.display, 'none', 'iOS Safari should display Add to Home Screen instructions');
    assert.match(guide.innerHTML, /Share/i);
    assert.match(guide.innerHTML, /Add to Home Screen/i);

    await vm.runInContext("triggerPwaInstall('banner')", iosHarness.sandbox);
    assert.equal(iosHarness.storage.get('swamy_pwa_installed'), undefined, 'iOS fallback must NEVER mark app as installed');
    assert.equal(iosHarness.toasts.some(t => /installed/i.test(t)), false, 'Must NEVER show fake installation-success message on iOS');

    // Unsupported browser (no beforeinstallprompt, not iOS)
    const firefoxHarness = createPwaFrontendHarness({
      standalone: false,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0',
    });
    await vm.runInContext("triggerPwaInstall('banner')", firefoxHarness.sandbox);
    assert.notEqual(firefoxHarness.elements.get('installPromoGuide').style.display, 'none', 'Unsupported browser should reveal honest manual install instructions');
    assert.equal(firefoxHarness.storage.get('swamy_pwa_installed'), undefined, 'Unsupported browser must NEVER mark app as installed');
    assert.equal(firefoxHarness.toasts.some(t => /installed/i.test(t)), false, 'Must NEVER show fake installation-success message');
  });

  it('handles dismissed native prompt without fake success and re-enables install banner if user uninstalls app later', async () => {
    const h = createPwaFrontendHarness({ standalone: false });
    let resolveChoice;
    h.dispatch('beforeinstallprompt', {
      preventDefault() {},
      prompt() {},
      userChoice: new Promise((res) => { resolveChoice = res; }),
    });

    const p = vm.runInContext("triggerPwaInstall('banner')", h.sandbox);
    resolveChoice({ outcome: 'dismissed' });
    await p;

    assert.equal(h.storage.get('swamy_pwa_installed'), undefined, 'Dismissed prompt must NOT mark app installed');
    assert.ok(Number(h.storage.get('swamy_pwa_dismissed_at')) > 0, 'Dismissed prompt must record 7-day cooldown');
    assert.equal(h.elements.get('installPromoBanner').style.display, 'none');
    assert.notEqual(h.elements.get('deliveryLocationBar').style.display, 'none');
    assert.equal(h.toasts.some(t => /installed/i.test(t)), false, 'Must NEVER display fake install success when user cancels');

    // User previously installed (swamy_pwa_installed='1'), then uninstalled -> Chrome fires beforeinstallprompt again
    const uninstalledHarness = createPwaFrontendHarness({
      standalone: false,
      initialStorage: { swamy_pwa_installed: '1' },
    });
    assert.equal(uninstalledHarness.elements.get('installPromoBanner').style.display, 'none');
    uninstalledHarness.dispatch('beforeinstallprompt', {
      preventDefault() {},
      prompt() {},
      userChoice: new Promise(() => {}),
    });
    assert.equal(uninstalledHarness.storage.get('swamy_pwa_installed'), undefined, 'Stale installed flag must clear when browser fires beforeinstallprompt');
    assert.notEqual(uninstalledHarness.elements.get('installPromoBanner').style.display, 'none', 'Install banner should reappear after app uninstall');
  });

  it('initializes without TDZ ReferenceError when user already has a saved delivery address with pincode and dismissed/installed PWA state', () => {
    const savedAddr = JSON.stringify({ area: 'Agastheeswaram', city: 'Chennai', pincode: '600001' });
    const h = createPwaFrontendHarness({
      standalone: true,
      initialStorage: { swamy_selected_address: savedAddr },
    });
    assert.equal(h.elements.get('installPromoBanner').style.display, 'none');
    assert.notEqual(h.elements.get('deliveryLocationBar').style.display, 'none');
    assert.match(h.elements.get('selectedLocationLabel').textContent, /600001/);
  });
});
