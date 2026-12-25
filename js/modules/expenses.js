// Expenses module
import { state, runBatch } from '../core/state.js';
import { el, openModal, closeModal, confirmDialog, toast, select, selVals, input, formRow, textarea, button, fmtDate, today, drillDownModal, buildMultiSelect } from '../core/ui.js';
import { historyButton } from './activity.js';
import { upsert, softDelete, listActive, byId, newId, formatMoney, formatEUR, toEUR, resolveExpenseFields, totalRemaining, fifoDeduct, restoreInventoryStock, findVendorRateByPeriod, getPeopleOwners, getPersonName, isDeductibleExpense, expenseDeleteWarning } from '../core/data.js';
import * as charts from '../core/charts.js';
import { CURRENCIES, EXPENSE_CATEGORIES, EXPENSE_CATEGORY_GROUPS, ACCOUNTING_TYPES, COST_CATEGORIES, RECURRENCE_TYPES, STREAMS } from '../core/config.js';
import { navigate } from '../core/router.js';
import { addDaysYmd, addMonthsYmd, addYearsYmd } from '../core/dates.js';
import { uploadGithubFileEncrypted, uploadGithubBytesEncrypted, deleteGithubFile, fetchGithubFileEncrypted } from '../core/github.js';
import { openFileSafely, base64ToBytes, prepareUploadFiles, prepTrackerForButton, storagePathWithExt } from '../core/files.js';
import { bytesToBase64 } from '../core/crypto.js';
import { openAddYearForm } from './settings.js';

async function openReceipt(receipt) {
  let b64;
  if (receipt.path) {
    const file = await fetchGithubFileEncrypted(receipt.path);
    b64 = file.content;
  } else {
    b64 = receipt.data;
  }
  // The stored receipt.type is never trusted for the preview: see core/files.js.
  const how = openFileSafely(base64ToBytes(b64), receipt.name || 'receipt');
  if (how === 'download') toast('This file type can’t be previewed safely, so it was downloaded instead.', 'info');
}

// Only the expense id and a plain extension reach the public path — never
// text from the file name (core/files.js safeStorageExt).
function receiptRepoPath(expenseId, filename, mime) {
  return storagePathWithExt(`expenses/receipts/${expenseId}`, filename, mime);
}

// ── Background migration: move embedded receipt blobs → GitHub files ─────────
// A receipt only ever embeds its bytes (receipt.data) when the upload
// couldn't reach GitHub at save time (offline, or a failed request — see the
// upload catch block below) or GitHub wasn't configured yet. Same db.json-
// bloat problem invoices.js's pdfData migration exists to fix.
let receiptMigrationScheduled = false;
function scheduleReceiptMigration() {
  if (receiptMigrationScheduled) return;
  const pending = (state.db.expenses || []).filter(e => e.receipt?.data && !e.receipt?.path && !e.deletedAt);
  if (pending.length === 0) return;
  receiptMigrationScheduled = true;
  setTimeout(() => migrateEmbeddedReceipts(pending), 2000);
}

async function migrateEmbeddedReceipts(pending) {
  const { owner, repo, token } = state.github;
  if (!owner || !repo || !token) return;

  let done = 0;
  for (const exp of pending) {
    try {
      const repoPath = receiptRepoPath(exp.id, exp.receipt.name, exp.receipt.type);
      await uploadGithubFileEncrypted(repoPath, exp.receipt.data, 'Update file');
      const { data, ...rest } = exp.receipt;
      upsert('expenses', { ...exp, receipt: { ...rest, path: repoPath } });
      done++;
    } catch (err) {
      console.warn(`[Receipt migrate] could not upload receipt for expense ${exp.id}:`, err);
    }
  }
  if (done > 0) toast(`Migrated ${done} receipt${done > 1 ? 's' : ''} to GitHub repository`, 'success', 5000);
}

let _sortCol = -1, _sortDir = 1;
let _expPage = 0, _expPageSize = 100, _expSearch = '';
let _updateFn = null;
// Cancels for debounce timers started by the current view — run by destroy()
// so a pending filter re-render can't fire after navigating away.
const _viewCleanup = new Set();
const runViewCleanup = () => { for (const fn of _viewCleanup) { try { fn(); } catch { /* ignore */ } } _viewCleanup.clear(); };

export default {
  id: 'expenses',
  label: 'Expenses',
  icon: '💸',
  render(container) { const { element, update } = build(); _updateFn = update; container.appendChild(element); scheduleReceiptMigration(); },
  refresh() {
    if (_updateFn) { _updateFn(); return; }
    const c = document.getElementById('content');
    c.innerHTML = '';
    const { element, update } = build();
    _updateFn = update;
    c.appendChild(element);
  },
  destroy() { _updateFn = null; runViewCleanup(); charts.destroyAll(); }
};

// The i-th occurrence of a recurring series, always computed from the
// ORIGINAL start date (pure calendar arithmetic, see core/dates.js) so a
// month-end start clamps per month (Jan 31 → Feb 28 → Mar 31) instead of
// drifting, and DST never shifts a date. null = unknown period.
function occurrenceDate(start, period, i) {
  if (period === 'weekly')    return addDaysYmd(start, 7 * i);
  if (period === 'monthly')   return addMonthsYmd(start, i);
  if (period === 'quarterly') return addMonthsYmd(start, 3 * i);
  if (period === 'annually')  return addMonthsYmd(start, 12 * i);
  return null;
}

// Default "Repeat until" = one year of occurrences: start + 1 year − 1 day.
// The loop includes the end date, so start + 1 year produced 13 monthly /
// 53 weekly / 5 quarterly / 2 annual entries instead of 12 / 52 / 4 / 1.
function addOneYear(dateStr) {
  return addDaysYmd(addYearsYmd(dateStr, 1), -1);
}


