// Settings module: GitHub config, FX rates, services catalog, business info, team
import { state, markDirty } from '../core/state.js';
import { el, openModal, closeModal, confirmDialog, toast, select, input, formRow, textarea, button, attachSortFilter, fmtDate } from '../core/ui.js';
import { ghFetch, saveConfig, clearConfig, fetchDb, checkRemote, pullKeepingLocal, saveLocalCache, listGithubFolder, fetchGithubFile, uploadGithubFile, uploadGithubFileEncrypted, fetchGithubFileEncrypted, deleteGithubFile, assertDataLocationPresent, adoptStoredToken, allowDbRollbackForRestore, nextDbRev, forgetDbRevision } from '../core/github.js';
import { canDecryptWith, setRotationPending, isRotationPending, hasPreviousKeys, supportsCompression } from '../core/crypto.js';
import { generateDataKey, importDataKeyFromBase64, installDataKey, clearDataKey, isUnlocked, hasWrappedKeyConfigured, hasSessionWrapKey, unlockOnLogin, isEncryptedEnvelope, encryptJsonToEnvelope, decryptEnvelopeToJson, encryptFilename, decryptFilename, exportActiveDataKeyBase64, generateDebugKey, installDebugKey, exportActiveDebugKeyBase64, hasDebugKeyConfigured, isDebugKeyUnlocked, encryptJsonWithDebugKey } from '../core/crypto.js';
import { verifyPassword } from '../core/auth.js';
import { requestDisconnectOtherSessions, listDevices, killDevice, removeDevice, removeDevices, listSessionHistory, clearSessionHistory, DEVICE_ONLINE_MS } from '../core/presence.js';
import { navigate } from '../core/router.js';
import { loadLib } from '../core/libs.js';
import { redactForDebug } from '../core/redact.js';
import { downloadBytes, fmtFileSize, MAX_UPLOAD_BYTES, storagePathWithExt } from '../core/files.js';
import { patchSettings, upsert, softDelete, listActive, byId, newId, formatMoney, listDeletedRecords, restoreRecord, keepBusinessDetails, permanentlyDeleteRecord, restoreRecords, permanentlyDeleteRecords, purgeDeletedRecords, reapplyRuleToAllPayments, previewRuleApplication, runAllReservationExpenseRules, formatRuleConflictWarning, activityLogEnabled, setActivityLogEnabled, clearActivityLog, ACTIVITY_COLLECTION } from '../core/data.js';
import { setDb } from '../core/state.js';
import { CURRENCIES, SERVICE_UNITS, STREAMS, SERVICE_STREAMS, EXPENSE_CATEGORIES, AIRBNB_TAX_PCT, AIRBNB_CLEANING_FEE } from '../core/config.js';
import { strategySettings, STRATEGY_LABEL, DEFAULTS as STRATEGY_DEFAULTS } from '../core/pricing-strategy.js';
import { feeSettings, DEFAULT_HOST_FEE_BASE_PCT, DEFAULT_VAT_PCT, DEFAULT_WEEKEND_UPLIFT_PCT, DEFAULT_GROWTH_PCT } from '../core/airbnb-fees.js';
import { PDF_TEMPLATES } from '../core/pdf.js';
const generateInvoicePDF = (...a) => import(`../core/pdf.js?v=${window._appV || ''}`).then(m => m.generateInvoicePDF(...a));
import { openPreview as openInvoicePreview, invoicePdfPath, invoicePdfCanonicalName } from './invoices.js';
import { openDetail as openClientDetail } from './clients.js';
import { openDetail as openPropertyDetail } from './properties.js';
import { openExpenseForm } from './expenses.js';

export default {
  id: 'settings',
  label: 'Settings',
  icon: '⚙️',
  render(container) { container.appendChild(build()); },
  // build() runs before the old page is cleared so it can carry the search box's focus over.
  refresh() { const c = document.getElementById('content'); const page = build(); c.innerHTML = ''; c.appendChild(page); },
  destroy() {}
};

// refresh() (above) tears down and rebuilds the ENTIRE settings page from
// scratch on every 'data-loaded' event — which fires from the background
// sync poll roughly every 60s, not just on a real navigation. Every
// collapsible card is a brand-new DOM element each time, so without this its
// open/closed state would silently reset to closed mid-interaction (e.g. the
// user has Trash open with items selected, a background sync tick fires,
// and the card slams shut). Module-scope so it survives across build() calls
// for the life of the page; only a hard reload clears it, which is fine.
const _expandedCards = new Set();

// Same rationale as _expandedCards above — the Reservation Expense Rules
// table is rebuilt from scratch by renderCard() (every Add/Edit/Delete/Run)
// and by the whole-page refresh() on background syncs, so sort/search state
// needs to live at module scope to survive that instead of resetting.
let _rerSortCol = -1, _rerSortDir = 1, _rerSearch = '';

// onFirstOpen (optional): builds an expensive body lazily — called once, the
// first time the card is open (immediately, if it was left open). The whole
// page is rebuilt on every background sync, so a collapsed card shouldn't pay
// for a table (or a network fetch) nobody is looking at. Call this AFTER the
// function onFirstOpen invokes has been defined.
function wireCollapsible(key, header, body, chevron, onFirstOpen = null) {
  let built = !onFirstOpen;
  const ensureBuilt = () => { if (!built) { built = true; onFirstOpen(); } };
  // Tagged so Settings search can find a field's enclosing collapsibles and
  // open them; role/tabindex make the header reachable from the keyboard.
  header.dataset.collapseKey = key;
  body.dataset.collapseKey = key;
  header.setAttribute('role', 'button');
  header.setAttribute('tabindex', '0');
  header.setAttribute('aria-expanded', 'false');
  if (_expandedCards.has(key)) {
    body.style.display = '';
    chevron.classList.add('open');
    header.setAttribute('aria-expanded', 'true');
    ensureBuilt();
  }
  header.addEventListener('click', () => {
    const open = body.style.display !== 'none';
    body.style.display = open ? 'none' : '';
    chevron.classList.toggle('open', !open);
    header.setAttribute('aria-expanded', String(!open));
    if (open) _expandedCards.delete(key); else { _expandedCards.add(key); ensureBuilt(); }
  });
  header.addEventListener('keydown', e => {
    if (e.target !== header || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    header.click();
  });
}

// ── Tabs + search ────────────────────────────────────────────────────────
// Cards are grouped into tabs by their wireCollapsible key. A card whose key
// isn't listed falls into the last tab, so a new card is never lost.
const SETTINGS_TABS = [
  { id: 'business', label: 'Business',            keys: ['business-info', 'service-catalog', 'huf-eur-rates', 'reservation-expense-rules'] },
  { id: 'str',      label: 'Short-term rentals',  keys: ['str-pricing', 'str-fees', 'str-website'] },
  { id: 'security', label: 'Security & devices',  keys: ['encryption', 'devices'] },
  { id: 'data',     label: 'Data & sync',         keys: ['github', 'sync-conflicts', 'trash', 'activity-log', 'repository-maintenance', 'debugExport', 'data'] }
];
const TAB_STORE_KEY = 'bt.settings.tab';
let _activeTab = null;
let _searchQuery = '';
let _highlightTimer = 0;

function loadActiveTab() {
  if (_activeTab) return _activeTab;
  let t = null;
  try { t = localStorage.getItem(TAB_STORE_KEY); } catch { /* storage blocked */ }
  return SETTINGS_TABS.some(x => x.id === t) ? t : SETTINGS_TABS[0].id;
}
function storeActiveTab(id) {
  _activeTab = id;
  try { localStorage.setItem(TAB_STORE_KEY, id); } catch { /* storage blocked */ }
}

const _norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
const _text = node => (node ? node.textContent.replace(/\s+/g, ' ').trim() : '');

// Every searchable setting on the page, read from the DOM (so the list always
// matches what's rendered): card titles, sub-section headings and form rows.
// Lazily-built card bodies (devices, trash…) are found by their card title.
function collectSearchEntries(root) {
  const entries = [];
  for (const panel of root.querySelectorAll('.settings-panel')) {
    const tabId = panel.dataset.tab;
    const tabLabel = SETTINGS_TABS.find(t => t.id === tabId)?.label || '';
    for (const card of panel.querySelectorAll(':scope > .card')) {
      const cardTitle = _text(card.querySelector('.card-header .card-title'));
      const cardSub = _text(card.querySelector('.card-header .card-subtitle'));
      entries.push({ kind: 'card', tabId, tabLabel, label: cardTitle, context: tabLabel, hint: cardSub, target: card, focus: null });
      for (const h of card.querySelectorAll('.sub-section-header, .settings-section > .settings-section-title')) {
        const title = h.classList.contains('settings-section-title') ? _text(h) : _text(h.querySelector('.sub-section-title'));
        const sub = h.classList.contains('settings-section-title') ? _text(h.parentElement.querySelector(':scope > .settings-section-desc')) : _text(h.querySelector('.sub-section-subtitle'));
        entries.push({ kind: 'section', tabId, tabLabel, label: title, context: cardTitle, hint: sub, target: h.parentElement, focus: null });
      }
      for (const row of card.querySelectorAll('.form-row')) {
        if (row.classList.contains('horizontal')) continue;
        const lab = row.querySelector(':scope > .form-label');
        if (!lab) continue;
        const sec = row.closest('.settings-section');
        const secTitle = sec ? _text(sec.querySelector(':scope > .settings-section-title')) : '';
        const extra = [...row.querySelectorAll(':scope > label:not(.form-label), :scope > label label')].map(_text).join(' ');
        entries.push({
          kind: 'field', tabId, tabLabel, label: _text(lab),
          context: secTitle ? `${cardTitle} › ${secTitle}` : cardTitle,
          hint: [_text(row.querySelector(':scope > .fx-hint')), extra].filter(Boolean).join(' '),
          target: row, focus: row.querySelector('input:not([type=hidden]), select, textarea, button')
        });
      }
    }
  }
  return entries;
}

// Ranks label matches above help-text matches; every word must match.
function searchSettings(root, query) {
  const words = _norm(query).split(' ').filter(Boolean);
  if (!words.length) return [];
  const out = [];
  for (const e of collectSearchEntries(root)) {
    const label = _norm(e.label), ctx = _norm(e.context), hint = _norm(e.hint);
    const all = `${label} ${ctx} ${hint}`;
    if (!words.every(w => all.includes(w))) continue;
    let score = 0;
    for (const w of words) {
      if (label.startsWith(w) || label.includes(' ' + w)) score += 6;
      else if (label.includes(w)) score += 4;
      else if (ctx.includes(w)) score += 2;
      else score += 1;
    }
    if (e.kind === 'card') score += 1;
    out.push({ ...e, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 12);
}

function buildSettingsSearch(root, selectTab) {
  const wrap = el('div', { class: 'settings-search' });
  const inputEl = el('input', {
    type: 'search', id: 'settings-search', class: 'input settings-search-input',
    placeholder: 'Search settings (e.g. VAT, discount, trash)…', autocomplete: 'off', spellcheck: 'false',
    role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'settings-search-results',
    'aria-autocomplete': 'list', 'aria-label': 'Search settings'
  });
  const list = el('ul', { id: 'settings-search-results', class: 'settings-search-results', role: 'listbox', hidden: true });
  wrap.appendChild(inputEl);
  wrap.appendChild(list);
  let results = [], active = -1;

  const setActive = i => {
    active = i;
    [...list.children].forEach((li, j) => {
      const on = j === i;
      li.classList.toggle('active', on);
      li.setAttribute('aria-selected', String(on));
      if (on) li.scrollIntoView({ block: 'nearest' });
    });
    if (i >= 0 && list.children[i]) inputEl.setAttribute('aria-activedescendant', list.children[i].id);
    else inputEl.removeAttribute('aria-activedescendant');
  };
  const close = () => { list.hidden = true; inputEl.setAttribute('aria-expanded', 'false'); setActive(-1); };
  const render = () => {
    _searchQuery = inputEl.value;
    results = searchSettings(root, inputEl.value);
    list.innerHTML = '';
    if (!inputEl.value.trim()) { close(); return; }
    if (!results.length) {
      list.appendChild(el('li', { class: 'settings-search-empty', role: 'option', 'aria-disabled': 'true' }, 'No matching settings'));
    }
    results.forEach((r, i) => {
      const li = el('li', { id: `settings-search-opt-${i}`, class: 'settings-search-result', role: 'option', 'aria-selected': 'false' },
        el('span', { class: 'settings-search-label' }, r.label),
        el('span', { class: 'settings-search-context' }, `${r.tabLabel}${r.context && r.context !== r.tabLabel ? ' › ' + r.context : ''}`));
      // mousedown (not click) so the input's blur doesn't close the list first.
      li.addEventListener('mousedown', e => e.preventDefault());
      li.addEventListener('click', () => choose(i));
      list.appendChild(li);
    });
    list.hidden = false;
    inputEl.setAttribute('aria-expanded', 'true');
    setActive(results.length ? 0 : -1);
  };
  const choose = i => {
    const r = results[i];
    if (!r) return;
    close();
    goToSetting(root, r, selectTab);
  };
  inputEl.addEventListener('input', render);
  inputEl.addEventListener('focus', () => { if (inputEl.value.trim()) render(); });
  inputEl.addEventListener('blur', () => setTimeout(close, 120));
  inputEl.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (list.hidden) render(); else if (results.length) setActive((active + 1) % results.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (results.length) setActive(active <= 0 ? results.length - 1 : active - 1); }
    else if (e.key === 'Enter') { e.preventDefault(); if (active >= 0) choose(active); }
    else if (e.key === 'Escape') { if (!list.hidden) { e.preventDefault(); e.stopPropagation(); close(); } else if (inputEl.value) { e.preventDefault(); inputEl.value = ''; _searchQuery = ''; } }
  });
  inputEl.value = _searchQuery;
  return { wrap, input: inputEl };
}

// Switches to the result's tab, opens every collapsible around it, then
// scrolls to it and flashes a highlight (and focuses the field, if any).
function goToSetting(root, r, selectTab) {
  selectTab(r.tabId);
  const target = r.target;
  for (let n = target; n && n !== root; n = n.parentElement) {
    const key = n.dataset?.collapseKey;
    if (key && n.style.display === 'none' && !n.matches('[role=button]')) {
      const header = root.querySelector(`[role=button][data-collapse-key="${CSS.escape(key)}"]`);
      if (header) header.click();
    }
  }
  // A card result opens the card itself too.
  if (r.kind === 'card') {
    const header = target.querySelector(':scope > .card-header--toggle');
    const body = target.querySelector(':scope > .card-collapsible-body');
    if (header && body && body.style.display === 'none') header.click();
  }
  const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({ block: r.kind === 'card' ? 'start' : 'center', behavior: smooth ? 'smooth' : 'auto' });
  for (const h of root.querySelectorAll('.settings-highlight')) h.classList.remove('settings-highlight');
  void target.offsetWidth; // restart the animation on a repeat pick
  target.classList.add('settings-highlight');
  clearTimeout(_highlightTimer);
  _highlightTimer = setTimeout(() => target.classList.remove('settings-highlight'), 2200);
  const f = r.focus || (r.kind === 'card' ? target.querySelector(':scope > .card-header--toggle') : null);
  if (f) try { f.focus({ preventScroll: true }); } catch { /* old browser */ }
}

function buildSettingsTabs(wrap, cards) {
  const header = el('div', { class: 'settings-top' });
  const tablist = el('div', { class: 'tabs settings-tabs', role: 'tablist', 'aria-label': 'Settings sections' });
  const panels = {};
  const tabBtns = {};
  for (const t of SETTINGS_TABS) {
    tabBtns[t.id] = el('button', { type: 'button', class: 'tab settings-tab', role: 'tab', id: `settings-tab-${t.id}`, 'aria-controls': `settings-panel-${t.id}`, dataset: { tab: t.id } }, t.label);
    panels[t.id] = el('div', { class: 'settings-panel', role: 'tabpanel', id: `settings-panel-${t.id}`, 'aria-labelledby': `settings-tab-${t.id}`, dataset: { tab: t.id } });
    tablist.appendChild(tabBtns[t.id]);
  }
  const fallback = SETTINGS_TABS[SETTINGS_TABS.length - 1].id;
  for (const card of cards) {
    if (!card) continue;
    const key = card.querySelector(':scope > [data-collapse-key]')?.dataset.collapseKey;
    const tab = SETTINGS_TABS.find(t => t.keys.includes(key))?.id || fallback;
    panels[tab].appendChild(card);
  }
  // Keep the configured order within each tab.
  for (const t of SETTINGS_TABS) {
    const p = panels[t.id];
    const kids = [...p.children];
    const idx = c => { const k = c.querySelector(':scope > [data-collapse-key]')?.dataset.collapseKey; const i = t.keys.indexOf(k); return i < 0 ? 999 : i; };
    kids.sort((a, b) => idx(a) - idx(b)).forEach(c => p.appendChild(c));
  }
  const selectTab = (id, focus = false) => {
    storeActiveTab(id);
    for (const t of SETTINGS_TABS) {
      const on = t.id === id;
      tabBtns[t.id].classList.toggle('active', on);
      tabBtns[t.id].setAttribute('aria-selected', String(on));
      tabBtns[t.id].setAttribute('tabindex', on ? '0' : '-1');
      panels[t.id].hidden = !on;
    }
    const btn = tabBtns[id];
    if (focus) btn.focus();
    // Keep the chosen tab in view in the sideways-scrolling phone strip.
    if (tablist.scrollWidth > tablist.clientWidth) {
      const l = btn.offsetLeft - tablist.offsetLeft, r = l + btn.offsetWidth;
      if (l < tablist.scrollLeft || r > tablist.scrollLeft + tablist.clientWidth) tablist.scrollLeft = Math.max(0, l - 16);
    }
  };
  tablist.addEventListener('click', e => { const b = e.target.closest('[role=tab]'); if (b) selectTab(b.dataset.tab); });
  tablist.addEventListener('keydown', e => {
    const ids = SETTINGS_TABS.map(t => t.id);
    const cur = ids.indexOf(document.activeElement?.dataset?.tab);
    if (cur < 0) return;
    let next = null;
    if (e.key === 'ArrowRight') next = (cur + 1) % ids.length;
    else if (e.key === 'ArrowLeft') next = (cur - 1 + ids.length) % ids.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = ids.length - 1;
    if (next == null) return;
    e.preventDefault();
    selectTab(ids[next], true);
  });

  const search = buildSettingsSearch(wrap, selectTab);
  header.appendChild(search.wrap);
  header.appendChild(tablist);
  wrap.appendChild(header);
  for (const t of SETTINGS_TABS) wrap.appendChild(panels[t.id]);
  selectTab(loadActiveTab());
  return { selectTab, search };
}

function build() {
  const wrap = el('div', { class: 'view active settings-page' });
  // The page is rebuilt on every background sync; if the person was typing in
  // the search box, give the new box the focus and caret back.
  const prevSearch = document.getElementById('settings-search');
  const hadFocus = prevSearch && document.activeElement === prevSearch;
  const caret = hadFocus ? prevSearch.selectionStart : null;

  const cards = [];
  cards.push(buildGithubCard());
  cards.push(buildEncryptionCard());
  cards.push(buildDevicesCard()); // null for non-admins
  cards.push(buildCurrencyCard());
  cards.push(buildBusinessCard());
  cards.push(...buildStrSettingsCards());
  cards.push(buildServicesCard());
  cards.push(buildReservationExpenseRulesCard());
  // Destructive / data-exfiltrating tools (bulk file deletes, debug export,
  // full restore/import, plaintext export) are admin-only — they used to be
  // shown to every role. Roles are advisory in a static app, but this
  // removes the easy footgun for regular users.
  const isAdmin = state.session?.role === 'admin';
  if (isAdmin) {
    cards.push(buildRepositoryMaintenanceCard());
    cards.push(buildDebugExportCard());
  }
  cards.push(buildTrashCard());
  cards.push(buildActivityLogCard());
  cards.push(buildSyncConflictsCard());
  if (isAdmin) cards.push(buildDangerCard());

  const { search } = buildSettingsTabs(wrap, cards);
  if (hadFocus) {
    setTimeout(() => {
      if (!search.input.isConnected) return;
      search.input.focus({ preventScroll: true });
      try { search.input.setSelectionRange(caret, caret); } catch { /* not supported */ }
    }, 0);
  }
  return wrap;
}

function githubStatusBadge(g) {
  if (!g.owner || !g.repo || !g.token) {
    return el('span', { class: 'badge' }, 'Not configured');
  }
  if (g.lastSyncError && (g.lastSyncError.toLowerCase().includes('conflict'))) {
    return el('span', { class: 'badge danger' }, 'Conflict');
  }
  if (g.lastSyncError && !g.usingCache) {
    return el('span', { class: 'badge danger' }, 'Save failed');
  }
  if (g.usingCache) {
    return el('span', { class: 'badge warning' }, 'Using local cache');
  }
  if (state.dirty) {
    return el('span', { class: 'badge warning' }, 'Local changes pending');
  }
  if (g.lastPushOk) {
    return el('span', { class: 'badge success' }, 'Connected and synced');
  }
  if (g.lastPullOk) {
    return el('span', { class: 'badge success' }, 'Connected');
  }
  return el('span', { class: 'badge' }, 'Configured');
}

// The branch GitHub Pages builds the site from (.github/workflows/pages.yml
// deploys `main`). The bootstrap config is read by every device from the
// Pages site, so it must be written HERE — not to the data branch
// (state.github.branch), which Pages never sees once the data lives on its
// own branch (docs/data-branch.md). A constant, not a config field: the
// privacy guard only allows owner/repo/branch/path in this file.
const PAGES_BRANCH = 'main';

async function pushBootstrapConfig({ owner, repo, branch, path }) {
  const content = JSON.stringify({ owner, repo, branch, path }, null, 2);
  const b64 = btoa(unescape(encodeURIComponent(content)));
  await uploadGithubFile('data/github-config.json', b64, 'Update GitHub bootstrap config', { branch: PAGES_BRANCH });
}

function buildGithubCard() {
  const card = el('div', { class: 'card mb-16' });
  const g = state.github;
  // Merge runtime state with db config so new devices (no localStorage) still see values
  const dbCfg    = state.db.appConfig?.github || {};
  const effOwner  = g.owner  || dbCfg.owner  || '';
  const effRepo   = g.repo   || dbCfg.repo   || '';
  const effBranch = g.branch || dbCfg.branch || 'main';
  const effPath   = g.dbPath || dbCfg.path   || 'data/db.json';
  const effToken  = g.token  || dbCfg.token  || '';
  const isAdmin = state.session?.role === 'admin';

  // \u2500\u2500 Collapsible header \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
  const chevron = el('span', { class: 'card-toggle-chevron' }, '\u25b6');
  const header  = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'GitHub Storage'),
      el('div', { class: 'card-subtitle' }, 'Sync data to a repo so it is accessible to everyone')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' },
      githubStatusBadge(g),
      chevron
    )
  );
  card.appendChild(header);

  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);

  wireCollapsible('github', header, body, chevron);

  // \u2500\u2500 Error banner \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
  if (g.lastSyncError) {
    body.appendChild(el('div', {
      style: 'background:var(--danger-light,#fff0f0);border-left:3px solid var(--danger,#dc3545);padding:8px 12px;margin-bottom:12px;font-size:12px;color:var(--danger,#dc3545);border-radius:4px'
    }, `Last sync error: ${g.lastSyncError}`));
  }

  if (!isAdmin) {
    // Read-only view for non-admins
    const infoGrid = el('div', { style: 'display:grid;grid-template-columns:120px 1fr;gap:8px 16px;font-size:13px;margin-bottom:8px' });
    for (const [label, value] of [
      ['Owner',  effOwner  || '\u2014'],
      ['Repo',   effRepo   || '\u2014'],
      ['Branch', effBranch || 'main'],
      ['Path',   effPath   || 'data/db.json'],
      ['Token',  effToken  ? 'Configured' : 'Not configured'],
    ]) {
      infoGrid.appendChild(el('div', { style: 'color:var(--text-muted)' }, label));
      infoGrid.appendChild(el('div', {}, value));
    }
    body.appendChild(infoGrid);
    return card;
  }

  // Admin edit form
  const ownerI  = input({ value: effOwner,  placeholder: 'github-username' });
  const repoI   = input({ value: effRepo,   placeholder: 'business-tracking' });
  const branchI = input({ value: effBranch, placeholder: 'main' });
  const dbPathI = input({ value: effPath,   placeholder: 'data/db.json' });
  const tokenI  = input({ type: 'password', placeholder: effToken ? 'Leave blank to keep current token' : 'ghp_\u2026' });

  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Owner', ownerI), formRow('Repo', repoI)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Branch', branchI), formRow('Path', dbPathI)));
  body.appendChild(formRow(
    effToken ? 'Token (configured)' : 'Token (PAT)',
    tokenI,
    'Stored only in this browser, encrypted under the team key (never written to db.json). Until the key is unlocked here it is kept in this tab only. Share it with other devices via Copy Setup Link.'
  ));

  const saveBtn = button('Save & Pull', { variant: 'primary', onClick: async () => {
    const owner  = ownerI.value.trim();
    const repo   = repoI.value.trim();
    const branch = branchI.value.trim() || 'main';
    const dbPath = dbPathI.value.trim() || 'data/db.json';
    const token  = tokenI.value.trim() || effToken;

    if (!owner || !repo) { toast('Owner and repo are required', 'danger'); return; }

    const previous = { owner: state.github.owner, repo: state.github.repo, branch: state.github.branch, dbPath: state.github.dbPath };
    try { await saveConfig({ owner, repo, branch, dbPath, token }); }
    catch (e) { toast(e.message, 'danger', 8000); return; } // invalid owner/repo/branch/path — nothing changed

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving\u2026';
    try {
      if (await pullKeepingLocal(previous)) {
        // Same data as before: keep this device's copy, the save merges both.
        const location = { owner, repo, branch: state.github.branch || branch, path: state.github.dbPath || dbPath };
        state.db.appConfig = { ...state.db.appConfig, github: location };
        saveLocalCache(state.db);
        markDirty();
        pushBootstrapConfig(location).catch(() => {});
        // A failed save reports itself and is retried; the edits stay here.
        try {
          await state.github.syncNow?.();
          toast('Connected! Your changes were kept and combined with GitHub.', 'success');
        } catch { /* see above */ }
        setTimeout(() => navigate('settings'), 250);
        return;
      }
      if (state.dirty && !(await confirmDialog(
        'This device has changes that are not saved to GitHub. Loading the data from there replaces them, and they will be lost. Load it anyway?',
        { danger: true, okLabel: 'Discard my changes and load' }
      ))) {
        if (previous.owner) await saveConfig({ ...previous, token });
        toast('Nothing was loaded. Your changes are still on this device.', 'info', 5000);
        return;
      }
      // A merge base from another location means nothing here.
      state.github.remoteDb = null;
      const db = await fetchDb();
      // fetchDb follows a data move announced by the bootstrap config (a 404
      // on the branch typed here) — record where the data was actually read
      // from, so neither db.appConfig nor the bootstrap config ever points at
      // a branch without db.json.
      const readBranch = state.github.branch || branch;
      const readPath   = state.github.dbPath || dbPath;
      if (readBranch !== branch || readPath !== dbPath) {
        branchI.value = readBranch;
        dbPathI.value = readPath;
        toast(`The data now lives on branch "${readBranch}" (${readPath}) — using that instead.`, 'info', 6000);
      }
      // Preserve the config we just set in the fetched db before calling setDb
      if (!db.appConfig) db.appConfig = {};
      db.appConfig.github = { owner, repo, branch: readBranch, path: readPath };
      setDb(db);
      saveLocalCache(state.db);
      markDirty(); // push db.appConfig.github to GitHub
      // Push bootstrap config (no token) so new devices can auto-configure
      pushBootstrapConfig({ owner, repo, branch: readBranch, path: readPath }).catch(() => {});
      toast('Connected! Data loaded from GitHub.', 'success');
      setTimeout(() => navigate('settings'), 250);
    } catch (e) {
      // Config saved locally; push will happen when connection is available
      if (!state.db.appConfig) state.db.appConfig = {};
      state.db.appConfig.github = { owner, repo, branch, path: dbPath };
      markDirty();
      toast('Config saved. Pull failed: ' + e.message, 'warning', 5000);
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save & Pull';
    }
  }});

  const btnRow = el('div', { class: 'flex gap-8', style: 'margin-top:8px' });
  btnRow.appendChild(saveBtn);

  if (effToken) {
    const pushBtn = button('Push Now', { onClick: async () => {
      if (!state.github.syncNow) { toast('Not ready \u2014 reload the page', 'warning'); return; }
      pushBtn.disabled = true;
      pushBtn.textContent = 'Pushing\u2026';
      try {
        await state.github.syncNow();
        toast('Pushed to GitHub', 'success');
      } catch (e) {
        toast('Push failed: ' + (state.github.lastSyncError || e.message), 'danger', 5000);
      } finally {
        pushBtn.disabled = false;
        pushBtn.textContent = 'Push Now';
      }
      setTimeout(() => navigate('settings'), 150);
    }});
    btnRow.appendChild(pushBtn);

    const disconnectBtn = button('Disconnect', { variant: 'danger', onClick: async () => {
      const ok = await confirmDialog('Disconnect from GitHub? Config will be cleared from db.json.', { danger: true, okLabel: 'Disconnect' });
      if (!ok) return;
      if (!state.db.appConfig) state.db.appConfig = {};
      state.db.appConfig.github = { owner: '', repo: '', branch: 'main', path: 'data/db.json' };
      clearConfig();
      markDirty();
      toast('Disconnected from GitHub', 'info');
      setTimeout(() => navigate('settings'), 200);
    }});
    btnRow.appendChild(disconnectBtn);

    // Recovery for "db.json on GitHub reads as an OLDER version" that doesn't
    // clear: accept GitHub's copy as it is (this device's unsaved edits are
    // still merged into it on the next sync).
    const acceptBtn = button('Accept GitHub version', { onClick: async () => {
      const ok = await confirmDialog('Accept db.json on GitHub as it is, even though it looks older than what this device has seen? Only do this if you know why — e.g. someone restored a backup on another device. If you don\'t know why it went back, check who has the GitHub token first.', { danger: true, okLabel: 'Accept' });
      if (!ok) return;
      forgetDbRevision();
      toast('Accepted — reloading to read GitHub again', 'info');
      setTimeout(() => location.reload(), 800);
    }});
    acceptBtn.title = 'Use only when saving keeps failing with "reads as an older version"';
    btnRow.appendChild(acceptBtn);
  }

  body.appendChild(btnRow);

  // Remote session-kill — a stale tab (yours or someone else's) that still has
  // old code loaded, or has simply gone stale, keeps pushing whatever it has
  // in memory. There's no way to force another browser to reload, but this at
  // least stops it from writing: every other session polls for this signal
  // every 30s and, on seeing it, stops pushing to GitHub until *it* reloads.
  if (effToken) {
    const killSection = el('div', {
      style: 'margin-top:16px;padding:12px 14px;background:var(--danger-light,#fff0f0);border:1px solid var(--danger,#dc3545);border-radius:var(--radius-sm)'
    });
    killSection.appendChild(el('div', {
      style: 'font-size:12px;font-weight:600;color:var(--danger,#dc3545);margin-bottom:6px'
    }, '⚠️ Disconnect Other Sessions'));
    killSection.appendChild(el('div', {
      style: 'font-size:12px;color:var(--text-muted);margin-bottom:10px'
    }, 'If another tab, device, or user has this app open and is still saving with old data (e.g. their edits keep reverting yours), use this to stop every other session from pushing to GitHub. It does not delete anything or force anyone to reload — their local edits stay put, they just stop syncing until they refresh. This browser stays connected. This is a convenience, not a security control: a reload reconnects, and the other device keeps its GitHub token, encryption key and cached data. To lock someone out, rotate the GitHub token and the encryption key.'));

    const killBtn = button('Disconnect Other Sessions', { variant: 'danger', onClick: async () => {
      const ok = await confirmDialog(
        'This will stop every OTHER open session (other tabs, devices, or users) from saving to GitHub until they reload. Their local, unsaved edits are not deleted — they just stop syncing. Use this only if you suspect another session is actively conflicting with yours. It does not revoke access: reloading reconnects.',
        { danger: true, okLabel: 'Disconnect Others' }
      );
      if (!ok) return;
      killBtn.disabled = true;
      killBtn.textContent = 'Disconnecting…';
      const sent = await requestDisconnectOtherSessions();
      killBtn.disabled = false;
      killBtn.textContent = 'Disconnect Other Sessions';
      toast(
        sent ? 'Signal sent — other sessions will disconnect within about a minute.' : 'Failed to send — check your connection and try again.',
        sent ? 'success' : 'danger'
      );
    }});
    killSection.appendChild(killBtn);
    body.appendChild(killSection);
  }

  // Setup Link section — prominent, separate from action buttons. A plain
  // "no token" link used to be offered alongside this one, but it's now
  // redundant: app.js Phase 1.5 already auto-configures owner/repo/branch/path
  // for any brand-new visitor straight from data/github-config.json (kept
  // current by Save & Pull below), so a bare link adds nothing over just
  // sharing the site's normal URL. The token is the only thing worth a link.
  if (effOwner && effRepo) {
    const setupSection = el('div', {
      style: 'margin-top:16px;padding:12px 14px;background:var(--info-soft);border:1px solid var(--info);border-radius:var(--radius-sm)'
    });
    setupSection.appendChild(el('div', {
      style: 'font-size:12px;font-weight:600;color:var(--info);margin-bottom:6px'
    }, '🔗 Share Access with New Users'));
    setupSection.appendChild(el('div', {
      style: 'font-size:12px;color:var(--text-muted);margin-bottom:10px'
    }, 'Generate a one-click setup link and share it — anyone who opens it gets auto-configured instantly.'));

    if (effToken) {
      setupSection.appendChild(el('div', {
        style: 'font-size:12px;color:var(--warning, #d97706);margin-bottom:10px;padding:8px 10px;background:rgba(217,119,6,0.08);border-left:3px solid var(--warning, #d97706);border-radius:0 4px 4px 0'
      }, '⚠️ This link includes your GitHub token, giving full write access with no further setup — treat it like a password and share only with someone you trust with write access.'));
    } else {
      setupSection.appendChild(el('div', {
        style: 'font-size:12px;color:var(--text-muted);margin-bottom:10px'
      }, 'This link shares which repo to connect to, but not a token — the recipient still needs their own GitHub Personal Access Token, entered in their own Settings, before anything they do here will actually sync.'));
    }

    const params = new URLSearchParams({ owner: effOwner, repo: effRepo, branch: effBranch, path: effPath });
    if (effToken) params.set('token', effToken);
    const setupUrl = `${window.location.origin}${window.location.pathname}#/setup?${params}`;

    const setupLinkInput = el('input', {
      type: 'text',
      readonly: true,
      style: 'width:100%;font-size:11px;margin-bottom:8px',
      value: setupUrl
    });

    const doCopy = (text, msg) => {
      const fallback = () => {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
        document.body.appendChild(ta);
        ta.focus(); ta.select();
        try { document.execCommand('copy'); toast(msg, 'success', 5000); }
        catch { toast('Copy failed — select the link manually', 'warning', 3000); }
        document.body.removeChild(ta);
      };
      if (navigator.clipboard) {
        navigator.clipboard.writeText(text).then(() => toast(msg, 'success', 5000)).catch(fallback);
      } else {
        fallback();
      }
    };

    const copyBtn = button('Copy Setup Link', { variant: 'primary', onClick: () => {
      setupLinkInput.select();
      doCopy(setupUrl, effToken
        ? '⚠️ Link includes your token — share only with trusted users'
        : 'Link copied — tell the recipient to add their own GitHub token in Settings, or their edits won’t sync');
    }});

    const linkRow = el('div', { class: 'flex gap-8', style: 'align-items:center' });
    linkRow.appendChild(setupLinkInput);
    linkRow.appendChild(copyBtn);
    setupSection.appendChild(linkRow);
    body.appendChild(setupSection);
  }

  if (g.lastSyncError && !g.usingCache) {
    const retryBtn = button('Retry Sync Now', { variant: 'primary', onClick: async () => {
      if (!state.github.syncNow) { toast('Not ready \u2014 reload the page', 'warning'); return; }
      retryBtn.disabled = true;
      retryBtn.textContent = 'Retrying\u2026';
      try {
        await state.github.syncNow();
        toast('Sync successful', 'success');
      } catch (e) {
        toast('Sync failed: ' + (state.github.lastSyncError || e.message), 'danger', 5000);
      } finally {
        retryBtn.disabled = false;
        retryBtn.textContent = 'Retry Sync Now';
      }
      setTimeout(() => navigate('settings'), 150);
    }});
    const retryRow = el('div', { style: 'margin-top:8px' });
    retryRow.appendChild(retryBtn);
    body.appendChild(retryRow);
  }

  return card;
}

