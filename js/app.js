// =========================================================
// Songbook — app.js
// Data-driven: song content lives as one JSON file per song under
// /data/songs/ (see data/songs/manifest.json), loaded at runtime by
// loadSongData(). Adding a song = add a JSON file + one line in the
// manifest — nothing here needs to change.
// =========================================================

const APP_VERSION = 'v1.0.16';
let pendingUpdateReload = false;
function autoReloadForUpdate(){try{sessionStorage.setItem('ngw_auto_reload',String(Date.now()))}catch{} window.location.reload();}

// Non-destructive version backstop. Cache deletion can strand an installed
// PWA offline, so never unregister the worker or wipe site caches on updates.
(function versionUpdateBackstop() {
  try {
    const key = 'ngw_seen_version';
    const seen = localStorage.getItem(key);
    localStorage.setItem(key, APP_VERSION);
    if (seen && seen !== APP_VERSION && 'serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistration().then(reg => reg && reg.update()).catch(() => {});
    }
  } catch (_) { /* Browser storage unavailable; normal SW registration still works. */ }
})();

// Song sources: each is an independent collection of songs — its own list,
// its own load-state, and (see SONGDB_STORES further down) its own offline
// backup store. Version 1 only ever populates and shows 'official'. The
// list/search/sort/song-view code below all takes a source key as a
// parameter rather than assuming 'official' is the only one, so a future
// 'user' source (v2's User Songs) can reuse it — add its loader, its own
// page, and a call site — without rewriting any of this.
const state = {
  sources: {
    official: { songs: [], loadFailed: false },
  },
  sortBy: 'num',       // 'alpha' | 'num'
  sortOrder: 'asc',     // 'asc' | 'desc'
  query: '',
  activeSong: null,
  activeSourceKey: 'official', // which source the open song view came from
  transpose: 0,
  lyricsSize: 1.05,   // rem
  chordSize: 0.82,    // rem
  lang: 'mn',
  currentPage: 'songs', // mirrors whichever page is currently visible (see showPage)
};

// Registry of every page the router (showPage/bindNav) knows about. Adding
// a new page later — e.g. v2's "user-songs", or Playlists/Sheet Music —
// means adding one entry here plus its <main id="…"> and its
// <button data-nav="…"> in index.html; showPage() and bindNav() below
// don't need to change either way.
//   elId            — the <main> element's id.
//   navKey           — which bottom-nav button (its data-nav value) should
//                       light up while this page is open. song-view has no
//                       button of its own, so it borrows 'songs' (the list
//                       it was opened from). Omit for a page that hides the
//                       nav bar entirely (see hideNav).
//   hideNav          — true if the bottom nav should be hidden on this page.
//   rememberScroll    — true if this page's scroll position should be saved
//                       and restored across navigation. song-view is false:
//                       it shows different content each time it's opened,
//                       so it always starts at the top instead.
//   onEnter          — optional callback run each time this page is shown.
const PAGES = {
  'songs':     { elId: 'page-songs',     navKey: 'songs',    rememberScroll: true },
  'song-view': { elId: 'page-song-view', navKey: 'songs',    rememberScroll: false, hideNav: true },
  'settings':  { elId: 'page-settings',  navKey: 'settings', rememberScroll: true, onEnter: () => resetContactUI() },
  'donate':    { elId: 'page-donate', navKey: 'settings', rememberScroll: false, hideNav: true },
};

// Remembers each rememberScroll page's scroll position (each .page
// element's own scrollTop — see the CSS notes on .page for why it's no
// longer window/document scroll) across navigation, so leaving a page (open
// a song, switch tabs) and coming back lands where you left off, instead of
// jumping to the top every time. Derived from PAGES so a new page opts in
// just by setting rememberScroll: true there — nothing to add here. See
// showPage().
const scrollMemory = {};
Object.entries(PAGES).forEach(([name, page]) => {
  if (page.rememberScroll) scrollMemory[name] = 0;
});

// Chord transpose is limited to a full octave in either direction —
// beyond that you're just back to an enharmonic equivalent of an in-range key.
const TRANSPOSE_LIMIT = 12;

const CHROMATIC_SHARP = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
const CHROMATIC_FLAT  = ['C','Db','D','Eb','E','F','Gb','G','Ab','A','Bb','B'];
const FLAT_KEYS = new Set(['F','Bb','Eb','Ab','Db','Gb','Dm','Gm','Cm','Fm','Bbm']);

// ---------------------------------------------------------
// Icons: every icon the app uses lives as its own file under
// icons/svg/ — this loader fetches each one and injects its markup into
// the matching <svg data-icon="…"> placeholder. To use a different icon,
// replace (or edit) the file in icons/svg/ — nothing here needs to change.
// A replacement file's own viewBox/attributes are honored, so a
// differently-proportioned icon still renders correctly.
// ---------------------------------------------------------
const ICON_FILES = {
  'brand-mark': 'icons/svg/brand-music-note.svg',
  'search': 'icons/svg/search.svg',
  'back-arrow': 'icons/svg/back-arrow.svg',
  'contact-mail': 'icons/svg/mail-contact.svg',
  'copy': 'icons/svg/copy.svg',
  'nav-songs': 'icons/svg/nav-songs-bookmark.svg',
  'nav-settings': 'icons/svg/nav-settings-gear.svg',
  'social-facebook': 'icons/svg/social-facebook.svg',
  'social-youtube': 'icons/svg/social-youtube.svg',
  'social-instagram': 'icons/svg/social-instagram.svg',
  'social-website': 'icons/svg/social-website.svg',
};

const iconFileCache = new Map();
function loadIconFile(path) {
  if (!iconFileCache.has(path)) {
    iconFileCache.set(path, fetch(path).then((res) => {
      if (!res.ok) throw new Error(`${path} responded ${res.status}`);
      return res.text();
    }));
  }
  return iconFileCache.get(path);
}

async function injectIcon(el) {
  const name = el.dataset.icon;
  const path = ICON_FILES[name];
  if (!path) return;
  try {
    const svgText = await loadIconFile(path);
    const src = new DOMParser().parseFromString(svgText, 'image/svg+xml').querySelector('svg');
    if (!src) throw new Error('no <svg> root found');
    // Adopt the file's own viewBox/attributes (so a replacement icon with
    // different proportions still renders correctly), but never touch
    // class/id — those belong to the placeholder markup, not the icon file.
    Array.from(src.attributes).forEach((attr) => {
      if (attr.name === 'class' || attr.name === 'id') return;
      el.setAttribute(attr.name, attr.value);
    });
    el.innerHTML = src.innerHTML;
  } catch (err) {
    console.warn(`Songbook: could not load icon "${name}" from ${path} —`, err);
  }
}

function initIcons(root = document) {
  return Promise.all(Array.from(root.querySelectorAll('[data-icon]')).map(injectIcon));
}

// Social links shown in Settings → About. Leave `url` empty in config.js to
// hide that icon entirely — nothing else needs to change when these are
// filled in. Each icon's artwork lives in icons/svg/ (see ICON_FILES above);
// this table just maps a platform to its label and icon file key.
const SOCIAL_ICONS = {
  facebook: { label: 'Facebook', icon: 'social-facebook' },
  youtube: { label: 'YouTube', icon: 'social-youtube' },
  instagram: { label: 'Instagram', icon: 'social-instagram' },
  website: { label: 'Website', icon: 'social-website' },
};

function renderSocialLinks() {
  const el = document.getElementById('about-social');
  if (!el) return;
  const social = (window.SONGBOOK_APP_CONFIG && window.SONGBOOK_APP_CONFIG.social) || {};
  el.innerHTML = Object.keys(SOCIAL_ICONS)
    .filter(key => social[key])
    .map(key => `<a href="${escapeHtml(social[key])}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(SOCIAL_ICONS[key].label)}"><svg data-icon="${SOCIAL_ICONS[key].icon}" viewBox="0 0 24 24"></svg></a>`)
    .join('');
  initIcons(el);
}

function t(key, ...args) {
  const dict = (window.SONGBOOK_LANG && window.SONGBOOK_LANG[state.lang]) || {};
  const entry = dict[key];
  if (typeof entry === 'function') return entry(...args);
  return entry !== undefined ? entry : key;
}

// ---------------------------------------------------------
// Boot
// ---------------------------------------------------------
document.addEventListener('DOMContentLoaded', init);

// Each startup step runs independently — if one throws (a missing element,
// a bad selector, anything), the rest still run. Without this, one broken
// step could silently prevent applyLanguage() from ever running, leaving
// the static English placeholders in index.html on screen permanently
// instead of the real (translated) content.
function safe(label, fn) {
  try {
    fn();
  } catch (err) {
    console.error(`Songbook: "${label}" failed during startup —`, err);
  }
}

async function init() {
  safe('initIcons', initIcons);
  safe('initSplash', initSplash);
  safe('loadPrefs', loadPrefs);
  safe('bindNav', bindNav);
  safe('bindSongsPage', bindSongsPage);
  safe('bindSongView', bindSongView);
  safe('bindSettings', bindSettings);
  safe('applyLanguage', applyLanguage);
  safe('registerServiceWorker', registerServiceWorker);
  safe('setupInstallPrompt', setupInstallPrompt);
  safe('initHistoryNav', initHistoryNav);
  requestPersistentStorage(); // fire-and-forget; never block startup on this

  await loadSongData();
  safe('applyLanguage (post-load)', applyLanguage); // re-run so the results count reflects the loaded songs
}