function build() {
  charts.destroyAll();

  const wrap = el('div', { class: 'view active' });

  const missingRateBanner = el('div', { style: 'display:none' });
  wrap.appendChild(missingRateBanner);

  const chartsGrid = el('div', { class: 'grid grid-2' },
    el('div', { class: 'card' },
      el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, 'By Category')),
      el('div', { class: 'chart-wrap' }, el('canvas', { id: 'chart-exp-cat' }))
    ),
    el('div', { class: 'card' },
      el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, 'By Property')),
      el('div', { class: 'chart-wrap' }, el('canvas', { id: 'chart-exp-prop' }))
    )
  );

  const filterBar = el('div', { class: 'flex gap-8 mb-16', style: 'flex-wrap:wrap' });

  const yearFilter       = new Set();
  const monthFilter      = new Set();
  const streamFilter     = new Set();
  const propFilter       = new Set();
  const catFilter        = new Set();
  const vendorFilter     = new Set();
  const accountingTypeFilter = new Set();
  const recurrenceFilter = new Set();

  let selected = new Set();
  let _filterTimer;
  let _expFieldCache = new Map();
  let yearMS, monthMS, streamMS, propMS, catMS, vendorMS, typeMS, recMS;

  // Single source of truth for a resolved vendor/person display name, shared
  // by the filter facet and the table's derived row data.
  function vendorNameOf(e) {
    return e.personId
      ? ((state.db.people || []).find(p => p.id === e.personId || (p.legacyKey || p.id) === e.personId)?.name || e.personId)
      : (e.vendorId ? (byId('vendors', e.vendorId)?.name || e.vendor || '') : (e.vendor || ''));
  }
  const onFilter = () => { clearTimeout(_filterTimer); _filterTimer = setTimeout(() => { rebuildFilters(); renderAll(); }, 250); };
  _viewCleanup.add(() => clearTimeout(_filterTimer));

  const deleteSelBtn = button('', { variant: 'danger', onClick: async () => {
    const count = selected.size;
    if (!count) return;
    const linked = [...selected].map(id => expenseDeleteWarning(byId('expenses', id))).filter(Boolean);
    const ok = await confirmDialog(`Delete ${count} expense(s)? You can restore them from Settings → Trash.` +
      (linked.length ? `\n\n⚠ ${linked.length} of them ${linked.length === 1 ? 'is' : 'are'} linked:\n\n${linked.join('\n\n')}` : ''),
      { danger: true, okLabel: `Delete ${count}` });
    if (!ok) return;
    runBatch(() => {
      for (const id of [...selected]) {
        const exp = byId('expenses', id);
        if (exp) restoreInventoryStock(exp);
        softDelete('expenses', id);
      }
    });
    selected.clear();
    _expFieldCache = new Map();
    toast(`Deleted ${count} expense(s)`, 'success');
    rebuildFilters(); renderAll();
  }});
  deleteSelBtn.style.display = 'none';

  const MONTH_LABELS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  function rebuildFilters() {
    const all = listActive('expenses');

    // Build field cache once so every consumer in this render cycle pays zero extra calls
    _expFieldCache = new Map(all.map(e => [e.id, resolveExpenseFields(e)]));

    // Single pass: inline filter checks so resolveExpenseFields is called once per expense
    const validYrs = new Set(), validMos = new Set(), validSts = new Set(),
          validPrs = new Set(), validCats = new Set(), validVens = new Set(), validTps = new Set(), validRecs = new Set();
    for (const e of all) {
      const res = _expFieldCache.get(e.id);
      const yr  = (e.date || '').slice(0, 4);
      const mo  = (e.date || '').slice(5, 7);
      const st  = e.stream || '';
      const ven = vendorNameOf(e);
      const passYr  = yearFilter.size           === 0 || yearFilter.has(yr);
      const passMo  = monthFilter.size          === 0 || monthFilter.has(mo);
      const passSt  = streamFilter.size         === 0 || streamFilter.has(st);
      const passPr  = propFilter.size           === 0 || propFilter.has(e.propertyId);
      const passCat = catFilter.size            === 0 || catFilter.has(e.category);
      const passVen = vendorFilter.size         === 0 || vendorFilter.has(ven);
      const passTp  = accountingTypeFilter.size === 0 || accountingTypeFilter.has(res.accountingType);
      const passRec = recurrenceFilter.size     === 0 || recurrenceFilter.has(res.recurrence);
      if (passMo && passSt && passPr  && passCat && passVen && passTp  && passRec) { if (yr) validYrs.add(yr); }
      if (passYr && passSt && passPr  && passCat && passVen && passTp  && passRec) { if (mo) validMos.add(mo); }
      if (passYr && passMo && passPr  && passCat && passVen && passTp  && passRec) { if (st) validSts.add(st); }
      if (passYr && passMo && passSt  && passCat && passVen && passTp  && passRec) { if (e.propertyId)        validPrs.add(e.propertyId); }
      if (passYr && passMo && passSt  && passPr  && passVen && passTp  && passRec) { if (e.category)          validCats.add(e.category); }
      if (passYr && passMo && passSt  && passPr  && passCat && passTp  && passRec) { if (ven)                 validVens.add(ven); }
      if (passYr && passMo && passSt  && passPr  && passCat && passVen && passRec) { if (res.accountingType)  validTps.add(res.accountingType); }
      if (passYr && passMo && passSt  && passPr  && passCat && passVen && passTp)  { if (res.recurrence)      validRecs.add(res.recurrence); }
    }

    // Prune stale selections
    for (const v of [...yearFilter])           if (!validYrs.has(v))  yearFilter.delete(v);
    for (const v of [...monthFilter])          if (!validMos.has(v))  monthFilter.delete(v);
    for (const v of [...streamFilter])         if (!validSts.has(v))  streamFilter.delete(v);
    for (const v of [...propFilter])           if (!validPrs.has(v))  propFilter.delete(v);
    for (const v of [...catFilter])            if (!validCats.has(v)) catFilter.delete(v);
    for (const v of [...vendorFilter])         if (!validVens.has(v)) vendorFilter.delete(v);
    for (const v of [...accountingTypeFilter]) if (!validTps.has(v))  accountingTypeFilter.delete(v);
    for (const v of [...recurrenceFilter])     if (!validRecs.has(v)) recurrenceFilter.delete(v);

    const yearOpts   = [...validYrs].sort().reverse().map(y => ({ value: y, label: y }));
    const monthOpts  = [...validMos].sort().map(m => ({ value: m, label: MONTH_LABELS[parseInt(m, 10) - 1] }));
    const streamOpts = [...validSts].sort().map(s => ({ value: s, label: STREAMS[s]?.label || s }));
    const propOpts   = [...validPrs].map(id => byId('properties', id)).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name)).map(p => ({ value: p.id, label: p.name }));
    const catOpts    = [...validCats].sort().map(c => ({ value: c, label: EXPENSE_CATEGORIES[c]?.label || c }));
    const vendorOpts = [...validVens].sort((a, b) => a.localeCompare(b)).map(v => ({ value: v, label: v }));
    const typeOpts   = [...validTps].sort().map(t => ({ value: t, label: ACCOUNTING_TYPES[t]?.label || t }));
    const recOpts    = [...validRecs].sort().map(r => ({ value: r, label: RECURRENCE_TYPES[r]?.label || r }));

    if (!yearMS) {
      // First build: create multiselects and assemble the filter bar once
      yearMS   = buildMultiSelect(yearOpts,   yearFilter,           'All Years',      onFilter, 'exp_years');
      monthMS  = buildMultiSelect(monthOpts,  monthFilter,          'All Months',     onFilter, 'exp_months');
      streamMS = buildMultiSelect(streamOpts, streamFilter,         'All Streams',    onFilter, 'exp_streams');
      propMS   = buildMultiSelect(propOpts,   propFilter,           'All Properties', onFilter, 'exp_props');
      catMS    = buildMultiSelect(catOpts,    catFilter,            'All Expenses',   onFilter, 'exp_cats');
      vendorMS = buildMultiSelect(vendorOpts, vendorFilter,         'All Vendors',    onFilter, 'exp_vendors');
      typeMS   = buildMultiSelect(typeOpts,   accountingTypeFilter, 'All Types',      onFilter, 'exp_types');
      recMS    = buildMultiSelect(recOpts,    recurrenceFilter,     'All Recurrence', onFilter, 'exp_recurrence');

      filterBar.appendChild(yearMS);
      filterBar.appendChild(monthMS);
      filterBar.appendChild(streamMS);
      filterBar.appendChild(propMS);
      filterBar.appendChild(catMS);
      filterBar.appendChild(vendorMS);
      filterBar.appendChild(typeMS);
      filterBar.appendChild(recMS);
      filterBar.appendChild(button('Reset Filters', { variant: 'sm ghost', onClick: () => {
        yearFilter.clear(); monthFilter.clear(); streamFilter.clear(); propFilter.clear();
        catFilter.clear(); vendorFilter.clear(); accountingTypeFilter.clear(); recurrenceFilter.clear();
        ['exp_years','exp_months','exp_streams','exp_props','exp_cats','exp_vendors','exp_types','exp_recurrence']
          .forEach(k => { try { localStorage.removeItem(`btf:${k}`); } catch {} });
        yearMS.reset(); monthMS.reset(); streamMS.reset(); propMS.reset(); catMS.reset(); vendorMS.reset(); typeMS.reset(); recMS.reset();
        rebuildFilters(); renderAll();
      }}));
      filterBar.appendChild(el('div', { class: 'flex-1' }));
      filterBar.appendChild(deleteSelBtn);
      filterBar.appendChild(button('+ Add Expense', { variant: 'primary', onClick: () => openForm() }));
    } else {
      // Subsequent calls: update options in place — no DOM teardown
      yearMS.setItems(yearOpts);
      monthMS.setItems(monthOpts);
      streamMS.setItems(streamOpts);
      propMS.setItems(propOpts);
      catMS.setItems(catOpts);
      vendorMS.setItems(vendorOpts);
      typeMS.setItems(typeOpts);
      recMS.setItems(recOpts);
    }
  }

  wrap.appendChild(filterBar);
  wrap.appendChild(chartsGrid);

  // Data-level search box (filters the whole dataset, not just the visible page)
  const searchWrap = el('div', { style: 'display:flex;justify-content:flex-end;margin-bottom:8px' });
  const searchInput = el('input', { type: 'search', class: 'input', placeholder: 'Filter expenses…', style: 'max-width:220px;font-size:13px' });
  searchInput.value = _expSearch;
  searchWrap.appendChild(searchInput);
  wrap.appendChild(searchWrap);

  const tableWrap = el('div', { class: 'table-wrap' });
  wrap.appendChild(tableWrap);

  const pagerWrap = el('div', { class: 'flex justify-between', style: 'align-items:center;margin-top:10px;flex-wrap:wrap;gap:8px' });
  wrap.appendChild(pagerWrap);

  let _searchTimer;
  searchInput.addEventListener('input', () => {
    clearTimeout(_searchTimer);
    _searchTimer = setTimeout(() => { _expSearch = searchInput.value.trim().toLowerCase(); _expPage = 0; renderTable(); }, 200);
  });
  _viewCleanup.add(() => clearTimeout(_searchTimer));

  const syncDeleteBtn = () => {
    if (selected.size > 0) {
      deleteSelBtn.textContent = `Delete ${selected.size} Selected`;
      deleteSelBtn.style.display = '';
    } else {
      deleteSelBtn.style.display = 'none';
    }
  };

  const PAGE_SIZES = [50, 100, 250, 500];

  // Derive an expense's display + sort/search values once, reused by every consumer.
  const derive = (r) => {
    const res  = _expFieldCache.get(r.id) || resolveExpenseFields(r);
    const prop = byId('properties', r.propertyId);
    const cat  = EXPENSE_CATEGORIES[r.category];
    const catLabel = cat?.label || r.category;
    const vendorPerson = vendorNameOf(r);
    const eur = toEUR(r.amount, r.currency, r.date);
    // No property → allocated to Company. (Previously fell back to the
    // expense's `stream` field, e.g. "Short-term Rentals" — a leftover
    // default from the form, not a meaningful allocation once Company was
    // chosen, and confusingly showed up under a column labeled "Property".)
    const allocName = prop?.name || 'Company';
    return {
      r, res, prop, cat, catLabel, vendorPerson, eur,
      propName: allocName,
      isCapex: res.accountingType === 'capex',
      searchText: [fmtDate(r.date), allocName, catLabel, r.description, vendorPerson, r.currency].filter(Boolean).join(' ').toLowerCase()
    };
  };

  // Sort accessors, one per data column (matches the header order below).
  const colAccessors = [
    d => d.r.date, d => d.propName, d => d.catLabel, d => (d.r.description || ''), d => d.vendorPerson, d => d.eur, d => d.eur
  ];
  const HEADERS = [
    ['Date', ''], ['Allocated To', ''], ['Category', ''], ['Description', ''], ['Vendor / Person', ''],
    ['Amount', 'right'], ['EUR', 'right']
  ];

  const renderTable = () => {
    selected.clear();
    syncDeleteBtn();
    tableWrap.innerHTML = '';
    pagerWrap.innerHTML = '';

    const allExpenses = listActive('expenses');
    // Ensure cache is warm (may be empty when renderTable is called directly after a delete/edit)
    if (_expFieldCache.size === 0) {
      _expFieldCache = new Map(allExpenses.map(e => [e.id, resolveExpenseFields(e)]));
    }

    // 1. Facet filters
    let derived = allExpenses.filter(r => {
      if (yearFilter.size > 0           && !yearFilter.has((r.date || '').slice(0, 4)))                return false;
      if (monthFilter.size > 0          && !monthFilter.has((r.date || '').slice(5, 7)))               return false;
      if (streamFilter.size > 0         && !streamFilter.has(r.stream || ''))                          return false;
      if (propFilter.size > 0           && !propFilter.has(r.propertyId))                              return false;
      if (catFilter.size > 0            && !catFilter.has(r.category))                                 return false;
      if (vendorFilter.size > 0         && !vendorFilter.has(vendorNameOf(r)))                          return false;
      const res = _expFieldCache.get(r.id);
      if (accountingTypeFilter.size > 0 && !accountingTypeFilter.has(res?.accountingType))             return false;
      if (recurrenceFilter.size > 0     && !recurrenceFilter.has(res?.recurrence))                     return false;
      return true;
    }).map(derive);

    // 2. Text search (whole dataset)
    if (_expSearch) derived = derived.filter(d => d.searchText.includes(_expSearch));

    // 3. Sort (date desc by default, otherwise by clicked column)
    if (_sortCol >= 0 && colAccessors[_sortCol]) {
      const acc = colAccessors[_sortCol], dir = _sortDir;
      derived.sort((a, b) => {
        const av = acc(a), bv = acc(b);
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
        return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
      });
    } else {
      derived.sort((a, b) => (b.r.date || '').localeCompare(a.r.date || ''));
    }

    const total = derived.length;
    if (total === 0) {
      tableWrap.appendChild(el('div', { class: 'empty' }, _expSearch ? 'No expenses match your search' : 'No expenses'));
      return;
    }

    // Footer totals computed over the full filtered set
    let totalEUR = 0, capexEUR = 0, totalHUF = 0;
    for (const d of derived) {
      totalEUR += d.eur;
      if (d.isCapex) capexEUR += d.eur;
      if (d.r.currency === 'HUF') totalHUF += Number(d.r.amount) || 0;
    }

    // 4. Paginate
    const pageCount = Math.max(1, Math.ceil(total / _expPageSize));
    if (_expPage >= pageCount) _expPage = pageCount - 1;
    if (_expPage < 0) _expPage = 0;
    const startIdx = _expPage * _expPageSize;
    const pageRows = derived.slice(startIdx, startIdx + _expPageSize);

    const t = el('table', { class: 'table' });
    const selectAllChk = el('input', { type: 'checkbox', style: 'cursor:pointer' });
    const htr = el('tr', {});
    const chkTh = el('th', { style: 'width:36px' }); chkTh.appendChild(selectAllChk);
    htr.appendChild(chkTh);
    HEADERS.forEach(([label, cls], i) => {
      const th = el('th', cls ? { class: cls } : {}, label);
      th.style.cursor = 'pointer';
      th.style.userSelect = 'none';
      const arr = el('span', { style: 'margin-left:4px;font-size:10px;opacity:' + (_sortCol === i ? '1' : '0.4') },
        _sortCol === i ? (_sortDir > 0 ? ' ▲' : ' ▼') : ' ⇅');
      th.appendChild(arr);
      th.onclick = () => {
        if (_sortCol === i) _sortDir *= -1; else { _sortCol = i; _sortDir = 1; }
        _expPage = 0;
        renderTable();
      };
      htr.appendChild(th);
    });
    htr.appendChild(el('th', {}));
    const thead = el('thead', {}); thead.appendChild(htr); t.appendChild(thead);
    const tb = el('tbody');
    t.appendChild(tb);

    const rowChks = [];

    const buildRow = (d) => {
      const { r, res, cat } = d;
      const chk = el('input', { type: 'checkbox', style: 'cursor:pointer' });
      rowChks.push(chk);
      chk.onchange = () => {
        if (chk.checked) selected.add(r.id); else selected.delete(r.id);
        const n = rowChks.filter(c => c.checked).length;
        selectAllChk.indeterminate = n > 0 && n < pageRows.length;
        selectAllChk.checked = n === pageRows.length;
        syncDeleteBtn();
      };
      const tr = el('tr');
      const chkTd = el('td', { style: 'width:36px' }); chkTd.appendChild(chk);
      tr.appendChild(chkTd);
      tr.appendChild(el('td', {}, fmtDate(r.date)));
      tr.appendChild(el('td', {}, d.propName));
      const catCell = el('td', {});
      catCell.appendChild(el('span', { class: 'badge ' + (r.category === 'renovation' ? 'warning' : '') }, d.catLabel));
      if (res.accountingType === 'capex' && r.category !== 'renovation')
        catCell.appendChild(el('span', { class: 'badge warning', style: 'margin-left:4px;font-size:10px' }, 'CapEx'));
      tr.appendChild(catCell);
      const descCell = el('td', {});
      if (r.recurringGroupId) descCell.appendChild(el('span', { class: 'badge', style: 'margin-right:4px;font-size:10px' }, '↻'));
      descCell.appendChild(document.createTextNode(r.description || ''));
      tr.appendChild(descCell);
      tr.appendChild(el('td', {}, d.vendorPerson));
      tr.appendChild(el('td', { class: 'right num' }, formatMoney(r.amount, r.currency, { maxFrac: 0 })));
      tr.appendChild(el('td', { class: 'right num muted' }, r.currency === 'EUR' ? '' : formatEUR(d.eur)));
      const actions = el('td', { class: 'right' });
      if (r.receipt) {
        const rcptBtn = button('📎', { variant: 'sm ghost' });
        rcptBtn.title = `Receipt: ${r.receipt.name}`;
        rcptBtn.onclick = async () => {
          try { await openReceipt(r.receipt); } catch (e) { toast('Could not open receipt: ' + e.message, 'danger'); }
        };
        actions.appendChild(rcptBtn);
      }
      actions.appendChild(button('Edit', { variant: 'sm ghost', onClick: () => openForm(r) }));
      actions.appendChild(button('Del', { variant: 'sm ghost', onClick: async () => {
        const warn = expenseDeleteWarning(r);
        const ok = await confirmDialog(warn ? `Delete expense?\n\n⚠ ${warn}` : 'Delete expense?', { danger: true, okLabel: warn ? 'Delete anyway' : 'Delete' });
        if (ok) { restoreInventoryStock(r); softDelete('expenses', r.id); _expFieldCache = new Map(); toast('Deleted', 'success'); renderTable(); }
      }}));
      tr.appendChild(actions);
      return tr;
    };

    const frag = document.createDocumentFragment();
    for (const d of pageRows) frag.appendChild(buildRow(d));
    tb.appendChild(frag);
    tableWrap.appendChild(t);

    selectAllChk.onchange = () => {
      rowChks.forEach(c => { c.checked = selectAllChk.checked; });
      selectAllChk.indeterminate = false;
      if (selectAllChk.checked) pageRows.forEach(d => selected.add(d.r.id)); else selected.clear();
      syncDeleteBtn();
    };

    tableWrap.appendChild(el('div', { class: 'flex justify-between table-footer', style: 'padding:14px 16px;border-top:1px solid var(--border);font-size:13px' },
      el('span', { class: 'muted' }, `${total} expense(s) · CapEx: `, formatEUR(capexEUR)),
      el('span', {},
        totalHUF ? el('span', { class: 'muted', style: 'margin-right:12px' }, 'HUF Total: ', el('strong', {}, formatMoney(totalHUF, 'HUF', { maxFrac: 0 }))) : null,
        'Total: ', el('strong', { class: 'num' }, formatEUR(totalEUR))
      )
    ));

    // Pagination controls
    const endIdx = Math.min(startIdx + _expPageSize, total);
    const prevBtn = button('‹ Prev', { variant: 'sm ghost', onClick: () => { if (_expPage > 0) { _expPage--; renderTable(); } } });
    const nextBtn = button('Next ›', { variant: 'sm ghost', onClick: () => { if (_expPage < pageCount - 1) { _expPage++; renderTable(); } } });
    prevBtn.disabled = _expPage === 0;
    nextBtn.disabled = _expPage >= pageCount - 1;
    const sizeSel = select(PAGE_SIZES.map(n => ({ value: String(n), label: `${n} / page` })), String(_expPageSize));
    sizeSel.style.maxWidth = '120px';
    sizeSel.onchange = () => { _expPageSize = Number(sizeSel.value); _expPage = 0; renderTable(); };
    pagerWrap.appendChild(el('span', { class: 'muted', style: 'font-size:13px' }, `Showing ${startIdx + 1}–${endIdx} of ${total}`));
    pagerWrap.appendChild(el('div', { class: 'flex gap-8', style: 'align-items:center;flex-wrap:wrap' },
      sizeSel, prevBtn, el('span', { style: 'font-size:13px' }, `Page ${_expPage + 1} / ${pageCount}`), nextBtn
    ));
  };

  // Drilldown helpers shared by both charts
  const drillCols = [
    { key: 'date',          label: 'Date',        format: v => fmtDate(v) },
    { key: 'property',      label: 'Allocated To' },
    { key: 'category',      label: 'Category' },
    { key: 'accountingType',label: 'Type' },
    { key: 'recurrence',    label: 'Recurrence' },
    { key: 'desc',          label: 'Description' },
    { key: 'vendor',        label: 'Vendor / Person' },
    { key: 'eur',           label: 'Amount (€)',  right: true, format: v => formatEUR(v) },
  ];
  const toDrillRows = rows => rows
    .map(r => {
      const res = resolveExpenseFields(r);
      return {
        date:          r.date,
        property:      byId('properties', r.propertyId)?.name || 'Company',
        category:      EXPENSE_CATEGORIES[r.category]?.label || r.category,
        accountingType: ACCOUNTING_TYPES[res.accountingType]?.label || res.accountingType,
        recurrence:    RECURRENCE_TYPES[res.recurrence]?.label || res.recurrence,
        desc:          r.description || '—',
        vendor:        vendorNameOf(r) || '—',
        eur:           toEUR(r.amount, r.currency, r.date),
      };
    })
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  const renderDash = () => {
    const allExp = listActive('expenses');
    // Cache may be stale if expenses were added externally; rebuild if needed
    if (_expFieldCache.size === 0) {
      _expFieldCache = new Map(allExp.map(e => [e.id, resolveExpenseFields(e)]));
    }
    const bkRows = allExp.filter(r => {
      if (yearFilter.size > 0           && !yearFilter.has((r.date || '').slice(0, 4)))                return false;
      if (monthFilter.size > 0          && !monthFilter.has((r.date || '').slice(5, 7)))               return false;
      if (streamFilter.size > 0         && !streamFilter.has(r.stream || ''))                          return false;
      if (propFilter.size > 0           && !propFilter.has(r.propertyId))                              return false;
      if (catFilter.size > 0            && !catFilter.has(r.category))                                 return false;
      if (vendorFilter.size > 0         && !vendorFilter.has(vendorNameOf(r)))                          return false;
      const res = _expFieldCache.get(r.id);
      if (accountingTypeFilter.size > 0 && !accountingTypeFilter.has(res?.accountingType))             return false;
      if (recurrenceFilter.size > 0     && !recurrenceFilter.has(res?.recurrence))                     return false;
      // Keep in sync with renderTable's filtering — otherwise the dashboard
      // charts and the table footer show different totals while searching.
      if (_expSearch && !derive(r).searchText.includes(_expSearch))                                    return false;
      return true;
    });

    // By Cost Category doughnut (groups by resolved costCategory for correct OpEx/CapEx separation)
    const byCostCat = new Map();
    for (const r of bkRows) {
      const k = _expFieldCache.get(r.id)?.costCategory;
      byCostCat.set(k, (byCostCat.get(k) || 0) + toEUR(r.amount, r.currency, r.date));
    }
    const catLabels = [], catData = [], catColors = [], catKeys = [];
    for (const [k, m] of Object.entries(COST_CATEGORIES)) {
      if (!byCostCat.has(k)) continue;
      catLabels.push(m.label);
      catData.push(Math.round(byCostCat.get(k)));
      catColors.push(m.color);
      catKeys.push(k);
    }
    charts.doughnut('chart-exp-cat', {
      labels: catLabels, data: catData, colors: catColors,
      onClickItem: (_label, idx) => {
        const key = catKeys[idx];
        drillDownModal(
          `Expenses — ${COST_CATEGORIES[key]?.label || key}`,
          toDrillRows(bkRows.filter(r => (_expFieldCache.get(r.id) || resolveExpenseFields(r)).costCategory === key)),
          drillCols
        );
      }
    });

    // By Property bar chart
    const byProp = new Map();
    for (const r of bkRows) byProp.set(r.propertyId, (byProp.get(r.propertyId) || 0) + toEUR(r.amount, r.currency, r.date));
    const propLabels = [], propData = [], propIds = [];
    const propColors = ['#6366f1', '#8b5cf6', '#14b8a6', '#ec4899', '#f59e0b', '#3b82f6'];
    for (const [id, val] of [...byProp.entries()].sort((a, b) => b[1] - a[1])) {
      propLabels.push(byId('properties', id)?.name || 'Company');
      propData.push(Math.round(val));
      propIds.push(id);
    }
    charts.bar('chart-exp-prop', {
      labels: propLabels,
      datasets: [{ label: 'EUR', data: propData, backgroundColor: propColors }],
      horizontal: true,
      onClickItem: (_label, idx) => {
        const pid = propIds[idx];
        drillDownModal(
          `Expenses — ${byId('properties', pid)?.name || 'Company'}`,
          toDrillRows(bkRows.filter(r => r.propertyId === pid)),
          drillCols
        );
      }
    });
  };

  // Flags any year that has at least one HUF expense but no configured
  // conversion rate — those expenses silently show as €0 in every EUR total
  // (see toEUR() in core/data.js), so surface it instead of leaving it to be
  // noticed by a number that looks wrong.
  const renderMissingRateBanner = () => {
    missingRateBanner.innerHTML = '';
    const yearRates = state.db.settings?.fxRates?.yearRates || {};
    const missingYears = [...new Set(
      listActive('expenses').filter(e => e.currency === 'HUF' && e.date).map(e => e.date.slice(0, 4))
    )].filter(yr => !yearRates[yr]).sort();
    if (missingYears.length === 0) { missingRateBanner.style.display = 'none'; return; }
    missingRateBanner.style.display = '';
    const btnRow = el('div', { class: 'flex gap-8', style: 'flex-wrap:wrap' });
    for (const yr of missingYears) {
      btnRow.appendChild(button(`Add ${yr} rate`, { variant: 'sm primary', onClick: async () => {
        const added = await openAddYearForm(yr);
        if (added) { renderMissingRateBanner(); renderAll(); }
      }}));
    }
    missingRateBanner.appendChild(el('div', {
      style: 'display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;' +
        'margin-bottom:16px;padding:10px 14px;border-radius:8px;font-size:13px;' +
        'background:var(--warning-soft);border:1px solid var(--warning);color:var(--text)'
    },
      el('span', {}, `No HUF→EUR rate set for ${missingYears.length === 1 ? 'year' : 'years'} ${missingYears.join(', ')} — HUF expenses ${missingYears.length === 1 ? 'that year show' : 'in those years show'} as €0 in totals.`),
      btnRow
    ));
  };

  const renderAll = () => { renderMissingRateBanner(); renderTable(); requestAnimationFrame(() => renderDash()); };

  rebuildFilters();
  renderMissingRateBanner();
  requestAnimationFrame(() => { renderTable(); requestAnimationFrame(() => renderDash()); });

  return { element: wrap, update: () => { _expFieldCache = new Map(); rebuildFilters(); renderAll(); } };
}