// Installing/rotating the data key requires a wrap-key derived from the
// login password (see crypto.js) — normally set at login time, but a
// long-lived resumed session (no password re-entry since before encryption
// existed on this device) never derived one. Prompts for the password once
// in that case, verifies it against the real account, then derives it.
// Resolves true if a wrap-key is now available, false if cancelled/wrong.
function promptForPasswordAndUnlock() {
  if (hasSessionWrapKey()) return Promise.resolve(true);
  return new Promise(resolve => {
    const user = byId('users', state.session?.userId);
    const body = el('div');
    body.appendChild(el('div', { style: 'font-size:13px;color:var(--text-muted);margin-bottom:10px' },
      'Confirm your password to continue.'));
    const passI = input({ type: 'password', placeholder: 'Password' });
    body.appendChild(formRow('Password', passI));
    let settled = false;
    const settle = v => { if (!settled) { settled = true; resolve(v); } };
    const confirmBtn = button('Confirm', { variant: 'primary', onClick: async () => {
      const pw = passI.value;
      if (!pw) { toast('Enter your password', 'danger'); return; }
      const result = user ? await verifyPassword(pw, user) : { ok: false };
      if (!result.ok) { toast('Incorrect password', 'danger'); return; }
      await unlockOnLogin(pw);
      closeModal();
      settle(true);
    }});
    const cancelBtn = button('Cancel', { onClick: () => { closeModal(); settle(false); } });
    openModal({ title: 'Confirm Password', body, footer: [cancelBtn, confirmBtn], onClose: () => settle(false) });
  });
}

function buildEncryptionCard() {
  const card = el('div', { class: 'card mb-16' });
  const isAdmin = state.session?.role === 'admin';

  const unlocked = isUnlocked();
  const configured = hasWrappedKeyConfigured();

  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const statusBadge = unlocked
    ? el('span', { class: 'badge success' }, 'Enabled on this device')
    : configured
      ? el('span', { class: 'badge warning' }, 'Locked')
      : el('span', { class: 'badge' }, 'Not configured');
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Encryption'),
      el('div', { class: 'card-subtitle' }, 'Keeps data unreadable to anyone without this key, even though the repo is public')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' }, statusBadge, chevron)
  );
  card.appendChild(header);

  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);
  wireCollapsible('encryption', header, body, chevron);

  const refreshAfterKeyChange = () => { toast('Encryption key updated', 'success'); setTimeout(() => navigate('settings'), 200); };

  if (unlocked) {
    body.appendChild(el('div', { style: 'font-size:13px;color:var(--text-muted);margin-bottom:12px' },
      'This device can read and write encrypted data. Nothing further is needed here unless you’re rotating the key.'));
  } else {
    body.appendChild(el('div', { style: 'font-size:13px;color:var(--text-muted);margin-bottom:12px' },
      'This device does not have the team’s encryption key yet. Paste it below — get it from whoever set up encryption, through a secure channel (password manager, in person), never email/chat/URL.'));
  }

  const keyI = input({ type: 'password', placeholder: 'Paste encryption key…' });
  const saveKeyBtn = button('Save Key', { variant: 'primary', onClick: async () => {
    const raw = keyI.value.trim();
    if (!raw) { toast('Paste a key first', 'danger'); return; }
    saveKeyBtn.disabled = true;
    try {
      const key = await importDataKeyFromBase64(raw);
      // Check the key against the live data first — installing a wrong key
      // (e.g. the debug key pasted by mistake) would otherwise go unnoticed.
      let remoteEnv = null;
      try {
        const f = await fetchGithubFile(state.github.dbPath || 'data/db.json');
        const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob((f.content || '').replace(/\s/g, '')), c => c.charCodeAt(0))));
        if (isEncryptedEnvelope(parsed)) remoteEnv = parsed;
      } catch { /* offline — can't verify; proceed */ }
      if (remoteEnv && !(await canDecryptWith(key, remoteEnv))) {
        const proceed = await confirmDialog('This key cannot decrypt the data currently on GitHub — it is probably not the team key. Save it anyway? (This device will not save to GitHub until the correct key is entered.)', { danger: true, okLabel: 'Save anyway' });
        if (!proceed) { saveKeyBtn.disabled = false; return; }
        await new Promise(r => setTimeout(r, 250));
      }
      if (!(await promptForPasswordAndUnlock())) { saveKeyBtn.disabled = false; return; }
      await installDataKey(key);
      // A GitHub token entered while no key was unlocked waits in this tab
      // only (github.js writeCfg) — store it encrypted now.
      try { await adoptStoredToken(); } catch { /* best-effort */ }
      refreshAfterKeyChange();
    } catch (e) {
      toast('Invalid key: ' + e.message, 'danger', 5000);
      saveKeyBtn.disabled = false;
    }
  }});
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Encryption Key', keyI), saveKeyBtn));

  if (isAdmin) {
    const defaultGenLabel = configured ? 'Generate New Key (rotates — re-encrypts on next save)' : 'Generate Key';
    // changed=true is the one-time reveal right after generating/rotating a
    // key; changed=false is a plain "look it up again" reveal (e.g. the
    // one-time modal got missed, or a new device needs it) — same layout,
    // but it must not claim the key changed or navigate away.
    const showKeyModal = (base64, { changed = true } = {}) => {
      const body2 = el('div');
      body2.appendChild(el('div', { style: 'font-size:13px;margin-bottom:10px' },
        changed
          ? 'Save this now — it will not be shown again. Store it in a password manager, then share it with every authorized user through a secure channel.'
          : 'This is the key currently active on this device. Store it in a password manager, then share it with every authorized user through a secure channel.'));
      const keyOut = input({ value: base64, readonly: true, style: 'width:100%;font-family:monospace;font-size:12px' });
      body2.appendChild(keyOut);
      openModal({
        title: changed ? 'New Encryption Key' : 'Current Encryption Key',
        body: body2,
        footer: [button('Done', { variant: 'primary', onClick: () => { closeModal(); if (changed) refreshAfterKeyChange(); } })]
      });
    };
    const showNewKeyModal = (base64) => showKeyModal(base64, { changed: true });

    // Every entity type that stores an encrypted attachment path — kept in
    // one place so key rotation and any future attachment-wide operation
    // can't silently miss one. Invoice PDFs are marked `kind: 'invoice'`
    // because their PATH itself is an encrypted filename (invoicePdfPath →
    // encryptFilename) — everything else uses a plain ID-based path, so only
    // invoices need a new path generated (and the old one deleted) once the
    // key switches, or "Check Invoice Repository" would fail to decrypt
    // every existing filename afterward.
    //
    // Deliberately reads state.db[collection] directly instead of
    // listActive() — listActive() filters out anything currently in Trash
    // (deletedAt set), but a trashed record's attachment is still sitting on
    // GitHub under the old key and is fully restorable for up to 90 days
    // (autoPurgeOldDeleted); skipping it here would leave it silently
    // undecryptable the moment someone restores it after rotation.
    const collectAttachments = () => {
      const items = [];
      for (const inv of (state.db.invoices || [])) {
        if (inv.pdfPath) items.push({ path: inv.pdfPath, label: `invoice ${inv.number || inv.id}`, kind: 'invoice', invoice: inv });
      }
      for (const prop of (state.db.properties || [])) {
        for (const doc of (prop.documents || [])) {
          if (doc.path) items.push({ path: doc.path, label: `document "${doc.name}"`, kind: 'simple' });
        }
      }
      for (const client of (state.db.clients || [])) {
        for (const doc of (client.documents || [])) {
          if (doc.path) items.push({ path: doc.path, label: `document "${doc.name}"`, kind: 'simple' });
        }
      }
      for (const exp of (state.db.expenses || [])) {
        if (exp.receipt?.path) items.push({ path: exp.receipt.path, label: `receipt for expense ${exp.id}`, kind: 'simple' });
      }
      return items;
    };

    // "Backup Invoices"/"Backup Property Documents"/"Backup Client Documents"
    // create raw copies of whatever was encrypted at the time, sitting in a
    // backup/ folder with no database record pointing at them — invisible to
    // collectAttachments() above. listBackupFiles() already tolerates a
    // missing folder (returns []), so this is safe to call even if nothing's
    // ever been backed up.
    const collectBackupAttachments = async () => {
      const items = [];
      for (const [label, folder] of [
        ['invoice backup', 'invoices/backup'],
        ['property backup', 'Properties/backup'],
        ['client backup', 'Clients/backup']
      ]) {
        try {
          const files = await listBackupFiles(folder);
          for (const f of files) items.push({ path: f.path, label: `${label} "${f.name}"`, kind: 'simple' });
        } catch (err) {
          console.warn(`[key rotation] Could not list ${folder}:`, err.message);
        }
      }
      return items;
    };

    // "Backup Now" (Danger Zone) writes a FULL db.json-style snapshot to
    // backups/*.json using the same JSON envelope as db.json itself
    // (encryptJsonToEnvelope), not the raw-bytes format the file attachments
    // above use — so these need their own fetch/upload handling (kind:
    // 'backup-snapshot' below). Every one of these predates the rotation and
    // holds the exact same sensitive data as db.json; left unmigrated, every
    // pre-rotation backup becomes permanently unrestorable the moment the
    // key switches, right when a disaster-recovery backup is most likely to
    // be needed.
    const collectBackupSnapshots = async () => {
      const items = [];
      try {
        const files = await listGithubFolder('backups');
        for (const f of files) {
          if (f.name.endsWith('.json')) items.push({ path: f.path, label: `backup snapshot "${f.name}"`, kind: 'backup-snapshot' });
        }
      } catch (err) {
        console.warn('[key rotation] Could not list backups/:', err.message);
      }
      return items;
    };

    const progressTrack = el('div', {
      style: 'height:6px;background:var(--bg-elev-1);border-radius:3px;overflow:hidden;margin-top:8px;display:none'
    });
    const progressFill = el('div', {
      style: 'height:100%;width:0%;background:var(--info,#3b82f6);transition:width 0.15s ease'
    });
    progressTrack.appendChild(progressFill);
    // total/done tracked via closures below rather than DOM reads, so
    // fractional progress survives across the connection-check/fetch/
    // key-switch/upload/push phases without recomputing from scratch.
    let progressTotal = 0, progressDone = 0;
    const progressStart = (total) => {
      progressTotal = Math.max(total, 1);
      progressDone = 0;
      progressFill.style.width = '0%';
      progressTrack.style.display = '';
    };
    const progressStep = () => {
      progressDone++;
      progressFill.style.width = `${Math.min(100, Math.round((progressDone / progressTotal) * 100))}%`;
    };
    const progressEnd = () => { progressTrack.style.display = 'none'; };

    const genBtn = button(defaultGenLabel, {
      variant: configured ? 'danger' : 'primary',
      onClick: async () => {
        if (!(await promptForPasswordAndUnlock())) return;
        await new Promise(r => setTimeout(r, 250)); // let that modal's close() settle — see note below
        const ok = await confirmDialog(
          configured
            ? 'Generating a new key replaces the current one, re-encrypting your data AND every existing invoice PDF / property / client / expense attachment under it. Every other device/user will need the new key afterward or they will be unable to read or save data. Continue?'
            : 'Generate a new random encryption key for this app? You’ll need to save a secure backup of it and share it with every authorized user.',
          { danger: configured, okLabel: 'Generate' }
        );
        if (!ok) return;
        // The confirm dialog's own close() clears the modal overlay ~200ms
        // after resolving — opening the next modal before that finishes lets
        // the delayed cleanup wipe it out from under us (same pitfall as
        // confirmDeleteTwice above). Let it fully settle first.
        await new Promise(r => setTimeout(r, 250));

        if (!configured) {
          // First-ever key: nothing is encrypted yet, so there's nothing to
          // migrate — keep this path simple, no progress bar needed.
          try {
            const { key, base64 } = await generateDataKey();
            await installDataKey(key);
            try { await adoptStoredToken(); } catch { /* best-effort — see the key paste path */ }
            if (state.github.syncNow) { try { await state.github.syncNow(); } catch { /* toast below still shows the key regardless */ } }
            showNewKeyModal(base64);
          } catch (e) {
            toast('Failed to generate key: ' + e.message, 'danger', 5000);
          }
          return;
        }

        // Rotating an existing key. Refuse to even start unless GitHub is
        // actually reachable right now — rotating while disconnected used to
        // install the new key locally with no way to know the push that
        // re-encrypts everything else had silently failed, leaving this
        // device out of sync with what's still on GitHub under the old key.
        genBtn.disabled = true;
        genBtn.textContent = 'Checking connection…';
        let attachments;
        try {
          await checkRemote();
          attachments = [...collectAttachments(), ...(await collectBackupAttachments()), ...(await collectBackupSnapshots())];
        } catch (e) {
          genBtn.disabled = false;
          genBtn.textContent = defaultGenLabel;
          toast('Cannot reach GitHub right now — try again once connected. Nothing has changed.', 'danger', 6000);
          return;
        }
        // Steps: connection check, one fetch + one upload per attachment,
        // installing the new key, and the final data push.
        progressStart(1 + attachments.length * 2 + 1 + 1);
        progressStep();

        // Phase 1: fetch + decrypt every attachment while the OLD key is
        // still active, before touching anything. A failure here aborts
        // cleanly — the key hasn't been switched yet, so nothing is broken.
        const plaintexts = [];
        let fetchFailed = 0;
        for (let i = 0; i < attachments.length; i++) {
          const item = attachments[i];
          genBtn.textContent = `Fetching attachment ${i + 1} / ${attachments.length}…`;
          try {
            if (item.kind === 'backup-snapshot') {
              // Same envelope format as db.json, not the raw-bytes format
              // fetchGithubFileEncrypted expects — decode + parse manually.
              const fileData = await fetchGithubFile(item.path);
              const bytes = Uint8Array.from(atob(fileData.content.replace(/\s/g, '')), c => c.charCodeAt(0));
              let snapshotJson = JSON.parse(new TextDecoder().decode(bytes));
              // A scheduled/GitHub-Actions backup can't decrypt db.json itself
              // (no key access, by design — see .github/workflows/backup.yml)
              // — when the live db.json was encrypted at backup time, its
              // `data` field IS the raw {enc,iv,ct} envelope, one level
              // deeper than a manual "Backup Now" snapshot's own top-level
              // envelope. Checking only the top level here missed this and
              // silently treated the still-encrypted payload as already
              // plain — re-encrypting it under the new key at the re-upload
              // step below then just double-wrapped ciphertext the new key
              // can never open, reporting full success the whole time.
              if (isEncryptedEnvelope(snapshotJson)) {
                snapshotJson = await decryptEnvelopeToJson(snapshotJson);
              } else if (isEncryptedEnvelope(snapshotJson.data)) {
                snapshotJson = { ...snapshotJson, data: await decryptEnvelopeToJson(snapshotJson.data) };
              }
              plaintexts.push({ ...item, snapshotJson });
            } else {
              const fileData = await fetchGithubFileEncrypted(item.path);
              plaintexts.push({ ...item, content: fileData.content });
            }
          } catch (err) {
            console.warn(`[key rotation] Could not fetch ${item.label}:`, err.message);
            fetchFailed++;
          }
          progressStep();
        }
        if (fetchFailed > 0) {
          genBtn.disabled = false;
          genBtn.textContent = defaultGenLabel;
          progressEnd();
          toast(`Could not read ${fetchFailed} of ${attachments.length} attachment(s) — aborted before changing anything. Check your connection and try again.`, 'danger', 8000);
          return;
        }

        // Captured before the switch below discards it from memory/storage —
        // installDataKey() overwrites the one wrapped key slot unconditionally,
        // so this is the only chance to keep a copy. If any re-upload below
        // fails, whatever attachments are still on the old key would
        // otherwise become permanently unrecoverable the moment this
        // function returns (nothing else in the app remembers it).
        let oldKeyBase64 = null;
        try { oldKeyBase64 = await exportActiveDataKeyBase64(); } catch { /* not unlocked — nothing to preserve */ }

        // Phase 2: everything is safely decrypted in memory — now switch to
        // the new key and re-upload each attachment (same path) under it.
        let key, base64;
        try {
          ({ key, base64 } = await generateDataKey());
        } catch (e) {
          genBtn.disabled = false;
          genBtn.textContent = defaultGenLabel;
          progressEnd();
          toast('Failed to generate the new key: ' + e.message, 'danger', 6000);
          return;
        }
        // Escrow the new key BEFORE anything is re-encrypted under it. It used
        // to be revealed only at the very end — a tab closed or crashed during
        // the (many-minute) re-upload loop below left attachments encrypted
        // under a key nobody had ever seen. Cancelling here changes nothing.
        {
          const escrowBody = el('div');
          escrowBody.appendChild(el('div', { style: 'font-size:13px;margin-bottom:10px' },
            'Copy this NEW key into your password manager now, before continuing. Everything will be re-encrypted under it, and every other device/user will need it afterward. (The current key stays stored on this device as a fallback until the rotation has fully finished.)'));
          escrowBody.appendChild(input({ value: base64, readonly: true, style: 'width:100%;font-family:monospace;font-size:12px' }));
          const saved = await confirmDialog(escrowBody, { title: 'Save the new encryption key', okLabel: 'I saved it — continue' });
          if (!saved) {
            genBtn.disabled = false;
            genBtn.textContent = defaultGenLabel;
            progressEnd();
            toast('Key rotation cancelled — nothing was changed.', 'info');
            return;
          }
          await new Promise(r => setTimeout(r, 250)); // let the dialog's close() settle
        }
        try {
          // installDataKey() keeps the replaced key as a "previous" key
          // (crypto.js), so anything not yet re-encrypted — if this loop is
          // interrupted — remains readable on this device. The pending flag
          // is what allows this device's pushes to re-encrypt db.json under
          // the new key (doPushDb otherwise refuses when only an older key
          // can read the remote); it survives a reload so an interrupted
          // rotation still completes on the next save.
          setRotationPending(true);
          await installDataKey(key);
          // Re-encrypt the stored GitHub token under the new key.
          try { await adoptStoredToken(); } catch { /* best-effort */ }
          progressStep();
        } catch (e) {
          genBtn.disabled = false;
          genBtn.textContent = defaultGenLabel;
          progressEnd();
          toast('Failed to generate/install the new key: ' + e.message, 'danger', 6000);
          return;
        }

        const uploadOne = async item => {
          if (item.kind === 'invoice') {
            // The invoice's path IS an encrypted filename (invoicePdfPath),
            // not just encrypted content at a stable ID-based path like
            // everything else — regenerate it under the new key so nothing
            // is left pointing at a filename only the old key can decrypt.
            const newPath = await invoicePdfPath(item.invoice);
            await uploadGithubFileEncrypted(newPath, item.content, 'Update file');
            if (newPath !== item.path) {
              try { await deleteGithubFile(item.path, null, 'Delete file'); } catch { /* old file already gone */ }
              // Re-fetch the CURRENT record rather than reusing item.invoice
              // (a snapshot taken at the start of rotation, before this long
              // attachment loop began) — another user editing this same
              // invoice mid-rotation would otherwise have their edit
              // silently overwritten by the stale pre-rotation copy here.
              const currentInvoice = byId('invoices', item.invoice.id) || item.invoice;
              upsert('invoices', { ...currentInvoice, pdfPath: newPath });
            }
          } else if (item.kind === 'backup-snapshot') {
            // Same envelope format as db.json (see collectBackupSnapshots) —
            // build it manually rather than through uploadGithubFileEncrypted,
            // which only knows the raw-bytes attachment format.
            // Always encrypted — the repo is public (uploadGithubFile would
            // refuse a plaintext snapshot anyway).
            const json = JSON.stringify(await encryptJsonToEnvelope(item.snapshotJson));
            const b64 = btoa(unescape(encodeURIComponent(json)));
            await uploadGithubFile(item.path, b64, 'Update file');
          } else {
            await uploadGithubFileEncrypted(item.path, item.content, 'Update file');
          }
        };

        const failedItems = [];
        for (let i = 0; i < plaintexts.length; i++) {
          const item = plaintexts[i];
          genBtn.textContent = `Re-encrypting ${i + 1} / ${plaintexts.length}…`;
          try {
            await uploadOne(item);
          } catch (err) {
            // One retry after a short pause — the stated failure mode here
            // is a transient network blip, and every attachment that
            // recovers on retry is one less that ends up stranded under a
            // key this device is about to forget.
            try {
              await new Promise(r => setTimeout(r, 500));
              await uploadOne(item);
            } catch (err2) {
              console.warn(`[key rotation] Could not re-upload ${item.label}:`, err2.message);
              failedItems.push(item);
            }
          }
          progressStep();
        }
        const uploadFailed = failedItems.length;

        genBtn.textContent = 'Pushing data…';
        let pushFailed = false;
        if (state.github.syncNow) {
          // Mark dirty so a push really happens even if nothing else changed —
          // db.json itself must be re-encrypted under the new key.
          markDirty();
          try { await state.github.syncNow(); } catch { pushFailed = true; }
        }
        // syncNow() can return without pushing at all (tab disconnected,
        // first sync still running). The pending flag is cleared by the push
        // itself once db.json is really on GitHub under the new key — so if
        // it is still set, the data part of the rotation hasn't happened.
        if (!state.github.syncNow || isRotationPending()) pushFailed = true;
        progressStep();

        genBtn.disabled = false;
        genBtn.textContent = defaultGenLabel;
        progressEnd();

        if (uploadFailed > 0 || pushFailed) {
          const parts = [];
          if (uploadFailed > 0) parts.push(`${uploadFailed} attachment(s) could not be re-encrypted`);
          if (pushFailed) parts.push('the data push failed');
          toast(`New key is active on this device, but ${parts.join(' and ')} — check your connection, then use Push Now. Save the new key below regardless.`, 'danger', 10000);
          // The old key is gone from this device's storage/memory the moment
          // installDataKey() ran above — this is the one remaining chance to
          // hand it back to the admin, since it's the only way to ever read
          // whatever's still stuck under it.
          if (uploadFailed > 0 && oldKeyBase64) {
            const body2 = el('div');
            body2.appendChild(el('div', { style: 'font-size:13px;margin-bottom:10px;color:var(--danger,#dc3545)' },
              `${uploadFailed} attachment(s) below are still encrypted under the OLD key and could not be moved to the new one (even after a retry). Save this OLD key now — without it, these specific files become permanently unreadable.`));
            const oldKeyOut = input({ value: oldKeyBase64, readonly: true, style: 'width:100%;font-family:monospace;font-size:12px;margin-bottom:12px' });
            body2.appendChild(oldKeyOut);
            body2.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted);margin-bottom:4px;font-weight:600' }, 'Affected files:'));
            const list = el('ul', { style: 'font-size:12px;color:var(--text-muted);margin:0;padding-left:18px;max-height:150px;overflow:auto' });
            for (const item of failedItems) list.appendChild(el('li', {}, item.label));
            body2.appendChild(list);
            openModal({
              title: 'Some attachments are stranded under the old key',
              body: body2,
              footer: [button('Done', { variant: 'primary', onClick: () => closeModal() })]
            });
          }
        }

        showNewKeyModal(base64);
      }
    });
    body.appendChild(el('div', { style: 'margin-top:10px' }, genBtn, progressTrack));

    if (unlocked) {
      const revealBtn = button('Reveal Current Key', { variant: 'sm ghost', onClick: async () => {
        try {
          const base64 = await exportActiveDataKeyBase64();
          showKeyModal(base64, { changed: false });
        } catch (e) {
          toast('Could not read the current key: ' + e.message, 'danger', 5000);
        }
      }});
      body.appendChild(el('div', { style: 'margin-top:8px' }, revealBtn));

      body.appendChild(buildCompressionControl());
    }
  }

  if (configured) {
    const removeBtn = button('Remove Key From This Device', { variant: 'sm ghost', onClick: async () => {
      const unfinished = isRotationPending() || hasPreviousKeys();
      const ok = await confirmDialog(
        (unfinished
          ? 'A key change is not finished on this device, and it still holds the previous key. Removing now also removes that previous key, so files not yet re-encrypted can no longer be opened here. '
          : '') + 'Remove the encryption key from this device? You will need to paste it again to read or save data here.',
        { danger: true, okLabel: 'Remove' });
      if (!ok) return;
      clearDataKey();
      toast('Key removed from this device', 'info');
      setTimeout(() => navigate('settings'), 150);
    }});
    body.appendChild(el('div', { style: 'margin-top:10px' }, removeBtn));
  }

  return card;
}