// Ask the browser not to automatically evict our Cache Storage / IndexedDB
// under storage pressure. This is a real, standard API — but it's worth
// being clear about what it does and doesn't cover: it protects against
// the browser's own automatic eviction, not against a user (or an OEM
// "phone manager" cleanup tool) explicitly clearing the app's storage —
// that's a stronger, OS-level action no web page can prevent.
async function requestPersistentStorage() {
  if (!(navigator.storage && navigator.storage.persist)) return;
  try {
    const already = await navigator.storage.persisted();
    if (already) return;
    const granted = await navigator.storage.persist();
    console.log('Songbook: persistent storage', granted ? 'granted' : 'not granted (browser declined)');
  } catch (err) {
    console.warn('Songbook: persistent storage request failed —', err);
  }
}

// ---------------------------------------------------------
// Song data: one JSON file per song, listed in data/songs/manifest.json.
// Adding a song = add its JSON file + one line in the manifest; nothing
// else in the app needs to change.
// ---------------------------------------------------------
async function offlineSongSnapshot() {
  // The IndexedDB backup may contain newer song corrections than the
  // packaged snapshot. Prefer the fuller local copy when it exists.
  let backup = null;
  try { backup = await loadSongsFromIndexedDb('official'); } catch (_) {}
  try {
    const res = await fetch('data/songs/database.json');
    if (!res.ok) throw new Error(`offline song snapshot responded ${res.status}`);
    const payload = await res.json();
    const songs = payload && payload.songs;
    if (!Array.isArray(songs) || songs.length !== payload.count) throw new Error('incomplete offline song snapshot');
    return Array.isArray(backup) && backup.length >= songs.length ? backup : songs;
  } catch (err) {
    if (Array.isArray(backup) && backup.length) return backup;
    throw err;
  }
}

async function fetchSongData({ forceRefresh = false } = {}) {
  // A complete song snapshot is guaranteed by the worker's atomic install.
  if (!forceRefresh && !navigator.onLine) {
    try { return await offlineSongSnapshot(); } catch (_) { /* Try individual songs / backup. */ }
  }
  try {
  const headers = forceRefresh ? { 'X-Force-Refresh': '1' } : {};
  const manifestRes = await fetch('data/songs/manifest.json', { headers });
  if (!manifestRes.ok) throw new Error(`manifest.json responded ${manifestRes.status}`);
  const files = await manifestRes.json();

  return Promise.all(files.map(async (file) => {
    const res = await fetch(`data/songs/${file}`, { headers });
    if (!res.ok) throw new Error(`${file} responded ${res.status}`);
    return res.json();
  }));
  } catch (err) {
    if (!forceRefresh) {
      try { return await offlineSongSnapshot(); } catch (_) { /* Preserve IndexedDB fallback. */ }
    }
    throw err;
  }
}

// ---------------------------------------------------------
// IndexedDB backup: a second, independent offline copy of the song data.
// Cache Storage (used by the service worker) is the primary mechanism and
// is enough on its own in normal use — this exists purely as a fallback
// for the edge case where Cache Storage has been evicted by the OS under
// storage pressure (a real, documented mobile behavior, and a different
// eviction policy than IndexedDB's) while the network is also unavailable.
// ---------------------------------------------------------
const SONGDB_NAME = 'songbook-db';
// Bumped 1 → 2 to add the 'user-songs' store below (an IndexedDB store can
// only be created inside onupgradeneeded, which only fires on a version
// increase). onupgradeneeded is written to only create stores that don't
// already exist, so this upgrade is additive for already-installed
// devices — their existing official-songs backup is untouched.
const SONGDB_VERSION = 2;
// One object store per song source (see state.sources above), so each
// source's offline backup lives independently and nothing collides. Only
// 'official' is written to in Version 1. 'user' is reserved now, unused,
// so v2's User Songs source can start saving to IndexedDB immediately —
// no further DB version bump needed when that day comes.
const SONGDB_STORES = {
  official: 'songs', // kept as 'songs', not renamed to 'official-songs', so
                      // existing installs' offline backup carries over as-is
  user: 'user-songs',
};

function openSongDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { reject(new Error('IndexedDB unavailable')); return; }
    const req = indexedDB.open(SONGDB_NAME, SONGDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      Object.values(SONGDB_STORES).forEach((storeName) => {
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
      });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveSongsToIndexedDb(sourceKey, songs) {
  const storeName = SONGDB_STORES[sourceKey];
  if (!storeName) return;
  try {
    const db = await openSongDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(songs, 'all-songs');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    // Non-fatal — this is a backup layer, not the primary path.
    console.warn(`Songbook: could not save "${sourceKey}" songs to IndexedDB —`, err);
  }
}

async function loadSongsFromIndexedDb(sourceKey) {
  const storeName = SONGDB_STORES[sourceKey];
  if (!storeName) return null;
  const db = await openSongDb();
  const songs = await new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get('all-songs');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return songs;
}

async function loadSongData() {
  const source = state.sources.official;
  try {
    source.songs = await fetchSongData();
    saveSongsToIndexedDb('official', source.songs); // fire-and-forget; don't block on this
  } catch (err) {
    console.error('Songbook: failed to load song data over the network —', err);
    try {
      const backup = await loadSongsFromIndexedDb('official');
      if (backup && backup.length) {
        console.warn('Songbook: network/cache load failed — recovered songs from IndexedDB backup.');
        source.songs = backup;
        return;
      }
    } catch (dbErr) {
      console.error('Songbook: IndexedDB backup also unavailable —', dbErr);
    }
    // Most likely cause if there's no backup either: the app was opened
    // directly from disk (file://), where browsers block fetch() of local
    // files. Serving it over http(s) — even just localhost — resolves this.
    source.songs = [];
    source.loadFailed = true;
  }
}

// Manual "Refresh song database" button: asks the service worker to try the
// network first (see the X-Force-Refresh handling in service-worker.js),
// falling back to the existing cached copy if that fails — so a refresh
// attempted while offline just silently keeps the offline copy intact
// instead of ever deleting it. The cache is only ever replaced by data
// that's confirmed to have loaded successfully. Unlike the initial load, a
// failure here also leaves the source's songs alone — no point wiping out songs
// that were already showing just because this refresh attempt failed.
async function reloadSongLibrary() {
  const btn = document.getElementById('reload-songs-btn');
  btn.disabled = true;
  btn.textContent = t('reloadBtnBusy');

  try {
    const songs = await fetchSongData({ forceRefresh: true });
    const source = state.sources.official;
    source.songs = songs;
    source.loadFailed = false;
    saveSongsToIndexedDb('official', source.songs);
    renderSongList();
    showToast(navigator.onLine ? t('toastLibraryReloaded') : t('toastLibraryOffline'));
  } catch (err) {
    console.error('Songbook: manual song database refresh failed —', err);
    showToast(t('toastLibraryReloadFailed'));
  } finally {
    btn.disabled = false;
    btn.textContent = t('reloadBtn');
  }
}

// Manual Reload App checks for a newer worker and reloads the installed
// app safely. Never clear offline caches as part of an ordinary reload.
async function reloadApp() {
  const btn = document.getElementById('reload-app-btn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = t('reloadAppBtnBusy');
  }
  // Request a worker update when possible; never delete working offline data.
  // The worker installs new files before replacing the current version.
  if ('serviceWorker' in navigator && navigator.onLine) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update();
    } catch (err) {
      console.warn('Songbook: optional update check failed —', err);
    }
  }
  if (typeof markVersionSeen === 'function') markVersionSeen();
  window.location.reload();
}

// ---------------------------------------------------------
// In-app back navigation: the hardware/gesture/browser back button should
// move within the app (song → list, settings → list) instead of leaving
// it, and only exit after a second back press at the root within a short
// window — the same "press back again to exit" pattern many apps use.
// ---------------------------------------------------------
let lastBackPressAt = 0;
const EXIT_CONFIRM_WINDOW_MS = 2000;

function initHistoryNav() {
  // Every pushState below reuses the same URL (only the state object
  // changes — {page: 'songs'} vs {page: 'song-view'}, etc.), since this is
  // a single-page app with no per-page URLs. Left on its default 'auto',
  // the browser tries to restore its own remembered scroll position on
  // top of ours whenever you navigate back/forward — and because all the
  // entries share one URL, it can restore the wrong one (typically 0),
  // silently overwriting the position showPage() just set. Switching to
  // 'manual' hands scroll restoration entirely to our own code below,
  // which is the only thing that actually knows which page is showing.
  if ('scrollRestoration' in history) {
    history.scrollRestoration = 'manual';
  }

  // Establish the app's root state so the very first back press has
  // something of ours to land on instead of leaving immediately.
  history.replaceState({ page: 'songs' }, '', location.href);

  window.addEventListener('popstate', (e) => {
    const st = e.state;
    if (st && st.page) {
      if (st.page === 'song-view' && st.songId) {
        const sourceKey = st.sourceKey || 'official';
        const source = state.sources[sourceKey];
        const song = source && source.songs.find(s => s.id === st.songId);
        if (song) { openSong(song, { pushHistory: false, sourceKey }); return; }
      }
      showPage(st.page, { pushHistory: false });
      return;
    }

    // No app state left to land on — the next back would leave the app.
    const now = Date.now();
    if (now - lastBackPressAt < EXIT_CONFIRM_WINDOW_MS) {
      // Second press in time: let this one actually exit.
      return;
    }
    lastBackPressAt = now;
    // Re-plant the root state so this press doesn't leave the app, and
    // tell the person to press back again if they really want to exit.
    history.pushState({ page: 'songs' }, '', location.href);
    showPage('songs', { pushHistory: false });
    showToast(t('toastPressBackAgain'));
  });
}

// ---------------------------------------------------------
// Splash screen: shown briefly on launch, then fades into the app
// ---------------------------------------------------------
function initSplash() {
  const splash = document.getElementById('splash-screen');
  if (!splash) return;
  const MIN_DISPLAY_MS = 900;
  const FADE_MS = 1100;
  const shownAt = Date.now();
  const hide = () => {
    const wait = Math.max(0, MIN_DISPLAY_MS - (Date.now() - shownAt));
    setTimeout(() => {
      splash.classList.add('is-hidden');
      setTimeout(() => splash.remove(), FADE_MS);
    }, wait);
  };
  if (document.readyState === 'complete') {
    hide();
  } else {
    window.addEventListener('load', hide);
  }
}

