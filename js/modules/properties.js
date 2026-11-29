// Properties module
import { state, runBatch } from '../core/state.js';
import { el, openModal, closeModal, confirmDialog, toast, select, input, formRow, textarea, button, fmtDate, today, buildMultiSelect, searchBox, matchesSearch } from '../core/ui.js';
import { historyButton } from './activity.js';
import {
  upsert, softDelete, listActive, listActivePayments, byId, newId, formatEUR, formatMoney, toEUR,
  propertyRevenueEUR, propertyExpensesEUR, renovationCapexEUR, propertyROI, applyFilters, isCapEx,
  getPeopleOwners, getPersonName, getTenantDisplayStatus, restoreInventoryStock, removeReservationExpenses, buildReservationExpenseRefMap,
  propertyValuations, propertyValueMetrics, propertyValueAt, expenseDeleteWarning
} from '../core/data.js';
import { PROPERTY_TYPES, PROPERTY_STATUSES, CURRENCIES, OWNERS, VENDOR_ROLES, PROPERTY_CHANNELS, EXPENSE_CATEGORIES, VALUATION_SOURCES } from '../core/config.js';
import { openExpenseForm } from './expenses.js';
import { navigate } from '../core/router.js';
import { mountLinkedNotes } from '../core/notes.js';
import { uploadGithubFileEncrypted, uploadGithubBytesEncrypted, deleteGithubFile, fetchGithubFileEncrypted } from '../core/github.js';
import { todayYmd, thisMonthYm, addMonthsYmd, addDaysYmd } from '../core/dates.js';
import { openFileSafely, base64ToBytes, prepareUploadFiles, prepTrackerForButton, storagePathWithExt } from '../core/files.js';

let selectedId = null;
let _propRebuildTimer = null;
// Remembers the last year chosen in each property's detail view, per property
// id, so reopening it (e.g. after navigating elsewhere and back) doesn't
// silently reset to the current year.
const _propDetailYear = new Map();
// Set when a valuation is added/edited/deleted from the detail view, so the
// property grid behind it (whose cards show the latest value) is rebuilt
// when the detail closes.
let _valuationsChanged = false;

// ── Filter + sort state (persists across navigation via localStorage) ─────────
const _pf = { years: new Set(), channels: new Set(), owners: new Set(), types: new Set(), countries: new Set(), statuses: new Set() };
let _propSearch = ''; // free-text search over the cards (name, address, city, country, notes)
let _pSortDir = 1; // 1 = asc, -1 = desc
let _pSortKey = 'name'; // 'name' | 'type'

const PF_KEY = 'btf:prop_filters';

function loadPropFilters() {
  try {
    const d = JSON.parse(localStorage.getItem(PF_KEY) || 'null');
    if (!d) return;
    ['years', 'channels', 'owners', 'types', 'countries', 'statuses'].forEach(k => {
      _pf[k].clear();
      if (Array.isArray(d[k])) d[k].forEach(v => _pf[k].add(v));
    });
    if (d.sortDir) _pSortDir = d.sortDir;
    if (d.sortKey) _pSortKey = d.sortKey;
  } catch { /* ignore */ }
}

function savePropFilters() {
  try {
    localStorage.setItem(PF_KEY, JSON.stringify({
      years: [..._pf.years], channels: [..._pf.channels], owners: [..._pf.owners],
      types: [..._pf.types], countries: [..._pf.countries], statuses: [..._pf.statuses],
      sortDir: _pSortDir, sortKey: _pSortKey
    }));
  } catch { /* ignore */ }
}

function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

async function previewDoc(doc) {
  try {
    let b64;
    if (doc.path) {
      const file = await fetchGithubFileEncrypted(doc.path);
      b64 = file.content;
    } else {
      b64 = doc.data;
    }
    // The stored doc.type is never trusted for the preview: see core/files.js.
    const how = openFileSafely(base64ToBytes(b64), doc.name || 'document');
    if (how === 'download') toast('This file type can’t be previewed safely, so it was downloaded instead.', 'info');
  } catch (e) {
    toast('Could not open document: ' + e.message, 'danger');
  }
}

// ── Background migration: move legacy embedded document blobs → GitHub files ──
// Documents from before repo-backed uploads existed carry their bytes inline
// as doc.data (see previewDoc's doc.path ? fetch : doc.data fallback above) --
// same db.json-bloat problem invoices.js's pdfData migration exists to fix.
let docMigrationScheduled = false;
function scheduleDocumentMigration() {
  if (docMigrationScheduled) return;
  const pending = [];
  for (const p of listActive('properties')) {
    for (const d of (p.documents || [])) {
      if (d.data && !d.path) pending.push({ propertyId: p.id, docId: d.id });
    }
  }
  if (pending.length === 0) return;
  docMigrationScheduled = true;
  setTimeout(() => migrateEmbeddedDocuments(pending), 2000);
}

async function migrateEmbeddedDocuments(pending) {
  const { owner, repo, token } = state.github;
  if (!owner || !repo || !token) return;

  let done = 0;
  for (const { propertyId, docId } of pending) {
    // Re-read fresh each iteration: an earlier doc in this same loop may
    // already have updated this property's documents array.
    const p = byId('properties', propertyId);
    const doc = p?.documents?.find(x => x.id === docId);
    if (!doc || doc.path || !doc.data) continue; // already migrated/removed
    try {
      // Only the ids and a plain extension reach the public path (core/files.js).
      // Encrypted uploads refuse to run while locked, so there is no
      // name-based path for the locked case any more.
      const repoPath = storagePathWithExt(`Properties/${p.id}/${doc.id}`, doc.name, doc.type);
      await uploadGithubFileEncrypted(repoPath, doc.data, 'Update file');
      const newDocs = p.documents.map(x => {
        if (x.id !== docId) return x;
        const { data, ...rest } = x;
        return { ...rest, path: repoPath };
      });
      upsert('properties', { ...p, documents: newDocs });
      done++;
    } catch (err) {
      console.warn(`[Doc migrate] could not upload document ${docId} for property ${propertyId}:`, err);
    }
  }
  if (done > 0) toast(`Migrated ${done} document${done > 1 ? 's' : ''} to GitHub repository`, 'success', 5000);
}

function docIcon(type) {
  if (!type) return '\u{1F4CE}';
  if (type.startsWith('image/')) return '\u{1F5BC}';
  if (type === 'application/pdf') return '\u{1F4C4}';
  if (type.includes('word')) return '\u{1F4DD}';
  if (type.includes('excel') || type.includes('spreadsheet')) return '\u{1F4CA}';
  return '\u{1F4CE}';
}

export default {
  id: 'properties',
  label: 'Properties',
  icon: '🏠',

  render(container) {
    container.appendChild(build());
    scheduleDocumentMigration();
  },
  refresh() {
    const c = document.getElementById('content');
    c.innerHTML = '';
    c.appendChild(build());
  },
  // Drop a pending filter rebuild so it can't fire into a torn-down view.
  destroy() { clearTimeout(_propRebuildTimer); _propRebuildTimer = null; }
};

function build() {
  loadPropFilters();
  const wrap = el('div', { class: 'view active' });

  const titleEl = el('div', { class: 'card-title' }, `${listActive('properties').length} Properties`);
  const header = el('div', { class: 'section-header' },
    titleEl,
    el('div', { class: 'actions' },
      button('Update Values', { onClick: () => openBulkValuations() }),
      button('+ Add Property', { variant: 'primary', onClick: () => openForm() })
    )
  );
  wrap.appendChild(header);

  const filterBar = el('div', { class: 'flex gap-8 mb-16', style: 'flex-wrap:wrap;align-items:center' });
  wrap.appendChild(filterBar);

  const grid = el('div', { class: 'prop-grid' });
  wrap.appendChild(grid);

  rebuildPropFilters(filterBar, grid, titleEl);

  return wrap;
}