// Admin switch for gzip-compressing db.json inside the encrypted envelope
// (~5-8x smaller file, repo growth and sync traffic). Off by default: an app
// version from before compression support can't read a compressed file, so
// it must only be switched on once every device has loaded the updated app.
// The device registry (presence.js) reports each device's envFormat /
// canCompress, which is checked here before enabling.
function buildCompressionControl() {
  const wrap = el('div', { style: 'margin-top:14px;padding-top:12px;border-top:1px solid var(--border)' });
  const on = state.db.settings?.compressDb === true;
  wrap.appendChild(el('div', { style: 'font-size:13px;font-weight:600;margin-bottom:4px' },
    `Compressed data file: ${on ? 'ON' : 'OFF'}`));
  wrap.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted);margin-bottom:8px;line-height:1.5' },
    'Compresses db.json before encrypting it — about 5-8x smaller, so the repository grows much more slowly and syncing is faster. ' +
    'Only switch this on after EVERY device and open tab has reloaded the app at least once since this option appeared; ' +
    'a device still running an older version cannot read the compressed file.'));
  const btn = button(on ? 'Turn compression off' : 'Turn compression on', { variant: 'sm', onClick: async () => {
    if (on) {
      const ok = await confirmDialog('Turn compression off? The next save writes db.json uncompressed again (larger, but readable by older app versions).', { okLabel: 'Turn off' });
      if (!ok) return;
      patchSettings({ compressDb: false });
      toast('Compression turned off — applies from the next save', 'info');
      setTimeout(() => navigate('settings'), 150);
      return;
    }
    if (!supportsCompression()) { toast('This browser cannot compress — use an up-to-date browser to switch this on.', 'danger', 6000); return; }
    btn.disabled = true;
    let devices = {};
    try { devices = await listDevices(); } catch { /* treated as unknown below */ }
    btn.disabled = false;
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const notReady = Object.entries(devices || {})
      .filter(([id, d]) => id !== state.github.sessionId && (d.lastSeen || 0) >= cutoff &&
        ((Number(d.envFormat) || 1) < 2 || d.canCompress === false))
      .map(([, d]) => `${d.name || d.username || 'Unknown'} — ${d.device || 'unknown device'}${d.canCompress === false ? ' (browser too old)' : ' (not reloaded since the update)'}`);
    const msg = notReady.length
      ? el('div', {},
          el('div', { style: 'margin-bottom:8px;color:var(--danger,#dc3545)' },
            `${notReady.length} device(s) seen in the last 30 days have NOT loaded an app version that can read compressed data:`),
          el('ul', { style: 'font-size:12px;margin:0 0 8px;padding-left:18px' }, ...notReady.map(t => el('li', {}, t))),
          el('div', {}, 'Reload the app on those devices first (or remove devices no longer used in Active Devices). Switch on anyway?'))
      : 'Every device seen in the last 30 days runs an app version that can read compressed data. Switch compression on? The next save will write the smaller file.';
    const ok = await confirmDialog(msg, { title: 'Compress data file', danger: notReady.length > 0, okLabel: notReady.length ? 'Switch on anyway' : 'Switch on' });
    if (!ok) return;
    patchSettings({ compressDb: true });
    toast('Compression switched on — applies from the next save', 'success');
    setTimeout(() => navigate('settings'), 150);
  }});
  wrap.appendChild(btn);
  return wrap;
}

function relativeTime(ts) {
  if (!ts) return 'never';
  const diffMs = Date.now() - ts;
  const mins = Math.round(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

// Admin-only: lists every browser session that has reported into the shared
// device registry (js/core/presence.js), whether it currently has the
// encryption key, and lets an admin disconnect one remotely. See
// killDevice() for what "disconnect" actually means on static hosting — it
// stops that session from syncing within about a minute until it reloads; it
// does not force a reload, touch its local data, or revoke its token or key.
const HISTORY_EVENT_LABELS = {
  login: 'Logged in', logout: 'Logged out', disconnected: 'Disconnected remotely',
  failed_login: 'Failed login attempt'
};

// Admin-only: one section covering both live sessions (js/core/presence.js's
// device registry) and the login/logout/kill audit log
// (recordSessionEvent(), written from auth.js on login, app.js on logout,
// and presence.js itself on a remote-kill) — kept together since they're
// two views of the same underlying question ("who's using this app, from
// where, and when").
function buildDevicesCard() {
  const isAdmin = state.session?.role === 'admin';
  if (!isAdmin) return null;

  const card = el('div', { class: 'card mb-16' });
  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Active Devices & Login History'),
      el('div', { class: 'card-subtitle' }, 'Sessions that have connected recently (only devices with the encryption key unlocked report in), and a log of logins/logouts. Kill/Disconnect only stop a running tab from syncing; they are not a security control.')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' }, chevron)
  );
  card.appendChild(header);

  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);

  const ONLINE_MS = DEVICE_ONLINE_MS; // see presence.js — device rows refresh every ~4 min

  const renderDevicesTable = (container, devices) => {
    const entries = Object.entries(devices).sort((a, b) => (b[1].lastSeen || 0) - (a[1].lastSeen || 0));
    if (entries.length === 0) {
      container.appendChild(el('div', { class: 'empty' }, 'No devices reported yet — they appear here a few seconds after logging in.'));
      return;
    }

    const now = Date.now();
    // Only offline, non-self rows are selectable — an online row's "Kill
    // Session" is a different action (a live signal, not a delete), and you
    // can't remove your own device out from under yourself.
    const selectableIds = entries
      .filter(([sessionId, d]) => sessionId !== state.github.sessionId && (now - (d.lastSeen || 0)) >= ONLINE_MS)
      .map(([sessionId]) => sessionId);
    const selected = new Set();

    const bulkBar = el('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:8px' });
    const bulkBtn = button('Delete Selected', { variant: 'sm danger', onClick: async () => {
      const ids = [...selected];
      const ok = await confirmDialog(
        `Remove ${ids.length} offline device(s) from the list? They're offline, so this only clears their rows — nothing is disconnected.`,
        { danger: true, okLabel: 'Remove' }
      );
      if (!ok) return;
      const removed = await removeDevices(ids);
      toast(removed ? `${ids.length} device(s) removed` : 'Failed to remove — check your connection and try again.', removed ? 'success' : 'danger');
      if (removed) renderAll();
    }});
    bulkBtn.disabled = true;
    bulkBar.appendChild(bulkBtn);
    if (selectableIds.length > 0) container.appendChild(bulkBar);

    const updateBulkBtn = () => {
      bulkBtn.disabled = selected.size === 0;
      bulkBtn.textContent = selected.size > 0 ? `Delete Selected (${selected.size})` : 'Delete Selected';
    };

    const tw = el('div', { class: 'table-wrap' });
    const t  = el('table', { class: 'table' });
    const thead = el('thead');
    const htr = el('tr');
    const selectAllCb = el('input', { type: 'checkbox' });
    selectAllCb.disabled = selectableIds.length === 0;
    selectAllCb.onchange = () => {
      selected.clear();
      if (selectAllCb.checked) selectableIds.forEach(id => selected.add(id));
      for (const cb of tb.querySelectorAll('input[type=checkbox][data-session-id]')) {
        cb.checked = selectAllCb.checked;
      }
      updateBulkBtn();
    };
    htr.appendChild(el('th', {}, selectableIds.length > 0 ? selectAllCb : null));
    ['User', 'Device', 'Status', 'Encryption Key', ''].forEach(label => htr.appendChild(el('th', {}, label)));
    thead.appendChild(htr);
    t.appendChild(thead);

    const tb = el('tbody');
    for (const [sessionId, d] of entries) {
      const isSelf = sessionId === state.github.sessionId;
      const online = (now - (d.lastSeen || 0)) < ONLINE_MS;
      const selectable = !isSelf && !online;

      const tr = el('tr');
      const selectCell = el('td', {});
      if (selectable) {
        const cb = el('input', { type: 'checkbox' });
        cb.dataset.sessionId = sessionId;
        cb.onchange = () => {
          if (cb.checked) selected.add(sessionId); else selected.delete(sessionId);
          selectAllCb.checked = selected.size === selectableIds.length;
          updateBulkBtn();
        };
        selectCell.appendChild(cb);
      }
      tr.appendChild(selectCell);
      tr.appendChild(el('td', {},
        d.name || d.username || 'Unknown',
        isSelf ? el('span', { class: 'badge', style: 'margin-left:6px' }, 'This device') : null
      ));
      tr.appendChild(el('td', { style: 'font-size:12px;color:var(--text-muted)' },
        d.deviceType ? `${capitalizeFirst(d.deviceType)} · ${d.device || 'Unknown'}` : (d.device || '—')
      ));
      tr.appendChild(el('td', {},
        online
          ? el('span', { class: 'badge success' }, 'Online')
          : el('span', { class: 'badge' }, `Last seen ${relativeTime(d.lastSeen)}`)
      ));
      tr.appendChild(el('td', {},
        d.hasKey
          ? el('span', { class: 'badge success' }, 'Unlocked')
          : d.keyConfigured
            ? el('span', { class: 'badge warning' }, 'Locked')
            : el('span', { class: 'badge' }, 'Not configured')
      ));

      const actions = el('td', { class: 'right' });
      if (!isSelf && online) {
        actions.appendChild(button('Kill Session', { variant: 'sm ghost', onClick: async () => {
          const ok = await confirmDialog(
            `Disconnect ${d.name || d.username || 'this device'}? It stops syncing to GitHub within about a minute — nothing is deleted, and it isn't forced to reload. This is a convenience, not a security control: reloading reconnects it, and it keeps its GitHub token and encryption key. To lock a lost device out, rotate the GitHub token and the encryption key.`,
            { danger: true, okLabel: 'Disconnect' }
          );
          if (!ok) return;
          const sent = await killDevice(sessionId);
          toast(
            sent ? 'Signal sent — that device disconnects within about a minute.' : 'Failed to send — check your connection and try again.',
            sent ? 'success' : 'danger'
          );
        }}));
      } else if (!isSelf) {
        // Offline — no live tab left for a kill signal to reach, so this just
        // clears the stale row instead.
        actions.appendChild(button('Remove', { variant: 'sm ghost', onClick: async () => {
          const ok = await confirmDialog(
            `Remove ${d.name || d.username || 'this device'} from the list? It's offline, so this only clears its row — nothing is disconnected.`,
            { danger: true, okLabel: 'Remove' }
          );
          if (!ok) return;
          const removed = await removeDevice(sessionId);
          toast(removed ? 'Device removed' : 'Failed to remove — check your connection and try again.', removed ? 'success' : 'danger');
          if (removed) renderAll();
        }}));
      }
      tr.appendChild(actions);
      tb.appendChild(tr);
    }
    t.appendChild(tb);
    tw.appendChild(t);
    container.appendChild(tw);
  };

  const renderHistoryTable = (container, events) => {
    const sorted = events.slice().reverse(); // newest first
    if (sorted.length === 0) {
      container.appendChild(el('div', { class: 'empty' }, 'No login activity recorded yet'));
      return;
    }

    const tw = el('div', { class: 'table-wrap' });
    const t  = el('table', { class: 'table' });
    const thead = el('thead');
    const htr = el('tr');
    ['Event', 'User', 'Device', 'When'].forEach(label => htr.appendChild(el('th', {}, label)));
    thead.appendChild(htr);
    t.appendChild(thead);

    const tb = el('tbody');
    for (const ev of sorted.slice(0, 200)) {
      const tr = el('tr');
      const badgeClass = ev.type === 'login' ? 'success'
        : (ev.type === 'disconnected' || ev.type === 'failed_login') ? 'danger' : '';
      tr.appendChild(el('td', {}, el('span', { class: `badge ${badgeClass}` }, HISTORY_EVENT_LABELS[ev.type] || ev.type)));
      tr.appendChild(el('td', {}, ev.type === 'failed_login' ? '(not recorded)' : (ev.name || ev.username || 'Unknown')));
      tr.appendChild(el('td', { style: 'font-size:12px;color:var(--text-muted)' },
        ev.deviceType ? `${capitalizeFirst(ev.deviceType)} · ${ev.device || 'Unknown'}` : (ev.device || '—')
      ));
      tr.appendChild(el('td', { style: 'font-size:12px;white-space:nowrap' }, ev.at ? new Date(ev.at).toLocaleString() : '—'));
      tb.appendChild(tr);
    }
    t.appendChild(tb);
    tw.appendChild(t);
    container.appendChild(tw);
    if (sorted.length > 200) {
      container.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted);margin-top:8px' },
        `Showing the 200 most recent of ${sorted.length} events.`));
    }
  };

  const renderAll = async () => {
    body.innerHTML = '';
    body.appendChild(el('div', { class: 'empty' }, 'Loading…'));
    const [devices, history] = await Promise.all([listDevices(), listSessionHistory()]);
    body.innerHTML = '';

    body.appendChild(el('div', { style: 'margin-bottom:10px;text-align:right' },
      button('Refresh', { variant: 'sm ghost', onClick: renderAll })
    ));

    body.appendChild(el('div', { class: 'card-subtitle', style: 'margin-bottom:8px' }, 'Active Devices'));
    renderDevicesTable(body, devices);

    body.appendChild(el('div', { style: 'display:flex;align-items:center;justify-content:space-between;margin:20px 0 8px' },
      el('div', { class: 'card-subtitle' }, 'Login History'),
      history.length > 0 ? button('Clear History', { variant: 'sm ghost', onClick: async () => {
        const ok = await confirmDialog(
          `Permanently delete all ${history.length} login history event(s)? This cannot be undone.`,
          { danger: true, okLabel: 'Clear' }
        );
        if (!ok) return;
        const cleared = await clearSessionHistory();
        toast(cleared ? 'Login history cleared' : 'Failed to clear — check your connection and try again.', cleared ? 'success' : 'danger');
        if (cleared) renderAll();
      }}) : null
    ));
    renderHistoryTable(body, history);
  };

  // Fetched from GitHub only once the card is opened — not on every settings
  // build (which the 60s background sync repeats).
  wireCollapsible('devices', header, body, chevron, renderAll);
  return card;
}

function buildCurrencyCard() {
  const card = el('div', { class: 'card mb-16' });

  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const addYearBtn = button('+ Add Year', { variant: 'primary', onClick: async (e) => { e.stopPropagation(); const added = await openAddYearForm(); if (added) renderCard(); } });
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'HUF/EUR Annual Rates'),
      el('div', { class: 'card-subtitle' }, 'Fixed yearly conversion rate: 1 HUF = X EUR')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' },
      addYearBtn,
      chevron
    )
  );
  card.appendChild(header);

  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);

  wireCollapsible('huf-eur-rates', header, body, chevron);

  const renderCard = () => {
    body.innerHTML = '';

    const yearRates = state.db.settings?.fxRates?.yearRates || {};
    const years = Object.keys(yearRates).sort().reverse();

    if (years.length === 0) {
      body.appendChild(el('div', { class: 'empty' }, 'No rates defined. Add a year to get started.'));
    } else {
      const t = el('table', { class: 'table' });
      t.innerHTML = `<thead><tr><th>Year</th><th>1 HUF = EUR</th><th></th></tr></thead>`;
      const tb = el('tbody');
      for (const yr of years) {
        const rateI = input({ type: 'number', value: yearRates[yr], step: 0.000001, min: 0, style: 'width:140px' });
        const saveBtn = button('Save', { variant: 'sm primary', onClick: () => {
          const r = Number(rateI.value);
          const problem = hufRateProblem(r);
          if (problem) { toast(problem, 'danger', 6000); return; }
          state.db.settings.fxRates.yearRates[yr] = r;
          markDirty();
          toast(`${yr} rate saved`, 'success');
        }});
        const delBtn = button('Del', { variant: 'sm ghost', onClick: async () => {
          const ok = await confirmDialog(`Remove the ${yr} rate?`, { danger: true, okLabel: 'Remove' });
          if (!ok) return;
          delete state.db.settings.fxRates.yearRates[yr];
          markDirty();
          renderCard();
        }});
        const td = el('td', { class: 'right' });
        td.appendChild(saveBtn);
        td.appendChild(delBtn);
        const tr = el('tr');
        tr.appendChild(el('td', {}, yr));
        tr.appendChild(el('td', {}, rateI));
        tr.appendChild(td);
        tb.appendChild(tr);
      }
      t.appendChild(tb);
      body.appendChild(el('div', { class: 'table-wrap' }, t));
    }

  };

  renderCard();
  return card;
}

// The box takes "1 HUF = EUR", a small number. Typing it the other way round
// (400 instead of 0.0025) would inflate every forint amount in the app.
function hufRateProblem(r) {
  if (!r || r <= 0) return 'Enter a valid rate';
  if (r >= 0.1) return `That looks upside down: the box is the value of 1 HUF in euros, e.g. 0.0025${r >= 1 ? ` (${r} HUF per euro would be ${Number((1 / r).toFixed(6))})` : ''}.`;
  return null;
}

// Opens the "Add Annual Rate" modal, optionally prefilled with a specific
// year (e.g. a HUF record whose year has no rate configured yet). Resolves
// once the modal closes however it closes — added, cancelled, or dismissed —
// with true only if a rate was actually saved, so a caller that needs to
// proceed either way (e.g. finishing an expense save) doesn't need a
// separate onClose handler.
export function openAddYearForm(prefillYear) {
  return new Promise(resolve => {
    let settled = false;
    const settle = v => { if (!settled) { settled = true; resolve(v); } };
    const yearI = input({ type: 'number', value: prefillYear || new Date().getFullYear(), min: 2000, max: 2100, step: 1 });
    const rateI = input({ type: 'number', step: 0.000001, min: 0, placeholder: 'e.g. 0.00256' });
    const body = el('div', {});
    body.appendChild(formRow('Year', yearI));
    body.appendChild(formRow('1 HUF = EUR', rateI));
    const saveBtn = button('Add', { variant: 'primary', onClick: () => {
      const yr = String(Number(yearI.value) | 0);
      const r = Number(rateI.value);
      if (!yr || Number(yr) < 2000) { toast('Enter a valid year', 'danger'); return; }
      const problem = hufRateProblem(r);
      if (problem) { toast(problem, 'danger', 6000); return; }
      if (!state.db.settings.fxRates) state.db.settings.fxRates = { yearRates: {} };
      if (!state.db.settings.fxRates.yearRates) state.db.settings.fxRates.yearRates = {};
      state.db.settings.fxRates.yearRates[yr] = r;
      markDirty();
      toast(`${yr} rate added`, 'success');
      close();
      settle(true);
    }});
    const { close } = openModal({
      title: 'Add Annual Rate', body,
      footer: [button('Cancel', { onClick: () => { close(); settle(false); } }), saveBtn],
      onClose: () => settle(false)
    });
  });
}

function buildBusinessCard() {
  const card = el('div', { class: 'card mb-16' });
  const b = state.db.settings?.business || {};

  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Business Info (on invoices)')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' },
      chevron
    )
  );
  card.appendChild(header);

  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);

  wireCollapsible('business-info', header, body, chevron);

  const nameI = input({ value: b.name });
  const emailI = input({ value: b.email });
  const addressI = input({ value: b.address });
  const regI = input({ value: b.registrationNumber, placeholder: 'e.g. 01-09-123456' });
  const vatI = input({ value: b.vatNumber, placeholder: 'e.g. HU12345678' });
  const ibanI = input({ value: b.iban, placeholder: 'e.g. HU42 1177 3016 1111...' });
  const bicI = input({ value: b.bic, placeholder: 'e.g. OTPVHUHB' });
  const swiftI = input({ value: b.swift, placeholder: 'Same as BIC or separate SWIFT code' });
  bicI.oninput  = () => { bicI.value  = bicI.value.toUpperCase(); };
  swiftI.oninput = () => { swiftI.value = swiftI.value.toUpperCase(); };
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Business Name', nameI), formRow('Email', emailI)));
  body.appendChild(formRow('Address', addressI));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Company Registration No.', regI), formRow('VAT Number', vatI)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('IBAN', ibanI), formRow('BIC', bicI)));
  body.appendChild(formRow('SWIFT', swiftI, 'Used on invoice payment details. BIC and SWIFT are often identical.'));

  const tplS = select(PDF_TEMPLATES.map(t => ({ value: t.value, label: t.label })), b.invoiceTemplate || 'standard');
  const tplDesc = el('span', { style: 'font-size:12px;color:var(--text-muted);margin-top:4px;display:block' });
  const updateTplDesc = () => {
    const found = PDF_TEMPLATES.find(t => t.value === tplS.value);
    tplDesc.textContent = found ? found.description : '';
  };
  tplS.addEventListener('change', updateTplDesc);
  updateTplDesc();
  const tplWrap = el('div', {});
  tplWrap.appendChild(tplS);
  tplWrap.appendChild(tplDesc);
  body.appendChild(formRow('Invoice PDF Template', tplWrap, 'Applied to all generated PDFs (does not affect already-uploaded files)'));

  const save = button('Save', { variant: 'primary', onClick: async () => {
    const iban  = ibanI.value.trim().replace(/\s/g, '').toUpperCase();
    const bic   = bicI.value.trim().toUpperCase();
    const swift = swiftI.value.trim().toUpperCase();
    const reg   = regI.value.trim();
    const BIC_RE = /^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/;
    // These are printed on invoices, so a doubtful one is only saved on purpose.
    const problems = [];
    if (iban  && !/^[A-Z]{2}\d{2}[A-Z0-9]{1,30}$/.test(iban))  problems.push('IBAN format looks incorrect.');
    if (bic   && !BIC_RE.test(bic))   problems.push('BIC must be 8 or 11 characters (e.g. OTPVHUHB).');
    if (swift && !BIC_RE.test(swift)) problems.push('SWIFT must be 8 or 11 characters (e.g. OTPVHUHBXXX).');
    if (problems.length && !(await confirmDialog(`${problems.join(' ')} Save anyway?`, { okLabel: 'Save anyway' }))) return;
    if (reg   && !/^[A-Z0-9][A-Z0-9 \-\.]{3,}$/i.test(reg)) { toast('Company registration number looks incorrect', 'warning'); }
    const business = {
      ...b,
      name: nameI.value.trim(),
      email: emailI.value.trim(),
      address: addressI.value.trim(),
      registrationNumber: reg,
      vatNumber: vatI.value.trim(),
      iban,
      bic,
      swift,
      invoiceTemplate: tplS.value
    };
    // Invoices already issued keep the details they were issued with.
    keepBusinessDetails(state.db.settings.business, business);
    state.db.settings.business = business;
    markDirty();
    toast('Saved', 'success');
  }});
  body.appendChild(save);
  return card;
}