// ---------------------------------------------------------
// Preferences (persisted locally — offline-first, no cloud)
// ---------------------------------------------------------
function loadPrefs() {
  const theme = localStorage.getItem('sb-theme') || 'light';
  document.documentElement.setAttribute('data-theme', theme);
  document.getElementById('theme-toggle').setAttribute('aria-checked', String(theme === 'dark'));

  const accent = localStorage.getItem('sb-accent') || 'aqua';
  document.documentElement.setAttribute('data-accent', accent);
  document.querySelectorAll('.accent-swatch').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.accent === accent));
  });

  const savedLang = localStorage.getItem('sb-ui-lang');
  // Exclude removed Traditional Mongolian even if an old cached script loads.
  const available = Object.keys(window.SONGBOOK_LANG || {}).filter(code => code !== 'mn2');
  const preferredOrder = window.SONGBOOK_LANG_ORDER || [];
  const orderedLangs = [
    ...preferredOrder.filter(code => available.includes(code)),
    ...available.filter(code => !preferredOrder.includes(code)).sort(),
  ];
  state.lang = (savedLang && available.includes(savedLang)) ? savedLang
    : (available.includes(window.SONGBOOK_DEFAULT_LANG) ? window.SONGBOOK_DEFAULT_LANG : orderedLangs[0]);
  if (savedLang === 'mn2') localStorage.setItem('sb-ui-lang', state.lang);
  document.documentElement.setAttribute('lang', state.lang);

  const langSelect = document.getElementById('ui-lang-select');
  if (langSelect) {
    langSelect.innerHTML = orderedLangs
      .map(code => `<option value="${code}">${(window.SONGBOOK_LANG[code].meta && window.SONGBOOK_LANG[code].meta.name) || code}</option>`)
      .join('');
    langSelect.value = state.lang;
  }

  const lyricsSize = parseFloat(localStorage.getItem('sb-lyrics-size'));
  const chordSize = parseFloat(localStorage.getItem('sb-chord-size'));
  if (!Number.isNaN(lyricsSize)) state.lyricsSize = lyricsSize;
  if (!Number.isNaN(chordSize)) state.chordSize = chordSize;
  applyFontSizes();
}

function applyFontSizes() {
  document.documentElement.style.setProperty('--lyrics-size', state.lyricsSize + 'rem');
  document.documentElement.style.setProperty('--chord-size', state.chordSize + 'rem');
}

// ---------------------------------------------------------
// Language: apply the active language to every labeled element
// ---------------------------------------------------------
function applyLanguage() {
  document.documentElement.setAttribute('lang', state.lang);

  const map = {
    't-appTitle': 'appTitle',
    't-topbarAppName': 'appTitle',
    't-navSongs': 'navSongs',
    't-navSettings': 'navSettings',
    't-keyLabel': 'keyLabel',
    't-lyricsGroup': 'lyricsGroup',
    't-chordsGroup': 'chordsGroup',
    't-settingsTitle': 'settingsTitle',
    't-sectionAppearance': 'sectionAppearance',
    't-darkModeTitle': 'darkModeTitle',
    't-darkModeSub': 'darkModeSub',
    't-accentTitle': 'accentTitle',
    't-accentSub': 'accentSub',
    't-sectionLangDb': 'sectionLangDb',
    't-uiLangTitle': 'uiLangTitle',
    't-uiLangSub': 'uiLangSub',
    't-dbTitle': 'dbTitle',
    't-dbSub': 'dbSub',
    't-sectionApp': 'sectionApp',
    't-reloadTitle': 'reloadTitle',
    't-reloadSub': 'reloadSub',
    't-sectionAbout': 'sectionAbout',
    't-donateTitle': 'donateTitle',
    't-donatePageTitle': 'donateTitle',
    't-donateDescription': 'donateDescription',
    't-donateBank': 'donateBank',
    't-donateCopy': 'donateCopy',
    't-donateUnavailable': 'donateUnavailable',
    't-versionTitle': 'versionTitle',
  };
  Object.entries(map).forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (el) el.textContent = t(key);
  });

  document.getElementById('search-input').placeholder = t('searchPlaceholder');
  document.getElementById('back-btn').setAttribute('aria-label', t('backAria'));
  document.getElementById('transpose-reset').textContent = t('transposeReset');

  document.querySelector('.sort-btn[data-sort-by="alpha"]').textContent = t('sortByAlpha');
  document.querySelector('.sort-btn[data-sort-by="num"]').textContent = t('sortByNumber');
  document.querySelector('.sort-btn[data-sort-order="asc"]').textContent = t('sortAsc');
  document.querySelector('.sort-btn[data-sort-order="desc"]').textContent = t('sortDesc');

  document.getElementById('db-option-en').textContent = t('dbComingSoon', 'English');

  document.getElementById('empty-state').textContent = t('emptyState');
  document.getElementById('about-version-line').textContent = t('versionSub', APP_VERSION);
  document.getElementById('scripture-verse-text').textContent = `«${t('scriptureVerse')}»`;
  document.getElementById('scripture-verse-ref').textContent = t('scriptureRef');

  const appConfig = window.SONGBOOK_APP_CONFIG || {};
  const orgName = appConfig.orgName || '';
  document.getElementById('about-copyright').textContent =
    `© ${new Date().getFullYear()} ${orgName}`;

  document.getElementById('t-contactBtn').textContent = t('contactBtn');
  document.getElementById('about-contact-copy').setAttribute('aria-label', t('copyEmailAria'));
  if (appConfig.contactEmail) {
    document.getElementById('about-contact-email').textContent = appConfig.contactEmail;
  }
  resetContactUI();
  renderDonation();

  const reloadBtn = document.getElementById('reload-songs-btn');
  if (!reloadBtn.disabled) reloadBtn.textContent = t('reloadBtn');
  const reloadAppBtn = document.getElementById('reload-app-btn');
  if (!reloadAppBtn.disabled) reloadAppBtn.textContent = t('reloadAppBtn');

  renderSocialLinks();

  refreshInstallLabels();
  renderSongList();
  if (state.activeSong) updateTransposeUI();
}

// ---------------------------------------------------------
// Navigation — data-driven off PAGES above, so it doesn't need to change
// when a page is added; only PAGES (+ its markup) does.
// ---------------------------------------------------------
function bindNav() {
  document.querySelectorAll('.nav-btn[data-nav]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const target = btn.dataset.nav;
      // Tapping a tab you're ALREADY on is a deliberate "jump to top of
      // the list" action — standard tab-bar behavior. Tapping it to come
      // back from a different page (settings, a song) is a normal "go
      // back" and should instead restore wherever that list was
      // scrolled to, same as the in-song back button.
      const alreadyThere = state.currentPage === target;
      showPage(target, { pushHistory: true, resetScroll: alreadyThere });
    });
  });
}

function showPage(name, opts = {}) {
  const { pushHistory = false, replaceHistory = false, resetScroll = false } = opts;
  const page = PAGES[name];
  if (!page) {
    console.error(`Songbook: showPage() called with unknown page "${name}"`);
    return;
  }

  // Re-navigating to the page already on screen (e.g. tapping the "Songs"
  // tab while already viewing the song list) normally shouldn't move the
  // scroll at all — just leave it exactly where it is. resetScroll is the
  // explicit override for that (see bindNav's already-there case): it
  // always wins and jumps to the top, even on the same page.
  const isSamePage = state.currentPage === name;

  // Otherwise, before switching away, remember where we were scrolled on
  // the page's own scroll container (see the CSS/.page notes for why it's
  // an element's scrollTop now, not window.scrollY) so coming back to it
  // later restores that exact spot.
  if (!isSamePage && (state.currentPage in scrollMemory)) {
    const prevPage = PAGES[state.currentPage];
    const prevEl = prevPage && document.getElementById(prevPage.elId);
    if (prevEl) scrollMemory[state.currentPage] = prevEl.scrollTop;
  }

  Object.values(PAGES).forEach(p => { document.getElementById(p.elId).hidden = true; });
  const targetEl = document.getElementById(page.elId);
  targetEl.hidden = false;

  document.querySelectorAll('.nav-btn[data-nav]').forEach(b => b.classList.remove('is-active'));
  if (page.navKey) {
    const navBtn = document.querySelector(`.nav-btn[data-nav="${page.navKey}"]`);
    if (navBtn) navBtn.classList.add('is-active');
  }
  if (page.onEnter) page.onEnter();

  // A page can opt to hide the bottom tab bar so nothing competes with its
  // content (song-view does this — it has its own slim top bar instead).
  document.getElementById('bottom-nav').hidden = !!page.hideNav;
  document.body.classList.toggle('nav-hidden', !!page.hideNav);

  if (resetScroll) {
    // Explicit override: always end up at the top, same page or not.
    if (isSamePage) {
      // Already on this page (tapping the tab you're on) — animate back to
      // the top instead of an instant cut, so the jump reads as motion.
      targetEl.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      // Landing on the page fresh (e.g. opening a song): nothing to
      // animate from, just start at the top.
      targetEl.scrollTop = 0;
    }
  } else if (!isSamePage) {
    if (name in scrollMemory) {
      // Returning to a page we've been on before: put the scroll back where it was.
      targetEl.scrollTop = scrollMemory[name];
    } else {
      // Fresh page (e.g. opening a song): start at the top.
      targetEl.scrollTop = 0;
    }
  }

  state.currentPage = name;

  if (pushHistory) {
    history.pushState({ page: name }, '', location.href);
  } else if (replaceHistory) {
    history.replaceState({ page: name }, '', location.href);
  }
  if (pendingUpdateReload && name !== 'song-view') {
    pendingUpdateReload = false;
    setTimeout(autoReloadForUpdate, 0);
  }
}