function findCleaningRates(propertyId, date) {
  return findVendorRateByPeriod(propertyId, date, '').filter(m => m.vendor.role === 'cleaner');
}

export function openExpenseForm(id, { onSave } = {}) {
  if (id && typeof id === 'object') { openForm(null, id, onSave); return; }
  const exp = byId('expenses', id);
  if (exp) openForm(exp, {}, onSave);
}

function buildCategorySelect(currentValue) {
  const HIDDEN = new Set(['owner_rent']);
  const grouped = new Set(Object.values(EXPENSE_CATEGORY_GROUPS).flatMap(g => g.subtypes));
  const s = el('select', { class: 'select' });
  for (const [key, meta] of Object.entries(EXPENSE_CATEGORIES)) {
    if (grouped.has(key) || HIDDEN.has(key)) continue;
    const opt = el('option', { value: key }, meta.label);
    if (key === currentValue) opt.selected = true;
    s.appendChild(opt);
  }
  for (const group of Object.values(EXPENSE_CATEGORY_GROUPS)) {
    const og = el('optgroup', { label: group.label });
    for (const key of group.subtypes) {
      const meta = EXPENSE_CATEGORIES[key];
      if (!meta || HIDDEN.has(key)) continue;
      const opt = el('option', { value: key }, meta.label);
      if (key === currentValue) opt.selected = true;
      og.appendChild(opt);
    }
    s.appendChild(og);
  }
  return s;
}