// One card per topic, each collapsible like the cards on the other tabs. They
// share one set of saved settings, so every card's Save stores all of them.
function buildStrSettingsCards() {
  const af = state.db.settings?.airbnb || {};

  const section = (key, title, desc) => {
    const card = el('div', { class: 'card mb-16' });
    const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
    const header = el('div', { class: 'card-header card-header--toggle' },
      el('div', {}, el('div', { class: 'card-title' }, title), el('div', { class: 'card-subtitle' }, desc)),
      el('div', { style: 'display:flex;align-items:center;gap:8px' }, chevron));
    const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
    card.appendChild(header);
    card.appendChild(body);
    wireCollapsible(key, header, body, chevron);
    return { card, body };
  };
  const pricing  = section('str-pricing', 'Pricing', 'How STR Daily Rates turns past prices into suggested rates.');
  const fees     = section('str-fees', 'Fees', 'What Airbnb keeps, tax and the cleaning fee.');
  const website  = section('str-website', 'Website & calendar', 'What the public website shows, and the Airbnb calendar.');
  const all = [pricing, fees, website];
  const secFees = fees.body, secPricing = pricing.body, secSpecial = pricing.body, secWebsite = website.body, secCal = website.body;

  secFees.appendChild(el('div', { class: 'settings-section-intro' },
    'Airbnb takes one host-only fee (15.5% + VAT) out of your price and adds no guest fee. ' +
    'Bookings made before 13 Oct 2026 are converted automatically, so that you receive the same.'));

  const pctInput = (v, d, attrs = {}) => input({ value: v != null ? v : d, type: 'number', step: '0.1', placeholder: String(d), ...attrs });
  const hostI = pctInput(af.hostFeeBasePct, DEFAULT_HOST_FEE_BASE_PCT);
  const vatI  = pctInput(af.vatPct, DEFAULT_VAT_PCT);
  const effectiveFee = el('div', { style: 'font-size:12px;color:var(--text-muted);margin:-4px 0 10px' });
  const showFee = () => {
    const f = feeSettings({ hostFeeBasePct: hostI.value, vatPct: vatI.value });
    effectiveFee.textContent = `Airbnb keeps ${f.hostFeePct}% of each new booking (${f.hostFeeBasePct}% + ${f.vatPct}% VAT); old split-fee bookings: ${f.splitHostFeePct}%.`;
  };
  hostI.addEventListener('input', showFee); vatI.addEventListener('input', showFee); showFee();
  secFees.appendChild(el('div', { class: 'form-row horizontal' },
    formRow('Host fee % (before VAT)', hostI, 'Airbnb\'s host-only fee — 15.5% since 13 Oct 2026.'),
    formRow('VAT on Airbnb\'s fee %', vatI, 'VAT Airbnb charges on its fee (also on the old 3% fee). Your payouts fit 19%.')
  ));
  secFees.appendChild(effectiveFee);

  const weekendI = pctInput(af.weekendUpliftPct, DEFAULT_WEEKEND_UPLIFT_PCT, { min: '0', max: '100' });
  const growthI  = pctInput(af.growthPct, DEFAULT_GROWTH_PCT, { min: '-50', max: '100' });
  secPricing.appendChild(el('div', { class: 'form-row horizontal' },
    formRow('Weekend uplift %', weekendI, 'Added to Friday and Saturday nights in STR Daily Rates (suggestions and confirmed targets) and on the website.'),
    formRow('Yearly price growth %', growthI, 'Past years\' prices are raised by this per year. 0 = measured automatically for each property (0–8%); a property\'s own Growth % in STR Daily Rates beats this.')
  ));

  // Pricing strategy (global default; a property or a month can override it in STR Daily Rates).
  const ssCur = strategySettings(af);
  const stratS = select([
    { value: 'auto', label: 'Auto — from booking pace vs last year (recommended)' },
    { value: 'fill', label: 'Fill nights — below the suggestion, last-minute drop' },
    { value: 'balanced', label: 'Balanced — the suggestion as it is' },
    { value: 'maximise', label: 'Maximise rate — above the suggestion' }
  ], ssCur.strategy);
  const fixedC = el('input', { type: 'checkbox' });
  fixedC.checked = af.fixedPrices === true;
  secPricing.appendChild(formRow('Dynamic pricing',
    el('label', { style: 'display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer' }, fixedC,
      'Turn it off (fixed prices)'),
    'Prices ignore booking pace, last-minute and gap nights, and every strategy choice. They learn from finished months only, so new bookings don\'t move them. Weekend uplift, special dates, limits and your confirmed targets still apply.'));
  secPricing.appendChild(formRow('Pricing strategy', stratS, 'Applied to the suggested rates (not to confirmed monthly targets). A property or a single month can use a different one — set in STR Daily Rates; the month wins over the property, the property over this.'));
  const fillI = pctInput(af.fillPct, STRATEGY_DEFAULTS.fillPct, { min: '0', max: '50' });
  const maxI  = pctInput(af.maximisePct, STRATEGY_DEFAULTS.maximisePct, { min: '0', max: '100' });
  const capI  = pctInput(af.autoCapPct, STRATEGY_DEFAULTS.capPct, { min: '0', max: '50' });
  const pctRow = secPricing.appendChild(el('div', { class: 'form-row horizontal' },
    formRow('Fill nights: lower by %', fillI),
    formRow('Maximise rate: raise by %', maxI),
    formRow('Auto: at most ± %', capI, 'Auto moves the price by ½% per point of occupancy ahead of / behind last year, ±3% for months that usually sell out / stay quiet, capped here.')
  ));
  const gapPctI = pctInput(af.gapNightPct, 15, { min: '0', max: '50' });
  const gapMaxI = input({ value: af.gapNightMax != null ? af.gapNightMax : 2, type: 'number', min: '0', max: '7', step: '1', placeholder: '2' });
  secSpecial.appendChild(el('div', { class: 'form-row horizontal' },
    formRow('Gap nights: lower by %', gapPctI, 'Open nights in a short gap between two bookings (or closures) rarely sell at full price. 0 = off.'),
    formRow('Gap nights: up to (nights)', gapMaxI, 'A gap this long or shorter counts.')
  ));

  // Special dates: +/- % on given days (yearly = every year).
  const specials = (Array.isArray(af.specialDates) ? af.specialDates : []).map(x => ({ ...x }));
  const spWrap = el('div', {});
  const spList = el('div', { style: 'display:flex;flex-direction:column;gap:6px' });
  const drawSpecials = () => {
    spList.innerHTML = '';
    specials.forEach((sd, i) => {
      const name = input({ value: sd.label || '', placeholder: 'e.g. Christmas', style: 'width:140px' });
      const from = input({ value: sd.from || '', type: 'date' });
      const to = input({ value: sd.to || '', type: 'date' });
      const pct = input({ value: sd.pct != null ? sd.pct : '', type: 'number', step: '1', placeholder: '+20', style: 'width:70px' });
      const yearly = el('input', { type: 'checkbox' }); yearly.checked = !!sd.yearly;
      const upd = () => { specials[i] = { label: name.value.trim(), from: from.value, to: to.value || from.value, pct: parseFloat(pct.value), yearly: yearly.checked }; };
      [name, from, to, pct].forEach(x => x.addEventListener('input', upd)); yearly.addEventListener('change', upd);
      spList.appendChild(el('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px' },
        name, from, el('span', { class: 'muted' }, 'to'), to, pct, el('span', { class: 'muted' }, '%'),
        el('label', { style: 'display:flex;align-items:center;gap:4px' }, yearly, 'every year'),
        button('Remove', { variant: 'sm ghost', onClick: () => { specials.splice(i, 1); drawSpecials(); } })));
    });
  };
  drawSpecials();
  spWrap.appendChild(spList);
  spWrap.appendChild(button('+ Add date', { variant: 'sm', onClick: () => { specials.push({ label: '', from: '', to: '', pct: 20, yearly: true }); drawSpecials(); } }));
  secSpecial.appendChild(formRow('Special dates', spWrap, 'Raise (or lower) the suggested rate on these days, e.g. Christmas +20%, a local festival +30%. Applies to all properties.'));

  const lmDaysI = input({ value: af.lastMinuteDays != null ? af.lastMinuteDays : STRATEGY_DEFAULTS.lmDays, type: 'number', min: '0', max: '30', step: '1', placeholder: String(STRATEGY_DEFAULTS.lmDays) });
  const lmModeS = select([{ value: 'measured', label: 'Measured from my bookings' }, { value: 'fixed', label: 'Fixed %' }], ssCur.lmMode);
  const lmPctI  = pctInput(af.lastMinutePct, STRATEGY_DEFAULTS.lmPct, { min: '0', max: '50' });
  const lmRow = secPricing.appendChild(el('div', { class: 'form-row horizontal' },
    formRow('Last-minute window (days)', lmDaysI, 'Open nights this close to the date get the last-minute drop (Fill nights, and Auto unless it\'s raising the price).'),
    formRow('Last-minute drop', lmModeS, 'Measured: how much cheaper your last-minute bookings went, shown in STR Daily Rates.'),
    formRow('Fixed / fallback %', lmPctI, 'Used when "Fixed", or when nothing has been measured yet.')
  ));


  const taxI = input({ value: af.taxPct      != null ? af.taxPct      : AIRBNB_TAX_PCT,      type: 'number', placeholder: String(AIRBNB_TAX_PCT) });
  const cleanI = input({ value: af.cleaningFee != null ? af.cleaningFee : AIRBNB_CLEANING_FEE, type: 'number', placeholder: String(AIRBNB_CLEANING_FEE) });
  secFees.appendChild(formRow('Occupancy / tourist tax %', taxI, 'Any tax added to the guest total. Leave 0 if not applicable.'));
  secFees.appendChild(formRow('Cleaning fee (flat, per booking)', cleanI, 'Flat fee the guest pays for cleaning, once per booking. Shown on the website. A listing can have its own (STR Daily Rates → Property settings).'));

  const globalDiscI = input({ value: af.globalDiscountPct != null ? af.globalDiscountPct : '', type: 'number', min: '0', max: '100', placeholder: '0' });
  secWebsite.appendChild(formRow('Global promotional discount %', globalDiscI, 'Applied to all properties and months when publishing rates. Override per month in STR Rates → Promotional Discount.'));

  // Nights Airbnb closes beyond this many months ahead are its availability
  // window, not closures — STR Daily Rates doesn't ask for a reason on them.
  const windowI = input({ value: af.availabilityWindowMonths != null ? af.availabilityWindowMonths : 9, type: 'number', min: '1', max: '36', placeholder: '9' });
  secCal.appendChild(formRow('Airbnb availability window (months)', windowI, 'Same as Airbnb → Availability → "How far in advance can guests book". Nights Airbnb shows as closed beyond this aren\'t treated as your closures.'));

  // Master switch for the public website (Short-Term-Rentals): overrides every
  // property's own "Website prices" toggle. The published feeds then carry no
  // amounts at all and the site shows "Price on request" everywhere.
  const hideAllChk = el('input', { type: 'checkbox' });
  hideAllChk.checked = af.hideAllSitePrices === true;
  secWebsite.appendChild(formRow('Public website prices',
    el('label', { style: 'display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer' }, hideAllChk,
      'Hide all prices on the website (every property)'),
    'Overrides each property\'s own "Website prices" setting. Guests see "Price on request" and ask for a quote on WhatsApp. Takes effect a few minutes after saving, once the website rebuilds.'));

  // A property or a month can use another strategy than the global one.
  const overrides = listActive('properties').flatMap(p => [p.pricingStrategy, ...Object.values(p.monthStrategies || {}).map(m => m?.strategy)]);
  const syncShown = () => {
    const used = new Set([stratS.value, ...overrides]);
    const off = fixedC.checked;
    const show = (node, on) => { node.style.display = on ? '' : 'none'; };
    show(stratS.closest('.form-row'), !off);
    show(fillI.closest('.form-row'), !off && used.has('fill'));
    show(maxI.closest('.form-row'), !off && used.has('maximise'));
    show(capI.closest('.form-row'), !off && used.has('auto'));
    show(pctRow, !off && ['fill', 'maximise', 'auto'].some(k => used.has(k)));
    show(lmRow, !off && (used.has('fill') || used.has('auto')));
    show(gapPctI.closest('.form-row.horizontal'), !off);
  };
  stratS.addEventListener('change', syncShown);
  fixedC.addEventListener('change', syncShown);
  syncShown();

  const save = () => {
    const tax = parseFloat(taxI.value);
    const clean = parseFloat(cleanI.value);
    const globalDisc = parseFloat(globalDiscI.value);
    const hostFee = parseFloat(hostI.value), vat = parseFloat(vatI.value), weekend = parseFloat(weekendI.value), growth = parseFloat(growthI.value);
    if (hostI.value !== '' && (isNaN(hostFee) || hostFee < 0 || hostFee >= 50)) { toast('Host fee % must be between 0 and 50', 'warning'); return; }
    if (vatI.value !== '' && (isNaN(vat) || vat < 0 || vat > 40)) { toast('VAT % must be between 0 and 40', 'warning'); return; }
    if (weekendI.value !== '' && (isNaN(weekend) || weekend < 0 || weekend > 100)) { toast('Weekend uplift % must be between 0 and 100', 'warning'); return; }
    if (growthI.value !== '' && (isNaN(growth) || growth < -50 || growth > 100)) { toast('Yearly growth % must be between −50 and 100', 'warning'); return; }
    const pctOk = (inp, lo, hi) => inp.value === '' || (!isNaN(parseFloat(inp.value)) && parseFloat(inp.value) >= lo && parseFloat(inp.value) <= hi);
    if (!pctOk(fillI, 0, 50) || !pctOk(capI, 0, 50) || !pctOk(lmPctI, 0, 50)) { toast('Fill nights, Auto limit and last-minute % must be between 0 and 50', 'warning'); return; }
    if (!pctOk(maxI, 0, 100)) { toast('Maximise rate % must be between 0 and 100', 'warning'); return; }
    if (!pctOk(lmDaysI, 0, 30)) { toast('Last-minute window must be 0–30 days', 'warning'); return; }
    if (!pctOk(gapPctI, 0, 50)) { toast('Gap nights % must be between 0 and 50', 'warning'); return; }
    if (!pctOk(gapMaxI, 0, 7)) { toast('Gap nights must be 0–7 nights', 'warning'); return; }
    const cleanSpecials = specials.filter(x => x.from && Number.isFinite(x.pct) && x.pct !== 0)
      .map(x => ({ label: x.label || '', from: x.from, to: x.to && x.to >= x.from ? x.to : x.from, pct: Math.max(-90, Math.min(300, x.pct)), yearly: !!x.yearly }));
    const pv = (inp, d) => (inp.value === '' ? d : parseFloat(inp.value));
    if (taxI.value !== '' && (isNaN(tax) || tax < 0)) { toast('Tax % must be a positive number', 'warning'); return; }
    if (cleanI.value !== '' && (isNaN(clean) || clean < 0)) { toast('Cleaning fee must be a positive number', 'warning'); return; }
    const windowMonths = parseInt(windowI.value, 10);
    if (windowI.value !== '' && (isNaN(windowMonths) || windowMonths < 1 || windowMonths > 36)) { toast('Availability window must be between 1 and 36 months', 'warning'); return; }
    if (globalDiscI.value !== '' && (isNaN(globalDisc) || globalDisc < 0 || globalDisc > 100)) { toast('Global discount must be between 0 and 100', 'warning'); return; }
    state.db.settings.airbnb = {
      ...(state.db.settings.airbnb || af),
      hideAllSitePrices: hideAllChk.checked,
      hostFeeBasePct:    hostI.value === '' ? DEFAULT_HOST_FEE_BASE_PCT : hostFee,
      vatPct:            vatI.value === '' ? DEFAULT_VAT_PCT : vat,
      weekendUpliftPct:  weekendI.value === '' ? DEFAULT_WEEKEND_UPLIFT_PCT : weekend,
      growthPct:         growthI.value === '' ? DEFAULT_GROWTH_PCT : growth,
      fixedPrices:       fixedC.checked,
      pricingStrategy:   stratS.value,
      fillPct:           pv(fillI, STRATEGY_DEFAULTS.fillPct),
      maximisePct:       pv(maxI, STRATEGY_DEFAULTS.maximisePct),
      autoCapPct:        pv(capI, STRATEGY_DEFAULTS.capPct),
      lastMinuteDays:    pv(lmDaysI, STRATEGY_DEFAULTS.lmDays),
      lastMinuteMode:    lmModeS.value,
      lastMinutePct:     pv(lmPctI, STRATEGY_DEFAULTS.lmPct),
      gapNightPct:       pv(gapPctI, 15),
      gapNightMax:       pv(gapMaxI, 2),
      specialDates:      cleanSpecials,
      taxPct:            taxI.value === '' ? AIRBNB_TAX_PCT : tax,
      cleaningFee:       cleanI.value === '' ? AIRBNB_CLEANING_FEE : clean,
      globalDiscountPct: globalDiscI.value === '' ? 0 : globalDisc,
      availabilityWindowMonths: windowI.value === '' ? 9 : windowMonths,
      icalPublicFallback:     false,
      allowPublicIcalProxies: false
    };
    markDirty();
    toast('Saved', 'success');
  };
  for (const c of all) c.body.appendChild(el('div', { class: 'settings-save-bar' }, button('Save', { variant: 'primary', onClick: save })));
  return all.map(c => c.card);
}

function buildServicesCard() {
  const card = el('div', { class: 'card mb-16' });

  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const addServiceBtn = button('+ Add Service', { variant: 'primary', onClick: (e) => { e.stopPropagation(); openServiceForm(null, renderCard); } });
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Service Catalog'),
      el('div', { class: 'card-subtitle' }, 'Premade services used when building invoices')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' },
      addServiceBtn,
      chevron
    )
  );
  card.appendChild(header);

  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);

  wireCollapsible('service-catalog', header, body, chevron);

  const renderCard = () => {
    body.innerHTML = '';
    const services = listActive('services');
    if (services.length === 0) {
      body.appendChild(el('div', { class: 'empty' }, 'No services'));
    } else {
      const t = el('table', { class: 'table' });
      t.innerHTML = `<thead><tr><th>Name</th><th>Stream</th><th>Unit</th><th class="right">Rate</th><th></th></tr></thead>`;
      const tb = el('tbody');
      for (const s of services) {
        const tr = el('tr');
        tr.appendChild(el('td', {}, s.name));
        tr.appendChild(el('td', {}, el('span', { class: `badge ${STREAMS[s.stream]?.css || ''}` }, STREAMS[s.stream]?.short || s.stream)));
        tr.appendChild(el('td', {}, s.unit));
        tr.appendChild(el('td', { class: 'right num' }, formatMoney(s.defaultRate, s.currency)));
        const actions = el('td', { class: 'right' });
        actions.appendChild(button('Edit', { variant: 'sm ghost', onClick: () => openServiceForm(s, renderCard) }));
        actions.appendChild(button('Del', { variant: 'sm ghost', onClick: async () => {
          const invCount = listActive('invoices').filter(i => (i.lineItems || []).some(li => li.serviceId === s.id)).length;
          if (invCount) { toast(`Cannot delete — ${invCount} invoice(s) use this service.`, 'danger', 5000); return; }
          const ok = await confirmDialog(`Delete service ${s.name}?`, { danger: true, okLabel: 'Delete' });
          if (ok) { softDelete('services', s.id); toast('Deleted', 'success'); renderCard(); }
        }}));
        tr.appendChild(actions);
        tb.appendChild(tr);
      }
      t.appendChild(tb);
      const tw = el('div', { class: 'table-wrap' }); tw.appendChild(t);
      body.appendChild(tw);
    }
  };

  renderCard();
  return card;
}

function openServiceForm(existing, onSave) {
  const s = existing ? { ...existing } : { id: newId('svc'), name: '', description: '', unit: 'day', defaultRate: 0, currency: 'EUR', stream: 'customer_success' };
  const body = el('div', {});
  const nameI = input({ value: s.name });
  const descI = input({ value: s.description });
  const unitS = select(Object.entries(SERVICE_UNITS).map(([v, l]) => ({ value: v, label: l })), s.unit);
  const rateI = input({ type: 'number', value: s.defaultRate, min: 0, step: 0.01 });
  const currencyS = select(CURRENCIES, s.currency);
  const streamS = select(SERVICE_STREAMS.map(v => ({ value: v, label: STREAMS[v].label })), s.stream);
  body.appendChild(formRow('Name', nameI));
  body.appendChild(formRow('Description', descI));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Unit', unitS), formRow('Stream', streamS)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Default Rate', rateI), formRow('Currency', currencyS)));

  const save = button('Save', { variant: 'primary', onClick: () => {
    if (!nameI.value.trim()) { toast('Name required', 'danger'); return; }
    Object.assign(s, {
      name: nameI.value.trim(), description: descI.value.trim(),
      unit: unitS.value, defaultRate: Number(rateI.value) || 0,
      currency: currencyS.value, stream: streamS.value
    });
    upsert('services', s);
    toast('Saved', 'success');
    closeModal();
    onSave?.();
  }});
  openModal({ title: existing ? 'Edit Service' : 'New Service', body, footer: [button('Cancel', { onClick: closeModal }), save] });
}

function buildReservationExpenseRulesCard() {
  const card = el('div', { class: 'card mb-16' });

  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const addRuleBtn = button('+ Add Rule', { variant: 'primary', onClick: (e) => { e.stopPropagation(); openReservationExpenseRuleForm(null, renderCard); } });
  const runAllBtn = button('Run All Rules', { variant: 'sm ghost', onClick: async (e) => {
    e.stopPropagation();
    const rules = listActive('reservationExpenseRules').filter(r => r.enabled);
    if (rules.length === 0) { toast('No enabled rules to run', 'warning'); return; }
    const hasInventory = rules.some(r => r.amountSource === 'inventory');
    const inventoryNote = hasInventory
      ? ' This includes inventory-sourced rule(s), which will deduct stock for any matching reservation that doesn’t already have an expense from that rule.'
      : '';
    const ok = await confirmDialog(
      `Run all ${rules.length} enabled rule${rules.length === 1 ? '' : 's'} against every matching reservation now? Missing expenses will be created; existing ones won't be duplicated.${inventoryNote}`,
      { okLabel: 'Run All' }
    );
    if (!ok) return;
    const { rulesRun, processed, created, conflicts } = runAllReservationExpenseRules({ allowInventory: true });
    const warning = formatRuleConflictWarning(conflicts);
    toast(`Ran ${rulesRun} rule${rulesRun === 1 ? '' : 's'} against ${processed} reservation${processed === 1 ? '' : 's'} — ${created} new expense${created === 1 ? '' : 's'} created.`, 'success');
    if (warning) toast(warning, 'warning', 8000);
  }});
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Reservation Expense Rules'),
      el('div', { class: 'card-subtitle' }, 'Auto-generate expenses for each reservation (historical & future, imported & manual)')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' },
      runAllBtn,
      addRuleBtn,
      chevron
    )
  );
  card.appendChild(header);

  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);

  const renderCard = () => {
    body.innerHTML = '';
    const rules = listActive('reservationExpenseRules');
    if (rules.length === 0) {
      body.appendChild(el('div', { class: 'empty' }, 'No rules configured'));
    } else {
      const t = el('table', { class: 'table' });
      t.innerHTML = `<thead><tr><th>Name</th><th>Property</th><th>Category</th><th>Amount Source</th><th>Enabled</th><th></th></tr></thead>`;
      const tb = el('tbody');
      for (const rule of rules) {
        const prop = rule.propertyId ? byId('properties', rule.propertyId) : null;
        const catLabel = EXPENSE_CATEGORIES[rule.category]?.label || rule.category;
        const srcLabel = rule.amountSource === 'airbnb_cleaning_fee' ? 'Airbnb cleaning fee'
          : rule.amountSource === 'inventory' ? 'Inventory (FIFO)'
          : rule.amountSource === 'vendor_rate' ? 'Vendor rate by period'
          : `Fixed ${rule.fixedAmount} ${rule.fixedCurrency || 'EUR'}`;
        const tr = el('tr');
        tr.appendChild(el('td', {}, rule.name));
        tr.appendChild(el('td', {}, prop?.name || 'All properties'));
        tr.appendChild(el('td', {}, catLabel));
        tr.appendChild(el('td', {}, srcLabel));
        tr.appendChild(el('td', {}, el('span', { class: `badge ${rule.enabled ? 'success' : ''}` }, rule.enabled ? 'On' : 'Off')));
        const acts = el('td', { class: 'right' });
        acts.appendChild(button('Run', {
          variant: 'sm ghost',
          onClick: async () => {
            if (!rule.enabled) { toast('Enable the rule first', 'warning'); return; }
            const inventoryNote = rule.amountSource === 'inventory'
              ? ' This will deduct stock for any matching reservation that doesn’t already have an expense from this rule.'
              : '';
            const ok = await confirmDialog(
              `Run rule "${rule.name}" against all matching reservations now? Missing expenses will be created; existing ones won't be duplicated.${inventoryNote}`,
              { okLabel: 'Run Rule' }
            );
            if (!ok) return;
            const { processed, created, conflicts } = reapplyRuleToAllPayments(rule, { allowInventory: true });
            const warning = formatRuleConflictWarning(conflicts);
            toast(`Checked ${processed} reservation${processed === 1 ? '' : 's'} — ${created} new expense${created === 1 ? '' : 's'} created.`, 'success');
            if (warning) toast(warning, 'warning', 8000);
          }
        }));
        acts.appendChild(button('Edit', { variant: 'sm ghost', onClick: () => openReservationExpenseRuleForm(rule, renderCard) }));
        acts.appendChild(button('Del', { variant: 'sm ghost', onClick: async () => {
          const ok = await confirmDialog(`Delete rule "${rule.name}"?`, { danger: true, okLabel: 'Delete' });
          if (!ok) return;
          softDelete('reservationExpenseRules', rule.id);
          toast('Rule deleted', 'success');
          renderCard();
        }}));
        tr.appendChild(acts);
        tb.appendChild(tr);
      }
      t.appendChild(tb);
      const tw = el('div', { class: 'table-wrap' }); tw.appendChild(t);
      body.appendChild(tw);
      attachSortFilter(tw, {
        placeholder: 'Filter rules…',
        initialCol: _rerSortCol, initialDir: _rerSortDir, initialSearch: _rerSearch,
        onSortChange: (c, d) => { _rerSortCol = c; _rerSortDir = d; },
        onSearchChange: v => { _rerSearch = v; }
      });
    }
  };

  wireCollapsible('reservation-expense-rules', header, body, chevron, () => renderCard());
  return card;
}

function openReservationExpenseRuleForm(existing, onSave) {
  const rule = existing ? { ...existing } : {
    id: newId('rer'),
    name: '',
    propertyId: '',
    category: 'cleaning',
    vendorId: '',
    amountSource: 'airbnb_cleaning_fee',
    fixedAmount: 0,
    fixedCurrency: 'EUR',
    inventoryItemId: '',
    inventoryQty: 1,
    description: '',
    enabled: true
  };

  const body = el('div', {});
  const stProps = listActive('properties').filter(p => p.type === 'short_term');
  const vendors = listActive('vendors');
  const invItems = listActive('inventory');

  const nameI      = input({ value: rule.name, placeholder: 'e.g. Cleaning Fee' });
  const propS      = select(
    [{ value: '', label: 'All short-term properties' }, ...stProps.map(p => ({ value: p.id, label: p.name }))],
    rule.propertyId || ''
  );
  const catS       = select(
    Object.entries(EXPENSE_CATEGORIES).map(([v, m]) => ({ value: v, label: m.label })),
    rule.category || 'cleaning'
  );
  const vendorS    = select(
    [{ value: '', label: 'None' }, ...vendors.map(v => ({ value: v.id, label: v.name }))],
    rule.vendorId || ''
  );
  const srcS       = select([
    { value: 'airbnb_cleaning_fee', label: 'Airbnb cleaning fee (from import data)' },
    { value: 'fixed',               label: 'Fixed amount' },
    { value: 'inventory',           label: 'Inventory item (FIFO deduction)' },
    { value: 'vendor_rate',         label: 'Vendor rate by property & period' }
  ], rule.amountSource || 'airbnb_cleaning_fee');
  const fixedAmtI  = input({ type: 'number', value: rule.fixedAmount || 0, min: 0, step: 0.01 });
  const fixedCurrS = select(CURRENCIES, rule.fixedCurrency || 'EUR');
  const invItemS   = select(
    [{ value: '', label: 'Select item…' }, ...invItems.map(i => {
      const prop = stProps.find(p => p.id === i.propertyId);
      return { value: i.id, label: prop ? `${i.name} (${prop.name})` : i.name };
    })],
    rule.inventoryItemId || ''
  );
  const invQtyI    = input({ type: 'number', value: rule.inventoryQty || 1, min: 1 });
  const descI      = input({ value: rule.description || '', placeholder: 'Optional — prefills expense description' });
  const enabledChk = el('input', { type: 'checkbox' });
  enabledChk.checked = rule.enabled !== false;

  const fixedRow = el('div', { class: 'form-row horizontal' }, formRow('Amount', fixedAmtI), formRow('Currency', fixedCurrS));
  const invRow   = el('div', { class: 'form-row horizontal' }, formRow('Inventory Item', invItemS), formRow('Qty / Reservation', invQtyI));

  const updateVis = () => {
    fixedRow.style.display = srcS.value === 'fixed'     ? '' : 'none';
    invRow.style.display   = srcS.value === 'inventory' ? '' : 'none';
  };
  srcS.onchange = updateVis;
  updateVis();

  body.appendChild(formRow('Rule Name', nameI));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Property', propS), formRow('Expense Category', catS)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Vendor', vendorS), formRow('Amount Source', srcS)));
  body.appendChild(fixedRow);
  body.appendChild(invRow);
  body.appendChild(formRow('Description', descI));
  body.appendChild(formRow('Enabled', el('label', { style: 'display:flex;align-items:center;gap:8px;cursor:pointer' }, enabledChk, el('span', {}, 'Active'))));

  const saveBtn = button('Save', { variant: 'primary', onClick: async () => {
    if (!nameI.value.trim()) { toast('Rule name is required', 'danger'); return; }
    if (srcS.value === 'inventory' && !invItemS.value) { toast('Select an inventory item', 'danger'); return; }
    Object.assign(rule, {
      name:            nameI.value.trim(),
      propertyId:      propS.value,
      category:        catS.value,
      vendorId:        vendorS.value,
      amountSource:    srcS.value,
      fixedAmount:     Number(fixedAmtI.value) || 0,
      fixedCurrency:   fixedCurrS.value,
      inventoryItemId: invItemS.value,
      inventoryQty:    Number(invQtyI.value) || 1,
      description:     descI.value.trim(),
      enabled:         enabledChk.checked
    });
    upsert('reservationExpenseRules', rule);
    toast('Rule saved', 'success');
    closeModal();
    onSave?.();
    // Past bookings are only touched if the user says so (inventory rules are
    // never applied from here — see reapplyRuleToAllPayments).
    const { added, changed } = previewRuleApplication(rule);
    if (!added && !changed) return;
    await new Promise(r => setTimeout(r, 250)); // let the form finish closing
    const parts = [];
    if (added) parts.push(`add ${added} expense${added === 1 ? '' : 's'}`);
    if (changed) parts.push(`change ${changed} existing expense${changed === 1 ? '' : 's'}`);
    const ok = await confirmDialog(
      `The rule is saved. Apply it to past bookings too? This would ${parts.join(' and ')}.\n\nCancel leaves past bookings as they are for now; "Run" on the rule, or importing those bookings again, still applies it.`,
      { title: 'Apply to past bookings?', okLabel: 'Apply' });
    if (!ok) return;
    const { conflicts } = reapplyRuleToAllPayments(rule);
    const warning = formatRuleConflictWarning(conflicts);
    if (warning) toast(warning, 'warning', 8000);
    onSave?.();
  }});

  openModal({
    title: existing ? 'Edit Reservation Expense Rule' : 'New Reservation Expense Rule',
    body,
    footer: [button('Cancel', { onClick: closeModal }), saveBtn]
  });
}

function trashDisplayName(collection, item) {
  if (item.name) return item.name;
  if (item.number) return `#${item.number}`;
  if (item.description) return item.description;
  if (item.amount != null && item.date) return `${item.date} · ${item.amount}${item.currency ? ' ' + item.currency : ''}`;
  return item.id;
}

function capitalizeFirst(str) {
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : str;
}