// ---------------------------------------------------------
// Songs page: search + sort + list rendering
// ---------------------------------------------------------
function bindSongsPage() {
  const input = document.getElementById('search-input');
  input.addEventListener('input', () => {
    state.query = input.value.trim().toLowerCase();
    renderSongList();
  });

  document.querySelectorAll('.sort-btn[data-sort-by]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.sortBy = btn.dataset.sortBy;
      document.querySelectorAll('.sort-btn[data-sort-by]').forEach(b => b.setAttribute('aria-pressed', 'false'));
      btn.setAttribute('aria-pressed', 'true');
      renderSongList();
    });
  });

  document.querySelectorAll('.sort-btn[data-sort-order]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.sortOrder = btn.dataset.sortOrder;
      document.querySelectorAll('.sort-btn[data-sort-order]').forEach(b => b.setAttribute('aria-pressed', 'false'));
      btn.setAttribute('aria-pressed', 'true');
      renderSongList();
    });
  });
}

function stripChords(lyricsArr) {
  return lyricsArr.join(' \n ').replace(/\[[^\]]+\]/g, '');
}

function matchesQuery(song, q) {
  if (!q) return true;

  const haystack = [
    song.title,
    String(song.number),
    ...(song.alternateTitles || []),
    song.artist || '',
    stripChords(song.lyrics),
  ].join(' \n ').toLowerCase();

  // Every word in the query must appear somewhere in the combined text,
  // in any order — so "God awesome" matches "God Is an Awesome God"
  // even though that exact phrase never appears contiguously.
  const words = q.split(/\s+/).filter(Boolean);
  return words.every(word => haystack.includes(word));
}

// Lower rank = more relevant. Used only while a search query is active,
// so exact/close title matches float to the top instead of being buried
// among "contains the word somewhere in the lyrics" results.
function relevanceRank(song, q) {
  const query = q.trim().toLowerCase();
  if (!query) return 6;

  const title = (song.title || '').toLowerCase();
  const altTitles = (song.alternateTitles || []).filter(Boolean).map(a => a.toLowerCase());
  const artist = (song.artist || '').toLowerCase();

  if (title === query) return 0;                              // exact title match
  if (title.startsWith(query)) return 1;                       // title starts with query
  if (title.includes(query)) return 2;                         // title contains query
  if (altTitles.some(a => a === query)) return 3;               // exact alternate title
  if (altTitles.some(a => a.includes(query))) return 4;         // alternate title contains query
  if (artist.includes(query)) return 5;                         // artist match
  return 6;                                                     // everything else (e.g. lyrics)
}

function sortSongs(list, q) {
  const arr = [...list];
  const dir = state.sortOrder === 'desc' ? -1 : 1;
  const query = (q || '').trim();

  arr.sort((a, b) => {
    if (query) {
      const rankA = relevanceRank(a, query);
      const rankB = relevanceRank(b, query);
      if (rankA !== rankB) return rankA - rankB;
    }
    if (state.sortBy === 'num') {
      return (a.number - b.number) * dir;
    }
    return a.title.localeCompare(b.title) * dir;
  });

  return arr;
}

function highlight(text, q) {
  if (!q) return escapeHtml(text);
  const idx = text.toLowerCase().indexOf(q);
  if (idx === -1) return escapeHtml(text);
  return escapeHtml(text.slice(0, idx)) + '<mark>' + escapeHtml(text.slice(idx, idx + q.length)) + '</mark>' + escapeHtml(text.slice(idx + q.length));
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

// sourceKey picks which state.sources entry to render (defaults to
// 'official', the only one that exists in Version 1). listElId/emptyElId/
// countElId let a future second list page (e.g. User Songs) reuse this
// same function against its own DOM ids instead of needing its own copy —
// every v1 call site below uses the defaults, so nothing changes for now.
function renderSongList(opts = {}) {
  const {
    sourceKey = 'official',
    listElId = 'song-list',
    emptyElId = 'empty-state',
    countElId = 'results-count',
  } = opts;

  const source = state.sources[sourceKey];
  const listEl = document.getElementById(listElId);
  const emptyEl = document.getElementById(emptyElId);
  const countEl = document.getElementById(countElId);

  if (!source || source.loadFailed) {
    listEl.innerHTML = `<li class="load-error">${escapeHtml(t('songLoadError'))}</li>`;
    emptyEl.hidden = true;
    countEl.textContent = '';
    return;
  }

  const filtered = sortSongs(source.songs.filter(s => matchesQuery(s, state.query)), state.query);

  countEl.textContent = filtered.length === source.songs.length
    ? t('resultsAll', filtered.length)
    : t('resultsFiltered', filtered.length, source.songs.length);

  listEl.innerHTML = '';
  emptyEl.hidden = filtered.length !== 0;

  const q = state.query;
  filtered.forEach(song => {
    const li = document.createElement('li');
    const row = document.createElement('button');
    row.className = 'song-row';
    row.innerHTML = `
      <span class="song-badge">${song.number}</span>
      <span class="song-row-text">
        <span class="song-row-title">${highlight(song.title, q)}</span>
        ${song.artist ? `<span class="song-row-sub">${escapeHtml(song.artist)}</span>` : ''}
      </span>
    `;
    row.addEventListener('click', () => openSong(song, { sourceKey }));
    li.appendChild(row);
    listEl.appendChild(li);
  });
}

// ---------------------------------------------------------
// Song view: chord-over-lyric rendering + transpose
// ---------------------------------------------------------
function bindSongView() {
  document.getElementById('back-btn').addEventListener('click', () => history.back());

  document.getElementById('transpose-up').addEventListener('click', () => {
    if (state.transpose >= TRANSPOSE_LIMIT) return;
    state.transpose += 1;
    updateTransposeUI();
  });
  document.getElementById('transpose-down').addEventListener('click', () => {
    if (state.transpose <= -TRANSPOSE_LIMIT) return;
    state.transpose -= 1;
    updateTransposeUI();
  });
  document.getElementById('transpose-reset').addEventListener('click', () => {
    state.transpose = 0;
    updateTransposeUI();
  });

  document.querySelectorAll('[data-font]').forEach(btn => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.font;
      if (action === 'lyrics-up') state.lyricsSize = Math.min(1.6, state.lyricsSize + 0.08);
      if (action === 'lyrics-down') state.lyricsSize = Math.max(0.75, state.lyricsSize - 0.08);
      if (action === 'chords-up') state.chordSize = Math.min(1.2, state.chordSize + 0.06);
      if (action === 'chords-down') state.chordSize = Math.max(0.6, state.chordSize - 0.06);
      applyFontSizes();
      localStorage.setItem('sb-lyrics-size', state.lyricsSize);
      localStorage.setItem('sb-chord-size', state.chordSize);
    });
  });
}