// Builds (or rebuilds) the filter bar with interdependent multi-selects.
// Valid options for each filter are computed from properties that pass all
// OTHER active filters, so selecting one filter narrows the others.
function rebuildPropFilters(filterBar, grid, titleEl) {
  filterBar.innerHTML = '';
  const all = listActive('properties');

  // Returns true if property p passes all filters except the one named `skip`
  const matchesExcept = (p, skip) => {
    if (skip !== 'years'     && _pf.years.size     && !_pf.years.has(p.purchaseDate?.slice(0, 4) || ''))  return false;
    if (skip !== 'channels'  && _pf.channels.size  && !_pf.channels.has(p.channel || 'company'))           return false;
    if (skip !== 'owners'    && _pf.owners.size    && !_pf.owners.has(p.owner || ''))                       return false;
    if (skip !== 'types'     && _pf.types.size     && !_pf.types.has(p.type || ''))                         return false;
    if (skip !== 'countries' && _pf.countries.size && !_pf.countries.has(p.country || ''))                  return false;
    if (skip !== 'statuses'  && _pf.statuses.size  && !_pf.statuses.has(p.status || ''))                    return false;
    return true;
  };
  const uniq = (arr) => [...new Set(arr)].sort();

  const validYears     = uniq(all.filter(p => matchesExcept(p, 'years'    )).map(p => p.purchaseDate?.slice(0, 4)).filter(Boolean));
  const validChannels  = uniq(all.filter(p => matchesExcept(p, 'channels' )).map(p => p.channel || 'company'));
  const validOwners    = uniq(all.filter(p => matchesExcept(p, 'owners'   )).map(p => p.owner).filter(Boolean));
  const validTypes     = uniq(all.filter(p => matchesExcept(p, 'types'    )).map(p => p.type).filter(Boolean));
  const validCountries = uniq(all.filter(p => matchesExcept(p, 'countries')).map(p => p.country).filter(Boolean));
  const validStatuses  = uniq(all.filter(p => matchesExcept(p, 'statuses' )).map(p => p.status).filter(Boolean));

  // Prune selections that are no longer valid given other active filters
  [..._pf.years    ].forEach(v => { if (!validYears.includes(v))    _pf.years.delete(v); });
  [..._pf.channels ].forEach(v => { if (!validChannels.includes(v)) _pf.channels.delete(v); });
  [..._pf.owners   ].forEach(v => { if (!validOwners.includes(v))   _pf.owners.delete(v); });
  [..._pf.types    ].forEach(v => { if (!validTypes.includes(v))    _pf.types.delete(v); });
  [..._pf.countries].forEach(v => { if (!validCountries.includes(v)) _pf.countries.delete(v); });
  [..._pf.statuses ].forEach(v => { if (!validStatuses.includes(v)) _pf.statuses.delete(v); });
  savePropFilters();

  const onChange = () => { savePropFilters(); clearTimeout(_propRebuildTimer); _propRebuildTimer = setTimeout(() => rebuildPropFilters(filterBar, grid, titleEl), 250); };

  const yearMS    = buildMultiSelect(validYears.map(y => ({ value: y, label: y })), _pf.years, 'All Years', onChange);
  const channelMS = buildMultiSelect(validChannels.map(v => ({ value: v, label: PROPERTY_CHANNELS[v] || v })), _pf.channels, 'All Channels', onChange);
  const ownerMS   = buildMultiSelect(validOwners.map(v => ({ value: v, label: getPersonName(v) })), _pf.owners, 'All Owners', onChange);
  const typeMS    = buildMultiSelect(validTypes.map(v => ({ value: v, label: PROPERTY_TYPES[v] || v })), _pf.types, 'All Types', onChange);
  const countryMS = buildMultiSelect(validCountries.map(v => ({ value: v, label: v })), _pf.countries, 'All Countries', onChange);
  const statusMS  = buildMultiSelect(validStatuses.map(v => ({ value: v, label: PROPERTY_STATUSES[v]?.label || v })), _pf.statuses, 'All Statuses', onChange);

  const resetBtn = button('Reset Filters', {
    variant: 'sm ghost',
    onClick: () => {
      yearMS.reset(); channelMS.reset(); ownerMS.reset(); typeMS.reset(); countryMS.reset(); statusMS.reset();
      _pf.years.clear(); _pf.channels.clear(); _pf.owners.clear(); _pf.types.clear(); _pf.countries.clear(); _pf.statuses.clear();
      _propSearch = '';
      _pSortDir = 1; _pSortKey = 'name';
      savePropFilters();
      rebuildPropFilters(filterBar, grid, titleEl);
    }
  });

  const mkSortBtn = (key, label) => {
    const active = _pSortKey === key;
    const arrow  = active ? (_pSortDir > 0 ? ' ▲' : ' ▼') : ' ⇅';
    return button(label + arrow, {
      variant: active ? 'sm' : 'sm ghost',
      onClick: () => {
        if (_pSortKey === key) _pSortDir *= -1;
        else { _pSortKey = key; _pSortDir = 1; }
        savePropFilters();
        rebuildPropFilters(filterBar, grid, titleEl);
      }
    });
  };

  filterBar.appendChild(yearMS);
  filterBar.appendChild(channelMS);
  filterBar.appendChild(ownerMS);
  filterBar.appendChild(typeMS);
  filterBar.appendChild(countryMS);
  filterBar.appendChild(statusMS);
  filterBar.appendChild(searchBox({ value: _propSearch, placeholder: 'Search properties…', onInput: v => { _propSearch = v; renderPropGrid(grid, null, titleEl); } }));
  filterBar.appendChild(resetBtn);
  filterBar.appendChild(el('div', { class: 'flex-1' }));
  filterBar.appendChild(mkSortBtn('name', 'Name'));
  filterBar.appendChild(mkSortBtn('type', 'Type'));
  filterBar.appendChild(mkSortBtn('revenue', 'Revenue'));
  filterBar.appendChild(mkSortBtn('roi', 'ROI'));
  renderPropGrid(grid, all, titleEl);
}

// Per-property card stats — identical to calling propertyRevenueEUR(id,
// {year}), propertyExpensesEUR(id, {year}, {includeRenovation:false}) and
// propertyROI(id) for each property (same applyFilters rules, incl. the
// ambient stream/owner filter; same rows in the same order, so the same
// sums), but with payments/expenses bucketed by property in ONE pass instead
// of ~5 full-collection scans per property.
function gridStats(props, year) {
  const paidByProp = new Map(), expByProp = new Map();
  const push = (m, k, r) => { const a = m.get(k); if (a) a.push(r); else m.set(k, [r]); };
  for (const pay of listActivePayments()) if (pay.status === 'paid') push(paidByProp, pay.propertyId, pay);
  for (const e of listActive('expenses')) push(expByProp, e.propertyId, e);
  const statsMap = new Map();
  for (const p of props) {
    const pays = paidByProp.get(p.id) || [];
    const exps = expByProp.get(p.id) || [];
    const rev = applyFilters(pays, { year }).reduce((s, x) => s + toEUR(x.amount, x.currency, x.date), 0);
    const exp = applyFilters(exps.filter(e => !isCapEx(e)), { year }).reduce((s, x) => s + toEUR(x.amount, x.currency, x.date), 0);
    // propertyROI(): lifetime invested (purchase + all-years CapEx) vs this
    // year's net. The current year is the same `year` used just above.
    let roi = 0;
    const prop = byId('properties', p.id);
    if (prop) {
      let renoEUR = 0;
      for (const e of applyFilters(exps, { year: 'all' }).filter(e => isCapEx(e))) renoEUR += toEUR(e.amount, e.currency, e.date);
      const totalInvested = toEUR(prop.purchasePrice, prop.currency, prop.purchaseDate) + renoEUR;
      if (totalInvested) roi = ((rev - exp) / totalInvested) * 100;
    }
    statsMap.set(p.id, { rev, exp, roi });
  }
  return statsMap;
}

// The property list narrowed by the active filter bar selections.
function applyPropFilters(props) {
  if (_pf.years.size)     props = props.filter(p => _pf.years.has(p.purchaseDate?.slice(0, 4) || ''));
  if (_pf.channels.size)  props = props.filter(p => _pf.channels.has(p.channel || 'company'));
  if (_pf.owners.size)    props = props.filter(p => _pf.owners.has(p.owner || ''));
  if (_pf.types.size)     props = props.filter(p => _pf.types.has(p.type || ''));
  if (_pf.countries.size) props = props.filter(p => _pf.countries.has(p.country || ''));
  if (_pf.statuses.size)  props = props.filter(p => _pf.statuses.has(p.status || ''));
  if (_propSearch) props = props.filter(p => matchesSearch(_propSearch, p.name, p.address, p.city, p.country, p.notes,
    PROPERTY_TYPES[p.type], PROPERTY_STATUSES[p.status]?.label, getPersonName(p.owner || 'both')));
  return props;
}

// Applies active filters + sort to the property grid, replacing its contents.
function renderPropGrid(grid, preloaded, titleEl) {
  grid.innerHTML = '';
  const total = preloaded || listActive('properties');
  let props = total;

  props = applyPropFilters(props);

  if (titleEl) {
    const hasFilter = _pf.years.size || _pf.channels.size || _pf.owners.size || _pf.types.size || _pf.countries.size || _pf.statuses.size || _propSearch;
    titleEl.textContent = hasFilter ? `${props.length} of ${total.length} Properties` : `${total.length} Properties`;
  }

  const year = new Date().getFullYear();
  const statsMap = gridStats(props, year);

  props = [...props].sort((a, b) => {
    if (_pSortKey === 'revenue') return ((statsMap.get(a.id)?.rev ?? 0) - (statsMap.get(b.id)?.rev ?? 0)) * _pSortDir;
    if (_pSortKey === 'roi')     return ((statsMap.get(a.id)?.roi ?? 0) - (statsMap.get(b.id)?.roi ?? 0)) * _pSortDir;
    const av = _pSortKey === 'type' ? (a.type || '') : (a.name || '');
    const bv = _pSortKey === 'type' ? (b.type || '') : (b.name || '');
    return av.localeCompare(bv) * _pSortDir;
  });

  if (props.length === 0) {
    const hasFilter = _pf.years.size || _pf.channels.size || _pf.owners.size || _pf.types.size || _pf.countries.size || _pf.statuses.size;
    grid.appendChild(el('div', { class: 'empty' },
      el('div', { class: 'empty-icon' }, 'H'),
      hasFilter ? 'No properties match your filters.' : 'No properties yet. Add your first one.'
    ));
    return;
  }
  for (const p of props) grid.appendChild(card(p, statsMap.get(p.id)));
}

function card(p, stats) {
  const statusCss = PROPERTY_STATUSES[p.status]?.css || 'vacant';
  const rev = stats?.rev ?? propertyRevenueEUR(p.id, { year: new Date().getFullYear() });
  const roi = stats?.roi ?? propertyROI(p.id);
  const c = el('div', { class: 'prop-card' });
  c.onclick = () => openDetail(p.id, stats);
  c.appendChild(el('div', { class: 'prop-card-header' },
    el('div', {},
      el('div', { class: 'prop-card-name' }, p.name),
      el('div', { class: 'prop-card-loc' }, `${p.flag || ''} ${p.city}, ${p.country}`)
    ),
    el('span', { class: `badge ${statusCss === 'active' ? 'success' : statusCss === 'renovation' ? 'warning' : statusCss === 'sold' ? 'danger' : ''}` },
      el('span', { class: `dot ${statusCss}` }),
      PROPERTY_STATUSES[p.status]?.label || p.status
    )
  ));
  c.appendChild(el('div', { class: 'flex gap-8 mt-8' },
    el('span', { class: `badge ${p.type === 'short_term' ? 'short' : 'long'}` }, p.type === 'short_term' ? 'Short-term' : 'Long-term'),
    el('span', { class: 'badge' }, getPersonName(p.owner || 'both'))
  ));
  // Purchase price always shows; the latest market valuation (with its change
  // vs purchase) sits next to it once one is recorded.
  const lastVal = propertyValuations(p).filter(v => v.date <= todayYmd()).pop();
  const valueStat = lastVal
    ? statBox('Value', `${formatMoney(lastVal.value, p.currency, { maxFrac: 0 })}${p.purchasePrice > 0 ? ` (${lastVal.value >= p.purchasePrice ? '+' : ''}${((lastVal.value / p.purchasePrice - 1) * 100).toFixed(0)}%)` : ''}`)
    : statBox('Value', 'Not valued');
  c.appendChild(el('div', { class: 'prop-card-stats four' },
    statBox('Purchase', p.purchasePrice > 0 ? formatMoney(p.purchasePrice, p.currency, { maxFrac: 0 }) : '—'),
    valueStat,
    statBox('Rev YTD', formatEUR(rev)),
    statBox('ROI', `${roi.toFixed(1)}%`)
  ));
  return c;
}

function statBox(label, value) {
  return el('div', {},
    el('div', { class: 'prop-card-stat-label' }, label),
    el('div', { class: 'prop-card-stat-value num' }, value)
  );
}