// Records edited on two devices at the same time: the sync keeps the later
// edit and stores the other version here (see recordConflicts in github.js).
function buildSyncConflictsCard() {
  const items = listActive('syncConflicts').slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const card = el('div', { class: 'card mb-16' });
  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Sync conflicts'),
      el('div', { class: 'card-subtitle' }, items.length
        ? `${items.length} record${items.length === 1 ? '' : 's'} edited on two devices at once — the later edit was kept`
        : 'No sync conflicts')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' }, chevron)
  );
  card.appendChild(header);
  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);
  wireCollapsible('sync-conflicts', header, body, chevron);

  body.appendChild(el('div', { style: 'font-size:13px;color:var(--text-muted);margin-bottom:10px' }, items.length
    ? 'Each row is the version that was NOT kept. Restore it to make it the current version again, or dismiss it.'
    : 'When the same record is edited on two devices at the same time, the later edit is kept and the other version is listed here, so you can restore it if needed.'));
  for (const c of items) {
    const lost = c.lostVersion || {};
    const label = lost.name || lost.number || lost.description || lost.guestName || lost.title || c.recordId;
    const by = [c.localUpdatedBy, c.remoteUpdatedBy].filter(Boolean).join(' / ');
    const row = el('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;padding:8px 0;border-top:1px solid var(--border)' },
      el('div', { style: 'min-width:0;flex:1 1 240px' },
        el('div', { style: 'font-weight:600;overflow-wrap:anywhere' }, `${c.collection}: ${label}`),
        el('div', { style: 'font-size:12px;color:var(--text-muted)' }, `${fmtDate(new Date(c.createdAt).toISOString().slice(0, 10))}${by ? ' · edited by ' + by : ''}`)
      ),
      el('div', { style: 'display:flex;gap:6px' },
        button('Restore this version', { variant: 'sm', onClick: async () => {
          const ok = await confirmDialog('Replace the current version of this record with this one?', { okLabel: 'Restore' });
          if (!ok) return;
          const current = byId(c.collection, c.recordId);
          upsert(c.collection, { ...lost, updatedAt: current?.updatedAt ?? lost.updatedAt });
          softDelete('syncConflicts', c.id);
          toast('Version restored', 'success');
          setTimeout(() => navigate('settings'), 150);
        }}),
        button('Dismiss', { variant: 'sm ghost', onClick: () => {
          softDelete('syncConflicts', c.id);
          setTimeout(() => navigate('settings'), 150);
        }})
      )
    );
    body.appendChild(row);
  }
  return card;
}

// Change history (Activity Log): on/off and clear. It's stored in the
// encrypted database uploaded on every save, so it can be switched off.
function buildActivityLogCard() {
  const card = el('div', { class: 'card mb-16' });
  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const subtitleEl = el('div', { class: 'card-subtitle' }, '');
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {}, el('div', { class: 'card-title' }, 'Change history'), subtitleEl),
    el('div', { style: 'display:flex;align-items:center;gap:8px' }, chevron));
  card.appendChild(header);
  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);
  const sizeKB = () => Math.round(JSON.stringify(state.db[ACTIVITY_COLLECTION] || []).length / 1024);
  const render = () => {
    const n = (state.db[ACTIVITY_COLLECTION] || []).length;
    const on = activityLogEnabled();
    subtitleEl.textContent = `${on ? 'On' : 'Off'} · ${n} entr${n === 1 ? 'y' : 'ies'}${n ? ` · about ${sizeKB()} KB before compression` : ''}`;
    body.innerHTML = '';
    body.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted);margin-bottom:12px;line-height:1.5' },
      'Records who changed what and when (System → Activity Log, and History in each edit form). It is stored in the encrypted database, which is uploaded on every save — keeps the newest 2,000 changes from the last 12 months. Switch it off to keep saves as small as possible.'));
    const chk = el('input', { type: 'checkbox', id: 'activity-log-enabled' });
    chk.checked = on;
    chk.onchange = () => {
      setActivityLogEnabled(chk.checked);
      toast(chk.checked ? 'Change history is on' : 'Change history is off — no new changes are recorded', 'success');
      render();
    };
    body.appendChild(formRow('Change history', el('label', { style: 'display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;min-height:40px' }, chk, 'Record changes (Activity Log)')));
    const clearBtn = button(`Clear history${n ? ` (${n})` : ''}`, { variant: 'sm danger', onClick: async () => {
      const ok = await confirmDialog(`Delete all ${n} history entries? This can't be undone, and clears it on every device after sync. Your records themselves are not affected.`, { danger: true, okLabel: 'Clear history' });
      if (!ok) return;
      const cleared = clearActivityLog();
      toast(`Cleared ${cleared} history entr${cleared === 1 ? 'y' : 'ies'}`, 'success');
      render();
    } });
    if (!n) clearBtn.disabled = true;
    body.appendChild(el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-top:8px' },
      clearBtn, button('Open Activity Log', { variant: 'sm', onClick: () => { location.hash = 'activity'; } })));
  };
  render();
  wireCollapsible('activity-log', header, body, chevron, () => render());
  return card;
}

function buildTrashCard() {
  const card = el('div', { class: 'card mb-16' });

  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const subtitleEl = el('div', { class: 'card-subtitle' }, '');
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Trash'),
      subtitleEl
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' },
      chevron
    )
  );
  card.appendChild(header);

  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);

  const setSubtitle = n => { subtitleEl.textContent = `${n} soft-deleted record${n !== 1 ? 's' : ''}`; };
  // Rows rendered so far for the current collection filter — the table shows
  // TRASH_PAGE at a time with "Show more" (it can hold thousands of records).
  const TRASH_PAGE = 200;
  let trashShown = TRASH_PAGE, trashShownCol = 'all';

  const renderCard = (activeCol = 'all') => {
    body.innerHTML = '';
    if (activeCol !== trashShownCol) { trashShownCol = activeCol; trashShown = TRASH_PAGE; }

    const all = listDeletedRecords().sort((a, b) => (b.item.deletedAt || 0) - (a.item.deletedAt || 0));
    const colNames = [...new Set(all.map(r => r.collection))].sort();

    setSubtitle(all.length);

    if (all.length === 0) {
      body.appendChild(el('div', { class: 'empty' }, 'Trash is empty'));
      return;
    }

    // --- Selection state ---
    const selection = new Set();
    const rowCbs = new Map(); // key -> <input type=checkbox>

    // --- Bulk action controls ---
    const selCountEl  = el('span', { style: 'font-size:12px;color:var(--text-muted);align-self:center' }, '');
    const restoreSelBtn = button('Restore Selected', { variant: 'primary' });
    const deleteSelBtn  = button('Delete Selected',  { variant: 'danger' });
    const deleteAllBtn  = button('Delete All',       { variant: 'danger' });

    const updateBulkState = () => {
      const n = selection.size;
      selCountEl.textContent = n > 0 ? `${n} selected` : '';
      restoreSelBtn.disabled = n === 0;
      deleteSelBtn.disabled  = n === 0;
    };
    updateBulkState();

    // --- Collection filter ---
    const colOptions = [
      { value: 'all', label: 'All Collections' },
      ...colNames.map(c => ({ value: c, label: capitalizeFirst(c) }))
    ];
    const colSel = select(colOptions, activeCol);

    const getVisible = () => colSel.value === 'all' ? all : all.filter(r => r.collection === colSel.value);

    // --- Select All checkbox ---
    // "Visible" = the rows actually rendered so far (see "Show more" below).
    const selectAllCb = el('input', { type: 'checkbox', title: 'Select all visible' });

    const syncSelectAll = () => {
      const vis = getVisible().filter(r => rowCbs.has(r.key));
      const n = vis.filter(r => selection.has(r.key)).length;
      selectAllCb.checked       = n > 0 && n === vis.length;
      selectAllCb.indeterminate = n > 0 && n < vis.length;
    };

    const toggleRow = (key, checked) => {
      if (checked) selection.add(key); else selection.delete(key);
      syncSelectAll();
      updateBulkState();
    };

    selectAllCb.onchange = () => {
      for (const { key } of getVisible()) {
        const cb = rowCbs.get(key);
        if (!cb) continue;
        cb.checked = selectAllCb.checked;
        if (selectAllCb.checked) selection.add(key); else selection.delete(key);
      }
      updateBulkState();
    };

    colSel.onchange = () => renderCard(colSel.value);

    // --- Bulk action handlers ---
    restoreSelBtn.onclick = () => {
      const targets = [...selection].map(key => {
        const i = key.indexOf(':');
        return { collection: key.slice(0, i), id: key.slice(i + 1) };
      });
      const count = restoreRecords(targets);
      if (count > 0) markDirty();
      toast(`Restored ${count} record${count !== 1 ? 's' : ''}`, 'success');
      renderCard(colSel.value);
    };

    deleteSelBtn.onclick = async () => {
      const n = selection.size;
      const ok = await confirmDialog(
        `This will permanently remove ${n} selected record${n !== 1 ? 's' : ''} from the database. This cannot be undone. Continue?`,
        { danger: true, okLabel: 'Delete Permanently' }
      );
      if (!ok) return;
      const targets = [...selection].map(key => {
        const i = key.indexOf(':');
        return { collection: key.slice(0, i), id: key.slice(i + 1) };
      });
      let pdfErrors = 0;
      for (const { collection, id } of targets) {
        if (collection === 'invoices') {
          const inv = all.find(r => r.collection === 'invoices' && r.item.id === id)?.item;
          if (!inv?.pdfPath) continue;
          try { await deleteGithubFile(inv.pdfPath, null, 'Delete file'); }
          catch { pdfErrors++; }
        } else if (collection === 'properties') {
          const prop = all.find(r => r.collection === 'properties' && r.item.id === id)?.item;
          for (const doc of (prop?.documents || [])) {
            if (!doc.path) continue;
            try { await deleteGithubFile(doc.path, null, 'Delete file'); }
            catch { pdfErrors++; }
          }
        } else if (collection === 'clients') {
          const cli = all.find(r => r.collection === 'clients' && r.item.id === id)?.item;
          for (const doc of (cli?.documents || [])) {
            if (!doc.path) continue;
            try { await deleteGithubFile(doc.path, null, 'Delete file'); }
            catch { pdfErrors++; }
          }
        }
      }
      const count = permanentlyDeleteRecords(targets);
      if (pdfErrors > 0)
        toast(`Permanently deleted ${count} record(s) — ${pdfErrors} file(s) could not be cleaned up`, 'warning', 6000);
      else
        toast(`Permanently deleted ${count} record${count !== 1 ? 's' : ''}`, 'success');
      renderCard(colSel.value);
    };

    deleteAllBtn.onclick = async () => {
      const ok = await confirmDialog(
        'This will permanently remove all deleted records from the database. This cannot be undone. Continue?',
        { danger: true, okLabel: 'Delete All Permanently' }
      );
      if (!ok) return;
      let pdfErrors = 0;
      for (const { collection, item } of all) {
        if (collection === 'invoices' && item.pdfPath) {
          try { await deleteGithubFile(item.pdfPath, null, 'Delete file'); }
          catch { pdfErrors++; }
        } else if (collection === 'properties' || collection === 'clients') {
          for (const doc of (item.documents || [])) {
            if (!doc.path) continue;
            try { await deleteGithubFile(doc.path, null, 'Delete file'); }
            catch { pdfErrors++; }
          }
        }
      }
      const count = purgeDeletedRecords();
      if (pdfErrors > 0)
        toast(`Permanently deleted ${count} record(s) — ${pdfErrors} file(s) could not be cleaned up`, 'warning', 6000);
      else
        toast(`Permanently deleted ${count} record${count !== 1 ? 's' : ''}`, 'success');
      renderCard();
    };

    // --- Filter + bulk action bar ---
    // Permanent deletion is admin-only; everyone can still restore.
    const canPurge = state.session?.role === 'admin';
    body.appendChild(el('div', {
      class: 'flex gap-8 mb-16',
      style: 'align-items:center;flex-wrap:wrap;padding-top:12px'
    }, colSel, el('div', { class: 'flex-1' }), selCountEl, restoreSelBtn, canPurge ? deleteSelBtn : null, canPurge ? deleteAllBtn : null));

    // --- Table ---
    const vis = getVisible();
    if (vis.length === 0) {
      body.appendChild(el('div', { class: 'empty' }, 'No deleted records in this collection'));
      return;
    }

    const tw = el('div', { class: 'table-wrap' });
    const t  = el('table', { class: 'table' });

    const thCb = el('th', { style: 'width:36px;text-align:center' });
    thCb.appendChild(selectAllCb);
    const htr = el('tr');
    [thCb,
      el('th', {}, 'Collection'),
      el('th', {}, 'Record'),
      el('th', {}, 'Deleted At'),
      el('th', {}, 'Deleted By'),
      el('th', {})
    ].forEach(th => htr.appendChild(th));
    const thead = el('thead');
    thead.appendChild(htr);
    t.appendChild(thead);

    const tb = el('tbody');
    const buildRow = ({ key, collection, item }) => {
      const cb = el('input', { type: 'checkbox' });
      cb.onchange = () => toggleRow(key, cb.checked);
      rowCbs.set(key, cb);

      const tdCb = el('td', { style: 'text-align:center' });
      tdCb.appendChild(cb);

      const tr = el('tr');
      tr.appendChild(tdCb);
      tr.appendChild(el('td', {}, el('span', { class: 'badge' }, capitalizeFirst(collection))));
      tr.appendChild(el('td', {}, trashDisplayName(collection, item)));
      tr.appendChild(el('td', { style: 'font-size:12px;white-space:nowrap' },
        item.deletedAt ? new Date(item.deletedAt).toLocaleString() : '—'
      ));
      tr.appendChild(el('td', { style: 'font-size:12px;color:var(--text-muted)' }, item.deletedBy || '—'));

      const actions = el('td', { class: 'right' });
      actions.appendChild(button('Restore', {
        variant: 'sm ghost',
        onClick: () => {
          if (!restoreRecord(collection, item.id)) return;
          markDirty();
          toast('Restored', 'success');
          renderCard(colSel.value);
        }
      }));
      if (state.session?.role === 'admin') actions.appendChild(button('Delete', {
        variant: 'sm ghost',
        onClick: async () => {
          const ok = await confirmDialog(
            'Permanently delete this record? This cannot be undone.',
            { danger: true, okLabel: 'Delete Permanently' }
          );
          if (!ok) return;
          if (collection === 'invoices' && item.pdfPath) {
            try {
              await deleteGithubFile(item.pdfPath, null, 'Delete file');
            } catch (e) {
              const proceed = await confirmDialog(
                `PDF cleanup failed: ${e.message}\nDelete invoice record anyway?`,
                { okLabel: 'Delete Record Only' }
              );
              if (!proceed) return;
              toast('Invoice deleted — PDF cleanup failed', 'warning', 5000);
              permanentlyDeleteRecord(collection, item.id);
              renderCard(colSel.value);
              return;
            }
          } else if (collection === 'properties') {
            for (const doc of (item.documents || [])) {
              if (!doc.path) continue;
              try { await deleteGithubFile(doc.path, null, 'Delete file'); }
              catch { /* best-effort */ }
            }
          } else if (collection === 'clients') {
            for (const doc of (item.documents || [])) {
              if (!doc.path) continue;
              try { await deleteGithubFile(doc.path, null, 'Delete file'); }
              catch { /* best-effort */ }
            }
          }
          permanentlyDeleteRecord(collection, item.id);
          toast('Permanently deleted', 'success');
          renderCard(colSel.value);
        }
      }));
      tr.appendChild(actions);
      return tr;
    };
    let rendered = 0;
    const moreBtn = button('', { variant: 'sm ghost' });
    const moreWrap = el('div', { class: 'sf-more' }, moreBtn);
    const renderMore = () => {
      const end = Math.min(vis.length, trashShown);
      const frag = document.createDocumentFragment();
      for (; rendered < end; rendered++) frag.appendChild(buildRow(vis[rendered]));
      tb.appendChild(frag);
      const rest = vis.length - rendered;
      moreWrap.style.display = rest > 0 ? '' : 'none';
      moreBtn.textContent = `Show ${Math.min(rest, TRASH_PAGE)} more (${rest} not shown)`;
      syncSelectAll();
    };
    moreBtn.onclick = () => { trashShown += TRASH_PAGE; renderMore(); };
    renderMore();
    t.appendChild(tb);
    tw.appendChild(t);
    body.appendChild(tw);
    body.appendChild(moreWrap);
  };

  // The subtitle count is needed while collapsed; the table only once opened.
  setSubtitle(listDeletedRecords().length);
  wireCollapsible('trash', header, body, chevron, () => renderCard());
  return card;
}

function fillInvoiceRepoBody(body) {
  const resultEl        = el('div', { style: 'margin-top:12px' });
  const backupStatusEl  = el('div', { style: 'font-size:12px;margin-top:8px' });
  const deleteStatusEl  = el('div', { style: 'font-size:12px;margin-top:8px' });
  const reencryptStatusEl = el('div', { style: 'font-size:12px;margin-top:8px' });
  const zipStatusEl      = el('div', { style: 'font-size:12px;margin-top:8px' });

  const listInvoicePdfs = () => listGithubFolder('invoices').then(all => all.filter(f => f.name.toLowerCase().endsWith('.pdf')));

  const checkBtn        = button('Check Invoice Repository', { onClick: runCheck });
  const backupBtn       = button('Backup Invoices', { onClick: runBackup });
  const deleteBackupBtn = button('Delete Invoice Backups', { variant: 'danger', onClick: runDeleteBackups });
  const reencryptBtn    = button('Re-encrypt Existing Invoice PDFs', {
    onClick: () => runReencryptAndRenameInvoices(reencryptStatusEl, reencryptBtn)
  });
  const zipBtn = button('Download All (Decrypted ZIP)', {
    onClick: () => runDownloadZip(listInvoicePdfs, 'invoices', zipStatusEl, zipBtn)
  });
  body.appendChild(el('div', { class: 'flex gap-8' }, checkBtn, backupBtn, deleteBackupBtn, reencryptBtn, zipBtn));
  body.appendChild(resultEl);
  body.appendChild(backupStatusEl);
  body.appendChild(deleteStatusEl);
  body.appendChild(reencryptStatusEl);
  body.appendChild(zipStatusEl);

  // ── Check ────────────────────────────────────────────────────────────────────

  async function runCheck() {
    const { owner, repo, token } = state.github;
    if (!owner || !repo || !token) {
      resultEl.innerHTML = '<div style="color:var(--danger,#dc3545)">GitHub not configured — add owner/repo/token above.</div>';
      return;
    }

    checkBtn.disabled = true;
    checkBtn.textContent = 'Checking…';
    resultEl.innerHTML = '<div style="color:var(--text-muted);font-size:13px">Fetching repository file list…</div>';

    let repoFiles;
    try {
      repoFiles = await listGithubFolder('invoices');
    } catch (err) {
      resultEl.replaceChildren(el('div', { style: 'color:var(--danger,#dc3545)' }, `Could not read repository: ${err.message}`));
      checkBtn.disabled = false;
      checkBtn.textContent = 'Check Invoice Repository';
      return;
    }

    checkBtn.disabled = false;
    checkBtn.textContent = 'Check Invoice Repository';

    // Top-level PDFs only; backup/ subfolder is type:'dir' so filtered out by listGithubFolder
    const pdfFiles = repoFiles.filter(f => f.name.toLowerCase().endsWith('.pdf'));

    // Filenames are encrypted (non-deterministic — a fresh encryption of the
    // same name never equals a previous one), so matching can't compare
    // paths/ciphertext directly. Decrypt each repo file's name back to
    // plaintext once, then compare THAT against each invoice's canonical
    // name. decryptFilename() returns null for a legacy plain (unencrypted)
    // name, which falls back to being used as-is.
    let decryptError = null;
    const decryptedNameOf = new Map(); // file -> plain name
    const byDecryptedName  = new Map(); // plain name (lowercase) -> file
    for (const f of pdfFiles) {
      const base = f.name.replace(/\.pdf$/i, '');
      let plain;
      try { plain = await decryptFilename(base); }
      catch (err) { decryptError = err; break; }
      plain = plain !== null ? plain : base;
      decryptedNameOf.set(f, plain);
      if (!byDecryptedName.has(plain.toLowerCase())) byDecryptedName.set(plain.toLowerCase(), f);
    }
    if (decryptError) {
      resultEl.replaceChildren(el('div', { style: 'color:var(--danger,#dc3545)' }, `Could not decrypt filenames: ${decryptError.message}`));
      return;
    }

    const invoices      = listActive('invoices');
    const discrepancies = [];
    const matchedFiles  = new Set();

    // Detect two invoice records that would produce the same canonical name
    const canonicalCount = new Map();
    for (const inv of invoices) {
      const cn = invoicePdfCanonicalName(inv).toLowerCase();
      if (!canonicalCount.has(cn)) canonicalCount.set(cn, []);
      canonicalCount.get(cn).push(inv);
    }
    for (const [, invs] of canonicalCount) {
      if (invs.length > 1) {
        discrepancies.push({
          type: 'duplicate',
          detail: `Invoice numbers ${invs.map(i => `"${i.number || i.id}"`).join(' and ')} resolve to the same filename — rename one invoice to fix`,
          invs
        });
      }
    }

    // Match each invoice to a repo file, by comparing canonical names
    // against each repo file's DECRYPTED name (see above for why).
    for (const inv of invoices) {
      const canonicalName = invoicePdfCanonicalName(inv);
      const file = byDecryptedName.get(canonicalName.toLowerCase());

      if (file) {
        // File exists at the canonical name
        matchedFiles.add(file);
        if (inv.pdfPath !== file.path) {
          // pdfPath is wrong or missing, but the file itself is already correct
          discrepancies.push({
            type: 'filename_mismatch',
            subtype: 'pdfpath_only',
            detail: `Invoice "${inv.number || inv.id}": pdfPath "${inv.pdfPath || '(none)'}" should point to "${file.path}" (file already correctly named)`,
            inv,
            expPath: file.path
          });
        }
      } else {
        // No file decrypts to the canonical name -- check whether the
        // invoice's own stored pdfPath still points at a real (but stale-
        // named) file before concluding it's missing entirely.
        const storedFile = inv.pdfPath ? pdfFiles.find(f => f.path === inv.pdfPath) : null;
        if (storedFile) {
          matchedFiles.add(storedFile);
          const expPath = await invoicePdfPath(inv);
          discrepancies.push({
            type: 'filename_mismatch',
            subtype: 'wrong_name',
            detail: `Invoice "${inv.number || inv.id}": file found as "${decryptedNameOf.get(storedFile)}" but should be "${canonicalName}"`,
            inv,
            expPath,
            wrongPath: storedFile.path,
            wrongSha:  storedFile.sha
          });
        } else {
          // No file found anywhere for this invoice
          const canRegen = inv.source !== 'pdf_import';
          const expPath = await invoicePdfPath(inv);
          discrepancies.push({
            type: 'missing_file',
            detail: canRegen
              ? `Invoice "${inv.number || inv.id}": PDF missing — can be regenerated`
              : `Invoice "${inv.number || inv.id}": original PDF missing — re-import manually to re-attach${inv.pdfPath ? ` (stale link "${inv.pdfPath}" will be cleared)` : ''}`,
            inv,
            expPath,
            canRegen
          });
        }
      }
    }

    // Files in the repo with no matching invoice record
    for (const f of pdfFiles) {
      if (!matchedFiles.has(f)) {
        discrepancies.push({
          type: 'orphan_file',
          detail: `"${f.name}" has no matching invoice record`,
          file: f
        });
      }
    }

    // PDFs still in the repo that belong to soft-deleted invoices — matched
    // by exact stored path, no decryption needed since the path is already known.
    const deletedInvoices = (state.db.invoices || []).filter(i => i.deletedAt && i.pdfPath);
    for (const inv of deletedInvoices) {
      const file = pdfFiles.find(f => f.path === inv.pdfPath);
      if (file) {
        discrepancies.push({
          type: 'deleted_invoice_pdf',
          detail: `"${file.name}" belongs to deleted invoice "${inv.number || inv.id}" — safe to remove`,
          file,
          inv
        });
      }
    }

    // db.json size warning — GitHub Contents API has a hard 1 MB limit.
    // Measure what actually gets pushed, not the raw plaintext: once
    // encryption is on, the pushed file is { enc, iv, ct } with ct being
    // base64 (⅓ larger than the raw ciphertext bytes it encodes) — plaintext
    // JSON.stringify(state.db).length understates the real pushed size by
    // roughly that much and can miss the file already being over 1 MB.
    const dbBytes = isUnlocked()
      ? JSON.stringify(await encryptJsonToEnvelope(state.db, { compress: state.db.settings?.compressDb === true })).length
      : JSON.stringify(state.db).length;
    const DB_WARN_BYTES = 800_000;
    if (dbBytes > DB_WARN_BYTES) {
      discrepancies.push({
        type: 'db_size_warning',
        detail: `db.json is ${(dbBytes / 1024).toFixed(0)} KB (as actually pushed${isUnlocked() ? ', encrypted' : ''}) — ${dbBytes > 1_000_000 ? 'already over' : 'approaching'} 1 MB, past which GitHub no longer inlines it in API reads (the app falls back to a slower extra download; saving still works). Consider purging old soft-deleted records or moving pdfData to GitHub files.`,
        noResolve: true
      });
    }

    renderCheckResults(invoices.length, pdfFiles.length, discrepancies);
  }

  // ── Render results with per-row Resolve buttons ───────────────────────────────

  function renderCheckResults(totalInvoices, totalPdfs, discrepancies) {
    resultEl.innerHTML = '';

    resultEl.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);text-align:right;margin-bottom:8px' }, `Checked at ${new Date().toLocaleTimeString()}`));

    const missing = discrepancies.filter(d => d.type === 'missing_file').length;
    const matched = totalInvoices - missing;

    const summaryGrid = el('div', { style: 'display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px' });
    for (const [label, val, good] of [
      ['Invoice records', totalInvoices, true],
      ['Repository PDFs', totalPdfs,     true],
      ['Matched',         matched,        matched === totalInvoices],
      ['Discrepancies',   discrepancies.length, discrepancies.length === 0]
    ]) {
      summaryGrid.appendChild(el('div', {
        style: `background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:10px;text-align:center;border-top:3px solid ${good ? 'var(--success,#198754)' : 'var(--danger,#dc3545)'}`
      },
        el('div', { style: 'font-size:1.4rem;font-weight:700' }, String(val)),
        el('div', { style: 'font-size:11px;color:var(--text-muted)' }, label)
      ));
    }
    resultEl.appendChild(summaryGrid);

    if (discrepancies.length === 0) {
      resultEl.appendChild(el('div', { style: 'color:var(--success,#198754);font-size:13px' },
        'All invoice records match repository files.'));
      return;
    }

    const TYPE_LABEL = { missing_file: 'Missing file', orphan_file: 'Orphan file', filename_mismatch: 'Name mismatch', duplicate: 'Duplicate', deleted_invoice_pdf: 'Deleted invoice PDF', db_size_warning: 'DB size warning' };
    const TYPE_CSS   = { orphan_file: 'warning', duplicate: 'warning', deleted_invoice_pdf: 'danger', db_size_warning: 'warning' };

    // Multi-select toolbar
    const resolvableItems = discrepancies.map(d => ({ d, action: resolveAction(d) })).filter(x => x.action);
    const toolbar = el('div', { style: 'display:flex;align-items:center;gap:10px;margin-bottom:6px;padding:6px 0' });
    const selectAllCb = document.createElement('input');
    selectAllCb.type = 'checkbox';
    selectAllCb.title = 'Select all resolvable';
    const resolveSelBtn = button('Resolve Selected (0)', { variant: 'sm primary' });
    resolveSelBtn.disabled = true;
    toolbar.appendChild(selectAllCb);
    toolbar.appendChild(el('span', { style: 'font-size:12px;color:var(--text-muted)' }, 'Select all'));
    toolbar.appendChild(resolveSelBtn);

    const rowCheckboxes = [];

    function updateToolbar() {
      const checked = rowCheckboxes.filter(cb => cb.checked);
      resolveSelBtn.disabled = checked.length === 0;
      resolveSelBtn.textContent = `Resolve Selected (${checked.length})`;
      selectAllCb.indeterminate = checked.length > 0 && checked.length < rowCheckboxes.length;
      selectAllCb.checked = rowCheckboxes.length > 0 && checked.length === rowCheckboxes.length;
    }

    selectAllCb.onchange = () => {
      rowCheckboxes.forEach(cb => { cb.checked = selectAllCb.checked; });
      updateToolbar();
    };

    resolveSelBtn.onclick = async () => {
      const toResolve = resolvableItems.filter((_, i) => rowCheckboxes[i]?.checked);
      resolveSelBtn.disabled = true;
      resolveSelBtn.textContent = 'Resolving…';
      const errors = [];
      for (const { action } of toResolve) {
        try { await action(); } catch (err) { if (err.message !== 'cancelled') errors.push(err.message); }
      }
      if (errors.length) toast(errors.join('; '), 'danger', 6000);
      await runCheck();
    };

    const list = el('div', { style: 'display:flex;flex-direction:column;gap:2px' });

    if (resolvableItems.length > 0) resultEl.appendChild(toolbar);

    for (const d of discrepancies) {
      const badgeCss = TYPE_CSS[d.type] || 'danger';
      const row = el('div', {
        style: 'display:flex;align-items:flex-start;gap:6px;font-size:12px;padding:6px 0;border-bottom:1px solid var(--border)'
      });
      const action = resolveAction(d);

      if (action) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.style.cssText = 'flex-shrink:0;margin-top:3px;cursor:pointer';
        cb.onchange = updateToolbar;
        row.appendChild(cb);
        rowCheckboxes.push(cb);
      } else {
        row.appendChild(el('span', { style: 'width:16px;flex-shrink:0' }));
      }

      row.appendChild(el('span', { class: `badge ${badgeCss}`, style: 'flex-shrink:0;margin-top:1px' }, TYPE_LABEL[d.type] || d.type));
      row.appendChild(el('span', { style: 'flex:1' }, d.detail));

      if (d.inv) {
        const viewLink = document.createElement('a');
        viewLink.textContent = 'View ↗';
        viewLink.href = '#invoices';
        viewLink.style.cssText = 'font-size:11px;white-space:nowrap;flex-shrink:0;color:var(--primary,#0d6efd);cursor:pointer;margin-right:4px';
        viewLink.onclick = (e) => {
          e.preventDefault();
          navigate('invoices');
          setTimeout(() => openInvoicePreview(d.inv.id), 200);
        };
        row.appendChild(viewLink);
      }

      const statusEl = el('span', { style: 'font-size:11px;white-space:nowrap;flex-shrink:0' });

      if (action) {
        const btn = button('Resolve', { variant: 'sm primary' });
        btn.onclick = async () => {
          btn.disabled    = true;
          btn.textContent = 'Resolving…';
          statusEl.textContent = '';
          statusEl.style.color = '';
          try {
            await action();
            btn.textContent      = '✓ Done';
            statusEl.textContent = 'Refreshing…';
            statusEl.style.color = 'var(--success,#198754)';
            await new Promise(r => setTimeout(r, 600));
            await runCheck();
          } catch (err) {
            btn.disabled    = false;
            btn.textContent = 'Resolve';
            if (err.message !== 'cancelled') {
              statusEl.textContent = err.message;
              statusEl.style.color = 'var(--danger,#dc3545)';
            }
          }
        };
        row.appendChild(statusEl);
        row.appendChild(btn);
      }

      list.appendChild(row);
    }
    resultEl.appendChild(list);
  }

  // ── Resolve actions ───────────────────────────────────────────────────────────
  // Returns an async thunk for auto-resolvable discrepancies, or null if not safe.

  function resolveAction(d) {
    if (d.type === 'filename_mismatch' && d.subtype === 'pdfpath_only') {
      // File is already correctly named — just update the DB record's pdfPath
      return async () => {
        upsert('invoices', { ...d.inv, pdfPath: d.expPath });
        markDirty();
      };
    }

    if (d.type === 'filename_mismatch' && d.subtype === 'wrong_name') {
      // File exists under the old/wrong name — rename it in GitHub and fix pdfPath
      return async () => {
        const fileData = await fetchGithubFile(d.wrongPath);
        const b64      = fileData.content.replace(/\s/g, '');
        await uploadGithubFile(d.expPath, b64, 'Update file');
        await deleteGithubFile(d.wrongPath, d.wrongSha || fileData.sha, 'Delete file');
        upsert('invoices', { ...d.inv, pdfPath: d.expPath });
        markDirty();
      };
    }

    if (d.type === 'missing_file' && d.canRegen) {
      // Builder invoice — regenerate the PDF and upload it
      return async () => {
        const b64 = (await generateInvoicePDF(d.inv)).output('datauristring').split(',')[1];
        if (!b64) throw new Error('PDF generation produced empty content');
        await uploadGithubFileEncrypted(d.expPath, b64, 'Update file');
        upsert('invoices', { ...d.inv, pdfPath: d.expPath });
        markDirty();
      };
    }

    if (d.type === 'missing_file' && !d.canRegen && d.inv.pdfPath) {
      // Imported invoice with a stale pdfPath pointing to a file that no longer exists — clear the link
      return async () => {
        const updated = { ...d.inv };
        delete updated.pdfPath;
        upsert('invoices', updated);
        markDirty();
      };
    }

    if (d.type === 'orphan_file') {
      // Repo file with no matching invoice — ask before deleting
      return async () => {
        const ok = await confirmDialog(
          `Delete orphaned file "${d.file.name}" from the repository? This cannot be undone.`,
          { danger: true, okLabel: 'Delete File' }
        );
        if (!ok) throw new Error('cancelled');
        await deleteGithubFile(d.file.path, d.file.sha, 'Delete file');
      };
    }

    if (d.type === 'deleted_invoice_pdf') {
      // PDF belongs to a soft-deleted invoice — offer to remove it from the repo
      return async () => {
        const ok = await confirmDialog(
          `Delete "${d.file.name}" from the repository? It belongs to deleted invoice "${d.inv.number || d.inv.id}" and is no longer needed.`,
          { danger: true, okLabel: 'Delete File' }
        );
        if (!ok) throw new Error('cancelled');
        await deleteGithubFile(d.file.path, d.file.sha, 'Delete file');
      };
    }

    // duplicate / db_size_warning: no safe auto-resolve
    return null;
  }

  // ── Backup ───────────────────────────────────────────────────────────────────

  async function runBackup() {
    const { owner, repo, token } = state.github;
    if (!owner || !repo || !token) {
      backupStatusEl.textContent = 'GitHub not configured.';
      backupStatusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }

    backupBtn.disabled = true;
    backupBtn.textContent = 'Backing up…';
    backupStatusEl.style.color = 'var(--text-muted)';
    backupStatusEl.textContent = 'Listing invoice files…';

    let files;
    try {
      const all = await listGithubFolder('invoices');
      files = all.filter(f => f.name.toLowerCase().endsWith('.pdf'));
    } catch (err) {
      backupStatusEl.textContent = `Failed to list files: ${err.message}`;
      backupStatusEl.style.color = 'var(--danger,#dc3545)';
      backupBtn.disabled = false;
      backupBtn.textContent = 'Backup Invoices';
      return;
    }

    if (files.length === 0) {
      backupStatusEl.textContent = 'No PDF files found in invoice repository.';
      backupStatusEl.style.color = 'var(--text-muted)';
      backupBtn.disabled = false;
      backupBtn.textContent = 'Backup Invoices';
      return;
    }

    let done = 0, failed = 0;
    for (const file of files) {
      backupStatusEl.textContent = `Copying ${done + failed + 1} / ${files.length}: ${file.name}…`;
      try {
        const fileData = await fetchGithubFile(file.path);
        const b64 = fileData.content.replace(/\s/g, '');
        await uploadGithubFile(`invoices/backup/${file.name}`, b64, 'Update file');
        done++;
      } catch (err) {
        console.warn(`[backup] Failed for ${file.name}:`, err.message);
        failed++;
      }
    }

    backupBtn.disabled = false;
    backupBtn.textContent = 'Backup Invoices';
    if (failed > 0) {
      backupStatusEl.textContent = `Backup done: ${done} copied, ${failed} failed. Check browser console for details.`;
      backupStatusEl.style.color = 'var(--danger,#dc3545)';
    } else {
      backupStatusEl.textContent = `Backup complete: ${done} file${done !== 1 ? 's' : ''} copied to invoices/backup/.`;
      backupStatusEl.style.color = 'var(--success,#198754)';
    }
  }

  // ── Delete Backups ────────────────────────────────────────────────────────────

  async function runDeleteBackups() {
    const { owner, repo, token } = state.github;
    if (!owner || !repo || !token) {
      deleteStatusEl.textContent = 'GitHub not configured.';
      deleteStatusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }

    deleteBackupBtn.disabled = true;
    deleteBackupBtn.textContent = 'Listing…';
    deleteStatusEl.style.color = 'var(--text-muted)';
    deleteStatusEl.textContent = 'Listing backup files…';

    let files;
    try {
      files = await listBackupFiles('invoices/backup');
    } catch (err) {
      deleteStatusEl.textContent = `Failed to list backup files: ${err.message}`;
      deleteStatusEl.style.color = 'var(--danger,#dc3545)';
      deleteBackupBtn.disabled = false;
      deleteBackupBtn.textContent = 'Delete Invoice Backups';
      return;
    }

    deleteBackupBtn.disabled = false;
    deleteBackupBtn.textContent = 'Delete Invoice Backups';

    if (files.length === 0) {
      deleteStatusEl.textContent = 'Backup folder is empty or does not exist — nothing to delete.';
      deleteStatusEl.style.color = 'var(--text-muted)';
      return;
    }

    const ok = await confirmDialog(
      `Delete all ${files.length} file${files.length !== 1 ? 's' : ''} in invoices/backup/? This cannot be undone.`,
      { danger: true, okLabel: 'Delete Backups' }
    );
    if (!ok) { deleteStatusEl.textContent = ''; return; }

    deleteBackupBtn.disabled = true;
    deleteBackupBtn.textContent = 'Deleting…';
    let done = 0, failed = 0;
    for (const file of files) {
      deleteStatusEl.textContent = `Deleting ${done + failed + 1} / ${files.length}: ${file.name}…`;
      try {
        await deleteGithubFile(file.path, file.sha, 'Delete file');
        done++;
      } catch (err) {
        console.warn(`[delete-invoice-backup] Failed for ${file.name}:`, err.message);
        failed++;
      }
    }

    deleteBackupBtn.disabled = false;
    deleteBackupBtn.textContent = 'Delete Invoice Backups';
    if (failed > 0) {
      deleteStatusEl.textContent = `Deleted ${done}, failed ${failed}. Check console for details.`;
      deleteStatusEl.style.color = 'var(--danger,#dc3545)';
    } else {
      deleteStatusEl.textContent = `Deleted ${done} backup file${done !== 1 ? 's' : ''} from invoices/backup/.`;
      deleteStatusEl.style.color = 'var(--success,#198754)';
    }
    if (resultEl.innerHTML) await runCheck();
  }
}