function openSong(song, opts = {}) {
  const { pushHistory = true, sourceKey = 'official' } = opts;
  state.activeSong = song;
  state.activeSourceKey = sourceKey;
  state.transpose = 0;

  document.getElementById('sv-number').textContent = `#${song.number}`;
  document.getElementById('sv-title').textContent = song.title;

  const altEl = document.getElementById('sv-alt-title');
  const altTitles = (song.alternateTitles || []).filter(Boolean);
  if (altTitles.length) {
    altEl.textContent = altTitles.join(' • ');
    altEl.hidden = false;
  } else {
    altEl.textContent = '';
    altEl.hidden = true;
  }

  const artistEl = document.getElementById('sv-artist');
  if (song.artist) {
    artistEl.textContent = song.artist;
    artistEl.hidden = false;
  } else {
    artistEl.textContent = '';
    artistEl.hidden = true;
  }

  const labelsEl = document.getElementById('sv-labels');
  labelsEl.innerHTML = (song.labels || [])
    .map(l => `<span class="sv-label-chip">${escapeHtml(l)}</span>`).join('');

  const audioEl = document.getElementById('sv-audio');
  if (song.audio && song.audio.length) {
    audioEl.hidden = false;
    audioEl.innerHTML = song.audio.map(a => {
      const url = escapeHtml(a.url || a);
      const fileName = escapeHtml((a.url || a).split('/').pop());
      return `
        <div class="audio-item">
          <audio controls style="width:100%" src="${url}"></audio>
          <a class="audio-download" href="${url}" download="${fileName}">⭳ ${t('downloadAudio')}</a>
        </div>`;
    }).join('');
  } else {
    audioEl.hidden = true;
    audioEl.innerHTML = '';
  }

  const linksEl = document.getElementById('sv-links');
  if (song.links && song.links.length) {
    linksEl.hidden = false;
    linksEl.innerHTML = song.links.map(l => {
      const url = typeof l === 'string' ? l : l.url;
      const label = (typeof l === 'object' && l.label) ? l.label : t('listenLink');
      return `<a class="sv-link-btn" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
    }).join('');
  } else {
    linksEl.hidden = true;
    linksEl.innerHTML = '';
  }

  updateTransposeUI();
  showPage('song-view', { resetScroll: true });
  if (pushHistory) {
    history.pushState({ page: 'song-view', songId: song.id, sourceKey }, '', location.href);
    if (sourceKey === 'official') usageMetrics.event('song', song.id);
  }
}

function updateTransposeUI() {
  document.getElementById('transpose-offset').textContent =
    (state.transpose > 0 ? '+' : '') + state.transpose;
  document.getElementById('transpose-up').disabled = state.transpose >= TRANSPOSE_LIMIT;
  document.getElementById('transpose-down').disabled = state.transpose <= -TRANSPOSE_LIMIT;
  const song = state.activeSong;
  document.getElementById('sv-key').textContent = song ? transposeChord(song.key, state.transpose) : '—';
  renderLyrics();
}

function transposeChord(chord, steps) {
  if (!chord || !steps) return chord;
  // Split root (+ optional accidental) from the rest (quality/extensions), and handle slash bass.
  const parts = chord.split('/');
  const transposedParts = parts.map(part => transposeSingle(part, steps));
  return transposedParts.join('/');
}

function transposeSingle(token, steps) {
  const m = token.match(/^([A-G])(#|b)?(.*)$/);
  if (!m) return token;
  const [, letter, accidental, rest] = m;
  const useFlats = FLAT_KEYS.has(letter + (accidental || '') + (rest.startsWith('m') ? 'm' : ''));
  const name = letter + (accidental || '');
  let idx = CHROMATIC_SHARP.indexOf(name);
  if (idx === -1) idx = CHROMATIC_FLAT.indexOf(name);
  if (idx === -1) return token;
  const newIdx = ((idx + steps) % 12 + 12) % 12;
  const table = useFlats ? CHROMATIC_FLAT : CHROMATIC_SHARP;
  return table[newIdx] + rest;
}

function renderLyrics() {
  const container = document.getElementById('lyrics-container');
  const song = state.activeSong;
  container.innerHTML = '';
  if (!song) return;

  // Group lines into sections (verses/choruses) using blank lines as
  // boundaries — the same simple convention a future song editor can
  // produce by just leaving a blank line between parts. A section whose
  // first line starts with leading whitespace in the source is treated as
  // an indented part (e.g. a chorus set off from the verses), matching how
  // it's laid out in the original songbook document.
  const sections = [];
  let current = [];
  song.lyrics.forEach(rawLine => {
    if (rawLine.trim() === '') {
      if (current.length) { sections.push(current); current = []; }
    } else {
      current.push(rawLine);
    }
  });
  if (current.length) sections.push(current);

  // Only number parts when there's more than one — a single-section song
  // has nothing to distinguish, so a lone "1" would just be noise.
  const numberParts = sections.length > 1;

  sections.forEach((sectionLines, sectionIdx) => {
    const isIndented = /^\s{2,}/.test(sectionLines[0]);

    const sectionEl = document.createElement('div');
    sectionEl.className = 'lyric-section' + (isIndented ? ' is-indented' : '');

    if (numberParts) {
      const numEl = document.createElement('div');
      numEl.className = 'lyric-section-number';
      numEl.textContent = String(sectionIdx + 1);
      sectionEl.appendChild(numEl);
    }

    sectionLines.forEach((rawLine, lineIdx) => {
      // Leading whitespace on the first line is only a structural indent
      // marker (see isIndented above), not literal spacing to render.
      const line = lineIdx === 0 ? rawLine.replace(/^\s+/, '') : rawLine;

      const lineEl = document.createElement('div');
      lineEl.className = 'lyric-line';

      // Tokenize on [Chord] markers: each chord attaches to the text run that follows it,
      // up to the next chord marker (or end of line). Leading text with no chord is its own token.
      const chordPositions = [...line.matchAll(/\[([^\]]+)\]/g)];
      const tokens = [];
      if (chordPositions.length === 0) {
        tokens.push({ chord: null, text: line });
      } else {
        if (chordPositions[0].index > 0) {
          tokens.push({ chord: null, text: line.slice(0, chordPositions[0].index) });
        }
        chordPositions.forEach((cm, i) => {
          const textStart = cm.index + cm[0].length;
          const textEnd = i + 1 < chordPositions.length ? chordPositions[i + 1].index : line.length;
          tokens.push({ chord: cm[1], text: line.slice(textStart, textEnd) });
        });
      }

      tokens.forEach(tok => {
        const wrap = document.createElement('span');
        wrap.className = 'lyric-token';
        if (tok.chord) {
          const chordEl = document.createElement('span');
          chordEl.className = 'chord-tag';
          chordEl.textContent = transposeChord(tok.chord, state.transpose);
          wrap.appendChild(chordEl);
        } else if (tok.text) {
          const spacer = document.createElement('span');
          spacer.className = 'chord-tag-spacer';
          wrap.appendChild(spacer);
        }
        const textEl = document.createElement('span');
        textEl.className = 'lyric-word';
        textEl.textContent = tok.text || '\u00A0';
        wrap.appendChild(textEl);
        lineEl.appendChild(wrap);
      });

      sectionEl.appendChild(lineEl);
    });

    container.appendChild(sectionEl);
  });
}

// ---------------------------------------------------------
// Settings: theme, UI language, database select, install
// ---------------------------------------------------------
async function copyContactEmail(opts = {}) {
  const { silent = false } = opts;
  const email = (window.SONGBOOK_APP_CONFIG && window.SONGBOOK_APP_CONFIG.contactEmail) || '';
  if (!email) return;
  try {
    await navigator.clipboard.writeText(email);
    if (!silent) showToast(t('toastEmailCopied'));
  } catch (err) {
    console.error('Songbook: clipboard copy failed —', err);
    if (!silent) showToast(t('toastEmailCopyFailed'));
  }
}

// Puts the contact button/email-fallback back to its starting state: button
// visible, fallback hidden. Called on language refresh and every time the
// Settings page is (re)opened, so the button reliably comes back after
// switching pages, reloading, or reopening the app — even though within a
// single visit to Settings it disappears the moment it's clicked.
function resetContactUI() {
  const contactBtn = document.getElementById('about-contact-btn');
  const contactFallback = document.getElementById('about-contact-fallback');
  if (!contactBtn || !contactFallback) return;
  const email = (window.SONGBOOK_APP_CONFIG && window.SONGBOOK_APP_CONFIG.contactEmail) || '';
  if (!email) {
    contactBtn.hidden = true;
    contactFallback.hidden = true;
    return;
  }
  contactBtn.href = `mailto:${email}`;
  contactBtn.hidden = false;
  contactFallback.hidden = true;
}

function donationIban() {
  const value = (window.SONGBOOK_APP_CONFIG || {}).donationIban || '';
  return String(value).replace(/\s/g, '').toUpperCase();
}

function renderDonation() {
  const iban = donationIban();
  document.getElementById('donate-back').setAttribute('aria-label', t('navSettings'));
  document.getElementById('donate-bank').hidden = !iban;
  document.getElementById('t-donateUnavailable').hidden = !!iban;
  document.getElementById('donate-iban-prefix').textContent = iban.slice(0, -10);
  document.getElementById('donate-iban-account').textContent = iban.slice(-10);
}

async function copyDonationIban() {
  const iban = donationIban();
  if (!iban) return;
  try {
    await navigator.clipboard.writeText(iban);
    showToast(t('donateCopied'));
  } catch (_) {
    // The account remains selectable for browsers without clipboard permission.
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('.donate-iban'));
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    showToast(t('donateCopyFailed'));
  }
}

function bindSettings() {
  document.getElementById('donate-open').addEventListener('click', () => { showPage('donate', { pushHistory: true }); usageMetrics.event('donation', 'open'); });
  document.getElementById('donate-back').addEventListener('click', () => history.back());
  document.getElementById('donate-copy').addEventListener('click', () => { usageMetrics.event('donation', 'copy'); void copyDonationIban(); });

  document.getElementById('reload-songs-btn').addEventListener('click', reloadSongLibrary);
  document.getElementById('reload-app-btn').addEventListener('click', reloadApp);

  document.getElementById('about-contact-btn').addEventListener('click', () => {
    // Let the mailto: link proceed as normal (opens the person's mail app,
    // where available) — this fires alongside that, not instead of it.
    copyContactEmail({ silent: true });
    document.getElementById('about-contact-btn').hidden = true;
    document.getElementById('about-contact-fallback').hidden = false;
  });

  document.getElementById('about-contact-copy').addEventListener('click', () => {
    copyContactEmail();
  });

  const toggle = document.getElementById('theme-toggle');
  toggle.addEventListener('click', () => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const next = isDark ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    toggle.setAttribute('aria-checked', String(next === 'dark'));
    localStorage.setItem('sb-theme', next);
  });

  document.querySelectorAll('.accent-swatch').forEach(btn => {
    btn.addEventListener('click', () => {
      const accent = btn.dataset.accent;
      document.documentElement.setAttribute('data-accent', accent);
      localStorage.setItem('sb-accent', accent);
      document.querySelectorAll('.accent-swatch').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
    });
  });

  const langSelect = document.getElementById('ui-lang-select');
  langSelect.addEventListener('change', () => {
    state.lang = langSelect.value;
    localStorage.setItem('sb-ui-lang', state.lang);
    applyLanguage();
  });

  const dbSelect = document.getElementById('db-select');
  // Only 'mn' is a real, selectable option right now (others are coming
  // soon) — this also corrects a stale value left over from an older
  // version of the app that allowed picking a different database.
  dbSelect.value = 'mn';
  localStorage.setItem('sb-db', 'mn');
  dbSelect.addEventListener('change', () => {
    localStorage.setItem('sb-db', dbSelect.value);
    showToast(t('toastDbSaved'));
  });
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.hidden = true; }, 2200);
}

// ---------------------------------------------------------
// PWA: install prompt (Android/Desktop) + iOS fallback
// ---------------------------------------------------------
let deferredPrompt = null;
let installState = 'unavailable'; // 'unavailable' | 'insecure' | 'ios' | 'promptable' | 'installed'

function isStandaloneNow() {
  return window.matchMedia('(display-mode: standalone)').matches
    || window.navigator.standalone === true;
}

function setupInstallPrompt() {
  if (isStandaloneNow()) {
    installState = 'installed';
    refreshInstallLabels();
    return;
  }

  // Install (and the underlying service worker) only work on HTTPS or localhost —
  // this is a browser security requirement, not something the app can work around.
  if (!window.isSecureContext) {
    installState = 'insecure';
    refreshInstallLabels();
    return;
  }

  // Modern iPadOS (13+) spoofs its user agent as a desktop Mac by default, so a
  // plain UA check misses iPads. We additionally detect that case: a "MacIntel"
  // platform that actually has touch support is an iPad, not a real Mac.
  const ua = window.navigator.userAgent;
  const isSpoofedIPad = window.navigator.platform === 'MacIntel'
    && navigator.maxTouchPoints > 1
    && !window.MSStream;
  const isIOS = /iphone|ipad|ipod/i.test(ua) || isSpoofedIPad;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installState = 'promptable';
    refreshInstallLabels();
  });

  document.getElementById('install-btn').addEventListener('click', async () => {
    if (deferredPrompt) {
      // The prompt is single-use: capture and clear it before awaiting, so a
      // stray second click can't reuse an already-consumed prompt event.
      const promptEvent = deferredPrompt;
      deferredPrompt = null;
      promptEvent.prompt();
      await promptEvent.userChoice;
      // Intentionally not branching on `outcome` here: accepting the native
      // dialog does not guarantee installation actually completed. The
      // `appinstalled` event (and isStandaloneNow() as a fallback) is the
      // only source of truth for "installed" — see the listener below.
      if (!isStandaloneNow()) {
        installState = 'unavailable';
        refreshInstallLabels();
      }
    } else if (isIOS) {
      showToast(t('toastIosHint'));
    }
  });

  installState = isIOS ? 'ios' : 'unavailable';
  refreshInstallLabels();

  window.addEventListener('appinstalled', () => {
    installState = 'installed';
    refreshInstallLabels();
  });
}

function refreshInstallLabels() {
  const installBtn = document.getElementById('install-btn');
  const installedBadge = document.getElementById('installed-badge');
  const installSub = document.getElementById('install-sub');
  const installTitle = document.getElementById('install-title');

  installTitle.textContent = t('installTitle');
  installBtn.textContent = t('installBtn');

  switch (installState) {
    case 'installed':
      installBtn.hidden = true;
      installedBadge.hidden = false;
      installedBadge.textContent = t('installedBadgeDone');
      installSub.textContent = t('installSubInstalled');
      break;
    case 'insecure':
      installBtn.hidden = true;
      installedBadge.hidden = true;
      installSub.textContent = t('installSubInsecure');
      break;
    case 'ios':
      installBtn.hidden = false;
      installedBadge.hidden = true;
      installSub.textContent = t('installSubIOS');
      break;
    case 'promptable':
      installBtn.hidden = false;
      installedBadge.hidden = true;
      installSub.textContent = t('installSub');
      break;
    default:
      installBtn.hidden = true;
      installedBadge.hidden = true;
      installSub.textContent = t('installSub');
  }
}

// ---------------------------------------------------------
// Service worker registration (offline-first)
// Requires HTTPS or localhost — browsers refuse to register
// service workers on plain http:// or file:// origins.
// ---------------------------------------------------------
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    console.warn('Songbook: service workers are not supported in this browser — offline mode and Install are unavailable.');
    return;
  }
  if (!window.isSecureContext) {
    console.warn('Songbook: not a secure context (HTTPS or localhost) — service worker registration skipped.');
    return;
  }

  // When an updated service worker takes over an already-open tab/PWA
  // window, the JS that's already parsed and running in memory here is
  // still the OLD version — only the *next* navigation gets the new files.
  // A single manual reload isn't reliably enough to trigger that either:
  // per the spec, a reload's navigation request can start (and still get
  // served by the outgoing worker) before the new one has fully taken
  // over. So instead of relying on the person to notice something's stale
  // and refresh, reload automatically — exactly once — the moment control
  // actually changes hands.
  const hadController = !!navigator.serviceWorker.controller;
  let reloadedForUpdate = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloadedForUpdate) return;
    reloadedForUpdate = true;
    if (hadController) {
      if (state.currentPage === 'song-view') pendingUpdateReload = true;
      else autoReloadForUpdate();
    }
  });

  let lastUpdateCheck = 0, checking = false;
  async function checkUpdate() {
    if (checking || navigator.onLine === false || Date.now() - lastUpdateCheck < 60000) return;
    checking = true; lastUpdateCheck = Date.now();
    try { const reg = await navigator.serviceWorker.getRegistration(); if (reg) await reg.update(); }
    catch (_) {} finally { checking = false; }
  }
  window.addEventListener('online', checkUpdate);
  window.addEventListener('pageshow', checkUpdate);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void checkUpdate(); });
  window.addEventListener('load', () => {
    // updateViaCache: 'none' makes the browser always fetch this script
    // (and anything it imports) fresh over the network when checking for
    // updates, rather than potentially reusing an HTTP-cached copy.
    navigator.serviceWorker.register('service-worker.js', { updateViaCache: 'none' }).then((reg) => {
      console.log('Songbook: service worker registered with scope', reg.scope);
    }).catch(err => {
      console.error('Songbook: service worker registration failed —', err);
    });
  });
}


// First-party usage statistics. No song/donation details are attached to installation IDs.
// Keep this isolated from song loading and offline shell installation.
const legacyUsageMetrics = (() => {
  'use strict';
  const KEY='ngw_usage_v2', LEGACY='ngw_optional_usage_v1', AGG='ngw_aggregate_v1';
  const BASE='https://ngworship-usage.endhunter87.workers.dev';
  const DAY=86400000, MAX_WAIT=900000;
  const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const VERSION=/^v\d{1,3}\.\d{1,3}\.\d{1,4}$/;
  const ACCENTS=['periwinkle','sage','lavender','aqua','cinnamon'];
  const OFFICIAL=location.origin==='https://worship.nextgenunion.uk';
  let timer=null, inFlight=null, aggTimer=null, aggFlight=null;
  const dayNow=()=>new Date().toISOString().slice(0,10);
  const cutoff=()=>new Date(Date.now()-60*DAY).toISOString().slice(0,10);
  const store=(key,val)=>{try{localStorage.setItem(key,JSON.stringify(val));return true;}catch{return false;}};
  const get=key=>{try{return JSON.parse(localStorage.getItem(key)||'null');}catch{return null;}};
  function newId(){
    if(typeof crypto.randomUUID==='function')return crypto.randomUUID();
    const b=crypto.getRandomValues(new Uint8Array(16));b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;
    const h=Array.from(b,x=>x.toString(16).padStart(2,'0')).join('');
    return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);
  }
  const empty=()=>({enabled:true,months:{},days:{},nextTry:0,limit:32});
  function read(create=false){
    if(!OFFICIAL)return null;
    let s=get(KEY);
    if(s?.enabled===false)return null;
    if(s?.enabled===true && s.months && typeof s.days==='object' && s.days)return s;
    if(!create)return null;
    const old=get(LEGACY);
    // Preserve existing enabled installations and their pending observations.
    // The old version erased the key on opt-out; absence cannot distinguish prior choices.
    s=old?.enabled===true&&old.months&&old.days?{...old,limit:32}:empty();
    return store(KEY,s)?s:null;
  }
  const validDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&!Number.isNaN(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d&&d>=cutoff()&&d<=dayNow();
  const validRow=r=>r&&validDay(r.day)&&UUID.test(r.id)&&VERSION.test(r.version)&&[r.online,r.offline,r.browser,r.pwa].every(x=>x===0||x===1)&&(r.online||r.offline)&&(r.browser||r.pwa);
  const payload=r=>({day:r.day,id:r.id,online:r.online,offline:r.offline,browser:r.browser,pwa:r.pwa,version:r.version});
  const same=(a,b)=>a&&Object.keys(b).every(k=>a[k]===b[k]);
  function clean(s){
    for(const [d,r] of Object.entries(s.days))if(!validRow(r)||d!==r.day||s.months[d.slice(0,7)]!==r.id)delete s.days[d];
    for(const m of Object.keys(s.months))if(m<cutoff().slice(0,7)||m>dayNow().slice(0,7)||!UUID.test(s.months[m]))delete s.months[m];
    if(!Number.isFinite(s.nextTry)||s.nextTry>Date.now()+MAX_WAIT)s.nextTry=0;
    if(!Number.isInteger(s.limit)||s.limit<1||s.limit>32)s.limit=32;
    return s;
  }
  function record(){
    try{
      if(document.visibilityState!=='visible')return;
      const s=read(true);if(!s)return;
      clean(s);
      const day=dayNow(),month=day.slice(0,7);
      if(!s.months[month])s.months[month]=newId();
      const pwa=Boolean(navigator.standalone||window.matchMedia('(display-mode: standalone)').matches||window.matchMedia('(display-mode: fullscreen)').matches);
      const old=s.days[day];
      const next={day,id:s.months[month],online:navigator.onLine===false?0:1,offline:navigator.onLine===false?1:0,browser:pwa?0:1,pwa:pwa?1:0,version:APP_VERSION};
      if(old&&old.id===next.id)for(const k of ['online','offline','browser','pwa'])next[k]=Math.max(old[k]||0,next[k]);
      s.days[day]={...next,dirty:!old||old.dirty||!same(old,next)};
      if(store(KEY,s)){schedule();sampleAppearance();}
    }catch{}
  }
  function schedule(){
    if(timer!==null||inFlight||navigator.onLine===false||document.visibilityState!=='visible')return;
    const s=read();if(!s||!Object.values(s.days).some(r=>r?.dirty))return;
    const delay=Math.max(0,Math.min(MAX_WAIT,(Number(s.nextTry)||0)-Date.now()));
    timer=setTimeout(()=>{timer=null;void flush();},delay);
  }
  function backoff(res,s){
    if(res?.status===429){
      const value=Number(res.headers.get('Retry-After'));
      return Date.now()+Math.min(MAX_WAIT,Math.max(30000,Number.isFinite(value)&&value>0?value*1000:MAX_WAIT));
    }
    return Date.now()+Math.min(MAX_WAIT,30000*2**Math.min(5,(s.failures||0))+Math.floor(Math.random()*2000));
  }
  async function post(path,body,controller){
    return fetch(BASE+path,{method:'POST',headers:{'Content-Type':'text/plain;charset=UTF-8'},body:JSON.stringify(body),credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',keepalive:true,signal:controller.signal});
  }
  async function flush(allowHidden=false){
    if(inFlight||navigator.onLine===false||(!allowHidden&&document.visibilityState!=='visible'))return;
    const s=read();if(!s)return;clean(s);
    if(s.nextTry>Date.now())return;
    const rows=Object.values(s.days).filter(r=>r?.dirty).sort((a,b)=>a.day.localeCompare(b.day)).slice(0,s.limit).map(payload);
    if(!rows.length){store(KEY,s);return;}
    s.nextTry=Date.now()+15000;if(!store(KEY,s))return;
    const controller=new AbortController();inFlight=controller;
    const timeout=setTimeout(()=>controller.abort(),8000);
    try{
      const res=await post('/collect',rows,controller);const latest=read();if(!latest)return;
      if(res.status===204){
        for(const r of rows)if(same(latest.days[r.day],r))latest.days[r.day].dirty=false;
        latest.nextTry=0;latest.failures=0;latest.limit=32;
      }else if(res.status===400){
        // Narrow a rejected batch until a single bad row is isolated. Never drop other observations.
        if(rows.length>1)latest.limit=Math.max(1,Math.floor(rows.length/2));
        else if(same(latest.days[rows[0].day],rows[0]))delete latest.days[rows[0].day];
        latest.nextTry=Date.now()+1000;
      }else{latest.nextTry=backoff(res,latest);latest.failures=(latest.failures||0)+1;}
      store(KEY,latest);
    }catch{
      const latest=read();if(latest){latest.nextTry=backoff(null,latest);latest.failures=(latest.failures||0)+1;store(KEY,latest);}
    }finally{clearTimeout(timeout);if(inFlight===controller)inFlight=null;schedule();}
  }
  const aggEmpty=()=>({sampleDay:'',pending:{},batch:null,nextTry:0,failures:0,limit:64});
  const validMetric=(kind,value)=>(kind==='theme'&&['dark','light'].includes(value))||(kind==='accent'&&ACCENTS.includes(value))||(kind==='donation'&&['open','copy'].includes(value))||(kind==='song'&&/^s(?:00[1-9]|0[1-9]\d|[12]\d\d|3[0-5]\d|360)$/.test(value));
  function aggRead(){
    const a=get(AGG);return a&&a.pending&&typeof a.pending==='object'?a:aggEmpty();
  }
  function aggClean(a){
    for(const [k,v] of Object.entries(a.pending)){const [day,kind,label]=k.split('|');if(!validDay(day)||!validMetric(kind,label)||!Number.isInteger(v)||v<1||v>500)delete a.pending[k];}
    if(a.batch&&(!UUID.test(a.batch.batch)||!Array.isArray(a.batch.counts)||!a.batch.counts.every(r=>validDay(r.day)&&validMetric(r.kind,r.label)&&Number.isInteger(r.count)&&r.count>0&&r.count<=500)))a.batch=null;
    if(!Number.isFinite(a.nextTry)||a.nextTry>Date.now()+MAX_WAIT)a.nextTry=0;
    if(!Number.isInteger(a.limit)||a.limit<1||a.limit>64)a.limit=64;
    return a;
  }
  function addMetric(a,kind,label){
    if(!validMetric(kind,label))return;
    const key=[dayNow(),kind,label].join('|');a.pending[key]=Math.min(500,(a.pending[key]||0)+1);
  }
  function sampleAppearance(){
    try{
      const a=aggClean(aggRead());if(a.sampleDay===dayNow()){aggSchedule();return;}
      const theme=document.documentElement.getAttribute('data-theme')==='dark'?'dark':'light';
      const accent=document.documentElement.getAttribute('data-accent')||'aqua';
      addMetric(a,'theme',theme);addMetric(a,'accent',accent);
      a.sampleDay=dayNow();if(store(AGG,a))aggSchedule();
    }catch{}
  }
  function event(kind,label){
    try{
      if(!read(true)||document.visibilityState!=='visible'||!validMetric(kind,label))return;
      const a=aggClean(aggRead());addMetric(a,kind,label);
      if(store(AGG,a))aggSchedule();
    }catch{}
  }
  function aggSchedule(){
    if(aggTimer!==null||aggFlight||navigator.onLine===false||document.visibilityState!=='visible'||!read())return;
    const a=aggRead();if(!a.batch&&!Object.keys(a.pending).length)return;
    const delay=Math.max(1000,Math.min(MAX_WAIT,(Number(a.nextTry)||0)-Date.now()));
    aggTimer=setTimeout(()=>{aggTimer=null;void aggFlush();},delay);
  }
  async function aggFlush(allowHidden=false){
    if(aggFlight||navigator.onLine===false||(!allowHidden&&document.visibilityState!=='visible')||!read())return;
    const a=aggClean(aggRead());if(a.nextTry>Date.now())return;
    if(!a.batch){
      const keys=Object.keys(a.pending).sort().slice(0,a.limit);if(!keys.length){store(AGG,a);return;}
      a.batch={batch:newId(),counts:keys.map(k=>{const [day,kind,label]=k.split('|');return {day,kind,label,count:a.pending[k]};})};
      for(const k of keys)delete a.pending[k];
    }
    const batch=a.batch;
    a.nextTry=Date.now()+15000;if(!store(AGG,a))return;
    const controller=new AbortController();aggFlight=controller;
    const timeout=setTimeout(()=>controller.abort(),8000);
    try{
      const res=await post('/aggregate',batch,controller);if(!read())return;
      const latest=aggRead();if(latest.batch?.batch!==batch.batch)return;
      if(res.status===204){latest.batch=null;latest.nextTry=0;latest.failures=0;latest.limit=64;}
      else if(res.status===400){
        if(batch.counts.length>1){
          latest.limit=Math.max(1,Math.floor(batch.counts.length/2));
          for(const r of batch.counts){const k=[r.day,r.kind,r.label].join('|');latest.pending[k]=Math.min(500,(latest.pending[k]||0)+r.count);}
        }
        latest.batch=null;latest.nextTry=Date.now()+1000;
      }
      else{latest.nextTry=backoff(res,latest);latest.failures=(latest.failures||0)+1;}
      store(AGG,latest);
    }catch{
      if(read()){const latest=aggRead();if(latest.batch?.batch===batch.batch){latest.nextTry=backoff(null,latest);latest.failures=(latest.failures||0)+1;store(AGG,latest);}}
    }finally{clearTimeout(timeout);if(aggFlight===controller)aggFlight=null;aggSchedule();}
  }
  function foreground(){if(!get(KEY)&&get(LEGACY)?.enabled===true)read(true);schedule();aggSchedule();}
  function leaving(){void flush(true);void aggFlush(true);}
  function start(){
    if(!OFFICIAL)return;
    try{
      window.addEventListener('online',foreground);
      
      window.addEventListener('pageshow',foreground);
      document.addEventListener('visibilitychange',()=>document.visibilityState==='visible'?foreground():leaving());
      window.addEventListener('pagehide',leaving);
      window.addEventListener('storage',e=>{if(e.key===KEY){if(!read()){inFlight?.abort();aggFlight?.abort();}}});
      foreground();
    }catch{}
  }
  if(OFFICIAL){
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});
    else start();
  }
  return {event};
})();

// Hour-bucketed activity and separate aggregate usage. No raw song history or
// song/donation/appearance values are written with installation identifiers.
const usageMetrics = (() => {
  'use strict';
  const ORIGIN='https://worship.nextgenunion.uk', BASE='https://ngworship-usage.endhunter87.workers.dev';
  const official=location.origin===ORIGIN;
  const KEY='ngw_usage_v3', AGG='ngw_aggregate_v2', LEGACY='ngw_usage_v2';
  const HOUR=3600000, LIMIT=32, MAX_AGE=60*24, MAX_WAIT=900000;
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const accents=['periwinkle','sage','lavender','aqua','cinnamon'];
  const nowHour=()=>Math.floor(Date.now()/HOUR), localDay=()=>new Date(Date.now()+8*HOUR).toISOString().slice(0,10);
  const get=k=>{try{return JSON.parse(localStorage.getItem(k)||'null')}catch{return null}};
  const put=(k,v)=>{try{localStorage.setItem(k,JSON.stringify(v));return true}catch{return false}};
  const id=()=>crypto.randomUUID?.() || (()=>{const b=crypto.getRandomValues(new Uint8Array(16));b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;const h=Array.from(b,x=>x.toString(16).padStart(2,'0')).join('');return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20)})();
  const enabled=()=>official&&get(LEGACY)?.enabled!==false;
  const visible=()=>document.visibilityState==='visible';
  const validHour=h=>Number.isInteger(h)&&h>=nowHour()-MAX_AGE&&h<=nowHour();
  const validMetric=(kind,label)=>kind==='open'&&label==='app'||kind==='theme'&&['dark','light'].includes(label)||kind==='accent'&&accents.includes(label)||kind==='donation'&&['open','copy'].includes(label)||kind==='song'&&/^s(?:00[1-9]|0[1-9]\d|[12]\d\d|3[0-5]\d|360)$/.test(label);
  const same=(a,b)=>a&&Object.keys(b).every(k=>a[k]===b[k]);
  let initialized=false, hiddenAt=null, boundaryTimer, timers={daily:null,agg:null}, flights={daily:null,agg:null};
  function activity(){
    let s=get(KEY);
    if(!s||!s.rows||typeof s.rows!=='object')s={months:{},rows:{},nextTry:0,limit:LIMIT};
    if(!s.months||typeof s.months!=='object')s.months={};
    const month=localDay().slice(0,7),oldMonth=new Date(Date.now()-MAX_AGE*HOUR+8*HOUR).toISOString().slice(0,7);
    // Adopt the latest existing monthly ID once, then keep it across month
    // boundaries. Pending hour rows keep their original IDs for upload/retry.
    if(!uuid.test(s.installationId)){
      const latestMonth=Object.keys(s.months).filter(m=>/^\d{4}-\d{2}$/.test(m)&&m<=month&&uuid.test(s.months[m])).sort().pop();
      s.installationId=latestMonth?s.months[latestMonth]:id();
    }
    for(const m of Object.keys(s.months))if(m<oldMonth||m>month||!uuid.test(s.months[m]))delete s.months[m];
    // Keep the current-month mapping for an older tab during the update.
    s.months[month]=s.installationId;
    for(const [k,r] of Object.entries(s.rows))if(!r||!validHour(r.hour)||String(r.hour)!==k||!uuid.test(r.id)||!/^v\d{1,3}\.\d{1,3}\.\d{1,4}$/.test(r.version)||![r.online,r.offline,r.browser,r.pwa].every(v=>v===0||v===1)||!(r.online||r.offline)||!(r.browser||r.pwa))delete s.rows[k];
    if(!Number.isInteger(s.limit)||s.limit<1||s.limit>LIMIT)s.limit=LIMIT;
    if(!Number.isFinite(s.nextTry)||s.nextTry>Date.now()+MAX_WAIT)s.nextTry=0;
    return s;
  }
  function aggregate(){
    let a=get(AGG);
    if(!a||!a.pending||typeof a.pending!=='object')a={sampleDay:'',pending:{},batch:null,nextTry:0,failures:0,limit:64};
    for(const [k,n] of Object.entries(a.pending)){const [h,kind,label]=k.split('|');if(!validHour(Number(h))||!validMetric(kind,label)||!Number.isInteger(n)||n<1||n>500)delete a.pending[k]}
    if(a.batch&&(!uuid.test(a.batch.batch)||!Array.isArray(a.batch.counts)||!a.batch.counts.length||a.batch.counts.length>64||!a.batch.counts.every(r=>validHour(r.hour)&&validMetric(r.kind,r.label)&&Number.isInteger(r.count)&&r.count>0&&r.count<=500)))a.batch=null;
    if(!Number.isInteger(a.limit)||a.limit<1||a.limit>64)a.limit=64;
    if(!Number.isFinite(a.nextTry)||a.nextTry>Date.now()+MAX_WAIT)a.nextTry=0;
    return a;
  }
  function add(a,kind,label){const k=[nowHour(),kind,label].join('|');a.pending[k]=Math.min(500,(a.pending[k]||0)+1)}
  function event(kind,label){
    try{if(!enabled()||!visible()||!validMetric(kind,label))return;const a=aggregate();add(a,kind,label);if(put(AGG,a))schedule('agg')}catch{}
  }
  function sample(){
    const a=aggregate();if(a.sampleDay===localDay())return;
    add(a,'theme',document.documentElement.getAttribute('data-theme')==='dark'?'dark':'light');
    const accent=document.documentElement.getAttribute('data-accent')||'aqua';
    if(accents.includes(accent))add(a,'accent',accent);
    a.sampleDay=localDay();if(put(AGG,a))schedule('agg');
  }
  function record(){
    if(!enabled()||!visible())return;
    try{
      const s=activity(),hour=nowHour(),old=s.rows[hour];
      const pwa=Boolean(navigator.standalone||window.matchMedia('(display-mode: standalone)').matches||window.matchMedia('(display-mode: fullscreen)').matches);
      // A still-open older tab may already have recorded this hour. Keep that row's ID.
      const r={hour,id:old?.id||s.installationId,online:navigator.onLine===false?0:1,offline:navigator.onLine===false?1:0,browser:pwa?0:1,pwa:pwa?1:0,version:APP_VERSION};
      if(old&&old.id===r.id)for(const k of ['online','offline','browser','pwa'])r[k]=Math.max(old[k],r[k]);
      s.rows[hour]={...r,dirty:!old||old.dirty||!same(old,r)};
      // Retain the current clean bucket for deduplication, not old observations.
      for(const [k,v] of Object.entries(s.rows))if(Number(k)!==hour&&!v.dirty)delete s.rows[k];
      if(put(KEY,s)){schedule('daily');sample()}
    }catch{}
  }
  function schedule(kind){
    if(!enabled()||!visible()||navigator.onLine===false||timers[kind]!=null||flights[kind])return;
    try{const s=kind==='daily'?activity():aggregate();
      if(kind==='daily'?!Object.values(s.rows).some(r=>r.dirty):!s.batch&&!Object.keys(s.pending).length)return;
      const ms=Math.max(kind==='agg'?1000:0,Math.min(MAX_WAIT,(s.nextTry||0)-Date.now()));
      timers[kind]=setTimeout(()=>{timers[kind]=null;void flush(kind)},ms);
    }catch{}
  }
  function backoff(r,s){const retry=Number(r?.headers?.get('Retry-After'));return Date.now()+Math.min(MAX_WAIT,r?.status===429?(retry>0?retry*1000:MAX_WAIT):30000*2**Math.min(5,s.failures||0))}
  async function flush(kind,hidden=false){
    if(!enabled()||navigator.onLine===false||(!hidden&&!visible())||flights[kind])return;
    let s,body,key=kind==='daily'?KEY:AGG;
    try{
      s=kind==='daily'?activity():aggregate();if(s.nextTry>Date.now())return;
      if(kind==='daily'){body=Object.values(s.rows).filter(r=>r.dirty).sort((a,b)=>a.hour-b.hour).slice(0,s.limit).map(({dirty,...r})=>r);if(!body.length)return}
      else{
        if(!s.batch){const keys=Object.keys(s.pending).sort().slice(0,s.limit);if(!keys.length)return;
          s.batch={batch:id(),counts:keys.map(k=>{const [h,kind,label]=k.split('|');return {hour:Number(h),kind,label,count:s.pending[k]}})};
          keys.forEach(k=>delete s.pending[k]);
        }body=s.batch;
      }
      s.nextTry=Date.now()+15000;if(!put(key,s))return;
    }catch{return}
    const c=new AbortController();flights[kind]=c;const t=setTimeout(()=>c.abort(),8000);
    try{
      const r=await fetch(BASE+(kind==='daily'?'/collect-v2':'/aggregate-v2'),{method:'POST',headers:{'Content-Type':'text/plain;charset=UTF-8'},body:JSON.stringify(body),credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',keepalive:true,signal:c.signal});
      if(!enabled())return;
      const latest=kind==='daily'?activity():aggregate();
      if(kind==='agg'&&latest.batch?.batch!==body.batch)return;
      if(r.status===204){
        if(kind==='daily'){for(const row of body)if(same(latest.rows[row.hour],row))latest.rows[row.hour].dirty=false;latest.limit=LIMIT}
        else{latest.batch=null;latest.limit=64}
        latest.nextTry=0;latest.failures=0;
      } else if(r.status===400){
        if(kind==='daily'){if(body.length>1)latest.limit=Math.max(1,Math.floor(body.length/2));else if(same(latest.rows[body[0].hour],body[0]))delete latest.rows[body[0].hour]}
        else{if(body.counts.length>1){latest.limit=Math.max(1,Math.floor(body.counts.length/2));for(const x of body.counts){const k=[x.hour,x.kind,x.label].join('|');latest.pending[k]=Math.min(500,(latest.pending[k]||0)+x.count)}}latest.batch=null}
        latest.nextTry=Date.now()+1000;
      }else{latest.nextTry=backoff(r,latest);latest.failures=(latest.failures||0)+1}
      put(key,latest);
    }catch{const latest=kind==='daily'?activity():aggregate();if(kind==='daily'||latest.batch?.batch===body.batch){latest.nextTry=backoff(null,latest);latest.failures=(latest.failures||0)+1;put(key,latest)}}
    finally{clearTimeout(t);flights[kind]=null;schedule(kind)}
  }
  // One fresh foreground launch, plus a resume after at least 30 minutes
  // backgrounded. Quick tab-switches do not inflate openings. Hour check
  // catches an app left open across local midnight, including offline.
  function foreground(){
    if(!enabled()||!visible())return;
    if(!initialized){
      initialized=true;let updateReload=false;
      try{const marker=Number(sessionStorage.getItem('ngw_auto_reload'));sessionStorage.removeItem('ngw_auto_reload');updateReload=marker>0&&Date.now()-marker>=0&&Date.now()-marker<300000}catch{}
      if(!updateReload)event('open','app');
    }else if(hiddenAt!==null&&Date.now()-hiddenAt>=30*60000)event('open','app');
    hiddenAt=null;record();schedule('daily');schedule('agg');
    clearTimeout(boundaryTimer);boundaryTimer=setTimeout(foreground,HOUR-Date.now()%HOUR+25);
  }
  function leaving(){
    if(hiddenAt===null)hiddenAt=Date.now();
    clearTimeout(boundaryTimer);void flush('daily',true);void flush('agg',true);
  }
  function start(){if(!official)return;
    window.addEventListener('online',foreground);window.addEventListener('offline',record);
    window.addEventListener('pageshow',foreground);window.addEventListener('pagehide',leaving);
    document.addEventListener('visibilitychange',()=>visible()?foreground():leaving());
    foreground();
  }
  if(official){if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start()}
  return {event};
})();