function openForm(existing, defaults = {}, onSave = null) {
  const r = existing ? { ...existing } : {
    id: newId('exp'),
    propertyId: listActive('properties')[0]?.id || '',
    category: 'maintenance',
    amount: 0, currency: 'EUR',
    date: today(),
    vendor: '', vendorId: '', description: '',
    stream: 'short_term_rental',
    ...defaults
  };

  const body = el('div', {});
  // Booked automatically from rent a vendor collected in cash (see
  // setVendorCollection) — say so, and where to change the link.
  const linkedPay = r.linkedPaymentId ? byId('payments', r.linkedPaymentId) : null;
  if (linkedPay && !linkedPay.deletedAt) {
    body.appendChild(el('div', { style: 'margin-bottom:10px;padding:8px 10px;font-size:12px;border-radius:4px;background:rgba(99,102,241,0.08);border:1px solid rgba(99,102,241,0.2)' },
      `Covered by rent collected in cash by the vendor — ${byId('properties', linkedPay.propertyId)?.name || 'payment'}, ${fmtDate(linkedPay.date)}, ${formatMoney(linkedPay.amount, linkedPay.currency)}. ` +
      'To change the vendor or the amount kept, or to undo it, edit that payment ("Collected by").'));
  }
  const catS = buildCategorySelect(r.category);
  const resolved = resolveExpenseFields(r);

  // "Allocated To" — a specific property, or Company. Which options are valid
  // depends on the category: salary, social contributions, GESY,
  // reimbursement and STR fee are company-wide costs (not tied to one
  // apartment), so those categories only ever offer "Company" here. VAT and
  // Other can legitimately be either (a property's own cost, or a
  // company-level one), so they offer both. Every other category is a
  // property-operational cost and only offers the property list.
  const COMPANY_VALUE = '__company__';
  const COMPANY_ONLY_CATEGORIES = new Set(['reimbursement', 'salary', 'social_contributions', 'gesy', 'str_fee']);
  const COMPANY_AND_PROPERTY_CATEGORIES = new Set(['vat', 'other']);
  const allocS = el('select', { class: 'select' });
  const rebuildAllocOptions = () => {
    const prevValue = allocS.value;
    allocS.innerHTML = '';
    const showProperties = !COMPANY_ONLY_CATEGORIES.has(catS.value);
    const showCompany    = COMPANY_ONLY_CATEGORIES.has(catS.value) || COMPANY_AND_PROPERTY_CATEGORIES.has(catS.value);
    let propOg = null;
    if (showProperties) {
      propOg = el('optgroup', { label: 'Properties' });
      // Active properties only — plus the record's own (possibly deleted)
      // property when editing, so opening the form never silently changes it.
      const propList = listActive('properties');
      const ownProp = r.propertyId && !propList.some(p => p.id === r.propertyId) ? byId('properties', r.propertyId) : null;
      for (const p of (ownProp ? [...propList, ownProp] : propList)) propOg.appendChild(el('option', { value: p.id }, p.name));
      allocS.appendChild(propOg);
    }
    if (showCompany) allocS.appendChild(el('option', { value: COMPANY_VALUE }, 'Company'));

    if (!showProperties) {
      allocS.value = COMPANY_VALUE;
    } else {
      // Keep the current selection if it's still valid (a real property, or
      // Company when that's still offered); otherwise fall back to the
      // record's own propertyId, then the first property.
      const candidate = prevValue && (prevValue !== COMPANY_VALUE || showCompany) ? prevValue : (r.propertyId || '');
      const valid = candidate === COMPANY_VALUE ? showCompany : [...propOg.children].some(o => o.value === candidate);
      allocS.value = valid ? candidate : (propOg.children[0]?.value || (showCompany ? COMPANY_VALUE : ''));
    }
  };
  rebuildAllocOptions();
  const allocPid = () => allocS.value === COMPANY_VALUE ? '' : allocS.value;
  const accountingTypeS = select(Object.entries(ACCOUNTING_TYPES).map(([v, m]) => ({ value: v, label: m.label })), resolved.accountingType);
  const costCategoryS   = select(Object.entries(COST_CATEGORIES).map(([v, m]) => ({ value: v, label: m.label })), resolved.costCategory);
  const recurrenceS     = select(Object.entries(RECURRENCE_TYPES).map(([v, m]) => ({ value: v, label: m.label })), resolved.recurrence);
  // Association toggle (Vendor | Person)
  let assocMode = r.personId ? 'person' : 'vendor';

  const vendorList = listActive('vendors');
  const ownVendor = r.vendorId && !vendorList.some(v => v.id === r.vendorId) ? byId('vendors', r.vendorId) : null;
  const vendorOpts = [{ value: '', label: '— No vendor —' }, ...(ownVendor ? [...vendorList, ownVendor] : vendorList).map(v => ({ value: v.id, label: v.name }))];
  const vendorS = select(vendorOpts, r.vendorId || '');

  const personOpts = [{ value: '', label: '— Select person —' }, ...getPeopleOwners()];
  const personS = select(personOpts, r.personId || '');

  const piChk = el('input', { type: 'checkbox' });
  piChk.checked = !!r.countsAsPersonalIncome;
  const piRow = el('div', { style: 'display:flex;align-items:center;gap:8px;margin-top:6px;padding:6px 10px;background:rgba(99,102,241,0.07);border-radius:4px;border:1px solid rgba(99,102,241,0.15)' },
    piChk,
    el('label', { style: 'font-size:12px;color:var(--text);cursor:pointer;user-select:none' }, 'Include in Personal Income for this person')
  );
  piChk.id = 'piChk_' + r.id;
  piRow.querySelector('label').htmlFor = piChk.id;

  const vendorRow  = el('div', {}, formRow('Vendor', vendorS));
  const personWrap = el('div', {}, formRow('Person', personS), piRow);
  const cleaningHint = el('div', { style: 'font-size:12px;color:var(--text-muted);padding:2px 0 6px' });

  const assocVendorBtn = el('button', {
    type: 'button',
    style: 'padding:4px 12px;border-radius:14px;font-size:12px;cursor:pointer;border:1px solid;transition:all 120ms'
  }, 'Vendor');
  const assocPersonBtn = el('button', {
    type: 'button',
    style: 'padding:4px 12px;border-radius:14px;font-size:12px;cursor:pointer;border:1px solid;transition:all 120ms'
  }, 'Person');

  const syncAssocBtns = () => {
    const isVendor = assocMode === 'vendor';
    assocVendorBtn.style.cssText = isVendor
      ? 'padding:4px 12px;border-radius:14px;font-size:12px;cursor:pointer;border:1px solid var(--accent);background:var(--accent);color:#fff;font-weight:600;transition:all 120ms'
      : 'padding:4px 12px;border-radius:14px;font-size:12px;cursor:pointer;border:1px solid var(--border);background:transparent;color:var(--text-muted);transition:all 120ms';
    assocPersonBtn.style.cssText = !isVendor
      ? 'padding:4px 12px;border-radius:14px;font-size:12px;cursor:pointer;border:1px solid var(--accent);background:var(--accent);color:#fff;font-weight:600;transition:all 120ms'
      : 'padding:4px 12px;border-radius:14px;font-size:12px;cursor:pointer;border:1px solid var(--border);background:transparent;color:var(--text-muted);transition:all 120ms';
    vendorRow.style.display  = isVendor ? '' : 'none';
    personWrap.style.display = !isVendor ? '' : 'none';
  };

  assocVendorBtn.onclick = () => { assocMode = 'vendor'; syncAssocBtns(); };
  assocPersonBtn.onclick = () => { assocMode = 'person'; syncAssocBtns(); };
  syncAssocBtns();

  const assocToggle = el('div', {},
    formRow('Associate with', el('div', { style: 'display:flex;gap:6px' }, assocVendorBtn, assocPersonBtn))
  );

  const amountI = input({ type: 'number', value: r.amount, min: 0, step: 0.01 });
  const currencyS = select(CURRENCIES, r.currency);
  const dateI = input({ type: 'date', value: r.date });
  const descT = textarea({ placeholder: 'Description' });
  descT.value = r.description || '';

  const invItemS = el('select', { class: 'select' });
  const invQtyI  = input({ type: 'number', value: r.inventoryQty || 1, min: 1, step: 1 });
  const invRow   = el('div', { class: 'form-row horizontal' }, formRow('Item', invItemS), formRow('Qty', invQtyI));

  const updateInvItemOpts = () => {
    const pid   = allocPid();
    const items = listActive('inventory').filter(i => !pid || i.propertyId === pid);
    invItemS.innerHTML = '';
    const placeholder = el('option', { value: '' }, '— Select item —');
    invItemS.appendChild(placeholder);
    for (const item of items) {
      const alreadyConsumed = existing?.inventoryItemId === item.id ? (existing.inventoryQty || 0) : 0;
      const avail = totalRemaining(item) + alreadyConsumed;
      const opt = el('option', { value: item.id }, `${item.name} (${avail} avail)`);
      if (item.id === (r.inventoryItemId || '')) opt.selected = true;
      invItemS.appendChild(opt);
    }
  };
  updateInvItemOpts();

  // Recurring — only shown for new expenses
  const recurChk = el('input', { type: 'checkbox' });
  const recurPeriodS = select([
    { value: 'weekly',    label: 'Weekly' },
    { value: 'monthly',   label: 'Monthly' },
    { value: 'quarterly', label: 'Quarterly' },
    { value: 'annually',  label: 'Annually' }
  ], 'monthly');
  const recurEndI = input({ type: 'date', value: addOneYear(r.date || today()) });
  const recurOptsRow = el('div', { class: 'form-row horizontal' }, formRow('Period', recurPeriodS), formRow('Repeat Until', recurEndI));
  recurOptsRow.style.display = 'none';
  recurChk.onchange = () => {
    recurOptsRow.style.display = recurChk.checked ? '' : 'none';
    recurrenceS.value = recurChk.checked ? 'recurring' : 'one_off';
  };

  // Tax-deductible — defaults from the category (tax payments, VAT paid over
  // and mortgage repayments aren't); ticking it the other way stores a
  // per-expense override (e.g. a mortgage line that is interest only).
  const catDeductible = cat => isDeductibleExpense({ category: cat });
  const deductChk = el('input', { type: 'checkbox' });
  deductChk.checked = isDeductibleExpense(r);
  deductChk.id = 'expDeductChk_' + r.id;
  const deductRow = el('div', { style: 'display:flex;align-items:center;gap:8px;margin:2px 0 8px' },
    deductChk,
    el('label', { for: deductChk.id, style: 'font-size:12px;color:var(--text);cursor:pointer;user-select:none' },
      'Tax-deductible (counts in the tax estimate and dividend profit)')
  );
  const accountingTypeRow = el('div', { class: 'form-row horizontal' }, formRow('Expense Type', accountingTypeS));

  body.appendChild(formRow('Category', catS));
  body.appendChild(formRow('Allocated To', allocS));
  body.appendChild(accountingTypeRow);
  body.appendChild(deductRow);
  body.appendChild(invRow);
  body.appendChild(assocToggle);
  body.appendChild(vendorRow);
  body.appendChild(personWrap);
  body.appendChild(cleaningHint);
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Amount', amountI), formRow('Currency', currencyS)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Date', dateI)));
  if (existing && resolved.recurrence === 'recurring') {
    body.appendChild(el('div', { style: 'padding:4px 0 2px;font-size:12px;color:var(--text-muted)' }, '↻ Recurring expense'));
  }
  if (!existing) {
    body.appendChild(el('div', { style: 'padding:8px 0 2px' },
      el('label', { style: 'display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px' }, recurChk, ' Recurring'),
      recurOptsRow
    ));
  }
  body.appendChild(formRow('Description', descT));

  // ── Receipt upload ────────────────────────────────────────────────────────────
  let pendingReceiptFile = null;
  let removeExistingReceipt = false;

  const receiptWrap = el('div', { style: 'margin-top:4px' });
  const receiptStatus = el('div', { style: 'font-size:12px;color:var(--text-muted);margin-bottom:4px' });
  const fileInput = el('input', { type: 'file', accept: '.pdf,.jpg,.jpeg,.png,.gif,.webp', style: 'display:none' });

  const chooseBtn  = button('📎 Attach Receipt', { variant: 'sm ghost' });
  const viewBtn    = button('View', { variant: 'sm ghost' });
  const removeBtn  = button('Remove', { variant: 'sm ghost' });
  removeBtn.style.color = 'var(--danger,#dc3545)';

  const btnRow = el('div', { style: 'display:flex;gap:6px;align-items:center;flex-wrap:wrap' });
  btnRow.appendChild(chooseBtn);
  btnRow.appendChild(fileInput);

  const syncReceiptUI = () => {
    viewBtn.remove(); removeBtn.remove();
    if (pendingReceiptFile) {
      receiptStatus.textContent = `📎 ${pendingReceiptFile.name} (pending upload)`;
      btnRow.appendChild(removeBtn);
    } else if (r.receipt && !removeExistingReceipt) {
      receiptStatus.textContent = `📎 ${r.receipt.name}`;
      btnRow.appendChild(viewBtn);
      btnRow.appendChild(removeBtn);
    } else {
      receiptStatus.textContent = '';
    }
  };

  chooseBtn.onclick = () => fileInput.click();
  // Preparation is async (photos are resized) — the tracker lets Save wait
  // for a receipt still being prepared instead of saving without it. It is
  // bound to the Save button below, once that exists.
  let prep = null;
  fileInput.onchange = () => {
    const picked = fileInput.files[0];
    fileInput.value = '';
    if (!picked) return;
    receiptStatus.textContent = `📎 ${picked.name} (preparing…)`;
    prep.track((async () => {
      try {
        // Over-limit files are refused and photos shrunk (core/files.js)
        const [ready] = await prepareUploadFiles([picked], (msg, kind) => toast(msg, kind, 6000));
        if (ready) {
          pendingReceiptFile = ready;
          removeExistingReceipt = false;
        }
      } finally {
        syncReceiptUI(); // never leave the status on "(preparing…)"
      }
    })());
  };
  viewBtn.onclick = async () => {
    try { await openReceipt(r.receipt); } catch (e) { toast('Could not open receipt: ' + e.message, 'danger'); }
  };
  removeBtn.onclick = () => {
    pendingReceiptFile = null;
    removeExistingReceipt = true;
    fileInput.value = '';
    syncReceiptUI();
  };

  receiptWrap.appendChild(receiptStatus);
  receiptWrap.appendChild(btnRow);
  body.appendChild(formRow('Receipt', receiptWrap));
  syncReceiptUI();

  const autoFillAmount = () => {
    if (catS.value === 'inventory') return;
    cleaningHint.textContent = '';

    if (catS.value === 'cleaning') {
      const propId = allocPid();
      const date   = dateI.value;
      if (!propId || !date) return;

      const matches = findCleaningRates(propId, date);
      if (matches.length === 0) {
        cleaningHint.textContent = 'No cleaning rate configured for this property and date.';
        return;
      }
      if (matches.length === 1) {
        const { vendor, period } = matches[0];
        if (!vendorS.value) vendorS.value = vendor.id;
        if (Number(amountI.value) === 0) { amountI.value = period.fee; if (period.currency) currencyS.value = period.currency; }
        return;
      }
      // Multiple matches — require vendor selection
      if (vendorS.value) {
        const hit = matches.find(m => m.vendor.id === vendorS.value);
        if (hit) {
          if (Number(amountI.value) === 0) { amountI.value = hit.period.fee; if (hit.period.currency) currencyS.value = hit.period.currency; }
          return;
        }
      }
      cleaningHint.textContent = 'Multiple cleaners available for this property and date. Please select a vendor.';
      return;
    }

    // Non-cleaning: auto-fill from vendor flat rate or property utility defaults
    if (Number(amountI.value) > 0) return;
    const prop = byId('properties', allocPid());
    if (!prop) return;
    if (vendorS.value) {
      const vendor = byId('vendors', vendorS.value);
      if (vendor?.rates?.[prop.id]) { amountI.value = vendor.rates[prop.id]; return; }
    }
    if (catS.value === 'electricity' && prop.monthlyElectricity) amountI.value = prop.monthlyElectricity;
    else if (catS.value === 'water' && prop.monthlyWater) amountI.value = prop.monthlyWater;
  };

  const syncInventoryAmount = () => {
    const item = byId('inventory', invItemS.value);
    if (!item) return;
    const qty = Number(invQtyI.value) || 1;
    if (item.batches) {
      const { totalCost, totalCostEUR, mixedCurrency, consumed } = fifoDeduct(item, qty, dateI.value);
      if (mixedCurrency) {
        amountI.value = totalCostEUR.toFixed(2);
        currencyS.value = 'EUR';
        toast('This quantity spans batches in different currencies — amount converted to EUR', 'warning', 6000);
      } else {
        amountI.value = totalCost.toFixed(2);
        currencyS.value = consumed[0]?.currency || item.batches.find(b => b.currency)?.currency || 'EUR';
      }
    } else {
      // Legacy flat item
      amountI.value = ((item.unitPrice || 0) * qty).toFixed(2);
      currencyS.value = item.currency || 'EUR';
    }
  };

  const syncInventoryRow = () => {
    const isInv = catS.value === 'inventory';
    invRow.style.display      = isInv ? '' : 'none';
    assocToggle.style.display = isInv ? 'none' : '';
    vendorRow.style.display   = isInv ? 'none' : (assocMode === 'vendor' ? '' : 'none');
    personWrap.style.display  = isInv ? 'none' : (assocMode === 'person' ? '' : 'none');
  };
  syncInventoryRow();

  const syncAccountingTypeRow = () => {
    accountingTypeRow.style.display = catS.value === 'other' ? '' : 'none';
  };
  syncAccountingTypeRow();

  const syncFromAlloc = () => {
    const p = byId('properties', allocPid());
    if (p) currencyS.value = p.currency;
    autoFillAmount();
    updateInvItemOpts();
  };
  catS.onchange = () => {
    deductChk.checked = catDeductible(catS.value);
    if (catS.value === 'renovation') {
      accountingTypeS.value = 'capex';
      costCategoryS.value   = 'renovation';
    } else {
      accountingTypeS.value = 'opex';
      costCategoryS.value = resolveExpenseFields({ category: catS.value }).costCategory;
    }
    syncAccountingTypeRow();
    syncInventoryRow();
    // The set of valid "Allocated To" options depends on the category —
    // rebuild it, then resync currency/inventory-item options off whatever
    // it landed on, same as a direct allocS change would.
    rebuildAllocOptions();
    syncFromAlloc();
    if (catS.value === 'inventory') syncInventoryAmount();
  };
  vendorS.onchange = autoFillAmount;
  dateI.onchange   = autoFillAmount;
  allocS.onchange = syncFromAlloc;
  invItemS.onchange = syncInventoryAmount;
  invQtyI.oninput   = syncInventoryAmount;

  const save = button('Save', { variant: 'primary', onClick: async () => {
    // dataset.saving (not just disabled): the file-preparation tracker
    // re-enables the button when a file finishes preparing, and must not do
    // that while a save is running.
    if (save.disabled || save.dataset.saving) return;
    save.dataset.saving = '1';
    save.disabled = true;
    try {
      await doSave();
    } finally {
      delete save.dataset.saving;
      save.disabled = !!save.dataset.preparing;
    }
  }});
  prep = prepTrackerForButton(save);

  async function doSave() {
    // A receipt picked just before Save is still being prepared — wait for it.
    await prep.idle();
    if (!allocS.value) { toast('Select what this expense is allocated to', 'danger'); return; }
    if (!dateI.value) { toast('Date required', 'danger'); return; }

    // Validate and ask every question FIRST — nothing (inventory stock
    // included) is written until the user has confirmed everything, so a
    // cancel/early return can never leave stock restored or deducted without
    // the matching expense save (which previously double-restored stock).
    const isInventory = catS.value === 'inventory';
    let invItemId = '', invQty = 0;
    if (isInventory) {
      invItemId = invItemS.value;
      invQty    = Number(invQtyI.value) || 0;
      if (!invItemId) { toast('Select an inventory item', 'danger'); return; }
      if (invQty <= 0) { toast('Quantity must be > 0', 'danger'); return; }

      const item = byId('inventory', invItemId);
      if (!item) { toast('Item not found', 'danger'); return; }
      // Stock available once this expense's previous consumption is credited
      // back (it's only actually restored below, inside the save batch).
      const available = totalRemaining(item) +
        (existing?.inventoryItemId === invItemId ? (Number(existing.inventoryQty) || 0) : 0);

      if (invQty > available) {
        const ok = await confirmDialog(
          `Only ${available} in stock. Record expense anyway?`,
          { okLabel: 'Override', danger: true }
        );
        if (!ok) return;
      }
    } else if (Number(amountI.value) <= 0) { toast('Amount required', 'danger'); return; }

    let choice = null;
    if (existing?.recurringGroupId) {
      choice = await new Promise(resolve => {
        let settled = false;
        const settle = v => { if (!settled) { settled = true; resolve(v); } };
        const thisBtn = button('This instance only', { variant: 'primary', onClick: () => { close(); settle('one'); } });
        const allBtn  = button('All occurrences',    { variant: 'primary', onClick: () => { close(); settle('all'); } });
        const cancelBtn = button('Cancel', { onClick: () => { close(); settle(null); } });
        const { close } = openModal({
          title: 'Edit Recurring Expense',
          body: el('p', {}, 'Do you want to apply this change to this instance only, or to all occurrences in the group?'),
          footer: [cancelBtn, thisBtn, allBtn],
          onClose: () => settle(null),
        });
      });
      if (!choice) return;
    }

    // ── Receipt handling ────────────────────────────────────────────────────────
    // A receipt path can be shared by several records (e.g. a recurring
    // series created with a receipt) — only delete the repo file when no
    // other active expense still points at it.
    const receiptShared = path => (state.db.expenses || []).some(e => e.id !== r.id && !e.deletedAt && e.receipt?.path === path);
    if (removeExistingReceipt && r.receipt?.path) {
      if (!receiptShared(r.receipt.path)) {
        try { await deleteGithubFile(r.receipt.path, null, 'Delete file'); } catch { /* ignore */ }
      }
      delete r.receipt;
    }
    if (pendingReceiptFile) {
      // Raw bytes; base64 is only built when the receipt has to be kept
      // locally (no GitHub, or the upload failed).
      const bytes = new Uint8Array(await pendingReceiptFile.arrayBuffer());
      const repoPath = receiptRepoPath(r.id, pendingReceiptFile.name, pendingReceiptFile.type);
      const { token, owner, repo } = state.github;
      if (token && owner && repo) {
        // Delete old receipt file if replacing
        if (r.receipt?.path && r.receipt.path !== repoPath && !receiptShared(r.receipt.path)) {
          try { await deleteGithubFile(r.receipt.path, null, 'Delete file'); } catch { /* ignore */ }
        }
        try {
          await uploadGithubBytesEncrypted(repoPath, bytes, 'Update file');
          r.receipt = { name: pendingReceiptFile.name, type: pendingReceiptFile.type, size: pendingReceiptFile.size, path: repoPath };
        } catch (err) {
          console.error('Receipt upload failed:', err);
          r.receipt = { name: pendingReceiptFile.name, type: pendingReceiptFile.type, data: bytesToBase64(bytes) };
          toast(`Receipt "${pendingReceiptFile.name}" could not be uploaded to the repo — kept locally instead.`, 'danger', 6000);
        }
      } else {
        r.receipt = { name: pendingReceiptFile.name, type: pendingReceiptFile.type, data: bytesToBase64(bytes) };
      }
    } else if (removeExistingReceipt) {
      delete r.receipt;
    }

    // ── Write everything in one synchronous batch ───────────────────────────────
    runBatch(() => {
      // Restore previous consumption first (handles item switch, qty change,
      // or switching away from the inventory category), then re-deduct.
      if (existing?.inventoryItemId) restoreInventoryStock(existing);
      if (isInventory) {
        const item = byId('inventory', invItemId); // re-read: may have just been restored
        const { updatedBatches, consumed, totalCost, totalCostEUR, mixedCurrency, deficit } = fifoDeduct(item, invQty, dateI.value);
        upsert('inventory', { ...item, batches: updatedBatches });
        if (mixedCurrency) {
          amountI.value = totalCostEUR.toFixed(2);
          currencyS.value = 'EUR';
        } else {
          amountI.value = totalCost.toFixed(2);
          currencyS.value = consumed[0]?.currency || item.batches?.[0]?.currency || 'EUR';
        }
        if (deficit > 0) toast(`Stock ran short by ${deficit} — recorded cost may be understated`, 'warning', 6000);
        r.inventoryItemId  = invItemId;
        r.inventoryQty     = invQty;
        r.inventoryBatches = consumed;
      } else {
        r.inventoryItemId  = '';
        r.inventoryQty     = 0;
        r.inventoryBatches = [];
      }

      const selectedVendor = vendorS.value ? byId('vendors', vendorS.value) : null;
      const prop = byId('properties', allocPid());
      const autoStream = prop?.type === 'short_term' ? 'short_term_rental'
        : prop?.type === 'long_term' ? 'long_term_rental'
        : (r.stream || null);
      const appliedFee = catS.value === 'cleaning' && Number(amountI.value) > 0 ? Number(amountI.value) : undefined;
      Object.assign(r, {
        propertyId:    allocPid(),
        category:      catS.value,
        accountingType: catS.value === 'renovation' ? 'capex' : accountingTypeS.value,
        costCategory:   catS.value === 'renovation' ? 'renovation' : costCategoryS.value,
        recurrence:    recurrenceS.value,
        amount:        Number(amountI.value),
        currency:      currencyS.value,
        date:          dateI.value,
        personId:             assocMode === 'person' ? (personS.value || '') : '',
        countsAsPersonalIncome: assocMode === 'person' && !!piChk.checked,
        vendorId:      assocMode === 'vendor' ? (vendorS.value || '') : '',
        vendor:        assocMode === 'vendor' ? (selectedVendor?.name || r.vendor || '') : '',
        description:   descT.value.trim(),
        stream:        autoStream,
        ...(appliedFee !== undefined ? { appliedCleaningFee: appliedFee } : {})
      });
      // Store the flag only when it overrides the category default, so a
      // later category change still carries its own default.
      if (deductChk.checked !== catDeductible(catS.value)) r.deductible = deductChk.checked;
      else delete r.deductible;

      if (!existing && recurChk.checked && !isInventory) {
        const period  = recurPeriodS.value;
        const endDate = recurEndI.value || addOneYear(r.date);
        const groupId = newId('rgrp');
        let count = 0;
        for (let d = r.date; d && d <= endDate && count < 120; d = occurrenceDate(r.date, period, count)) {
          upsert('expenses', { ...r, id: newId('exp'), date: d, recurringGroupId: groupId });
          count++;
        }
        toast(`${count} recurring expense(s) added`, 'success');
      } else if (choice === 'all') {
        const siblings = listActive('expenses').filter(e => e.recurringGroupId === existing.recurringGroupId);
        // Per-instance fields are never copied across the group: the receipt/
        // documents (removing one instance's receipt deletes its repo file),
        // inventory consumption (each record restores its own batches) and
        // the applied cleaning fee.
        const { id: _id, date: _date, recurringGroupId: _grp, isGenerated: _gen, manualOverride: _mo,
          receipt: _rc, documents: _docs, inventoryItemId: _ii, inventoryQty: _iq, inventoryBatches: _ib,
          appliedCleaningFee: _acf, ...sharedFields } = r;
        const PER_INSTANCE = ['receipt', 'documents', 'inventoryItemId', 'inventoryQty', 'inventoryBatches', 'appliedCleaningFee'];
        for (const sib of siblings) {
          const next = { ...sib, ...sharedFields };
          if (!('deductible' in r)) delete next.deductible; // back to the category default
          if (sib.id === r.id) {
            // The edited record itself still gets its own receipt/inventory changes.
            for (const k of PER_INSTANCE) { if (k in r) next[k] = r[k]; else delete next[k]; }
          }
          upsert('expenses', next);
        }
        toast(`${siblings.length} occurrence(s) updated`, 'success');
      } else {
        if (existing?.isGenerated) r.manualOverride = true;
        upsert('expenses', r);
        toast(existing ? 'Expense updated' : 'Expense added', 'success');
      }
    });
    closeModal();
    const proceed = () => { if (onSave) onSave(r); else navigate('expenses'); };
    const savedYear = String(r.date || '').slice(0, 4);
    const hasRate = !!(state.db.settings?.fxRates?.yearRates || {})[savedYear];
    if (r.currency === 'HUF' && savedYear && !hasRate) {
      // The rate table has no entry for this expense's year — prompt for it
      // right away instead of letting it silently convert to €0 (see
      // toEUR() in core/data.js) until someone notices a total looks wrong.
      setTimeout(async () => { await openAddYearForm(savedYear); proceed(); }, 200);
    } else {
      setTimeout(proceed, 200);
    }
  }
  const cancel = button('Cancel', { onClick: closeModal });
  openModal({ title: existing ? 'Edit Expense' : 'New Expense', body, footer: [historyButton('expenses', existing), cancel, save].filter(Boolean) });
}