// ── Shared helpers for document repo maintenance cards ────────────────────────

// List all files inside a backup folder, recursing one level into sub-folders.
async function listBackupFiles(backupPath) {
  const { owner, repo, branch, token } = state.github;
  if (!owner || !repo) return [];
  const headers = { 'Accept': 'application/vnd.github+json' };
  if (token) headers['Authorization'] = `token ${token}`;
  const cleanPath = backupPath.replace(/^\/+|\/+$/g, '');
  assertDataLocationPresent(owner, repo, branch, cleanPath); // see listGithubFolder
  const encodedPath = cleanPath.split('/').map(encodeURIComponent).join('/');
  let topItems;
  try {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch || 'main')}`,
      { headers, cache: 'no-store' }
    );
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`Backup folder listing failed (${res.status})`);
    const data = await res.json();
    topItems = Array.isArray(data) ? data : [];
  } catch (err) {
    if (err.message && err.message.includes('404')) return [];
    throw err;
  }
  const files = [];
  for (const item of topItems) {
    if (item.type === 'file') {
      files.push(item);
    } else if (item.type === 'dir') {
      try {
        const subFiles = await listGithubFolder(item.path);
        files.push(...subFiles);
      } catch { /* skip unreadable subfolder */ }
    }
  }
  return files;
}

// List root folder, then recurse one level into sub-folders (skip 'backup').
// listGithubFolder() always filters its result to files only (by design, for
// its typical flat-folder callers) — so the top-level listing here needs its
// own raw fetch to see the per-entity sub-directories at all (mirrors
// listBackupFiles above, which gets this right for the same reason).
async function listDocRepoFiles(rootFolder) {
  const { owner, repo, branch, token } = state.github;
  if (!owner || !repo) return [];
  const headers = { 'Accept': 'application/vnd.github+json' };
  if (token) headers['Authorization'] = `token ${token}`;
  const cleanPath = rootFolder.replace(/^\/+|\/+$/g, '');
  const encodedPath = cleanPath.split('/').map(encodeURIComponent).join('/');
  let topItems;
  try {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch || 'main')}`,
      { headers, cache: 'no-store' }
    );
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`Folder listing failed (${res.status})`);
    const data = await res.json();
    topItems = Array.isArray(data) ? data : [];
  } catch (err) {
    if (err.message && (err.message.includes('404') || err.message.includes('Not Found'))) return [];
    throw err;
  }
  const files = [];
  for (const item of topItems) {
    if (item.type === 'file') {
      files.push(item);
    } else if (item.type === 'dir' && item.name.toLowerCase() !== 'backup') {
      try {
        const subItems = await listGithubFolder(item.path);
        for (const sub of subItems) { if (sub.type === 'file') files.push(sub); }
      } catch { /* skip unreadable sub-folder */ }
    }
  }
  return files;
}

// ── Re-encrypt + rename existing invoice PDFs ───────────────────────────────
// Unlike runReencryptFiles below (content-only, same path), this one also
// fixes filenames still on the old plain naming convention -- it iterates
// invoice RECORDS (not raw repo files) so it always knows which invoice a
// path belongs to, rather than needing to guess from a legacy plain name.
// Orphaned repo files with no invoice pointing at them are deliberately left
// alone here -- that's what "Check Invoice Repository" -> resolve is for.
async function runReencryptAndRenameInvoices(statusEl, btn) {
  const { owner, repo, token } = state.github;
  if (!owner || !repo || !token) {
    statusEl.textContent = 'GitHub not configured.';
    statusEl.style.color = 'var(--danger,#dc3545)';
    return;
  }
  if (!isUnlocked()) {
    statusEl.textContent = 'Encryption key not set up on this device — configure it in the Encryption section above first.';
    statusEl.style.color = 'var(--danger,#dc3545)';
    return;
  }

  const ok = await confirmDialog(
    'Re-encrypt every existing invoice PDF, and rename any still using the old plain filename to an encrypted one? This may take a while for many files and creates one or two commits per file.',
    { okLabel: 'Re-encrypt' }
  );
  if (!ok) return;

  const defaultLabel = 'Re-encrypt Existing Invoice PDFs';
  btn.disabled = true;
  btn.textContent = 'Listing invoices…';
  statusEl.style.color = 'var(--text-muted)';

  const invoices = listActive('invoices').filter(i => i.pdfPath);
  if (invoices.length === 0) {
    statusEl.textContent = 'No invoice PDFs found.';
    statusEl.style.color = 'var(--text-muted)';
    btn.disabled = false;
    btn.textContent = defaultLabel;
    return;
  }

  let done = 0, renamed = 0, failed = 0;
  for (const inv of invoices) {
    btn.textContent = `Processing ${done + failed + 1} / ${invoices.length}…`;
    try {
      const base = inv.pdfPath.replace(/^invoices\//, '').replace(/\.pdf$/i, '');
      const alreadyEncrypted = (await decryptFilename(base)) !== null;
      const fileData = await fetchGithubFileEncrypted(inv.pdfPath);
      if (alreadyEncrypted) {
        await uploadGithubFileEncrypted(inv.pdfPath, fileData.content, 'Update file');
      } else {
        const newPath = await invoicePdfPath(inv);
        await uploadGithubFileEncrypted(newPath, fileData.content, 'Update file');
        await deleteGithubFile(inv.pdfPath, fileData.sha, 'Delete file');
        upsert('invoices', { ...inv, pdfPath: newPath });
        renamed++;
      }
      done++;
    } catch (err) {
      console.warn(`[re-encrypt] Failed for invoice ${inv.number || inv.id}:`, err.message);
      failed++;
    }
  }

  btn.disabled = false;
  btn.textContent = defaultLabel;
  if (failed > 0) {
    statusEl.textContent = `Done: ${done} processed (${renamed} renamed), ${failed} failed. Check browser console for details.`;
    statusEl.style.color = 'var(--danger,#dc3545)';
  } else {
    statusEl.textContent = `Complete: ${done} file${done !== 1 ? 's' : ''} encrypted${renamed > 0 ? ` (${renamed} renamed to the new naming convention)` : ''}.`;
    statusEl.style.color = 'var(--success,#198754)';
  }
}

// ── Re-encrypt + rename existing property/client documents ──────────────────
// Same idea as above but for the ID-based doc naming convention -- iterates
// each entity's document records (not raw repo files), fixing any doc.path
// still on an old human-readable name.
async function runReencryptAndRenameDocs(rootFolder, collection, entityLabel, statusEl, btn) {
  const { owner, repo, token } = state.github;
  if (!owner || !repo || !token) {
    statusEl.textContent = 'GitHub not configured.';
    statusEl.style.color = 'var(--danger,#dc3545)';
    return;
  }
  if (!isUnlocked()) {
    statusEl.textContent = 'Encryption key not set up on this device — configure it in the Encryption section above first.';
    statusEl.style.color = 'var(--danger,#dc3545)';
    return;
  }

  const ok = await confirmDialog(
    `Re-encrypt every existing ${entityLabel} document, and rename any still using the old naming convention? This may take a while for many files and creates one or two commits per file.`,
    { okLabel: 'Re-encrypt' }
  );
  if (!ok) return;

  const defaultLabel = `Re-encrypt Existing ${entityLabel} Documents`;
  btn.disabled = true;
  btn.textContent = 'Listing documents…';
  statusEl.style.color = 'var(--text-muted)';

  const items = [];
  for (const entity of listActive(collection)) {
    for (const doc of (entity.documents || [])) { if (doc.path) items.push({ entity, doc }); }
  }

  if (items.length === 0) {
    statusEl.textContent = 'No documents found.';
    statusEl.style.color = 'var(--text-muted)';
    btn.disabled = false;
    btn.textContent = defaultLabel;
    return;
  }

  let done = 0, renamed = 0, failed = 0;
  for (const { entity, doc } of items) {
    btn.textContent = `Processing ${done + failed + 1} / ${items.length}…`;
    try {
      // Extension from the old path's last segment only, and only a short real
      // one (an old-style path like "Flat 2.0/lease" must not leak into it).
      const correctPath = storagePathWithExt(`${rootFolder}/${entity.id}/${doc.id}`, doc.path.split('/').pop(), doc.type);
      const fileData = await fetchGithubFileEncrypted(doc.path);
      if (doc.path === correctPath) {
        await uploadGithubFileEncrypted(doc.path, fileData.content, 'Update file');
      } else {
        await uploadGithubFileEncrypted(correctPath, fileData.content, 'Update file');
        await deleteGithubFile(doc.path, fileData.sha, 'Delete file');
        const updatedDocs = entity.documents.map(d => d.id === doc.id ? { ...d, path: correctPath } : d);
        upsert(collection, { ...entity, documents: updatedDocs });
        renamed++;
      }
      done++;
    } catch (err) {
      console.warn(`[re-encrypt] Failed for ${doc.name}:`, err.message);
      failed++;
    }
  }

  btn.disabled = false;
  btn.textContent = defaultLabel;
  if (failed > 0) {
    statusEl.textContent = `Done: ${done} processed (${renamed} renamed), ${failed} failed. Check browser console for details.`;
    statusEl.style.color = 'var(--danger,#dc3545)';
  } else {
    statusEl.textContent = `Complete: ${done} file${done !== 1 ? 's' : ''} encrypted${renamed > 0 ? ` (${renamed} renamed to the new naming convention)` : ''}.`;
    statusEl.style.color = 'var(--success,#198754)';
  }
}

// ── Shared: re-encrypt every file a lister returns, in place ────────────────
// Fetches each file (transparently decrypting if it's already encrypted, so
// this is safe to re-run) and re-uploads it through the encrypted path.
async function runReencryptFiles(listFn, statusEl, btn, label) {
  const { owner, repo, token } = state.github;
  if (!owner || !repo || !token) {
    statusEl.textContent = 'GitHub not configured.';
    statusEl.style.color = 'var(--danger,#dc3545)';
    return;
  }
  if (!isUnlocked()) {
    statusEl.textContent = 'Encryption key not set up on this device — configure it in the Encryption section above first.';
    statusEl.style.color = 'var(--danger,#dc3545)';
    return;
  }

  const ok = await confirmDialog(
    `Re-encrypt every existing ${label} in place? Each file is fetched, decrypted if needed, and re-uploaded encrypted — this may take a while for many files and creates one commit per file.`,
    { okLabel: 'Re-encrypt' }
  );
  if (!ok) return;

  const defaultLabel = `Re-encrypt Existing ${label}`;
  btn.disabled = true;
  btn.textContent = 'Listing files…';
  statusEl.style.color = 'var(--text-muted)';

  let files;
  try {
    files = await listFn();
  } catch (err) {
    statusEl.textContent = `Failed to list files: ${err.message}`;
    statusEl.style.color = 'var(--danger,#dc3545)';
    btn.disabled = false;
    btn.textContent = defaultLabel;
    return;
  }

  if (files.length === 0) {
    statusEl.textContent = 'No files found.';
    statusEl.style.color = 'var(--text-muted)';
    btn.disabled = false;
    btn.textContent = defaultLabel;
    return;
  }

  let done = 0, failed = 0;
  for (const file of files) {
    btn.textContent = `Re-encrypting ${done + failed + 1} / ${files.length}…`;
    try {
      const fileData = await fetchGithubFileEncrypted(file.path);
      await uploadGithubFileEncrypted(file.path, fileData.content, 'Update file');
      done++;
    } catch (err) {
      console.warn(`[re-encrypt] Failed for ${file.name}:`, err.message);
      failed++;
    }
  }

  btn.disabled = false;
  btn.textContent = defaultLabel;
  if (failed > 0) {
    statusEl.textContent = `Done: ${done} re-encrypted, ${failed} failed. Check browser console for details.`;
    statusEl.style.color = 'var(--danger,#dc3545)';
  } else {
    statusEl.textContent = `Complete: ${done} file${done !== 1 ? 's' : ''} now encrypted.`;
    statusEl.style.color = 'var(--success,#198754)';
  }
}

// ── Shared: download every file a lister returns as a single decrypted ZIP ──
async function runDownloadZip(listFn, zipBaseName, statusEl, btn) {
  const { owner, repo } = state.github;
  if (!owner || !repo) {
    statusEl.textContent = 'GitHub not configured.';
    statusEl.style.color = 'var(--danger,#dc3545)';
    return;
  }
  const JSZip = await loadLib('jszip').catch(() => null);
  if (!JSZip) {
    statusEl.textContent = 'ZIP library could not be loaded — check your connection and try again.';
    statusEl.style.color = 'var(--danger,#dc3545)';
    return;
  }

  const defaultLabel = 'Download All (Decrypted ZIP)';
  btn.disabled = true;
  btn.textContent = 'Listing files…';
  statusEl.style.color = 'var(--text-muted)';

  let files;
  try {
    files = await listFn();
  } catch (err) {
    statusEl.textContent = `Failed to list files: ${err.message}`;
    statusEl.style.color = 'var(--danger,#dc3545)';
    btn.disabled = false;
    btn.textContent = defaultLabel;
    return;
  }

  if (files.length === 0) {
    statusEl.textContent = 'No files found.';
    statusEl.style.color = 'var(--text-muted)';
    btn.disabled = false;
    btn.textContent = defaultLabel;
    return;
  }

  const zip = new JSZip();
  let ok = 0, failed = 0;
  for (const file of files) {
    btn.textContent = `Fetching ${ok + failed + 1} / ${files.length}…`;
    try {
      const fileData = await fetchGithubFileEncrypted(file.path);
      const bytes = Uint8Array.from(atob(fileData.content.replace(/\s/g, '')), c => c.charCodeAt(0));
      zip.file(file.path, bytes); // full repo-relative path, so per-entity subfolders are preserved
      ok++;
    } catch (err) {
      console.warn(`[zip] Could not fetch ${file.path}:`, err.message);
      failed++;
    }
  }

  if (ok === 0) {
    statusEl.textContent = 'Could not fetch any files.';
    statusEl.style.color = 'var(--danger,#dc3545)';
    btn.disabled = false;
    btn.textContent = defaultLabel;
    return;
  }

  const content = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const filename = `${zipBaseName}-${ts}.zip`;
  const url = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);

  btn.disabled = false;
  btn.textContent = defaultLabel;
  if (failed > 0) {
    statusEl.textContent = `Downloaded ${ok}, ${failed} failed. Check browser console for details.`;
    statusEl.style.color = 'var(--danger,#dc3545)';
  } else {
    statusEl.textContent = `Downloaded ${ok} file${ok !== 1 ? 's' : ''} as ${filename}.`;
    statusEl.style.color = 'var(--success,#198754)';
  }
}