export function openDetail(id, preStats) {
  selectedId = id;
  const p = byId('properties', id);
  if (!p) return;
  const currentYear = new Date().getFullYear();
  const year = _propDetailYear.get(id) ?? currentYear;
  // preStats was computed by the caller for the current year — only usable
  // as a shortcut when that's actually the year we're about to show.
  const rev  = (year === currentYear && preStats?.rev != null) ? preStats.rev : propertyRevenueEUR(id, { year });
  const exp  = (year === currentYear && preStats?.exp != null) ? preStats.exp : propertyExpensesEUR(id, { year }, { includeRenovation: false });
  const reno = renovationCapexEUR({ propertyId: id });
  const roi  = (year === currentYear && preStats?.roi != null) ? preStats.roi : propertyROI(id);
  const net = rev - exp;

  const body = el('div', {});
  body.appendChild(el('div', { class: 'flex gap-16 mb-16' },
    el('div', { class: 'prop-flag' }, p.flag || 'P'),
    el('div', { class: 'flex-1' },
      el('h2', {}, p.name),
      el('div', { class: 'muted', style: 'font-size:12px' }, `${p.address}, ${p.city}, ${p.country}`),
      el('div', { class: 'flex gap-8 mt-8' },
        el('span', { class: `badge ${p.status === 'active' ? 'success' : p.status === 'renovation' ? 'warning' : p.status === 'sold' ? 'danger' : ''}` }, PROPERTY_STATUSES[p.status]?.label || p.status),
        el('span', { class: `badge ${p.type === 'short_term' ? 'short' : 'long'}` }, PROPERTY_TYPES[p.type]),
        el('span', { class: 'badge' }, getPersonName(p.owner || 'both'))
      )
    )
  ));

  // Build year options from payment history for this property
  const propYears = [...new Set(
    listActivePayments().filter(pmt => pmt.propertyId === id && pmt.date).map(pmt => pmt.date.slice(0, 4))
  )].sort().reverse();
  if (!propYears.includes(String(year))) propYears.unshift(String(year));

  const yearSel = select(propYears.map(y => ({ value: y, label: y })), String(year));
  const statsGrid = el('div', { class: 'grid grid-4 mb-16' });
  const statsGrid2 = el('div', { class: 'grid grid-3 mb-16' });

  const updateStats = () => {
    const y = Number(yearSel.value);
    const r  = propertyRevenueEUR(id, { year: y });
    const ex = propertyExpensesEUR(id, { year: y }, { includeRenovation: false });
    const re = renovationCapexEUR({ propertyId: id });
    const ri = propertyROI(id);
    const n  = r - ex;
    statsGrid.innerHTML = '';
    statsGrid.appendChild(smallStat('Purchase Price', formatMoney(p.purchasePrice, p.currency, { maxFrac: 0 }), p.currency !== 'EUR' ? `${formatEUR(toEUR(p.purchasePrice, p.currency, p.purchaseDate))} EUR` : null));
    statsGrid.appendChild(smallStat(`Revenue ${y}`, formatEUR(r)));
    statsGrid.appendChild(smallStat(`Expenses ${y}`, formatEUR(ex)));
    statsGrid.appendChild(smallStat(`Net ${y}`, formatEUR(n)));
    statsGrid2.innerHTML = '';
    statsGrid2.appendChild(smallStat('Mortgage Balance', formatMoney(p.mortgageAmount, p.currency, { maxFrac: 0 }), `Monthly ${formatMoney(p.mortgageMonthly, p.currency, { maxFrac: 0 })} @ ${p.mortgageRate}%`));
    statsGrid2.appendChild(smallStat('Renovation CapEx', formatEUR(re)));
    statsGrid2.appendChild(smallStat('Annual ROI', `${ri.toFixed(2)}%`));
  };
  yearSel.onchange = () => { _propDetailYear.set(id, Number(yearSel.value)); updateStats(); };
  updateStats();

  body.appendChild(el('div', { class: 'flex gap-8 mb-8', style: 'align-items:center' },
    el('span', { style: 'font-size:13px;color:var(--text-muted)' }, 'Year:'),
    yearSel
  ));
  body.appendChild(statsGrid);
  body.appendChild(statsGrid2);

  if (p.status === 'sold' && p.soldDate) {
    body.appendChild(el('div', { class: 'grid grid-3 mb-16' },
      smallStat('Sold Date', fmtDate(p.soldDate))
    ));
  }

  body.appendChild(buildValuationCard(id));

  if (p.type === 'long_term') {
    const tlCard = buildTenantTimelineCard(id);
    if (tlCard) body.appendChild(tlCard);
  }

  if ((p.vacantPeriods || []).length > 0) {
    const vpCard = el('div', { class: 'card mb-16' });
    vpCard.appendChild(el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, `Vacant Periods (${p.vacantPeriods.length})`)));
    const vpTw = el('div', { class: 'table-wrap' });
    const vpT = el('table', { class: 'table' });
    vpT.innerHTML = '<thead><tr><th>Start</th><th>End</th><th>Notes</th></tr></thead>';
    const vpTb = el('tbody');
    for (const vp of p.vacantPeriods) {
      const vptr = el('tr');
      vptr.appendChild(el('td', {}, fmtDate(vp.startDate)));
      vptr.appendChild(el('td', {}, vp.endDate ? fmtDate(vp.endDate) : 'Ongoing'));
      vptr.appendChild(el('td', { class: 'muted' }, vp.notes || ''));
      vpTb.appendChild(vptr);
    }
    vpT.appendChild(vpTb); vpTw.appendChild(vpT);
    vpCard.appendChild(vpTw);
    body.appendChild(vpCard);
  }

  if ((p.renovationPeriods || []).length > 0) {
    const rpCard = el('div', { class: 'card mb-16' });
    rpCard.appendChild(el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, `Renovation Periods (${p.renovationPeriods.length})`)));
    const rpTw = el('div', { class: 'table-wrap' });
    const rpT = el('table', { class: 'table' });
    rpT.innerHTML = '<thead><tr><th>Start</th><th>End</th><th>Notes</th></tr></thead>';
    const rpTb = el('tbody');
    for (const rp of p.renovationPeriods) {
      const rptr = el('tr');
      rptr.appendChild(el('td', {}, fmtDate(rp.startDate)));
      rptr.appendChild(el('td', {}, rp.endDate ? fmtDate(rp.endDate) : 'Ongoing'));
      rptr.appendChild(el('td', { class: 'muted' }, rp.notes || ''));
      rpTb.appendChild(rptr);
    }
    rpT.appendChild(rpTb); rpTw.appendChild(rpT);
    rpCard.appendChild(rpTw);
    body.appendChild(rpCard);
  }

  // Vendors with rates for this property
  const propVendors = (state.db.vendors || []).filter(v => v.rates && v.rates[id] !== undefined);
  if (propVendors.length > 0) {
    const vendorCard = el('div', { class: 'card mb-16' });
    vendorCard.appendChild(el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, 'Vendors')));
    const vGrid = el('div', { class: 'grid grid-3', style: 'padding:12px 16px' });
    for (const v of propVendors) {
      const roleMeta = VENDOR_ROLES[v.role] || { label: v.role };
      vGrid.appendChild(smallStat(v.name, formatMoney(v.rates[id], p.currency, { maxFrac: 0 }), roleMeta.label));
    }
    vendorCard.appendChild(vGrid);
    body.appendChild(vendorCard);
  }

  // Expense breakdown
  const expList = listActive('expenses').filter(e => e.propertyId === id).sort((a, b) => (b.date || '').localeCompare(a.date));
  const expTable = el('div', { class: 'card mb-16' });
  const addExpBtn = button('+ Add Expense', { variant: 'primary', onClick: () => {
    closeModal();
    const defaults = { propertyId: id, stream: p.type === 'short_term' ? 'short_term_rental' : 'long_term_rental', currency: p.currency };
    setTimeout(() => openExpenseForm(defaults, { onSave: () => openDetail(id) }), 220);
  }});
  let expShowAll = false;
  const expTitleEl = el('div', { class: 'card-title' }, 'Recent Expenses');
  const expActions = el('div', { class: 'actions' });
  expActions.appendChild(addExpBtn);
  expTable.appendChild(el('div', { class: 'card-header' }, expTitleEl, expActions));

  const renderExpenses = () => {
    const old = expTable.querySelector('.table-wrap, .empty');
    if (old) old.remove();
    const shown = expList.slice(0, expShowAll ? expList.length : 10);
    expTitleEl.textContent = `Recent Expenses${expList.length > 10 ? ` (${shown.length}/${expList.length})` : ''}`;
    const oldBtn = expActions.querySelector('.exp-show-all');
    if (oldBtn) oldBtn.remove();
    if (!expShowAll && expList.length > 10) {
      const saBtn = button(`Show all ${expList.length}`, { variant: 'sm ghost' });
      saBtn.className += ' exp-show-all';
      saBtn.onclick = () => { expShowAll = true; renderExpenses(); };
      expActions.insertBefore(saBtn, addExpBtn);
    }
    if (expList.length === 0) { expTable.appendChild(el('div', { class: 'empty' }, 'No expenses recorded')); return; }
    const tw = el('div', { class: 'table-wrap' });
    const t = el('table', { class: 'table' });
    t.innerHTML = '<thead><tr><th>Date</th><th>Category</th><th>Description</th><th class="right">Amount</th><th></th></tr></thead>';
    const tb = el('tbody');
    for (const e of shown) {
      const tr = el('tr');
      tr.appendChild(el('td', {}, fmtDate(e.date)));
      tr.appendChild(el('td', {}, el('span', { class: 'badge' }, EXPENSE_CATEGORIES[e.category]?.label || e.category)));
      tr.appendChild(el('td', {}, e.description || ''));
      tr.appendChild(el('td', { class: 'right num' }, formatMoney(e.amount, e.currency, { maxFrac: 0 })));
      const actions = el('td', { class: 'right', style: 'white-space:nowrap' });
      actions.appendChild(button('Edit', { variant: 'sm ghost', onClick: () => {
        closeModal();
        setTimeout(() => openExpenseForm(e.id, { onSave: () => openDetail(id) }), 220);
      }}));
      actions.appendChild(button('Del', { variant: 'sm ghost', onClick: async () => {
        const warn = expenseDeleteWarning(e);
        const ok = await confirmDialog(warn ? `Delete this expense?\n\n⚠ ${warn}` : 'Delete this expense?', { danger: true, okLabel: warn ? 'Delete anyway' : 'Delete' });
        if (!ok) return;
        restoreInventoryStock(e);
        softDelete('expenses', e.id);
        expList.splice(expList.indexOf(e), 1);
        renderExpenses();
        toast('Expense deleted', 'success');
      }}));
      tr.appendChild(actions);
      tb.appendChild(tr);
    }
    t.appendChild(tb); tw.appendChild(t); expTable.appendChild(tw);
  };
  renderExpenses();
  body.appendChild(expTable);

  // Documents
  const docsViewCard = el('div', { class: 'card mb-16' });
  const docsTitleEl = el('div', { class: 'card-title' }, `Documents (${(p.documents || []).length})`);
  docsViewCard.appendChild(el('div', { class: 'card-header' },
    docsTitleEl,
    button('Manage', { onClick: () => { closeModal(); setTimeout(() => openForm(p), 220); } })
  ));
  const dl = el('div', { class: 'doc-list' });
  const renderDetailDocList = () => {
    dl.innerHTML = '';
    const currentDocs = p.documents || [];
    docsTitleEl.textContent = `Documents (${currentDocs.length})`;
    if (currentDocs.length === 0) {
      dl.appendChild(el('div', { class: 'doc-empty' }, 'No documents attached. Use Manage to upload.'));
      return;
    }
    for (const d of currentDocs) {
      const row = el('div', { class: 'doc-row' });
      row.appendChild(el('span', { class: 'doc-icon' }, docIcon(d.type)));
      row.appendChild(el('span', { class: 'doc-name', title: d.name }, d.name));
      row.appendChild(el('span', { class: 'doc-size' }, fmtSize(d.size)));
      if (d.uploadedAt) row.appendChild(el('span', { class: 'doc-date' }, fmtDate(d.uploadedAt.slice(0, 10))));
      row.appendChild(button('Preview', { variant: 'ghost', onClick: () => previewDoc(d) }));
      if (d.path) {
        row.appendChild(button('Delete', { variant: 'ghost', onClick: async () => {
          const ok = await confirmDialog(`Delete document "${d.name}"?`, { danger: true, okLabel: 'Delete' });
          if (!ok) return;
          try { await deleteGithubFile(d.path, null, 'Delete file'); }
          catch (e) { toast(`Repo cleanup failed: ${e.message}`, 'warning', 5000); }
          p.documents = (p.documents || []).filter(x => x.id !== d.id);
          upsert('properties', p);
          renderDetailDocList();
        }}));
      }
      dl.appendChild(row);
    }
  };
  renderDetailDocList();
  docsViewCard.appendChild(dl);
  body.appendChild(docsViewCard);

  const editBtn = button('Edit', { onClick: () => { closeModal(); setTimeout(() => openForm(p), 220); } });
  const delBtn = button('Delete', { variant: 'danger', onClick: async () => {
    const expCount = listActive('expenses').filter(e => e.propertyId === p.id).length;
    const payCount = listActivePayments().filter(pm => pm.propertyId === p.id).length;
    const tenCount = listActive('tenants').filter(t => t.propertyId === p.id).length;
    const refs = [];
    if (expCount) refs.push(`${expCount} expense(s)`);
    if (payCount) refs.push(`${payCount} payment(s)`);
    if (tenCount) refs.push(`${tenCount} tenant(s)`);
    if (refs.length) { toast(`Cannot delete — linked records exist: ${refs.join(', ')}.`, 'danger', 5000); return; }
    const ok = await confirmDialog(`Delete property "${p.name}"?`, { danger: true, okLabel: 'Delete' });
    if (!ok) return;
    // Best-effort cleanup of GitHub-hosted documents — one failed deletion
    // shouldn't block the others or the record's own soft-delete.
    for (const d of (p.documents || [])) {
      if (!d.path) continue;
      try { await deleteGithubFile(d.path, null, 'Delete file'); }
      catch (e) { console.warn(`[Property delete] could not remove document ${d.path}:`, e); }
    }
    softDelete('properties', p.id);
    toast('Property deleted', 'success');
    closeModal();
    setTimeout(() => navigate('properties'),250);
  }});

  // Notes linked to this property (js/modules/notes.js).
  const notesSlot = el('div', { class: 'prop-notes-slot' });
  body.appendChild(notesSlot);
  mountLinkedNotes(notesSlot, 'properties', id, { reopen: () => setTimeout(() => { if (byId('properties', id)) openDetail(id); }, 60) });

  // navigate() closes any open modal, so wait until none is: the delete
  // confirm replaces this modal (firing onClose) and the detail then reopens.
  openModal({ title: 'Property Details', body, footer: [delBtn, editBtn], large: true, onClose: () => setTimeout(() => {
    if (!_valuationsChanged || document.getElementById('modal-overlay')?.classList.contains('open')) return;
    _valuationsChanged = false;
    if (location.hash === '#properties') navigate('properties');
  }, 300) });
}