function fillDocRepoBody(body, { rootFolder, collection, entityLabel, checkBtnLabel, backupBtnLabel, deleteBackupBtnLabel, openRecord }) {
  const resultEl        = el('div', { style: 'margin-top:12px' });
  const backupStatusEl  = el('div', { style: 'font-size:12px;margin-top:8px' });
  const deleteStatusEl  = el('div', { style: 'font-size:12px;margin-top:8px' });
  const reencryptStatusEl = el('div', { style: 'font-size:12px;margin-top:8px' });
  const zipStatusEl      = el('div', { style: 'font-size:12px;margin-top:8px' });

  const checkBtn        = button(checkBtnLabel,  { onClick: runCheck });
  const backupBtn       = button(backupBtnLabel, { onClick: runBackup });
  const deleteBackupBtn = button(deleteBackupBtnLabel, { variant: 'danger', onClick: runDeleteBackups });
  const reencryptBtn    = button(`Re-encrypt Existing ${entityLabel} Documents`, {
    onClick: () => runReencryptAndRenameDocs(rootFolder, collection, entityLabel, reencryptStatusEl, reencryptBtn)
  });
  const zipBtn = button('Download All (Decrypted ZIP)', {
    onClick: () => runDownloadZip(() => listDocRepoFiles(rootFolder), rootFolder.toLowerCase(), zipStatusEl, zipBtn)
  });
  body.appendChild(el('div', { class: 'flex gap-8' }, checkBtn, backupBtn, deleteBackupBtn, reencryptBtn, zipBtn));
  body.appendChild(resultEl);
  body.appendChild(backupStatusEl);
  body.appendChild(deleteStatusEl);
  body.appendChild(reencryptStatusEl);
  body.appendChild(zipStatusEl);

  // ── Check ─────────────────────────────────────────────────────────────────

  async function runCheck() {
    const { owner, repo, token } = state.github;
    if (!owner || !repo || !token) {
      resultEl.innerHTML = '<div style="color:var(--danger,#dc3545)">GitHub not configured — add owner/repo/token above.</div>';
      return;
    }
    checkBtn.disabled = true;
    checkBtn.textContent = 'Checking…';
    resultEl.innerHTML = '<div style="color:var(--text-muted);font-size:13px">Fetching repository file list…</div>';

    let repoFiles;
    try {
      repoFiles = await listDocRepoFiles(rootFolder);
    } catch (err) {
      resultEl.replaceChildren(el('div', { style: 'color:var(--danger,#dc3545)' }, `Could not read repository: ${err.message}`));
      checkBtn.disabled = false;
      checkBtn.textContent = checkBtnLabel;
      return;
    }
    checkBtn.disabled = false;
    checkBtn.textContent = checkBtnLabel;

    const repoByPath = new Map(repoFiles.map(f => [f.path.toLowerCase(), f]));
    const entities   = listActive(collection);

    // Collect all doc records that have a repo path
    const allDocs = [];
    for (const entity of entities) {
      for (const doc of (entity.documents || [])) {
        if (doc.path) allDocs.push({ doc, entity });
      }
    }

    const discrepancies = [];
    const matchedPaths  = new Set();

    // Files of records in Trash are not orphans: restoring needs them.
    for (const entity of (state.db[collection] || [])) {
      if (!entity.deletedAt) continue;
      for (const doc of (entity.documents || [])) {
        if (doc.path) matchedPaths.add(doc.path.toLowerCase());
      }
    }

    for (const { doc, entity } of allDocs) {
      const pathLow = doc.path.toLowerCase();
      if (repoByPath.has(pathLow)) {
        matchedPaths.add(pathLow);
      } else {
        discrepancies.push({
          type:   'missing_file',
          detail: `"${doc.name}" (${entityLabel}: "${entity.name}"): file at "${doc.path}" not found in repository — record will be removed`,
          doc, entity
        });
      }
    }

    for (const [pathLow, file] of repoByPath) {
      if (!matchedPaths.has(pathLow)) {
        discrepancies.push({
          type:   'orphan_file',
          detail: `"${file.name}" (${file.path}) has no matching document record`,
          file
        });
      }
    }

    renderCheckResults(entities.length, repoFiles.length, allDocs.length, discrepancies);
  }

  // ── Render results ─────────────────────────────────────────────────────────

  function renderCheckResults(totalEntities, totalFiles, totalDocs, discrepancies) {
    resultEl.innerHTML = '';

    resultEl.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);text-align:right;margin-bottom:8px' }, `Checked at ${new Date().toLocaleTimeString()}`));

    const summaryGrid = el('div', { style: 'display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px' });
    for (const [label, val, good] of [
      [`${entityLabel}s`,      totalEntities, true],
      ['Repository files',     totalFiles,    true],
      ['Document records',     totalDocs,     true],
      ['Discrepancies',        discrepancies.length, discrepancies.length === 0]
    ]) {
      summaryGrid.appendChild(el('div', {
        style: `background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:10px;text-align:center;border-top:3px solid ${good ? 'var(--success,#198754)' : 'var(--danger,#dc3545)'}`
      },
        el('div', { style: 'font-size:1.4rem;font-weight:700' }, String(val)),
        el('div', { style: 'font-size:11px;color:var(--text-muted)' }, label)
      ));
    }
    resultEl.appendChild(summaryGrid);

    if (discrepancies.length === 0) {
      resultEl.appendChild(el('div', { style: 'color:var(--success,#198754);font-size:13px' },
        `All ${entityLabel.toLowerCase()} document records match repository files.`));
      return;
    }

    const TYPE_LABEL = { missing_file: 'Missing file', orphan_file: 'Orphan file' };
    const TYPE_CSS   = { orphan_file: 'warning' };

    // Multi-select toolbar
    const resolvableItems = discrepancies.map(d => ({ d, action: resolveAction(d) })).filter(x => x.action);
    const toolbar = el('div', { style: 'display:flex;align-items:center;gap:10px;margin-bottom:6px;padding:6px 0' });
    const selectAllCb = document.createElement('input');
    selectAllCb.type = 'checkbox';
    selectAllCb.title = 'Select all resolvable';
    const resolveSelBtn = button('Resolve Selected (0)', { variant: 'sm primary' });
    resolveSelBtn.disabled = true;
    toolbar.appendChild(selectAllCb);
    toolbar.appendChild(el('span', { style: 'font-size:12px;color:var(--text-muted)' }, 'Select all'));
    toolbar.appendChild(resolveSelBtn);

    const rowCheckboxes = [];

    function updateToolbar() {
      const checked = rowCheckboxes.filter(cb => cb.checked);
      resolveSelBtn.disabled = checked.length === 0;
      resolveSelBtn.textContent = `Resolve Selected (${checked.length})`;
      selectAllCb.indeterminate = checked.length > 0 && checked.length < rowCheckboxes.length;
      selectAllCb.checked = rowCheckboxes.length > 0 && checked.length === rowCheckboxes.length;
    }

    selectAllCb.onchange = () => {
      rowCheckboxes.forEach(cb => { cb.checked = selectAllCb.checked; });
      updateToolbar();
    };

    resolveSelBtn.onclick = async () => {
      const toResolve = resolvableItems.filter((_, i) => rowCheckboxes[i]?.checked);
      resolveSelBtn.disabled = true;
      resolveSelBtn.textContent = 'Resolving…';
      const errors = [];
      for (const { action } of toResolve) {
        try { await action(); } catch (err) { if (err.message !== 'cancelled') errors.push(err.message); }
      }
      if (errors.length) toast(errors.join('; '), 'danger', 6000);
      await runCheck();
    };

    const list = el('div', { style: 'display:flex;flex-direction:column;gap:2px' });

    if (resolvableItems.length > 0) resultEl.appendChild(toolbar);

    for (const d of discrepancies) {
      const row = el('div', { style: 'display:flex;align-items:flex-start;gap:6px;font-size:12px;padding:6px 0;border-bottom:1px solid var(--border)' });
      const action = resolveAction(d);

      if (action) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.style.cssText = 'flex-shrink:0;margin-top:3px;cursor:pointer';
        cb.onchange = updateToolbar;
        row.appendChild(cb);
        rowCheckboxes.push(cb);
      } else {
        row.appendChild(el('span', { style: 'width:16px;flex-shrink:0' }));
      }

      row.appendChild(el('span', { class: `badge ${TYPE_CSS[d.type] || 'danger'}`, style: 'flex-shrink:0;margin-top:1px' }, TYPE_LABEL[d.type] || d.type));
      row.appendChild(el('span', { style: 'flex:1' }, d.detail));

      if (d.entity && openRecord) {
        const viewLink = document.createElement('a');
        viewLink.textContent = 'View ↗';
        viewLink.href = `#${collection}`;
        viewLink.style.cssText = 'font-size:11px;white-space:nowrap;flex-shrink:0;color:var(--primary,#0d6efd);cursor:pointer;margin-right:4px';
        viewLink.onclick = (e) => {
          e.preventDefault();
          navigate(collection);
          setTimeout(() => openRecord(d.entity.id), 200);
        };
        row.appendChild(viewLink);
      }

      const statusEl = el('span', { style: 'font-size:11px;white-space:nowrap;flex-shrink:0' });
      if (action) {
        const btn = button('Resolve', { variant: 'sm primary' });
        btn.onclick = async () => {
          btn.disabled    = true;
          btn.textContent = 'Resolving…';
          statusEl.textContent = '';
          statusEl.style.color = '';
          try {
            await action();
            btn.textContent      = '✓ Done';
            statusEl.textContent = 'Refreshing…';
            statusEl.style.color = 'var(--success,#198754)';
            await new Promise(r => setTimeout(r, 600));
            await runCheck();
          } catch (err) {
            btn.disabled    = false;
            btn.textContent = 'Resolve';
            if (err.message !== 'cancelled') {
              statusEl.textContent = err.message;
              statusEl.style.color = 'var(--danger,#dc3545)';
            }
          }
        };
        row.appendChild(statusEl);
        row.appendChild(btn);
      }
      list.appendChild(row);
    }
    resultEl.appendChild(list);
  }

  // ── Resolve actions ────────────────────────────────────────────────────────

  function resolveAction(d) {
    if (d.type === 'missing_file') {
      return async () => {
        const updated = { ...d.entity, documents: (d.entity.documents || []).filter(doc => doc.id !== d.doc.id) };
        upsert(collection, updated);
        markDirty();
      };
    }
    if (d.type === 'orphan_file') {
      return async () => {
        const ok = await confirmDialog(
          `Delete orphaned file "${d.file.name}" from the repository? This cannot be undone.`,
          { danger: true, okLabel: 'Delete File' }
        );
        if (!ok) throw new Error('cancelled');
        await deleteGithubFile(d.file.path, d.file.sha, 'Delete file');
      };
    }
    return null;
  }

  // ── Backup ─────────────────────────────────────────────────────────────────

  async function runBackup() {
    const { owner, repo, token } = state.github;
    if (!owner || !repo || !token) {
      backupStatusEl.textContent = 'GitHub not configured.';
      backupStatusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }
    backupBtn.disabled = true;
    backupBtn.textContent = 'Backing up…';
    backupStatusEl.style.color = 'var(--text-muted)';
    backupStatusEl.textContent = `Listing ${rootFolder}/ files…`;

    let files;
    try {
      files = await listDocRepoFiles(rootFolder);
    } catch (err) {
      backupStatusEl.textContent = `Failed to list files: ${err.message}`;
      backupStatusEl.style.color = 'var(--danger,#dc3545)';
      backupBtn.disabled = false;
      backupBtn.textContent = backupBtnLabel;
      return;
    }

    if (files.length === 0) {
      backupStatusEl.textContent = `No files found under ${rootFolder}/.`;
      backupStatusEl.style.color = 'var(--text-muted)';
      backupBtn.disabled = false;
      backupBtn.textContent = backupBtnLabel;
      return;
    }

    let done = 0, failed = 0;
    for (const file of files) {
      backupStatusEl.textContent = `Copying ${done + failed + 1} / ${files.length}: ${file.name}…`;
      try {
        const fileData = await fetchGithubFile(file.path);
        const b64      = fileData.content.replace(/\s/g, '');
        // Preserve sub-folder: {Root}/{name}/file → {Root}/backup/{name}/file
        const relative = file.path.replace(new RegExp(`^${rootFolder}/`), '');
        await uploadGithubFile(`${rootFolder}/backup/${relative}`, b64, 'Update file');
        done++;
      } catch (err) {
        console.warn(`[backup] Failed for ${file.name}:`, err.message);
        failed++;
      }
    }

    backupBtn.disabled = false;
    backupBtn.textContent = backupBtnLabel;
    if (failed > 0) {
      backupStatusEl.textContent = `Backup done: ${done} copied, ${failed} failed. Check console for details.`;
      backupStatusEl.style.color = 'var(--danger,#dc3545)';
    } else {
      backupStatusEl.textContent = `Backup complete: ${done} file${done !== 1 ? 's' : ''} copied to ${rootFolder}/backup/.`;
      backupStatusEl.style.color = 'var(--success,#198754)';
    }
  }

  // ── Delete Backups ─────────────────────────────────────────────────────────

  async function runDeleteBackups() {
    const { owner, repo, token } = state.github;
    if (!owner || !repo || !token) {
      deleteStatusEl.textContent = 'GitHub not configured.';
      deleteStatusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }

    deleteBackupBtn.disabled = true;
    deleteBackupBtn.textContent = 'Listing…';
    deleteStatusEl.style.color = 'var(--text-muted)';
    deleteStatusEl.textContent = `Listing ${rootFolder}/backup/ files…`;

    let files;
    try {
      files = await listBackupFiles(`${rootFolder}/backup`);
    } catch (err) {
      deleteStatusEl.textContent = `Failed to list backup files: ${err.message}`;
      deleteStatusEl.style.color = 'var(--danger,#dc3545)';
      deleteBackupBtn.disabled = false;
      deleteBackupBtn.textContent = deleteBackupBtnLabel;
      return;
    }

    deleteBackupBtn.disabled = false;
    deleteBackupBtn.textContent = deleteBackupBtnLabel;

    if (files.length === 0) {
      deleteStatusEl.textContent = `Backup folder is empty or does not exist — nothing to delete.`;
      deleteStatusEl.style.color = 'var(--text-muted)';
      return;
    }

    const ok = await confirmDialog(
      `Delete all ${files.length} file${files.length !== 1 ? 's' : ''} in ${rootFolder}/backup/? This cannot be undone.`,
      { danger: true, okLabel: 'Delete Backups' }
    );
    if (!ok) { deleteStatusEl.textContent = ''; return; }

    deleteBackupBtn.disabled = true;
    deleteBackupBtn.textContent = 'Deleting…';
    let done = 0, failed = 0;
    for (const file of files) {
      deleteStatusEl.textContent = `Deleting ${done + failed + 1} / ${files.length}: ${file.name}…`;
      try {
        await deleteGithubFile(file.path, file.sha, 'Delete file');
        done++;
      } catch (err) {
        console.warn(`[delete-backup] Failed for ${file.name}:`, err.message);
        failed++;
      }
    }

    deleteBackupBtn.disabled = false;
    deleteBackupBtn.textContent = deleteBackupBtnLabel;
    if (failed > 0) {
      deleteStatusEl.textContent = `Deleted ${done}, failed ${failed}. Check console for details.`;
      deleteStatusEl.style.color = 'var(--danger,#dc3545)';
    } else {
      deleteStatusEl.textContent = `Deleted ${done} backup file${done !== 1 ? 's' : ''} from ${rootFolder}/backup/.`;
      deleteStatusEl.style.color = 'var(--success,#198754)';
    }
    if (resultEl.innerHTML) await runCheck();
  }
}

// ── Storage usage ────────────────────────────────────────────────────────────
// GitHub recommends keeping a repository under 1 GB (5 GB at most). Its size
// counts all history — every saved version of every encrypted file — and
// GitHub refreshes the figure with a delay, so it can trail recent changes.
const REPO_SIZE_WARN_BYTES = 800 * 1024 * 1024;
const REPO_SIZE_LIMIT_BYTES = 1024 * 1024 * 1024;
const STORAGE_AREAS = [
  { prefix: 'invoices/',          label: 'Invoice PDFs' },
  { prefix: 'Properties/',        label: 'Property documents' },
  { prefix: 'Clients/',           label: 'Client documents' },
  { prefix: 'People/',            label: 'Personal documents' },
  { prefix: 'expenses/receipts/', label: 'Expense receipts' },
  { prefix: 'backups/',           label: 'Backups' },
  { prefix: 'data/',              label: 'Database' },
];

function fillStorageBody(body) {
  const out = el('div', { style: 'margin-top:10px' });
  const btn = button('Check Storage', { onClick: async () => {
    const { owner, repo, branch, token } = state.github;
    if (!owner || !repo) { toast('GitHub not configured', 'danger'); return; }
    btn.disabled = true; btn.textContent = 'Checking…';
    out.innerHTML = '';
    try {
      const headers = { 'Accept': 'application/vnd.github+json' };
      if (token) headers['Authorization'] = `token ${token}`;
      const api = `https://api.github.com/repos/${owner}/${repo}`;
      const [repoRes, treeRes] = await Promise.all([
        ghFetch(api, { headers, cache: 'no-store' }),
        ghFetch(`${api}/git/trees/${encodeURIComponent(branch || 'main')}?recursive=1`, { headers, cache: 'no-store' })
      ]);
      if (!repoRes.ok) throw new Error(`Repository lookup failed (${repoRes.status})`);
      if (!treeRes.ok) throw new Error(`File listing failed (${treeRes.status})`);
      const repoSize = (await repoRes.json()).size * 1024; // API reports KB
      const tree = await treeRes.json();
      out.appendChild(renderStorageReport(repoSize, tree, branch || 'main'));
    } catch (e) {
      out.appendChild(el('div', { style: 'color:var(--danger);font-size:13px' }, `Could not check storage: ${e.message}`));
    } finally {
      btn.disabled = false; btn.textContent = 'Check Storage';
    }
  }});
  body.appendChild(el('div', { class: 'muted', style: 'font-size:13px' },
    `Uploads are limited to ${fmtFileSize(MAX_UPLOAD_BYTES)} per file, and JPG/PNG/WebP photos are resized to at most 2000 px before upload.`));
  body.appendChild(el('div', { style: 'margin-top:8px' }, btn));
  body.appendChild(out);
}

function renderStorageReport(repoSize, tree, branch) {
  const wrap = el('div', {});
  const files = (tree.tree || []).filter(f => f.type === 'blob');
  const rows = STORAGE_AREAS.map(a => {
    const fs = files.filter(f => f.path.startsWith(a.prefix));
    return { label: a.label, count: fs.length, size: fs.reduce((s, f) => s + (f.size || 0), 0) };
  });
  const known = new Set(files.filter(f => STORAGE_AREAS.some(a => f.path.startsWith(a.prefix))).map(f => f.path));
  const other = files.filter(f => !known.has(f.path));
  // The listed branch is the DATA branch (state.github.branch). It only holds
  // the app code too while the data still lives on the Pages branch.
  const codeHere = branch === PAGES_BRANCH;
  rows.push({ label: codeHere ? 'Other (app code etc.)' : 'Other', count: other.length, size: other.reduce((s, f) => s + (f.size || 0), 0) });
  const totalFiles = rows.reduce((s, r) => s + r.size, 0);

  // GitHub's reported repository size lags (it is recomputed with a delay)
  // and can read lower than what the data branch alone holds right now; the
  // repository can never be smaller than that, so judge by the larger one.
  const reportedLags = totalFiles > repoSize;
  const effSize = Math.max(repoSize, totalFiles);
  const pct = Math.min(100, (effSize / REPO_SIZE_LIMIT_BYTES) * 100);
  const level = effSize >= REPO_SIZE_LIMIT_BYTES ? 'danger' : effSize >= REPO_SIZE_WARN_BYTES ? 'warning' : 'success';
  const color = `var(--${level})`;
  wrap.appendChild(el('div', { style: 'font-size:13px;margin-bottom:4px' },
    el('strong', {}, `Repository: ${reportedLags ? 'at least ' : ''}${fmtFileSize(effSize)}`), ` of the 1 GB GitHub recommends (${pct.toFixed(0)}%)`));
  const bar = el('div', { style: 'height:8px;border-radius:4px;background:var(--border);overflow:hidden;margin-bottom:6px' });
  bar.appendChild(el('div', { style: `height:100%;width:${pct}%;background:${color}` }));
  wrap.appendChild(bar);
  wrap.appendChild(el('div', { style: `font-size:12px;margin-bottom:12px;color:${level === 'success' ? 'var(--text-muted)' : color}` },
    level === 'danger' ? 'Over the recommended size. Uploads still work, but the repository should be cleaned up — old history makes up most of it.'
    : level === 'warning' ? 'Approaching the recommended 1 GB. Consider cleaning up old history before adding many more files.'
    : 'Within the recommended size. This includes all history, and GitHub updates it with a delay.'));
  if (reportedLags) {
    wrap.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin:-6px 0 12px' },
      `GitHub currently reports ${fmtFileSize(repoSize)}, less than the files on the data branch alone — its figure hasn't caught up yet, so the size of the current files is shown instead.`));
  }

  const t = el('table', { class: 'table' });
  // Built with el(): the branch name comes from settings, never from innerHTML.
  t.appendChild(el('thead', {}, el('tr', {},
    el('th', {}, `Stored now on the data branch (${branch})`),
    el('th', { class: 'right' }, 'Files'),
    el('th', { class: 'right' }, 'Size'))));
  const tb = el('tbody');
  for (const r of rows) {
    if (!r.count) continue;
    const tr = el('tr');
    tr.appendChild(el('td', {}, r.label));
    tr.appendChild(el('td', { class: 'right num' }, String(r.count)));
    tr.appendChild(el('td', { class: 'right num' }, fmtFileSize(r.size)));
    tb.appendChild(tr);
  }
  const tot = el('tr', { style: 'font-weight:700' });
  tot.appendChild(el('td', {}, 'Total'));
  tot.appendChild(el('td', { class: 'right num' }, String(files.length)));
  tot.appendChild(el('td', { class: 'right num' }, fmtFileSize(totalFiles)));
  tb.appendChild(tot);
  t.appendChild(tb);
  const tw = el('div', { class: 'table-wrap' });
  tw.appendChild(t);
  wrap.appendChild(tw);
  if (tree.truncated) wrap.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' }, 'GitHub truncated the file list, so the table is incomplete.'));
  if (repoSize > totalFiles) {
    wrap.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' },
      `The other ${fmtFileSize(repoSize - totalFiles)} of the repository is mostly history — earlier versions of encrypted files, which GitHub can't compress — plus the app code on other branches.`));
  }
  return wrap;
}

function makeSubSection(key, title, subtitle) {
  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const header = el('div', { class: 'sub-section-header' },
    el('div', {},
      el('div', { class: 'sub-section-title' }, title),
      el('div', { class: 'sub-section-subtitle' }, subtitle)
    ),
    chevron
  );
  const body = el('div', { class: 'sub-section-body', style: 'display:none' });
  wireCollapsible(key, header, body, chevron);
  const wrap = el('div', { class: 'sub-section' });
  wrap.appendChild(header);
  wrap.appendChild(body);
  return { wrap, body };
}

function fillExpenseReceiptRepoBody(body) {
  const resultEl = el('div', { style: 'margin-top:12px' });
  const reencryptStatusEl = el('div', { style: 'font-size:12px;margin-top:8px' });
  const zipStatusEl       = el('div', { style: 'font-size:12px;margin-top:8px' });

  const listReceipts = () => listGithubFolder('expenses/receipts');

  const checkBtn     = button('Check Expense Receipts', { onClick: runCheck });
  const reencryptBtn = button('Re-encrypt Existing Receipts', {
    onClick: () => runReencryptFiles(listReceipts, reencryptStatusEl, reencryptBtn, 'Expense Receipts')
  });
  const zipBtn = button('Download All (Decrypted ZIP)', {
    onClick: () => runDownloadZip(listReceipts, 'expense-receipts', zipStatusEl, zipBtn)
  });
  body.appendChild(el('div', { class: 'flex gap-8' }, checkBtn, reencryptBtn, zipBtn));
  body.appendChild(resultEl);
  body.appendChild(reencryptStatusEl);
  body.appendChild(zipStatusEl);

  async function runCheck() {
    const { owner, repo, token } = state.github;
    if (!owner || !repo || !token) {
      resultEl.innerHTML = '<div style="color:var(--danger,#dc3545)">GitHub not configured — add owner/repo/token in Settings.</div>';
      return;
    }
    checkBtn.disabled = true;
    checkBtn.textContent = 'Checking…';
    resultEl.innerHTML = '<div style="color:var(--text-muted);font-size:13px">Fetching repository file list…</div>';

    let repoFiles;
    try {
      repoFiles = await listGithubFolder('expenses/receipts');
    } catch (err) {
      resultEl.replaceChildren(el('div', { style: 'color:var(--danger,#dc3545)' }, `Could not read repository: ${err.message}`));
      checkBtn.disabled = false;
      checkBtn.textContent = 'Check Expense Receipts';
      return;
    }
    checkBtn.disabled = false;
    checkBtn.textContent = 'Check Expense Receipts';

    const repoByPath = new Map(repoFiles.map(f => [f.path, f]));
    const expenses   = listActive('expenses').filter(e => e.receipt);
    const discrepancies  = [];
    const matchedPaths   = new Set();

    for (const exp of expenses) {
      const { receipt } = exp;
      if (!receipt.path && receipt.data) {
        discrepancies.push({
          type: 'not_uploaded',
          detail: `Expense ${fmtDate(exp.date)} "${exp.description || exp.category}": receipt "${receipt.name}" is embedded — not yet in GitHub`,
          exp, receipt
        });
      } else if (receipt.path) {
        if (repoByPath.has(receipt.path)) {
          matchedPaths.add(receipt.path);
        } else {
          discrepancies.push({
            type: 'missing_file',
            detail: `Expense ${fmtDate(exp.date)} "${exp.description || exp.category}": file "${receipt.path.split('/').pop()}" not found${receipt.data ? ' — embedded copy available, can re-upload' : ' — link will be cleared'}`,
            exp, receipt, canReupload: !!receipt.data
          });
        }
      }
    }

    for (const file of repoFiles) {
      if (!matchedPaths.has(file.path)) {
        discrepancies.push({
          type: 'orphan_file',
          detail: `File "${file.name}" in expenses/receipts/ is not referenced by any active expense`,
          file
        });
      }
    }

    renderCheckResults(expenses.length, repoFiles.length, discrepancies);
  }

  function renderCheckResults(totalExpenses, totalFiles, discrepancies) {
    resultEl.innerHTML = '';
    resultEl.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);text-align:right;margin-bottom:8px' }, `Checked at ${new Date().toLocaleTimeString()}`));

    const unmatched = discrepancies.filter(d => d.type !== 'orphan_file').length;
    const matched   = totalExpenses - unmatched;
    const summaryGrid = el('div', { style: 'display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px' });
    for (const [label, val, good] of [
      ['Expenses w/ receipts', totalExpenses, true],
      ['Repository files',     totalFiles,    true],
      ['Matched',              matched,        matched === totalExpenses],
      ['Discrepancies',        discrepancies.length, discrepancies.length === 0]
    ]) {
      summaryGrid.appendChild(el('div', {
        style: `background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:10px;text-align:center;border-top:3px solid ${good ? 'var(--success,#198754)' : 'var(--danger,#dc3545)'}`
      },
        el('div', { style: 'font-size:1.4rem;font-weight:700' }, String(val)),
        el('div', { style: 'font-size:11px;color:var(--text-muted)' }, label)
      ));
    }
    resultEl.appendChild(summaryGrid);

    if (discrepancies.length === 0) {
      resultEl.appendChild(el('div', { style: 'color:var(--success,#198754);font-size:13px' }, 'All expense receipts match repository files.'));
      return;
    }

    const TYPE_LABEL = { not_uploaded: 'Not uploaded', missing_file: 'Missing file', orphan_file: 'Orphan file' };
    const TYPE_CSS   = { not_uploaded: 'warning', orphan_file: 'warning' };

    const resolvableItems = discrepancies.map(d => ({ d, action: resolveAction(d) })).filter(x => x.action);
    const toolbar = el('div', { style: 'display:flex;align-items:center;gap:10px;margin-bottom:6px;padding:6px 0' });
    const selectAllCb = document.createElement('input');
    selectAllCb.type = 'checkbox';
    selectAllCb.title = 'Select all resolvable';
    const resolveSelBtn = button('Resolve Selected (0)', { variant: 'sm primary' });
    resolveSelBtn.disabled = true;
    toolbar.appendChild(selectAllCb);
    toolbar.appendChild(el('span', { style: 'font-size:12px;color:var(--text-muted)' }, 'Select all'));
    toolbar.appendChild(resolveSelBtn);

    const rowCheckboxes = [];
    function updateToolbar() {
      const checked = rowCheckboxes.filter(cb => cb.checked);
      resolveSelBtn.disabled = checked.length === 0;
      resolveSelBtn.textContent = `Resolve Selected (${checked.length})`;
      selectAllCb.indeterminate = checked.length > 0 && checked.length < rowCheckboxes.length;
      selectAllCb.checked = rowCheckboxes.length > 0 && checked.length === rowCheckboxes.length;
    }
    selectAllCb.onchange = () => { rowCheckboxes.forEach(cb => { cb.checked = selectAllCb.checked; }); updateToolbar(); };
    resolveSelBtn.onclick = async () => {
      const toResolve = resolvableItems.filter((_, i) => rowCheckboxes[i]?.checked);
      resolveSelBtn.disabled = true;
      resolveSelBtn.textContent = 'Resolving…';
      const errors = [];
      for (const { action } of toResolve) {
        try { await action(); } catch (err) { if (err.message !== 'cancelled') errors.push(err.message); }
      }
      if (errors.length) toast(errors.join('; '), 'danger', 6000);
      await runCheck();
    };

    const list = el('div', { style: 'display:flex;flex-direction:column;gap:2px' });
    if (resolvableItems.length > 0) resultEl.appendChild(toolbar);

    for (const d of discrepancies) {
      const row = el('div', { style: 'display:flex;align-items:flex-start;gap:6px;font-size:12px;padding:6px 0;border-bottom:1px solid var(--border)' });
      const action = resolveAction(d);
      if (action) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.style.cssText = 'flex-shrink:0;margin-top:3px;cursor:pointer';
        cb.onchange = updateToolbar;
        row.appendChild(cb);
        rowCheckboxes.push(cb);
      } else {
        row.appendChild(el('span', { style: 'width:16px;flex-shrink:0' }));
      }
      row.appendChild(el('span', { class: `badge ${TYPE_CSS[d.type] || 'danger'}`, style: 'flex-shrink:0;margin-top:1px' }, TYPE_LABEL[d.type] || d.type));
      row.appendChild(el('span', { style: 'flex:1' }, d.detail));

      if (d.exp) {
        const viewLink = document.createElement('a');
        viewLink.textContent = 'View ↗';
        viewLink.href = '#expenses';
        viewLink.style.cssText = 'font-size:11px;white-space:nowrap;flex-shrink:0;color:var(--primary,#0d6efd);cursor:pointer;margin-right:4px';
        viewLink.onclick = (e) => {
          e.preventDefault();
          navigate('expenses');
          setTimeout(() => openExpenseForm(d.exp.id), 200);
        };
        row.appendChild(viewLink);
      }

      const statusEl = el('span', { style: 'font-size:11px;white-space:nowrap;flex-shrink:0' });
      if (action) {
        const btn = button('Resolve', { variant: 'sm primary' });
        btn.onclick = async () => {
          btn.disabled = true; btn.textContent = 'Resolving…';
          statusEl.textContent = ''; statusEl.style.color = '';
          try {
            await action();
            btn.textContent = '✓ Done';
            statusEl.textContent = 'Refreshing…';
            statusEl.style.color = 'var(--success,#198754)';
            await new Promise(r => setTimeout(r, 600));
            await runCheck();
          } catch (err) {
            btn.disabled = false; btn.textContent = 'Resolve';
            if (err.message !== 'cancelled') { statusEl.textContent = err.message; statusEl.style.color = 'var(--danger,#dc3545)'; }
          }
        };
        row.appendChild(statusEl);
        row.appendChild(btn);
      }
      list.appendChild(row);
    }
    resultEl.appendChild(list);
  }

  function resolveAction(d) {
    if (d.type === 'not_uploaded' || (d.type === 'missing_file' && d.canReupload)) {
      return async () => {
        // Short real extension only — never text from the file name.
        const repoPath = storagePathWithExt(`expenses/receipts/${d.exp.id}`, d.receipt.name, d.receipt.type);
        await uploadGithubFileEncrypted(repoPath, d.receipt.data, 'Update file');
        upsert('expenses', { ...d.exp, receipt: { name: d.receipt.name, type: d.receipt.type, path: repoPath } });
        markDirty();
      };
    }
    if (d.type === 'missing_file' && !d.canReupload) {
      return async () => {
        const updated = { ...d.exp };
        delete updated.receipt;
        upsert('expenses', updated);
        markDirty();
      };
    }
    if (d.type === 'orphan_file') {
      return async () => {
        const ok = await confirmDialog(
          `Delete orphaned receipt "${d.file.name}" from the repository? This cannot be undone.`,
          { danger: true, okLabel: 'Delete File' }
        );
        if (!ok) throw new Error('cancelled');
        await deleteGithubFile(d.file.path, d.file.sha, 'Delete file');
      };
    }
    return null;
  }
}

function buildRepositoryMaintenanceCard() {
  const card = el('div', { class: 'card mb-16' });
  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Repository Maintenance'),
      el('div', { class: 'card-subtitle' }, 'Audit and manage PDF and document files stored in GitHub')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' }, chevron)
  );
  card.appendChild(header);
  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);
  wireCollapsible('repository-maintenance', header, body, chevron);

  const storSub = makeSubSection('repo-storage',   'Storage Usage',    'Size of stored files and of the repository');
  const invSub  = makeSubSection('repo-invoices',  'Invoices',         'PDF files stored in the invoice repository');
  const expSub  = makeSubSection('repo-expenses',  'Expense Receipts', 'Receipt files stored under expenses/receipts/');
  const propSub = makeSubSection('repo-properties', 'Properties',      'Document files stored under Properties/');
  const cliSub  = makeSubSection('repo-clients',   'Clients',          'Document files stored under Clients/');

  fillStorageBody(storSub.body);
  fillInvoiceRepoBody(invSub.body);
  fillExpenseReceiptRepoBody(expSub.body);
  fillDocRepoBody(propSub.body, {
    rootFolder:           'Properties',
    collection:           'properties',
    entityLabel:          'Property',
    checkBtnLabel:        'Check Property Documents',
    backupBtnLabel:       'Backup Property Documents',
    deleteBackupBtnLabel: 'Delete Property Backups',
    openRecord:           openPropertyDetail
  });
  fillDocRepoBody(cliSub.body, {
    rootFolder:           'Clients',
    collection:           'clients',
    entityLabel:          'Client',
    checkBtnLabel:        'Check Client Documents',
    backupBtnLabel:       'Backup Client Documents',
    deleteBackupBtnLabel: 'Delete Client Backups',
    openRecord:           openClientDetail
  });

  body.appendChild(storSub.wrap);
  body.appendChild(invSub.wrap);
  body.appendChild(expSub.wrap);
  body.appendChild(propSub.wrap);
  body.appendChild(cliSub.wrap);

  return card;
}