// Market value history for one property: summary stats, the dated
// valuations (purchase as the first row) and an inline add/edit form.
// Re-renders itself in place after every change.
function buildValuationCard(propId) {
  // Saves on Add/Update, so typing here isn't an unsaved edit of the detail
  // modal — otherwise closing it after adding a value asked to discard.
  const card = el('div', { class: 'card mb-16', 'data-no-dirty': '' });
  let editingId = null;

  const render = () => {
    const p = byId('properties', propId);
    if (!p) return;
    card.innerHTML = '';
    const vals = propertyValuations(p);
    card.appendChild(el('div', { class: 'card-header' },
      el('div', { class: 'card-title' }, `Market Value History (${vals.length})`)));

    const m = propertyValueMetrics(p, todayYmd());
    if (m && vals.length) {
      const signed = v => `${v >= 0 ? '+' : ''}${formatEUR(v)}`;
      const pct = v => v == null ? null : `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
      card.appendChild(el('div', { class: 'grid grid-4', style: 'padding:12px 16px' },
        smallStat('Current Value', formatEUR(m.valueEUR), m.valueDate ? `as of ${fmtDate(m.valueDate)}` : null),
        smallStat('Unrealised Gain', signed(m.gainEUR), `${pct(m.gainPct) || '—'} vs purchase + CapEx`),
        smallStat('Avg Yearly Growth', m.cagrPct == null ? '—' : pct(m.cagrPct), 'value vs purchase price'),
        smallStat('Total Return', signed(m.totalReturnEUR), `${pct(m.totalReturnPct) || '—'} · gain + net rental income`)
      ));
    }

    const rows = [];
    if (p.purchasePrice > 0) rows.push({ date: p.purchaseDate, value: Number(p.purchasePrice), source: 'Purchase price', notes: '', purchase: true });
    for (const v of vals) rows.push({ ...v, value: Number(v.value), source: VALUATION_SOURCES[v.source] || v.source || '' });
    if (rows.length) {
      const t = el('table', { class: 'table' });
      t.innerHTML = '<thead><tr><th>Date</th><th class="right">Value</th><th class="right">Change</th><th class="right">vs Purchase</th><th>Source</th><th>Notes</th><th></th></tr></thead>';
      const tb = el('tbody');
      rows.forEach((r, i) => {
        const prev = rows[i - 1];
        const ch = prev ? r.value - prev.value : null;
        const tr = el('tr');
        tr.appendChild(el('td', {}, r.date ? fmtDate(r.date) : '—'));
        tr.appendChild(el('td', { class: 'right num' }, formatMoney(r.value, p.currency, { maxFrac: 0 })));
        tr.appendChild(el('td', { class: 'right num muted' }, ch == null ? '—'
          : `${ch >= 0 ? '+' : ''}${formatMoney(ch, p.currency, { maxFrac: 0 })}${prev.value > 0 ? ` (${ch >= 0 ? '+' : ''}${(ch / prev.value * 100).toFixed(1)}%)` : ''}`));
        tr.appendChild(el('td', { class: 'right num muted' }, r.purchase || !(p.purchasePrice > 0) ? '—'
          : `${r.value >= p.purchasePrice ? '+' : ''}${((r.value / p.purchasePrice - 1) * 100).toFixed(1)}%`));
        tr.appendChild(el('td', {}, r.source));
        tr.appendChild(el('td', { class: 'muted', style: 'font-size:12px' }, r.notes || ''));
        const actions = el('td', { class: 'right', style: 'white-space:nowrap' });
        if (!r.purchase) {
          actions.appendChild(button('Edit', { variant: 'sm ghost', onClick: () => { editingId = r.id; render(); } }));
          actions.appendChild(button('Delete', { variant: 'sm danger', onClick: async () => {
            // The confirm dialog replaces the property detail modal, so the
            // detail is reopened afterwards either way.
            const ok = await confirmDialog(`Delete the ${fmtDate(r.date)} valuation?`, { danger: true, okLabel: 'Delete' });
            if (ok) {
              const cur = byId('properties', propId);
              cur.valuations = (cur.valuations || []).filter(v => v.id !== r.id);
              upsert('properties', cur);
              _valuationsChanged = true;
              toast('Valuation deleted', 'success');
            }
            setTimeout(() => openDetail(propId), 250);
          }}));
        }
        tr.appendChild(actions);
        tb.appendChild(tr);
      });
      t.appendChild(tb);
      const tw = el('div', { class: 'table-wrap' });
      tw.appendChild(t);
      card.appendChild(tw);
    }

    // Add / edit form
    const editing = editingId ? vals.find(v => v.id === editingId) : null;
    const dateI  = input({ type: 'date', value: editing?.date || todayYmd(), max: todayYmd() });
    const valueI = input({ type: 'number', value: editing ? editing.value : '', min: 0, step: 1000, placeholder: `Value (${p.currency || 'EUR'})` });
    const sourceS = select(Object.entries(VALUATION_SOURCES).map(([v, l]) => ({ value: v, label: l })), editing?.source || 'estimate');
    const notesI = input({ value: editing?.notes || '', placeholder: 'Optional notes' });
    const saveBtn = button(editing ? 'Update' : '+ Add Valuation', { variant: 'sm primary', onClick: () => {
      const date = dateI.value;
      const value = Number(valueI.value);
      if (!date) { toast('Pick the valuation date', 'danger'); return; }
      if (!(value > 0)) { toast('Enter a value above zero', 'danger'); return; }
      if (date > todayYmd()) { toast("A valuation can't be dated in the future", 'danger'); return; }
      const cur = byId('properties', propId);
      if (cur.purchaseDate && date < cur.purchaseDate) { toast(`The valuation date is before the purchase date (${fmtDate(cur.purchaseDate)})`, 'danger'); return; }
      const entry = { id: editing?.id || newId('val'), date, value, source: sourceS.value, notes: notesI.value.trim() };
      cur.valuations = editing
        ? (cur.valuations || []).map(v => v.id === editing.id ? entry : v)
        : [...(cur.valuations || []), entry];
      upsert('properties', cur);
      _valuationsChanged = true;
      toast(editing ? 'Valuation updated' : 'Valuation added', 'success');
      editingId = null;
      render();
    }});
    const formRowEl = el('div', { class: 'flex gap-8', style: 'padding:12px 16px;align-items:flex-end;flex-wrap:wrap' },
      formRow('Date', dateI), formRow(`Market value (${p.currency || 'EUR'})`, valueI), formRow('Source', sourceS), formRow('Notes', notesI),
      saveBtn,
      editing ? button('Cancel', { variant: 'sm ghost', onClick: () => { editingId = null; render(); } }) : null
    );
    card.appendChild(formRowEl);
  };

  render();
  return card;
}

// Change beyond this (either way) vs the previous value is flagged in the
// bulk update before saving — usually a typo (an extra or missing zero).
const BIG_VALUE_SWING_PCT = 30;

// One-screen market value update for every held property in the current
// filter: a shared date + source, one new-value box per property. Blank rows
// are skipped; a property already valued on that date gets that entry
// replaced. Problems (big swings, replacements) are listed in place and need
// a second "Save anyway" click — a confirm dialog would replace this modal
// and lose what was typed.
function openBulkValuations() {
  const props = applyPropFilters(listActive('properties'))
    .filter(p => p.status !== 'sold')
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  if (!props.length) { toast('No held properties in the current filter', 'danger'); return; }

  const dateI = input({ type: 'date', value: todayYmd(), max: todayYmd() });
  const sourceS = select(Object.entries(VALUATION_SOURCES).map(([v, l]) => ({ value: v, label: l })), 'estimate');
  const rows = props.map(p => ({
    p,
    valueI: input({ type: 'number', min: 0, step: 1000, placeholder: p.currency || 'EUR', style: 'max-width:150px' }),
    notesI: input({ placeholder: 'Optional notes' }),
    lastTd: el('td', { class: 'right num muted' }),
    changeTd: el('td', { class: 'right num' }),
    tr: el('tr')
  }));
  const warnBox = el('div', { style: 'display:none;margin-top:12px;padding:10px 12px;border:1px solid var(--danger);border-radius:6px;font-size:13px' });
  let armed = false; // true once the warnings were shown for the current inputs

  // Per-row state for the chosen date
  const rowState = r => {
    const date = dateI.value;
    const value = Number(r.valueI.value);
    const notOwned = !!(date && r.p.purchaseDate && date < r.p.purchaseDate);
    const prev = date ? propertyValueAt(r.p, addDaysYmd(date, -1)) : null;
    const sameDay = propertyValuations(r.p).find(v => v.date === date) || null;
    const change = prev && value > 0 ? value - prev.value : null;
    const changePct = change != null && prev.value > 0 ? (change / prev.value) * 100 : null;
    return { date, value, notOwned, prev, sameDay, change, changePct };
  };

  const refreshRows = () => {
    armed = false;
    warnBox.style.display = 'none';
    saveBtn.textContent = 'Save Values';
    for (const r of rows) {
      const st = rowState(r);
      r.valueI.disabled = st.notOwned;
      r.notesI.disabled = st.notOwned;
      r.lastTd.textContent = st.notOwned ? 'Bought after this date'
        : st.prev ? `${formatMoney(st.prev.value, r.p.currency, { maxFrac: 0 })} · ${st.prev.isPurchase ? 'purchase' : fmtDate(st.prev.date)}` : '—';
      const big = st.changePct != null && Math.abs(st.changePct) > BIG_VALUE_SWING_PCT;
      r.changeTd.textContent = st.change == null ? ''
        : `${st.change >= 0 ? '+' : ''}${formatMoney(st.change, r.p.currency, { maxFrac: 0 })}${st.changePct != null ? ` (${st.changePct >= 0 ? '+' : ''}${st.changePct.toFixed(1)}%)` : ''}`;
      r.changeTd.style.color = big ? 'var(--danger)' : '';
      r.changeTd.style.fontWeight = big ? '700' : '';
      if (st.sameDay && !st.notOwned) r.changeTd.appendChild(el('div', { class: 'fx-hint' }, `replaces the ${formatMoney(st.sameDay.value, r.p.currency, { maxFrac: 0 })} entry on this date`));
    }
  };

  const t = el('table', { class: 'table' });
  t.innerHTML = '<thead><tr><th>Property</th><th class="right">Last value</th><th>New value</th><th class="right">Change</th><th>Notes</th></tr></thead>';
  const tb = el('tbody');
  for (const r of rows) {
    r.tr.appendChild(el('td', {}, el('div', {}, r.p.name), el('div', { class: 'muted', style: 'font-size:12px' }, [r.p.city, r.p.country].filter(Boolean).join(', '))));
    r.tr.appendChild(r.lastTd);
    r.tr.appendChild(el('td', {}, r.valueI));
    r.tr.appendChild(r.changeTd);
    r.tr.appendChild(el('td', {}, r.notesI));
    r.valueI.oninput = refreshRows;
    r.notesI.oninput = () => { armed = false; saveBtn.textContent = 'Save Values'; warnBox.style.display = 'none'; };
    tb.appendChild(r.tr);
  }
  t.appendChild(tb);
  const tw = el('div', { class: 'table-wrap' });
  tw.appendChild(t);

  const saveBtn = button('Save Values', { variant: 'primary', onClick: () => {
    const date = dateI.value;
    if (!date) { toast('Pick the valuation date', 'danger'); return; }
    if (date > todayYmd()) { toast("A valuation can't be dated in the future", 'danger'); return; }
    const filled = rows.map(r => ({ r, st: rowState(r) })).filter(x => !x.st.notOwned && x.r.valueI.value.trim() !== '');
    const invalid = filled.filter(x => !(x.st.value > 0));
    if (invalid.length) { toast(`Enter a value above zero for ${invalid.map(x => x.r.p.name).join(', ')}`, 'danger', 5000); return; }
    if (!filled.length) { toast('Enter at least one new value', 'danger'); return; }

    const swings = filled.filter(x => x.st.changePct != null && Math.abs(x.st.changePct) > BIG_VALUE_SWING_PCT);
    const replacing = filled.filter(x => x.st.sameDay);
    if ((swings.length || replacing.length) && !armed) {
      warnBox.innerHTML = '';
      if (swings.length) warnBox.appendChild(el('div', {}, `Changed by more than ${BIG_VALUE_SWING_PCT}%: ${swings.map(x => `${x.r.p.name} (${x.st.changePct >= 0 ? '+' : ''}${x.st.changePct.toFixed(0)}%)`).join(', ')}. Check for a typo.`));
      if (replacing.length) warnBox.appendChild(el('div', { style: swings.length ? 'margin-top:6px' : '' }, `Already valued on ${fmtDate(date)} — will be replaced: ${replacing.map(x => x.r.p.name).join(', ')}.`));
      warnBox.style.display = '';
      saveBtn.textContent = 'Save anyway';
      armed = true;
      return;
    }

    runBatch(() => {
      for (const { r, st } of filled) {
        const cur = byId('properties', r.p.id);
        const entry = { id: st.sameDay?.id || newId('val'), date, value: st.value, source: sourceS.value, notes: r.notesI.value.trim() };
        cur.valuations = st.sameDay
          ? (cur.valuations || []).map(v => v.id === st.sameDay.id ? entry : v)
          : [...(cur.valuations || []), entry];
        upsert('properties', cur);
      }
    });
    toast(`Saved ${filled.length} valuation${filled.length === 1 ? '' : 's'} for ${fmtDate(date)}`, 'success');
    closeModal();
    setTimeout(() => navigate('properties'), 200);
  }});

  dateI.onchange = refreshRows;
  sourceS.onchange = () => { armed = false; saveBtn.textContent = 'Save Values'; warnBox.style.display = 'none'; };

  const body = el('div', {});
  body.appendChild(el('div', { class: 'muted', style: 'font-size:13px;margin-bottom:12px' },
    'Enter the new market value for each property you have a figure for — leave the rest blank. Each value is added to that property\'s Market Value History.'));
  body.appendChild(el('div', { class: 'flex gap-8 mb-16', style: 'align-items:flex-end;flex-wrap:wrap' },
    formRow('Valuation date', dateI), formRow('Source', sourceS)));
  body.appendChild(tw);
  body.appendChild(warnBox);
  refreshRows();

  openModal({ title: `Update Market Values (${props.length} propert${props.length === 1 ? 'y' : 'ies'})`, body, footer: [button('Cancel', { onClick: () => closeModal() }), saveBtn], large: true });
}

function smallStat(label, value, sub) {
  return el('div', { class: 'kpi pad-sm' },
    el('div', { class: 'kpi-label' }, label),
    el('div', { style: 'font-size:1.15rem;font-weight:700;font-variant-numeric:tabular-nums' }, value),
    sub ? el('div', { class: 'fx-hint' }, sub) : null
  );
}

// Gantt-style tenant occupancy timeline for one long-term property — a
// hand-rolled positioned-div chart (mirrors how str-rates.js's calendar grid
// is also hand-built rather than routed through the Chart.js wrapper in
// core/charts.js) since a per-tenant date-range bar view with inline labels
// isn't a shape Chart.js's chart types fit naturally.
//
// Layout: every row (the axis header and each tenant row) shares an identical
// [LABEL_W px label gutter][flex:1 track] split, so a single absolutely
// positioned overlay — offset by LABEL_W from the left, flush to the right —
// lines up gridlines across the header and every bar underneath it using the
// exact same 0–100% coordinate space.
function buildTenantTimelineCard(propId) {
  const LABEL_W = 190;
  const list = listActive('tenants')
    .filter(t => t.propertyId === propId && t.leaseStartDate && t.status !== 'prospective')
    .sort((a, b) => (a.leaseStartDate || '').localeCompare(b.leaseStartDate || ''));
  if (list.length === 0) return null;

  const todayStr = today();
  const endOf = t => t.leaseEndDate || t.terminationDate || todayStr;

  const axisStart = list.reduce((min, t) => t.leaseStartDate < min ? t.leaseStartDate : min, list[0].leaseStartDate);
  const axisEnd = list.reduce((max, t) => endOf(t) > max ? endOf(t) : max, todayStr);

  const parseD = s => new Date(`${s}T00:00:00Z`).getTime();
  const startMs = parseD(axisStart);
  const span = Math.max(parseD(axisEnd) - startMs, 86400000); // floor of 1 day avoids a div-by-zero when everything lands on one date
  const pct = s => Math.min(100, Math.max(0, ((parseD(s) - startMs) / span) * 100));

  const card = el('div', { class: 'card mb-16' });
  const swatch = color => el('span', { style: `display:inline-block;width:9px;height:9px;border-radius:2px;background:${color};margin-right:5px;vertical-align:middle` });
  card.appendChild(el('div', { class: 'card-header' },
    el('div', { class: 'card-title' }, `Tenant Timeline (${list.length})`),
    el('div', { class: 'flex gap-16', style: 'font-size:11px;color:var(--text-muted)' },
      el('span', {}, swatch('var(--success)'), 'Current'),
      el('span', {}, swatch('var(--warning)'), 'Terminating'),
      el('span', {}, swatch('var(--accent)'), 'Past')
    )
  ));

  const wrap = el('div', { style: 'padding:14px 16px 16px' });

  // ── Axis header: edge dates + internal year gridline labels ──
  const headerTrack = el('div', { style: 'flex:1;position:relative;height:18px;font-size:11px;color:var(--text-muted)' });
  headerTrack.appendChild(el('span', { style: 'position:absolute;left:0' }, fmtDate(axisStart)));
  headerTrack.appendChild(el('span', { style: 'position:absolute;right:0' }, axisEnd === todayStr ? 'Today' : fmtDate(axisEnd)));
  const startYear = new Date(`${axisStart}T00:00:00Z`).getUTCFullYear();
  const endYear = new Date(`${axisEnd}T00:00:00Z`).getUTCFullYear();
  const yearMarks = [];
  for (let y = startYear + 1; y <= endYear; y++) {
    const p = pct(`${y}-01-01`);
    if (p <= 2 || p >= 98) continue; // too close to an edge label — would overlap it
    yearMarks.push(p);
    headerTrack.appendChild(el('span', { style: `position:absolute;left:${p}%;transform:translateX(-50%)` }, String(y)));
  }
  wrap.appendChild(el('div', { style: 'display:flex' }, el('div', { style: `width:${LABEL_W}px;flex-shrink:0` }), headerTrack));

  // ── Rows + gridline overlay ──
  const rowsWrap = el('div', { style: 'position:relative;margin-top:4px' });
  const overlay = el('div', { style: `position:absolute;left:${LABEL_W}px;right:0;top:0;bottom:0;pointer-events:none` });
  for (const p of yearMarks) {
    overlay.appendChild(el('div', { style: `position:absolute;left:${p}%;top:0;bottom:0;width:1px;background:var(--border)` }));
  }
  rowsWrap.appendChild(overlay);

  for (const t of list) {
    const dispStatus = getTenantDisplayStatus(t);
    const isCurrent = dispStatus === 'active';
    const isTerminating = dispStatus === 'terminating';
    const hasEnd = !!(t.leaseEndDate || t.terminationDate);
    const endStr = endOf(t);
    const endLabel = hasEnd ? fmtDate(endStr) : 'Present';
    const left = pct(t.leaseStartDate);
    const width = Math.max(0.8, pct(endStr) - left); // floor keeps a very short stay visible/hoverable

    const row = el('div', { style: 'display:flex;align-items:center;min-height:40px;border-bottom:1px solid var(--border)' });
    row.appendChild(el('div', { style: `width:${LABEL_W}px;flex-shrink:0;padding-right:10px` },
      el('div', { style: 'font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis' }, t.name),
      el('div', { class: 'muted', style: 'font-size:11px' }, `${fmtDate(t.leaseStartDate)} – ${endLabel}`)
    ));
    const track = el('div', { style: 'flex:1;position:relative;height:20px' });
    const barColor = isCurrent ? 'var(--success)' : isTerminating ? 'var(--warning)' : 'var(--accent)';
    const bar = el('div', {
      style: `position:absolute;left:${left}%;width:${width}%;height:100%;border-radius:4px;background:${barColor};box-shadow:var(--shadow-sm)`
    });
    bar.title = `${t.name} · ${fmtDate(t.leaseStartDate)} – ${endLabel}` +
      (t.monthlyRent ? ` · ${formatMoney(t.monthlyRent, t.currency, { maxFrac: 0 })}/mo` : '');
    track.appendChild(bar);
    row.appendChild(track);
    rowsWrap.appendChild(row);
  }
  wrap.appendChild(rowsWrap);
  card.appendChild(wrap);
  return card;
}

function nextMonthKey(ym) {
  const [y, m] = ym.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

function generateOwnerRentExpenses(prop, history) {
  if (!history || history.length === 0) return;
  const sorted = [...history].sort((a, b) => a.from.localeCompare(b.from));
  const startMonth = sorted[0].from.slice(0, 7);
  const nowMonth   = thisMonthYm();
  const stream     = prop.type === 'short_term' ? 'short_term_rental' : 'long_term_rental';
  // Months that already have an owner_rent row, built once. A soft-deleted
  // GENERATED row also counts as present — the user deleted that month on
  // purpose, so re-saving the property must not silently recreate it.
  // (Rows generated before the ownerRentGenerated marker existed are
  // recognised by their generated description.)
  const genDesc = `Owner rent — ${prop.name}`;
  const existingMonths = new Set();
  for (const e of (state.db.expenses || [])) {
    if (e.propertyId !== prop.id || e.category !== 'owner_rent') continue;
    if (e.deletedAt && !(e.ownerRentGenerated || (e.description || '').startsWith('Owner rent — '))) continue;
    existingMonths.add((e.date || '').slice(0, 7));
  }
  runBatch(() => {
    let monthKey = startMonth;
    while (monthKey <= nowMonth) {
      const applicable = [...sorted].reverse().find(e => e.from.slice(0, 7) <= monthKey);
      if (applicable && !existingMonths.has(monthKey)) {
        upsert('expenses', {
          id: newId('exp'),
          propertyId: prop.id,
          category: 'owner_rent',
          amount: applicable.amount,
          currency: applicable.currency || prop.currency || 'EUR',
          date: monthKey + '-01',
          description: genDesc,
          stream,
          owner: prop.owner || 'both',
          accountingType: 'opex',
          costCategory: 'property_management',
          recurrence: 'recurring',
          ownerRentGenerated: true
        });
        existingMonths.add(monthKey);
      }
      monthKey = nextMonthKey(monthKey);
    }
  });
}

function openForm(existing) {
  const p = existing ? { ...existing } : {
    id: newId('prop'),
    name: '', address: '', city: '', country: '', flag: '',
    type: 'short_term', status: 'active', channel: 'company',
    bedrooms: 1, bathrooms: 1,
    purchasePrice: 0, currency: 'EUR', purchaseDate: todayYmd(),
    monthlyRent: 0, nightlyRate: 0,
    mortgageAmount: 0, mortgageMonthly: 0, mortgageRate: 0,
    owner: 'both', airbnbCalUrl: '', notes: ''
  };

  const body = el('div', {});
  const nameI = input({ value: p.name, placeholder: 'e.g. Barcelona Beach Apt' });
  const addressI = input({ value: p.address, placeholder: 'Street address' });
  const cityI = input({ value: p.city });
  const countryI = input({ value: p.country });
  const flagI = input({ value: p.flag, placeholder: 'ES, HU, PT...', maxlength: 4 });
  const typeS    = select(Object.entries(PROPERTY_TYPES).map(([v, l]) => ({ value: v, label: l })), p.type);
  const statusS  = select(Object.entries(PROPERTY_STATUSES).map(([v, m]) => ({ value: v, label: m.label })), p.status);
  const ownerS   = select(getPeopleOwners({ includeBoth: true }), p.owner);
  const channelS = select(Object.entries(PROPERTY_CHANNELS).map(([v, l]) => ({ value: v, label: l })), p.channel || 'company');
  const currencyS = select(CURRENCIES, p.currency);
  const purchaseI = input({ type: 'number', value: p.purchasePrice, min: 0, step: 1000 });
  const dateI = input({ type: 'date', value: p.purchaseDate });
  const rentI = input({ type: 'number', value: p.monthlyRent || 0, min: 0 });
  const payDayI = input({ type: 'number', value: p.paymentDayOfMonth || 1, min: 1, max: 28 });
  const mAmtI = input({ type: 'number', value: p.mortgageAmount, min: 0 });
  const mMoI = input({ type: 'number', value: p.mortgageMonthly, min: 0 });
  const mRateI = input({ type: 'number', value: p.mortgageRate, min: 0, step: 0.1 });
  const notesT = textarea({ placeholder: 'Notes' });
  notesT.value = p.notes || '';
  const bedsI = input({ type: 'number', value: p.bedrooms, min: 0 });
  const bathsI = input({ type: 'number', value: p.bathrooms, min: 0 });
  const icalI = input({ value: p.airbnbCalUrl || '', placeholder: 'https://airbnb.com/calendar/ical/...' });
  const listingNameI = input({ value: p.airbnbListingName || '', placeholder: 'e.g. Colorful 2-Bedroom House|Walk to Beach&ViewTerrace' });
  const soldDateI = input({ type: 'date', value: p.soldDate || '' });

  // ── Personal-LT tenant rent row ─────────────────────────────────────────────
  const ltRow   = el('div', { class: 'form-row horizontal' }, formRow('Monthly Rent', rentI), formRow('Payment Due Day (1–28)', payDayI));
  const icalRow = formRow('Airbnb iCal URL', icalI);
  // Only Airbnb's calendar EXPORT link can be synced (…/calendar/ical/<number>.ics?…);
  // a listing or calendar page link is refused by Airbnb.
  const icalHint = el('div', { style: 'font-size:11px;color:var(--warning,#d97706);margin-top:4px;display:none' });
  const checkIcal = () => {
    const v = icalI.value.trim();
    let bad = '';
    if (v) {
      try {
        const u = new URL(v);
        if (u.protocol !== 'https:') bad = 'The link must start with https://';
        else if (/airbnb\./i.test(u.hostname) && !/^\/calendar\/ical\/\d+\.ics$/.test(u.pathname)) bad = 'This isn\'t an Airbnb calendar export link. In Airbnb: the listing → Availability → Export calendar, and copy that link (…/calendar/ical/<number>.ics?…).';
        else if (/airbnb\./i.test(u.hostname) && ![...u.searchParams.keys()].some(k => k === 's' || k === 't')) bad = 'The link is missing its access code (the part after "?") — copy it again in full.';
      } catch { bad = 'This isn\'t a valid web address — copy the link again in full.'; }
    }
    icalHint.textContent = bad;
    icalHint.style.display = bad ? '' : 'none';
  };
  icalI.addEventListener('input', checkIcal);
  icalRow.appendChild(icalHint);
  checkIcal();
  // Public website pricing (Short-Term-Rentals site, via the daily-rate feed).
  // Off = the published feed carries no amounts for this property and the
  // website shows "Price on request" everywhere instead of prices.
  const showPricesChk = el('input', { type: 'checkbox' });
  showPricesChk.checked = p.showPricesOnSite !== false;
  const showPricesRow = formRow('Website prices',
    el('label', { style: 'display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer' }, showPricesChk,
      'Show prices for this property on the public website'),
    'When off, the website shows "Price on request" and guests ask for a quote on WhatsApp. Takes effect a few minutes after saving (the site rebuilds automatically). Settings → STR can also hide prices for all properties at once.');
  const listingNameRow = formRow('Airbnb Listing Name', listingNameI,
    'Exact "Listing" title as it appears in your Airbnb CSV exports — often very different from this property\'s name here. Set this so CSV imports match the right property instead of skipping or guessing by name.');

  // ── Owner rent history (company-channel) ────────────────────────────────────
  let pendingRentHistory = [...(p.ownerRentHistory || [])];

  const rentHistoryListEl = el('div', { style: 'padding:0 16px 8px' });
  const renderRentHistoryList = () => {
    rentHistoryListEl.innerHTML = '';
    const sorted = [...pendingRentHistory].sort((a, b) => a.from.localeCompare(b.from));
    if (sorted.length === 0) {
      rentHistoryListEl.appendChild(el('div', { style: 'font-size:13px;color:var(--text-muted);padding:4px 0' },
        'No rates configured yet. Add a rate to start generating monthly expense records.'));
      return;
    }
    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      const row = el('div', { class: 'flex gap-8', style: 'align-items:center;margin-bottom:4px' });
      row.appendChild(el('span', { style: 'font-size:13px;flex:1' },
        `From ${fmtDate(entry.from)}: ${formatMoney(entry.amount, entry.currency, { maxFrac: 0 })}/month` +
        (i === sorted.length - 1 ? ' — current' : '')
      ));
      row.appendChild(button('✕', { variant: 'sm ghost', onClick: () => {
        pendingRentHistory = pendingRentHistory.filter(x => x.id !== entry.id);
        renderRentHistoryList();
      }}));
      rentHistoryListEl.appendChild(row);
    }
  };
  renderRentHistoryList();

  const rhFromI  = el('input', { type: 'date',   class: 'input', style: 'min-width:130px' });
  const rhAmtI   = el('input', { type: 'number', class: 'input', min: '0', placeholder: 'Amount', style: 'min-width:110px' });
  const rhCurS   = select(CURRENCIES, p.currency || 'EUR');
  const rhInline = el('div', { class: 'flex gap-8', style: 'padding:4px 16px 8px;flex-wrap:wrap;align-items:center;display:none' });
  rhInline.appendChild(el('span', { style: 'font-size:12px;color:var(--text-muted)' }, 'From'));
  rhInline.appendChild(rhFromI);
  rhInline.appendChild(rhAmtI);
  rhInline.appendChild(rhCurS);
  rhInline.appendChild(button('Add', { onClick: () => {
    if (!rhFromI.value) { toast('Effective date required', 'danger'); return; }
    const amt = Number(rhAmtI.value);
    if (!amt || amt <= 0) { toast('Amount required', 'danger'); return; }
    pendingRentHistory.push({ id: newId('rrh'), amount: amt, currency: rhCurS.value, from: rhFromI.value });
    rhFromI.value = ''; rhAmtI.value = '';
    rhInline.style.display = 'none';
    renderRentHistoryList();
  }}));
  rhInline.appendChild(button('Cancel', { variant: 'ghost', onClick: () => { rhInline.style.display = 'none'; } }));

  const addRateBtn = button('+ Add Rate', { variant: 'sm', onClick: () => {
    rhFromI.value = addMonthsYmd(thisMonthYm() + '-01', 1); // 1st of next month (local)
    rhInline.style.display = '';
  }});

  const ownerRentCard = el('div', { class: 'card mb-16' });
  ownerRentCard.appendChild(el('div', { class: 'card-header' },
    el('div', { class: 'card-title' }, 'Owner Rent (paid by company)'),
    addRateBtn
  ));
  ownerRentCard.appendChild(rhInline);
  ownerRentCard.appendChild(rentHistoryListEl);
  ownerRentCard.appendChild(el('div', { style: 'padding:0 16px 10px;font-size:11px;color:var(--text-muted)' },
    'Saving generates monthly owner_rent expense records up to today. Existing records are never changed.'
  ));

  const updateTypeFields = () => {
    const isLT      = typeS.value === 'long_term';
    const isCompany = (channelS.value || 'company') === 'company';
    ownerRentCard.style.display = isCompany ? '' : 'none';
    ltRow.style.display         = !isCompany && isLT ? '' : 'none';
    icalRow.style.display       = !isLT ? '' : 'none';
    showPricesRow.style.display = !isLT ? '' : 'none';
    listingNameRow.style.display = !isLT ? '' : 'none';
  };
  typeS.onchange    = updateTypeFields;
  channelS.onchange = updateTypeFields;

  const soldDateRow = formRow('Sold Date', soldDateI);
  const updateStatusFields = () => {
    soldDateRow.style.display = statusS.value === 'sold' ? '' : 'none';
  };
  statusS.onchange = updateStatusFields;

  body.appendChild(formRow('Name', nameI));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Address', addressI), formRow('City', cityI)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Country', countryI), formRow('Flag (ISO)', flagI)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Type', typeS), formRow('Status', statusS)));
  body.appendChild(soldDateRow);
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Owner', ownerS), formRow('Channel', channelS)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Currency', currencyS), el('div', { class: 'form-row' })));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Purchase Price', purchaseI), formRow('Purchase Date', dateI)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Bedrooms', bedsI), formRow('Bathrooms', bathsI)));
  body.appendChild(ownerRentCard);
  body.appendChild(ltRow);
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Mortgage Amount', mAmtI), formRow('Monthly Payment', mMoI)));
  body.appendChild(formRow('Interest Rate %', mRateI));
  body.appendChild(icalRow);
  body.appendChild(showPricesRow);
  body.appendChild(listingNameRow);

  // Vacant periods editor
  let pendingVacantPeriods = [...(p.vacantPeriods || [])];
  const vpListEl = el('div', { style: 'padding:0 16px 8px' });
  const renderVPList = () => {
    vpListEl.innerHTML = '';
    if (pendingVacantPeriods.length === 0) {
      vpListEl.appendChild(el('div', { class: 'muted', style: 'font-size:13px;padding:4px 0' }, 'No vacant periods added'));
      return;
    }
    for (const vp of pendingVacantPeriods) {
      const vpRow = el('div', { class: 'flex gap-8', style: 'align-items:center;margin-bottom:4px' });
      vpRow.appendChild(el('span', { style: 'font-size:13px;flex:1' },
        `${fmtDate(vp.startDate)} – ${vp.endDate ? fmtDate(vp.endDate) : 'ongoing'}${vp.notes ? ' · ' + vp.notes : ''}`
      ));
      vpRow.appendChild(button('✕', { variant: 'sm ghost', onClick: () => {
        pendingVacantPeriods = pendingVacantPeriods.filter(x => x !== vp);
        renderVPList();
      }}));
      vpListEl.appendChild(vpRow);
    }
  };
  renderVPList();
  const vpStartI = el('input', { type: 'date', class: 'input', style: 'min-width:130px' });
  const vpEndI   = el('input', { type: 'date', class: 'input', style: 'min-width:130px' });
  const vpNotesI = el('input', { type: 'text',  class: 'input', placeholder: 'Notes (optional)', style: 'flex:1;min-width:100px' });
  const addVPBtn = button('Add', { onClick: () => {
    if (!vpStartI.value) { toast('Start date is required', 'danger'); return; }
    pendingVacantPeriods.push({ startDate: vpStartI.value, endDate: vpEndI.value || '', notes: vpNotesI.value.trim() });
    vpStartI.value = ''; vpEndI.value = ''; vpNotesI.value = '';
    renderVPList();
  }});
  const vpCard = el('div', { class: 'card mb-16' });
  vpCard.appendChild(el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, 'Vacant Periods')));
  const vpAddRow = el('div', { class: 'flex gap-8', style: 'padding:8px 16px 4px;flex-wrap:wrap;align-items:center' });
  vpAddRow.appendChild(el('span', { style: 'font-size:12px;color:var(--text-muted)' }, 'Start'));
  vpAddRow.appendChild(vpStartI);
  vpAddRow.appendChild(el('span', { style: 'font-size:12px;color:var(--text-muted)' }, 'End'));
  vpAddRow.appendChild(vpEndI);
  vpAddRow.appendChild(vpNotesI);
  vpAddRow.appendChild(addVPBtn);
  vpCard.appendChild(vpAddRow);
  vpCard.appendChild(vpListEl);
  body.appendChild(vpCard);

  // Renovation periods editor
  let pendingRenovationPeriods = [...(p.renovationPeriods || [])];
  const rpListEl = el('div', { style: 'padding:0 16px 8px' });
  const renderRPList = () => {
    rpListEl.innerHTML = '';
    if (pendingRenovationPeriods.length === 0) {
      rpListEl.appendChild(el('div', { class: 'muted', style: 'font-size:13px;padding:4px 0' }, 'No renovation periods added'));
      return;
    }
    for (const rp of pendingRenovationPeriods) {
      const rpRow = el('div', { class: 'flex gap-8', style: 'align-items:center;margin-bottom:4px' });
      rpRow.appendChild(el('span', { style: 'font-size:13px;flex:1' },
        `${fmtDate(rp.startDate)} – ${rp.endDate ? fmtDate(rp.endDate) : 'ongoing'}${rp.notes ? ' · ' + rp.notes : ''}`
      ));
      rpRow.appendChild(button('✕', { variant: 'sm ghost', onClick: () => {
        pendingRenovationPeriods = pendingRenovationPeriods.filter(x => x !== rp);
        renderRPList();
      }}));
      rpListEl.appendChild(rpRow);
    }
  };
  renderRPList();
  const rpStartI = el('input', { type: 'date', class: 'input', style: 'min-width:130px' });
  const rpEndI   = el('input', { type: 'date', class: 'input', style: 'min-width:130px' });
  const rpNotesI = el('input', { type: 'text',  class: 'input', placeholder: 'Notes (optional)', style: 'flex:1;min-width:100px' });
  const addRPBtn = button('Add', { onClick: () => {
    if (!rpStartI.value) { toast('Start date is required', 'danger'); return; }
    pendingRenovationPeriods.push({ id: newId('reno'), startDate: rpStartI.value, endDate: rpEndI.value || '', notes: rpNotesI.value.trim() });
    rpStartI.value = ''; rpEndI.value = ''; rpNotesI.value = '';
    renderRPList();
  }});
  const rpCard = el('div', { class: 'card mb-16' });
  rpCard.appendChild(el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, 'Renovation Periods')));
  const rpAddRow = el('div', { class: 'flex gap-8', style: 'padding:8px 16px 4px;flex-wrap:wrap;align-items:center' });
  rpAddRow.appendChild(el('span', { style: 'font-size:12px;color:var(--text-muted)' }, 'Start'));
  rpAddRow.appendChild(rpStartI);
  rpAddRow.appendChild(el('span', { style: 'font-size:12px;color:var(--text-muted)' }, 'End'));
  rpAddRow.appendChild(rpEndI);
  rpAddRow.appendChild(rpNotesI);
  rpAddRow.appendChild(addRPBtn);
  rpCard.appendChild(rpAddRow);
  rpCard.appendChild(rpListEl);
  body.appendChild(rpCard);

  // Documents upload
  let pendingDocs = [...(p.documents || [])];
  // Files removed from the list in this session, but not yet deleted from
  // the repo — the actual deleteGithubFile() call is deferred to Save time
  // (see clients.js's openForm for the identical pattern), so clicking the
  // ✕ by mistake and then Cancel doesn't leave a 404'd reference behind (the
  // record's documents array is untouched until Save).
  let pendingRemovals = [];
  const fileInput = el('input', {
    type: 'file',
    accept: '.pdf,.jpg,.jpeg,.png,.gif,.doc,.docx,.xls,.xlsx',
    multiple: true,
    style: 'display:none'
  });
  const docListEl = el('div', { class: 'doc-list', style: 'margin-top:8px' });
  const renderDocList = () => {
    docListEl.innerHTML = '';
    if (pendingDocs.length === 0) {
      docListEl.appendChild(el('div', { class: 'doc-empty' }, 'No documents yet.'));
      return;
    }
    for (const d of pendingDocs) {
      const row = el('div', { class: 'doc-row' });
      row.appendChild(el('span', { class: 'doc-icon' }, docIcon(d.type)));
      row.appendChild(el('span', { class: 'doc-name', title: d.name }, d.name));
      row.appendChild(el('span', { class: 'doc-size' }, fmtSize(d.size)));
      row.appendChild(el('button', {
        class: 'btn ghost sm',
        type: 'button',
        title: 'Remove',
        onClick: () => {
          // Defer the actual repo delete to Save (see pendingRemovals above)
          // instead of deleting immediately — Cancel now truly cancels.
          if (d.path) pendingRemovals.push({ path: d.path, name: d.name });
          pendingDocs = pendingDocs.filter(x => x.id !== d.id);
          renderDocList();
        }
      }, '✕'));
      docListEl.appendChild(row);
    }
  };
  renderDocList();
  // Over-limit files are refused here and photos shrunk (core/files.js),
  // before anything is listed for upload.
  // Preparation is async (photos are resized) — the tracker lets Save wait
  // for files still being prepared instead of saving without them. It is
  // bound to the Save button below, once that exists.
  let prep = null;
  const addPendingFiles = files => prep.track((async () => {
    for (const file of await prepareUploadFiles(files, (msg, kind) => toast(msg, kind, 6000))) {
      pendingDocs.push({ id: newId('doc'), name: file.name, type: file.type, size: file.size, uploadedAt: new Date().toISOString(), _file: file });
    }
    renderDocList();
  })());
  const dropZone = el('div', { class: 'doc-drop-zone' }, 'Drop files here or click to browse');
  dropZone.onclick = () => fileInput.click();
  dropZone.ondragover = e => { e.preventDefault(); dropZone.classList.add('dragover'); };
  dropZone.ondragleave = () => dropZone.classList.remove('dragover');
  dropZone.ondrop = e => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    addPendingFiles([...e.dataTransfer.files]);
  };
  fileInput.onchange = () => {
    addPendingFiles([...fileInput.files]);
    fileInput.value = '';
  };
  const docsCard = el('div', { class: 'card mb-16' });
  docsCard.appendChild(fileInput);
  docsCard.appendChild(el('div', { class: 'card-header' },
    el('div', { class: 'card-title' }, 'Documents'),
    button('+ Upload', { variant: 'primary', onClick: () => fileInput.click() })
  ));
  docsCard.appendChild(dropZone);
  docsCard.appendChild(docListEl);
  body.appendChild(docsCard);

  body.appendChild(formRow('Notes', notesT));
  updateTypeFields();
  updateStatusFields();

  const saveBtn = button('Save', { variant: 'primary', onClick: async () => {
    if (saveBtn.dataset.saving) return; // a second click while uploading
    saveBtn.dataset.saving = '1';
    try { await doSave(); } finally { delete saveBtn.dataset.saving; }
  }});
  prep = prepTrackerForButton(saveBtn);

  async function doSave() {
    // Files picked just before Save are still being prepared — wait for them.
    await prep.idle();
    if (!nameI.value.trim()) { toast('Name is required', 'danger'); return; }
    const propName = nameI.value.trim();

    // Now that Save was actually clicked, delete anything the user removed
    // from the list during this session (see pendingRemovals above).
    for (const rem of pendingRemovals) {
      try { await deleteGithubFile(rem.path, null, 'Delete file'); }
      catch (e) { toast(`Repo cleanup failed for ${rem.name}: ${e.message}`, 'warning', 5000); }
    }

    // Upload any pending new files to GitHub; keep metadata only in db.json.
    // Path uses the property's and document's own stable, already-opaque IDs
    // (never the property/file name) rather than encrypting the name itself:
    // unlike invoice filenames, nothing ever needs to reconstruct or compare
    // a canonical name for these (Check Property Documents matches by exact
    // stored path already), and AES-GCM's random-IV-per-call behavior would
    // otherwise scatter one property's documents across a different-looking
    // folder on every save.
    const docsToSave = [];
    for (const d of pendingDocs) {
      if (d._file) {
        // Only the ids and a plain extension reach the public path
        // (core/files.js). Encrypted uploads refuse to run while locked.
        const repoPath = storagePathWithExt(`Properties/${p.id}/${d.id}`, d.name, d.type);
        try {
          // Raw bytes straight to the encrypting upload — no data: URL /
          // base64 round trips holding the file in memory several times over.
          await uploadGithubBytesEncrypted(repoPath, new Uint8Array(await d._file.arrayBuffer()), 'Update file');
          docsToSave.push({ id: d.id, name: d.name, type: d.type, size: d.size, uploadedAt: d.uploadedAt, path: repoPath, propertyId: p.id });
        } catch (e) {
          toast(`Failed to upload ${d.name}: ${e.message}`, 'danger', 6000);
          return;
        }
      } else {
        // Already uploaded (or legacy base64 doc) — keep as-is, strip transient _file
        const { _file, ...rest } = d;
        docsToSave.push(rest);
      }
    }

    Object.assign(p, {
      name: propName,
      address: addressI.value.trim(),
      city: cityI.value.trim(),
      country: countryI.value.trim(),
      flag: flagI.value.trim().toUpperCase(),
      type: typeS.value,
      status: statusS.value,
      owner: ownerS.value,
      channel: channelS.value || 'company',
      currency: currencyS.value,
      purchasePrice: Number(purchaseI.value) || 0,
      purchaseDate: dateI.value,
      bedrooms: Number(bedsI.value) || 0,
      bathrooms: Number(bathsI.value) || 0,
      monthlyRent: (channelS.value || 'company') !== 'company' ? (Number(rentI.value) || 0) : 0,
      paymentDayOfMonth: Number(payDayI.value) || 1,
      ownerRentHistory: (channelS.value || 'company') === 'company' ? pendingRentHistory : [],
      mortgageAmount: Number(mAmtI.value) || 0,
      mortgageMonthly: Number(mMoI.value) || 0,
      mortgageRate: Number(mRateI.value) || 0,
      airbnbCalUrl: icalI.value.trim(),
      showPricesOnSite: showPricesChk.checked,
      airbnbListingName: listingNameI.value.trim(),
      notes: notesT.value.trim(),
      soldDate: soldDateI.value,
      vacantPeriods: pendingVacantPeriods,
      renovationPeriods: pendingRenovationPeriods,
      documents: docsToSave
    });
    // Soft-delete unpaid payments within vacant periods (keep paid history intact)
    if (pendingVacantPeriods.length > 0) {
      const refMap = buildReservationExpenseRefMap();
      runBatch(() => {
        for (const pmt of (state.db.payments || [])) {
          if (pmt.propertyId !== p.id || pmt.status === 'paid' || pmt.deletedAt) continue;
          const d = pmt.date?.slice(0, 10) || '';
          if (pendingVacantPeriods.some(vp => vp.startDate && d >= vp.startDate && d <= (vp.endDate || '9999-12-31'))) {
            removeReservationExpenses(pmt, refMap);
            softDelete('payments', pmt.id);
          }
        }
      });
    }
    upsert('properties', p);
    if ((channelS.value || 'company') === 'company' && pendingRentHistory.length > 0) {
      generateOwnerRentExpenses(p, pendingRentHistory);
    }
    toast(existing ? 'Property updated' : 'Property added', 'success');
    closeModal();
    setTimeout(() => navigate('properties'),200);
  }
  const cancelBtn = button('Cancel', { onClick: closeModal });

  openModal({ title: existing ? 'Edit Property' : 'New Property', body, footer: [historyButton('properties', existing), cancelBtn, saveBtn].filter(Boolean), large: true });
}