// ── Debug Data Export ────────────────────────────────────────────────────────
// Lets an admin download an on-demand snapshot for a developer/AI assistant,
// without ever handing over the real data key. Credentials and personal data
// are stripped first (core/redact.js), and the file is encrypted under its
// own separate debug key (see crypto.js's WRAPPED_DEBUG_KEY_LS_KEY). It is a
// local download: snapshots used to be committed to debug/ in the public
// repo, where every old one stays readable from history by anyone who ever
// held a debug key. Clean Up still removes those older files.
function buildDebugExportCard() {
  const configured = hasDebugKeyConfigured();
  const unlocked   = isDebugKeyUnlocked();

  const card = el('div', { class: 'card mb-16' });
  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const statusBadge = unlocked
    ? el('span', { class: 'badge success' }, 'Key active')
    : configured
      ? el('span', { class: 'badge warning' }, 'Locked')
      : el('span', { class: 'badge' }, 'Not configured');
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Debug Data Export'),
      el('div', { class: 'card-subtitle' }, 'Download a snapshot for troubleshooting, with passwords and personal data removed and encrypted under its own key')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' }, statusBadge, chevron)
  );
  card.appendChild(header);

  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);
  wireCollapsible('debugExport', header, body, chevron);

  body.appendChild(el('div', { style: 'font-size:13px;color:var(--text-muted);margin-bottom:12px' },
    'A snapshot is a copy of the database with passwords, tokens, names, contact and bank details, notes, descriptions and embedded files removed. Amounts, dates, ids, property names and the structure remain. It is encrypted under the debug key and downloaded to this computer; nothing is uploaded to the repository. The debug key cannot decrypt db.json, documents or invoices, but it decrypts every snapshot made with it, and regenerating it does not revoke snapshots someone already has. Older app versions uploaded snapshots to debug/ in the repository: Clean Up removes those from the current files, though they stay in the repository history.'));

  const showKeyModal = (base64) => {
    const body2 = el('div');
    body2.appendChild(el('div', { style: 'font-size:13px;margin-bottom:10px' },
      'Share this with whoever needs debug access. It decrypts debug snapshots only, not db.json, documents or invoices.'));
    const keyOut = input({ value: base64, readonly: true, style: 'width:100%;font-family:monospace;font-size:12px' });
    body2.appendChild(keyOut);
    openModal({
      title: 'Debug Export Key',
      body: body2,
      footer: [button('Done', { variant: 'primary', onClick: () => { closeModal(); setTimeout(() => navigate('settings'), 200); } })]
    });
  };

  const genBtn = button(configured ? 'Regenerate Debug Key' : 'Generate Debug Key', {
    variant: configured ? 'danger' : 'primary',
    onClick: async () => {
      if (configured) {
        const ok = await confirmDialog(
          'Regenerating replaces the debug key. Anyone holding the old key can still read any snapshot made with it (including old ones in the repository history), but not new ones. Continue?',
          { danger: true, okLabel: 'Regenerate' }
        );
        if (!ok) return;
      }
      if (!(await promptForPasswordAndUnlock())) return;
      try {
        const { key, base64 } = await generateDebugKey();
        await installDebugKey(key);
        showKeyModal(base64);
      } catch (e) {
        toast('Failed to generate debug key: ' + e.message, 'danger', 5000);
      }
    }
  });
  body.appendChild(el('div', { class: 'flex gap-8 mb-12' }, genBtn));

  if (unlocked) {
    const revealBtn = button('Reveal Debug Key', { variant: 'sm ghost', onClick: async () => {
      try {
        const base64 = await exportActiveDebugKeyBase64();
        showKeyModal(base64);
      } catch (e) {
        toast('Could not read the debug key: ' + e.message, 'danger', 5000);
      }
    }});
    body.appendChild(el('div', { class: 'mb-12' }, revealBtn));
  }

  const exportStatusEl  = el('div', { style: 'font-size:12px;margin-top:8px' });
  const cleanupStatusEl = el('div', { style: 'font-size:12px;margin-top:8px' });

  const exportBtn = button('Download Debug Snapshot', { variant: 'primary', onClick: () => runExportDebugSnapshot(exportBtn, exportStatusEl) });
  const cleanupBtn = button('Clean Up Debug Folder', { variant: 'danger', onClick: () => runCleanupDebugFolder(cleanupBtn, cleanupStatusEl) });

  body.appendChild(el('div', { class: 'flex gap-8' }, exportBtn, cleanupBtn));
  body.appendChild(exportStatusEl);
  body.appendChild(cleanupStatusEl);

  return card;
}

async function runExportDebugSnapshot(btn, statusEl) {
  if (!isDebugKeyUnlocked()) {
    toast('Generate (or unlock) the debug key first', 'warning');
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Preparing…';
  statusEl.style.color = 'var(--text-muted)';
  statusEl.textContent = 'Removing personal data and encrypting…';
  try {
    const data = redactForDebug(state.db);
    const envelope = await encryptJsonWithDebugKey({ exportedAt: new Date().toISOString(), redacted: true, data });
    const ts   = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
    const filename = `debug-snapshot-${ts}.json`;
    downloadBytes(new TextEncoder().encode(JSON.stringify(envelope)), filename);
    statusEl.textContent = `Downloaded ${filename} (encrypted with the debug key).`;
    statusEl.style.color = 'var(--success,#198754)';
  } catch (e) {
    statusEl.textContent = 'Export failed: ' + e.message;
    statusEl.style.color = 'var(--danger,#dc3545)';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Download Debug Snapshot';
  }
}

async function runCleanupDebugFolder(btn, statusEl) {
  const { owner, repo, token } = state.github;
  if (!owner || !repo || !token) {
    statusEl.textContent = 'GitHub not configured.';
    statusEl.style.color = 'var(--danger,#dc3545)';
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Checking…';
  statusEl.style.color = 'var(--text-muted)';
  statusEl.textContent = 'Listing debug/ folder…';
  let files;
  try {
    files = await listGithubFolder('debug');
  } catch (e) {
    btn.disabled = false;
    btn.textContent = 'Clean Up Debug Folder';
    statusEl.textContent = 'Failed to list debug/: ' + e.message;
    statusEl.style.color = 'var(--danger,#dc3545)';
    return;
  }
  btn.disabled = false;
  btn.textContent = 'Clean Up Debug Folder';
  if (files.length === 0) {
    statusEl.textContent = 'debug/ is already empty.';
    statusEl.style.color = 'var(--text-muted)';
    return;
  }
  const ok = await confirmDialog(
    `Delete all ${files.length} file(s) in debug/? They stop appearing in the repo immediately, though (like any git commit) they remain recoverable from history.`,
    { danger: true, okLabel: 'Delete All' }
  );
  if (!ok) return;
  btn.disabled = true;
  btn.textContent = 'Deleting…';
  statusEl.textContent = `Deleting ${files.length} file(s)…`;
  let failed = 0;
  for (const f of files) {
    try { await deleteGithubFile(f.path, f.sha, 'Delete file'); }
    catch { failed++; }
  }
  btn.disabled = false;
  btn.textContent = 'Clean Up Debug Folder';
  if (failed > 0) {
    statusEl.textContent = `Deleted ${files.length - failed} of ${files.length}; ${failed} failed — try again.`;
    statusEl.style.color = 'var(--danger,#dc3545)';
  } else {
    statusEl.textContent = `Deleted ${files.length} file(s).`;
    statusEl.style.color = 'var(--success,#198754)';
  }
}

// Turns a snapshot into data that actually REPLACES the current state once
// it goes through the normal sync merge. A plain setDb(snapshot) did not:
// mergeDb kept the newer remote version of every record edited since the
// snapshot (last-writer-wins by updatedAt), deleted records added since
// it, and tombstones kept anything purged since it gone — a silent partial
// restore while the UI said "replaced".
//   - every snapshot record is re-stamped (updatedAt/restoredAt = now) so it
//     wins the merge everywhere, including over a tombstone (isTombstoned
//     honours restoredAt);
//   - records that exist now but not in the snapshot are soft-deleted
//     (Trash, restorable) rather than dropped, so a restore of the wrong
//     file is recoverable and other devices can't resurrect them;
//   - the current users and passwords are kept unless `restoreUsers` is set
//     (an old backup would otherwise bring back removed people and old
//     passwords). With no current users, or if asked, the snapshot's are
//     used, unless it has none (that used to empty the user list and drop
//     everyone into first-run setup);
//   - the GitHub token is never written into the data.
export function buildRestoredDb(importedData, { restoreUsers = false } = {}) {
  const now = Date.now();
  const actor = state.session?.username || 'system';
  const restoredDb = structuredClone(importedData);
  delete restoredDb._syncedAt;
  delete restoredDb._hasLocalChanges;
  delete restoredDb._staleFetch;
  // A snapshot carries the (older) revision it was taken at. A restore is
  // the one deliberate way to go back in time, so it is numbered ABOVE
  // everything seen (github.js rollback guard); the push renumbers it the
  // same way in any case.
  restoredDb._rev = nextDbRev();
  if (restoredDb.appConfig?.github?.token) delete restoredDb.appConfig.github.token;
  const keepUsers = (state.db.users || []).length > 0 &&
    (!restoreUsers || !Array.isArray(restoredDb.users) || restoredDb.users.length === 0);
  // Kept users are not re-stamped below: the sync merges them as usual.
  if (keepUsers) restoredDb.users = structuredClone(state.db.users);
  for (const [col, arr] of Object.entries(restoredDb)) {
    if (!Array.isArray(arr) || (col === 'users' && keepUsers)) continue;
    restoredDb[col] = arr.filter(x => x && typeof x === 'object' && x.id);
    for (const item of restoredDb[col]) {
      item.updatedAt = now;
      item.updatedBy = actor;
      item.restoredAt = now;
    }
  }
  for (const [col, arr] of Object.entries(state.db)) {
    if (!Array.isArray(arr) || col.startsWith('_')) continue;
    if (!Array.isArray(restoredDb[col])) restoredDb[col] = [];
    const ids = new Set(restoredDb[col].map(x => x.id));
    for (const item of arr) {
      if (!item?.id || ids.has(item.id)) continue;
      const copy = structuredClone(item);
      if (!copy.deletedAt) { copy.deletedAt = now; copy.deletedBy = actor; }
      copy.updatedAt = now;
      copy.updatedBy = actor;
      restoredDb[col].push(copy);
    }
  }
  // Keep sync metadata continuous with this device's state: tombstones are
  // unioned (restoredAt lets restored ids through), and every plain field
  // (settings…) is marked as changed now so the restore wins it.
  restoredDb._tombstones = { ...(state.db._tombstones || {}), ...(importedData._tombstones || {}) };
  restoredDb._mtimes = { ...(state.db._mtimes || {}) };
  for (const [k, v] of Object.entries(restoredDb)) {
    if (!k.startsWith('_') && !Array.isArray(v)) restoredDb._mtimes[k] = now;
  }
  if (state.db._syncedAt) restoredDb._syncedAt = state.db._syncedAt;
  return restoredDb;
}

function buildDangerCard() {
  const EXPORT_VERSION = 2;
  const SCHEMA_VERSION = 1;
  const MAX_BACKUPS    = 30;

  // Canonical collection list — order controls export/import summary display
  const ALL_COLLECTIONS = [
    'properties', 'payments', 'expenses', 'vendors', 'tenants',
    'clients', 'services', 'invoices', 'users', 'forecasts',
    'inventory', 'reservationExpenseRules', 'electricityCycles'
  ];

  // Build a versioned snapshot of the full app state.
  // GitHub token is intentionally excluded — it must not appear in exported files.
  function buildSnapshot() {
    const data = structuredClone(state.db);
    if (data.appConfig?.github?.token) delete data.appConfig.github.token;
    return {
      exportVersion: EXPORT_VERSION,
      schemaVersion: SCHEMA_VERSION,
      exportedAt:    new Date().toISOString(),
      appVersion:    String(window._appV || ''),
      exportedBy:    state.session?.username || null,
      snapshotName:  null,
      data
    };
  }

  function triggerDownload(content, filename) {
    const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
    const a   = document.createElement('a');
    a.href     = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function doExport(filename) {
    triggerDownload(JSON.stringify(buildSnapshot(), null, 2), filename);
  }

  const card = el('div', { class: 'card mb-16' });

  const chevron = el('span', { class: 'card-toggle-chevron' }, '▶');
  const header = el('div', { class: 'card-header card-header--toggle' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Data')
    ),
    el('div', { style: 'display:flex;align-items:center;gap:8px' },
      chevron
    )
  );
  card.appendChild(header);

  const body = el('div', { class: 'card-collapsible-body', style: 'display:none' });
  card.appendChild(body);

  wireCollapsible('data', header, body, chevron);

  const statusEl = el('div', { style: 'font-size:12px;margin-top:8px' });

  // ── Shared import logic ──────────────────────────────────────────────────────

  async function processImport(raw) {
    // Defense-in-depth: the "Import JSON" file picker below calls this
    // directly with whatever the user selected, with no decryption handling
    // of its own — a manually-downloaded scheduled/GitHub-Actions backup's
    // `data` field can itself be the raw {enc,iv,ct} envelope (see the
    // matching comments on the "Restore from Backup" and key-rotation flows
    // in this same file), one level deeper than a manual export's own
    // top-level envelope. Without this, that still-encrypted data would get
    // injected straight into the live database.
    try {
      if (isEncryptedEnvelope(raw)) raw = await decryptEnvelopeToJson(raw);
      else if (raw && typeof raw === 'object' && isEncryptedEnvelope(raw.data)) {
        raw = { ...raw, data: await decryptEnvelopeToJson(raw.data) };
      }
    } catch (e) {
      statusEl.textContent = `Import failed: could not decrypt this file (${e.message}).`;
      statusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }
    let importedData, meta;
    if (typeof raw.exportVersion === 'number') {
      if (raw.exportVersion > EXPORT_VERSION) {
        statusEl.textContent = `Import failed: snapshot version ${raw.exportVersion} is newer than this app supports (max v${EXPORT_VERSION}). Update the app first.`;
        statusEl.style.color = 'var(--danger,#dc3545)';
        return;
      }
      if (!raw.data || typeof raw.data !== 'object' || Array.isArray(raw.data)) {
        statusEl.textContent = 'Import failed: snapshot is missing the required "data" section.';
        statusEl.style.color = 'var(--danger,#dc3545)';
        return;
      }
      importedData = raw.data;
      meta         = raw;
    } else if (raw.properties !== undefined || raw.payments !== undefined || raw.settings !== undefined) {
      importedData = raw;
      meta         = null;
    } else {
      statusEl.textContent = 'Import failed: file does not appear to be a valid Business Tracking export.';
      statusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }

    // A real snapshot has at least one record collection. Anything else (a
    // settings-only fragment, some unrelated JSON with a "settings" key)
    // would otherwise "restore" as an almost-empty database.
    if (!ALL_COLLECTIONS.some(c => Array.isArray(importedData[c]) && importedData[c].length > 0)) {
      statusEl.textContent = 'Import failed: this file contains no records — refusing to replace your data with it.';
      statusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }

    const rows = ALL_COLLECTIONS
      .filter(c => Array.isArray(importedData[c]))
      .map(c => {
        const total  = importedData[c].length;
        const active = importedData[c].filter(x => !x.deletedAt).length;
        return { name: c, total, active, deleted: total - active };
      });

    const bodyEl = el('div', {});
    if (meta) {
      const parts = [
        `Exported ${new Date(meta.exportedAt).toLocaleString()}`,
        meta.exportedBy ? `by ${meta.exportedBy}` : null,
        meta.appVersion ? `(app v${meta.appVersion})` : null,
        meta.source     ? `[${meta.source}]` : null
      ].filter(Boolean);
      bodyEl.appendChild(el('div', { style: 'margin-bottom:12px;font-size:13px;color:var(--text-muted)' }, parts.join(' · ')));
    } else {
      bodyEl.appendChild(el('div', { style: 'margin-bottom:12px;padding:8px;background:var(--warning-bg,#fff3cd);border-radius:4px;font-size:12px' }, 'Legacy export — no version metadata. Proceeding anyway.'));
    }

    const grid = el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:4px 16px;font-size:12px;margin-bottom:12px' });
    for (const { name, active, deleted } of rows) {
      grid.appendChild(el('div', { style: 'color:var(--text-muted)' }, name));
      grid.appendChild(el('div', {}, `${active} active${deleted > 0 ? ` + ${deleted} deleted` : ''}`));
    }
    if (rows.length === 0) {
      grid.appendChild(el('div', { style: 'color:var(--text-muted);grid-column:1/-1' }, 'No data collections found in this file.'));
    }
    bodyEl.appendChild(grid);
    const restoreUsersChk = el('input', { type: 'checkbox' });
    bodyEl.appendChild(el('label', { style: 'display:flex;gap:8px;align-items:flex-start;font-size:12px;margin-bottom:12px;cursor:pointer' },
      restoreUsersChk,
      el('span', {}, 'Also restore users and passwords from this file. Leave unticked to keep who can sign in now. Ticking it can bring back removed users and old passwords.')));
    bodyEl.appendChild(el('div', { style: 'padding:8px;background:var(--danger-bg,#f8d7da);border-radius:4px;font-size:12px;color:var(--danger,#dc3545)' },
      'This will replace ALL current app data with the snapshot (users and passwords only if ticked above). Records that exist now but are not in the snapshot are moved to Trash (restorable from Settings → Trash for 5 days). Your current state will also be downloaded as an automatic backup before the restore proceeds.'
    ));

    const confirmed = await new Promise(resolve => {
      let settled = false;
      const settle = v => { if (!settled) { settled = true; resolve(v); } };
      const okBtn     = button('Restore Snapshot', { variant: 'danger' });
      const cancelBtn = button('Cancel');
      const { close } = openModal({ title: 'Restore Snapshot', body: bodyEl, footer: [cancelBtn, okBtn], onClose: () => settle(false) });
      okBtn.onclick     = () => { close(); settle(true); };
      cancelBtn.onclick = () => { close(); settle(false); };
    });
    if (!confirmed) return;

    doExport(`bt-pre-import-backup-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.json`);

    const restoredDb = buildRestoredDb(importedData, { restoreUsers: restoreUsersChk.checked });

    // The next push may go over a db.json the rollback guard refuses (e.g.
    // someone put an old copy there — exactly when a restore is needed).
    allowDbRollbackForRestore();
    setDb(restoredDb);
    saveLocalCache(restoredDb);
    markDirty();

    const activeTotal = rows.reduce((s, r) => s + r.active, 0);
    statusEl.textContent = `Snapshot restored: ${activeTotal} active records across ${rows.length} collection${rows.length !== 1 ? 's' : ''}. Syncing to GitHub…`;
    statusEl.style.color = 'var(--success,#198754)';
    toast('Snapshot restored successfully', 'success');
    navigate('analytics');
  }

  // ── Export ──────────────────────────────────────────────────────────────────

  const exportBtn = button('Export JSON', { onClick: () => {
    doExport(`bt-snapshot-${new Date().toISOString().slice(0, 10)}.json`);
    statusEl.textContent = `Full snapshot exported at ${new Date().toLocaleTimeString()}. The file is not encrypted: keep it private.`;
    statusEl.style.color = 'var(--success,#198754)';
  }});

  // ── Import from local file ───────────────────────────────────────────────────

  const importInput = input({ type: 'file', accept: '.json', style: 'display:none' });

  importInput.onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    importInput.value = '';
    let raw;
    try { raw = JSON.parse(await file.text()); }
    catch {
      statusEl.textContent = 'Import failed: file is not valid JSON.';
      statusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }
    await processImport(raw);
  };

  const importBtn = button('Import JSON', { onClick: () => importInput.click() });

  // ── Backup Now (push snapshot to backups/ in GitHub) ────────────────────────

  async function trimBackups() {
    let files;
    try { files = await listGithubFolder('backups'); } catch { return; }
    const jsons = files.filter(f => f.name.endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name));
    const excess = jsons.length - MAX_BACKUPS;
    for (let i = 0; i < excess; i++) {
      try { await deleteGithubFile(jsons[i].path, jsons[i].sha, 'Delete file'); }
      catch { /* best-effort */ }
    }
  }

  const backupNowBtn = button('Backup Now', { onClick: backupNow });

  async function backupNow() {
    const { owner, repo, token } = state.github;
    if (!owner || !repo || !token) {
      statusEl.textContent = 'GitHub not configured — cannot backup.';
      statusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }
    // Fail closed, not open: without an unlocked key the backup is blocked,
    // never downgraded to plaintext — this snapshot holds the exact same
    // sensitive data as db.json (every record + other users' password hashes).
    if (!isUnlocked()) {
      statusEl.textContent = hasWrappedKeyConfigured()
        ? 'Encryption key not unlocked on this device — unlock it in the Encryption section above before backing up.'
        : 'No encryption key on this device — paste the team key in the Encryption section above before backing up.';
      statusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }
    backupNowBtn.disabled = true;
    backupNowBtn.textContent = 'Backing up…';
    statusEl.style.color = 'var(--text-muted)';
    statusEl.textContent = 'Uploading backup to GitHub…';
    try {
      const snapshot = buildSnapshot();
      // Same envelope as db.json — this snapshot holds the exact same
      // sensitive data (all records + password hashes), so it must not sit
      // in the public repo as plaintext just because it's a "backup".
      const json = JSON.stringify(await encryptJsonToEnvelope(snapshot));
      const b64  = btoa(unescape(encodeURIComponent(json)));
      const ts   = new Date().toISOString().slice(0, 16).replace(':', '-');
      const filename = `bt-backup-${ts}.json`;
      await uploadGithubFile(`backups/${filename}`, b64, 'Update file');
      statusEl.textContent = 'Trimming old backups…';
      await trimBackups();

      // Count remaining backups for the confirmation dialog
      let totalCount = 0;
      try {
        const remaining = await listGithubFolder('backups');
        totalCount = remaining.filter(f => f.name.endsWith('.json')).length;
      } catch { /* ignore */ }

      statusEl.textContent = '';

      // Confirmation modal
      const modalBody = el('div', {});
      const topRow = el('div', { style: 'display:flex;align-items:center;gap:14px;margin-bottom:16px' });
      const iconEl = el('div', {
        style: 'width:44px;height:44px;border-radius:50%;background:var(--success-soft,#d1fae5);display:flex;align-items:center;justify-content:center;font-size:22px;flex-shrink:0'
      }, '✓');
      const infoEl = el('div', {});
      infoEl.appendChild(el('div', { style: 'font-weight:600;font-size:14px' }, 'Backup saved to GitHub'));
      infoEl.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted);margin-top:3px;font-family:monospace' }, filename));
      topRow.appendChild(iconEl);
      topRow.appendChild(infoEl);
      modalBody.appendChild(topRow);

      const grid = el('div', { style: 'display:grid;grid-template-columns:auto 1fr;gap:5px 14px;font-size:12px;color:var(--text-muted)' });
      grid.appendChild(el('span', {}, 'Saved at'));
      grid.appendChild(el('span', { style: 'color:var(--text)' }, new Date().toLocaleString()));
      grid.appendChild(el('span', {}, 'Location'));
      grid.appendChild(el('span', { style: 'font-family:monospace;color:var(--text)' }, `backups/${filename}`));
      if (totalCount > 0) {
        grid.appendChild(el('span', {}, 'Total backups'));
        grid.appendChild(el('span', { style: 'color:var(--text)' }, `${totalCount} of ${MAX_BACKUPS} max`));
      }
      modalBody.appendChild(grid);

      openModal({
        title: 'Backup Complete',
        body:  modalBody,
        footer: [button('Close', { variant: 'primary', onClick: closeModal })]
      });
    } catch (e) {
      statusEl.textContent = `Backup failed: ${e.message}`;
      statusEl.style.color = 'var(--danger,#dc3545)';
    } finally {
      backupNowBtn.disabled = false;
      backupNowBtn.textContent = 'Backup Now';
    }
  }

  // ── Restore from Backup (select from backups/ in GitHub) ────────────────────

  const restoreBackupBtn = button('Restore from Backup', { onClick: openRestoreFromBackup });

  async function openRestoreFromBackup() {
    const { owner, repo, token } = state.github;
    if (!owner || !repo || !token) {
      statusEl.textContent = 'GitHub not configured — cannot list backups.';
      statusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }
    restoreBackupBtn.disabled = true;
    restoreBackupBtn.textContent = 'Loading…';
    statusEl.textContent = '';

    let files;
    try { files = await listGithubFolder('backups'); }
    catch (e) {
      statusEl.textContent = `Failed to list backups: ${e.message}`;
      statusEl.style.color = 'var(--danger,#dc3545)';
      restoreBackupBtn.disabled = false;
      restoreBackupBtn.textContent = 'Restore from Backup';
      return;
    }
    restoreBackupBtn.disabled = false;
    restoreBackupBtn.textContent = 'Restore from Backup';

    // Newest first
    const jsonFiles = files.filter(f => f.name.endsWith('.json')).sort((a, b) => b.name.localeCompare(a.name));

    if (jsonFiles.length === 0) {
      statusEl.textContent = 'No backup files found in backups/ folder. Run a backup first.';
      statusEl.style.color = 'var(--text-muted)';
      return;
    }

    const modalBodyEl = el('div', {});
    modalBodyEl.appendChild(el('p', { style: 'font-size:13px;color:var(--text-muted);margin:0 0 12px' },
      'Select a backup to restore. Your current data will be downloaded as a safety backup first.'
    ));

    let selectedFile = null;
    const restoreBtn = button('Restore Selected', { variant: 'danger' });
    restoreBtn.disabled = true;

    const listEl = el('div', { style: 'display:flex;flex-direction:column;gap:4px;max-height:380px;overflow-y:auto' });

    for (const file of jsonFiles) {
      const namePart = file.name.replace(/^bt-backup-/, '').replace(/\.json$/, '');
      const isManual = namePart.includes('T');
      const label    = namePart.replace('T', ' ').replace(/(\d{2})-(\d{2})$/, '$1:$2');
      const row = el('div', {
        style: 'display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius-sm);cursor:pointer;background:var(--surface);transition:border-color 0.1s'
      });
      const radioEl = el('input', { type: 'radio', name: 'backup-file-select', style: 'flex-shrink:0' });
      row.appendChild(radioEl);
      row.appendChild(el('div', { style: 'flex:1;min-width:0' },
        el('div', { style: 'font-size:13px;font-weight:500;font-family:monospace' }, label),
        el('div', { style: 'font-size:11px;color:var(--text-muted);margin-top:2px' }, isManual ? 'Manual backup' : 'Scheduled backup')
      ));
      row.addEventListener('click', () => {
        radioEl.checked = true;
        selectedFile = file;
        restoreBtn.disabled = false;
        listEl.querySelectorAll('[data-bk-row]').forEach(r => {
          r.style.borderColor = 'var(--border)';
          r.style.background  = 'var(--surface)';
        });
        row.style.borderColor = 'var(--primary,#0d6efd)';
        row.style.background  = 'var(--info-soft,#e8f0fe)';
      });
      row.dataset.bkRow = '1';
      listEl.appendChild(row);
    }
    modalBodyEl.appendChild(listEl);

    const chosen = await new Promise(resolve => {
      let settled = false;
      const settle = v => { if (!settled) { settled = true; resolve(v); } };
      const cancelBtn = button('Cancel');
      const { close } = openModal({
        title: 'Restore from Backup',
        body:  modalBodyEl,
        footer: [cancelBtn, restoreBtn],
        onClose: () => settle(null)
      });
      restoreBtn.onclick = () => { close(); settle(selectedFile); };
      cancelBtn.onclick  = () => { close(); settle(null); };
    });
    if (!chosen) return;

    statusEl.textContent = `Fetching ${chosen.name}…`;
    statusEl.style.color = 'var(--text-muted)';

    let raw;
    try {
      const fileData = await fetchGithubFile(chosen.path);
      const bytes = Uint8Array.from(atob(fileData.content.replace(/\s/g, '')), c => c.charCodeAt(0));
      const text  = new TextDecoder().decode(bytes);
      raw = JSON.parse(text);
      // A scheduled/GitHub-Actions backup's `data` field can itself be the
      // raw {enc,iv,ct} envelope (see the matching comment in the key
      // rotation flow above, and .github/workflows/backup.yml) — one level
      // deeper than a manual "Backup Now" snapshot's own top-level envelope.
      // Checking only the top level here missed this: processImport() would
      // inject a still-encrypted `data` straight into the live database,
      // and pushing that pollutes db.json's top level with stray enc/iv/ct
      // fields, corrupting how the ENTIRE file gets read on the next load
      // anywhere.
      if (isEncryptedEnvelope(raw)) raw = await decryptEnvelopeToJson(raw);
      else if (isEncryptedEnvelope(raw.data)) raw = { ...raw, data: await decryptEnvelopeToJson(raw.data) };
    } catch (e) {
      statusEl.textContent = `Failed to fetch backup: ${e.message}`;
      statusEl.style.color = 'var(--danger,#dc3545)';
      return;
    }

    await processImport(raw);
  }

  // ── Button row ───────────────────────────────────────────────────────────────

  body.appendChild(el('div', { class: 'flex gap-8', style: 'flex-wrap:wrap' }, exportBtn, importBtn, backupNowBtn, restoreBackupBtn, importInput));
  body.appendChild(el('div', { style: 'font-size:12px;margin-top:8px;color:var(--warning, #b45309)' },
    '⚠ Export JSON saves a file that is NOT encrypted. Anyone who opens it can read all your data, including the stored password codes (hashes). The safety copy downloaded before a restore is the same kind of file. Keep these files somewhere private and delete them when you no longer need them.'));
  body.appendChild(statusEl);
  return card;
}
