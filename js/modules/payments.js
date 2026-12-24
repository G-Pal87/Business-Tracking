// Payments module: manual payments, LT rental schedule, Airbnb CSV import
import { state, runBatch } from '../core/state.js';
import { el, openModal, closeModal, confirmDialog, toast, select, selVals, input, formRow, textarea, button, fmtDate, today, drillDownModal, attachSortFilter, attachDataTable, buildMultiSelect } from '../core/ui.js';
import { historyButton } from './activity.js';
import { upsert, softDelete, listActive, listActivePayments, byId, newId, formatMoney, formatEUR, toEUR, generatePaymentSchedule, getOrCreateForecast, getForecastEntries, upsertForecastEntry, applyReservationExpenseRules, removeReservationExpenses, deletePayment, setVendorCollection, vendorUsualCategory, buildGeneratedExpenseIndex, buildGeneratedExpenseCategoryIndex, buildReservationExpenseRefMap, formatRuleConflictWarning, getPeopleOwners, getPersonName, getContractExpiryFlag, dataStamp, sameDataStamp } from '../core/data.js';
import { CURRENCIES, PAYMENT_STATUSES, STREAMS, AIRBNB_GUEST_FEE_PCT, AIRBNB_TAX_PCT, EXPENSE_CATEGORIES } from '../core/config.js';
import { bookingFeeModel } from '../core/airbnb-fees.js';
import { isLaterInstalment, isInstalmentKey, baseKey, rowKind, recordKind, samePayout, matchCompletedRows, keyPendingRows, samePayoutSlot } from '../core/airbnb-instalments.js';
import { mkTh, mkExplainButton } from './analytics-helpers.js';
import { navigate } from '../core/router.js';
import { todayYmd, localYmd, diffDaysYmd } from '../core/dates.js';
import { parseCsvRows, parseAmountSigned, parseImportDate, detectDateOrder, downloadCsv } from '../core/csv.js';

let _allPaySortCol = -1, _allPaySortDir = 1;
let _allPayPage = 0, _allPayPageSize = 100, _allPaySearch = '';
let _schedSortCol  = -1, _schedSortDir  = 1, _schedSearch = '';
let _upcomSortCol  = -1, _upcomSortDir  = 1, _upcomSearch = '';
let _payUpdateFn = null;
// Cancels for debounce timers started by the current view — run by destroy()
// so a pending filter re-render can't fire after navigating away.
const _viewCleanup = new Set();
const runViewCleanup = () => { for (const fn of _viewCleanup) { try { fn(); } catch { /* ignore */ } } _viewCleanup.clear(); };

export default {
  id: 'payments',
  label: 'Property Payments',
  icon: '💳',
  render(container) { fixMisTypedLongTermPayments(); const { element, update } = build(); _payUpdateFn = update; container.appendChild(element); },
  refresh() {
    if (_payUpdateFn) { _payUpdateFn(); return; }
    const c = document.getElementById('content');
    c.innerHTML = '';
    const { element, update } = build();
    _payUpdateFn = update;
    c.appendChild(element);
  },
  destroy() { _payUpdateFn = null; runViewCleanup(); }
};

function build() {
  const wrap = el('div', { class: 'view active' });

  const tabs = el('div', { class: 'tabs' });
  const allSection = el('div', {});
  const scheduleSection = el('div', { style: 'display:none' });
  const upcomingSection = el('div', { style: 'display:none' });

  const sections = [allSection, scheduleSection, upcomingSection];
  const tabEls = [
    el('div', { class: 'tab active' }, 'All Payments'),
    el('div', { class: 'tab' }, 'Rent Schedule'),
    el('div', { class: 'tab' }, 'Upcoming')
  ];

  let schedUpdate = null, upcomUpdate = null;

  tabEls.forEach((t, i) => {
    t.onclick = () => {
      tabEls.forEach(x => x.classList.remove('active')); t.classList.add('active');
      sections.forEach((s, j) => { s.style.display = j === i ? '' : 'none'; });
      if (i === 1 && !scheduleSection.dataset.built) { scheduleSection.dataset.built = '1'; schedUpdate = buildScheduleSection(scheduleSection); }
      if (i === 2 && !upcomingSection.dataset.built) { upcomingSection.dataset.built = '1'; upcomUpdate = buildUpcomingSection(upcomingSection); }
    };
    tabs.appendChild(t);
  });

  wrap.appendChild(tabs);
  sections.forEach(s => wrap.appendChild(s));

  const allPayUpdate = buildAllPayments(allSection);

  return {
    element: wrap,
    update: () => {
      allPayUpdate();
      if (schedUpdate) schedUpdate();
      if (upcomUpdate) upcomUpdate();
    }
  };
}

function buildAllPayments(wrap) {
  // Column headers. Defined up here so the "Columns" show/hide control can be
  // built alongside the other filters. Order must match colAccessors + buildRow.
  const HEADERS = [
    // Context
    ['Date', ''], ['Property', ''], ['Owner', ''], ['Type', ''], ['Source', ''], ['Status', ''], ['Conf. Code', ''], ['Guest', ''],
    // Stay
    ['Check-in', 'right'], ['Check-out', 'right'], ['Nights', 'right'],
    // Host earnings: gross → deductions → net payout → master currency
    ['Gross', 'right'], ['Service Fee', 'right'], ['Cleaning Fee', 'right'], ['Amount', 'right'], ['EUR', 'right'],
    // Per-night host metrics
    ['Avg/Night', 'right'], ['Avg Gross/N', 'right'],
    // Estimated guest-facing price
    ['Guest Fee', 'right'], ['Guest Total', 'right'], ['Guest/Night', 'right'],
    ['Comment', '']
  ];
  // Frozen (sticky) leading columns so Property + Owner stay visible while
  // scrolling through the many financial columns to the right. Offsets are
  // computed per-render since either can be hidden via the Columns picker.
  const PROP_IDX = 1, OWNER_IDX = 2;
  const CHK_W = 36, PROP_W = 180, OWNER_W = 90;
  // Visible-column set (empty = all visible). A column is shown when the set is
  // empty or contains its label.
  const colVisible = new Set();
  const colShown = (i) => colVisible.size === 0 || colVisible.has(HEADERS[i][0]);

  // Hover descriptions shown as a tooltip on each column header.
  const COL_DESC = {
    'Date':         'Payout / transaction date',
    'Property':     'Property this payment belongs to',
    'Owner':        'Which partner owns this property',
    'Type':         'Transaction type (reservation, payout, adjustment, …)',
    'Source':       'Where the payment came from (Airbnb, manual, …)',
    'Status':       'Paid, Pending, Overdue, or Sold — "Sold" is a materialized row (a frozen historical snapshot of a forecast that came true) and is hidden by default unless the Status filter explicitly includes it, since it duplicates the real "Paid" record it points at.',
    'Conf. Code':   'Airbnb confirmation / reservation code',
    'Guest':        'Guest name',
    'Check-in':     'Booking check-in date',
    'Check-out':    'Booking check-out date',
    'Nights':       'Number of nights booked',
    'Gross':        "Gross earnings before Airbnb's host service fee (includes the cleaning fee)",
    'Service Fee':  'Airbnb host service fee deducted from your earnings',
    'Cleaning Fee': 'Cleaning fee charged on the booking',
    'Amount':       'Your payout — what Airbnb actually pays you (after the host fee, includes cleaning)',
    'EUR':          'Payout converted to EUR (master currency)',
    'Avg/Night':    'Average nightly rate excluding cleaning = (Amount − Cleaning Fee) ÷ Nights',
    'Avg Gross/N':  'Average gross earnings per night = Gross ÷ Nights',
    'Guest Fee':    'Estimated guest service fee + tax added on top of your gross (Guest Total − Gross)',
    'Guest Total':  'Estimated all-in price the guest paid = Gross × (1 + guest fee % + tax %)',
    'Guest/Night':  'Estimated guest total ÷ nights — what each night costs the guest',
    'Comment':      'Free-text note on this payment record'
  };

  const filterBar = el('div', { class: 'flex gap-8 mb-16', style: 'flex-wrap:wrap' });
  const yearFilter   = new Set();
  const monthFilter  = new Set();
  const streamFilter = new Set();
  const propFilter   = new Set();
  const typeFilter   = new Set();
  const sourceFilter = new Set();
  const statusFilter = new Set();

  const MONTH_LABELS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const STATUS_META = {
    paid:         { label: 'Paid',         css: 'success' },
    pending:      { label: 'Pending',      css: 'warning' },
    overdue:      { label: 'Overdue',      css: 'danger'  },
    materialized: { label: 'Sold', css: 'info'    }
  };

  const getPayType = p => p.source === 'airbnb' ? (p.airbnbType || p.type || 'other') : (p.type || 'other');

  const STREAM_LABELS = { short_term_rental: 'Short Term', long_term_rental: 'Long Term' };
  const SOURCE_LABELS = { manual: 'Manual', airbnb: 'Airbnb' };

  const matchesExcept = (p, skip) => {
    if (skip !== 'year'   && yearFilter.size   > 0 && !yearFilter.has(p.date?.slice(0, 4)))  return false;
    if (skip !== 'month'  && monthFilter.size  > 0 && !monthFilter.has(p.date?.slice(5, 7))) return false;
    if (skip !== 'stream' && streamFilter.size > 0 && !streamFilter.has(p.stream || ''))     return false;
    if (skip !== 'prop'   && propFilter.size   > 0 && !propFilter.has(p.propertyId))          return false;
    if (skip !== 'type'   && typeFilter.size   > 0 && !typeFilter.has(getPayType(p)))          return false;
    if (skip !== 'source' && sourceFilter.size > 0 && !sourceFilter.has(p.source || 'manual')) return false;
    if (skip !== 'status' && statusFilter.size > 0 && !statusFilter.has(p.status))             return false;
    return true;
  };

  let _rtTimer;
  const debouncedRT = () => { clearTimeout(_rtTimer); _rtTimer = setTimeout(() => { rebuildFilters(); renderTable(); }, 250); };
  _viewCleanup.add(() => clearTimeout(_rtTimer));
  const yearMS   = buildMultiSelect([], yearFilter,   'All Years',      debouncedRT, 'pay_years');
  const monthMS  = buildMultiSelect([], monthFilter,  'All Months',     debouncedRT, 'pay_months');
  const streamMS = buildMultiSelect([], streamFilter, 'All Streams',    debouncedRT, 'pay_streams');
  const propMS   = buildMultiSelect([], propFilter,   'All Properties', debouncedRT, 'pay_props');
  const typeMS   = buildMultiSelect([], typeFilter,   'All Types',      debouncedRT, 'pay_types');
  const sourceMS = buildMultiSelect([], sourceFilter, 'All Sources',    debouncedRT, 'pay_sources');
  const statusMS = buildMultiSelect([], statusFilter, 'All Statuses',   debouncedRT, 'pay_statuses');
  // Column show/hide. Reuses the multi-select: empty set = all columns visible.
  // A saved selection only ever stores "which columns to show" — so a column
  // added to HEADERS after a user already narrowed that selection (e.g. this
  // Owner column) is absent from their saved list and silently defaults to
  // hidden, even though they never chose to hide it. Track which labels
  // existed at last save so genuinely-new ones get grandfathered in as
  // visible instead of disappearing on anyone with a pre-existing selection.
  try {
    const knownRaw = localStorage.getItem('btf:pay_cols_known');
    const known = knownRaw ? new Set(JSON.parse(knownRaw)) : null;
    const savedRaw = localStorage.getItem('btf:pay_cols');
    const saved = savedRaw ? JSON.parse(savedRaw) : null;
    const allLabels = HEADERS.map(([label]) => label);
    if (Array.isArray(saved) && saved.length > 0) {
      // Columns introduced since the last recorded baseline. The very first
      // time this runs there's no baseline yet, so fall back to the specific
      // label introduced by this change — anyone with an existing narrowed
      // selection necessarily predates it.
      const newLabels = known ? allLabels.filter(l => !known.has(l)) : ['Owner'];
      const toAdd = newLabels.filter(l => !saved.includes(l));
      if (toAdd.length) {
        localStorage.setItem('btf:pay_cols', JSON.stringify([...saved, ...toAdd]));
      }
    }
    localStorage.setItem('btf:pay_cols_known', JSON.stringify(allLabels));
  } catch { /* localStorage unavailable/quota — falls back to normal behavior */ }

  const colMS = buildMultiSelect(
    HEADERS.map(([label]) => ({ value: label, label })),
    colVisible, 'Columns', () => renderTable(), 'pay_cols'
  );

  const rebuildFilters = () => {
    const allPayments = listActivePayments();
    const allProps    = listActive('properties');
    const ys = new Set(), ms = new Set(), strs = new Set(), ps = new Set(), ts = new Set(), srcs = new Set(), ss = new Set();
    for (const p of allPayments) {
      if (matchesExcept(p, 'year'))   { if (p.date?.slice(0, 4)) ys.add(p.date.slice(0, 4)); }
      if (matchesExcept(p, 'month'))  { if (p.date?.slice(5, 7)) ms.add(p.date.slice(5, 7)); }
      if (matchesExcept(p, 'stream')) { strs.add(p.stream || ''); }
      if (matchesExcept(p, 'prop'))   { if (p.propertyId) ps.add(p.propertyId); }
      if (matchesExcept(p, 'type'))   { ts.add(getPayType(p)); }
      if (matchesExcept(p, 'source')) { srcs.add(p.source || 'manual'); }
      if (matchesExcept(p, 'status')) { if (p.status) ss.add(p.status); }
    }
    yearMS.setItems([...ys].sort().reverse().map(y => ({ value: y, label: y })));
    monthMS.setItems([...ms].sort().map(m => ({ value: m, label: MONTH_LABELS[parseInt(m, 10) - 1] })));
    streamMS.setItems([...strs].filter(Boolean).sort().map(s => ({ value: s, label: STREAM_LABELS[s] || s })));
    propMS.setItems([...ps].map(id => allProps.find(pr => pr.id === id)).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name)).map(pr => ({ value: pr.id, label: pr.name })));
    typeMS.setItems([...ts].sort().map(t => ({ value: t, label: t })));
    sourceMS.setItems([...srcs].sort().map(s => ({ value: s, label: SOURCE_LABELS[s] || s })));
    statusMS.setItems([...ss].sort().map(s => { const m = STATUS_META[s] || { label: s, css: '' }; return { value: s, label: m.label, css: m.css }; }));
  };

  let selected = new Set();

  const deleteSelBtn = button('', { variant: 'danger', onClick: async () => {
    const count = selected.size;
    if (!count) return;
    const ok = await confirmDialog(`Delete ${count} payment(s)? This cannot be undone.`, { danger: true, okLabel: `Delete ${count}` });
    if (!ok) return;
    // Collect affected pending Airbnb bookings before deleting
    const affectedForecast = [];
    const payMap = new Map(listActivePayments().map(p => [p.id, p]));
    for (const id of [...selected]) {
      const p = payMap.get(id);
      if (p?.source === 'airbnb' && p?.status === 'pending' && p.airbnbKey) {
        const mk = (p.airbnbCheckIn || p.date || '').slice(0, 7);
        if (mk) affectedForecast.push({ propId: p.propertyId, monthKey: mk, bookingKey: p.airbnbKey });
      }
    }
    const refMap = buildReservationExpenseRefMap();
    runBatch(() => {
      for (const id of [...selected]) {
        const p = payMap.get(id);
        if (p) removeReservationExpenses(p, refMap);
        softDelete('payments', id);
      }
      for (const { propId, monthKey, bookingKey } of affectedForecast) {
        cancelAirbnbForecastEntry(propId, monthKey, bookingKey, { userInitiated: true });
      }
    });
    selected.clear();
    toast(`Deleted ${count} payment(s)`, 'success');
    renderTable();
  }});
  deleteSelBtn.style.display = 'none';

  const resetFiltersBtn = button('Reset Filters', { variant: 'sm ghost', onClick: () => { yearMS.reset(); monthMS.reset(); streamMS.reset(); propMS.reset(); typeMS.reset(); sourceMS.reset(); statusMS.reset(); rebuildFilters(); renderTable(); } });
  filterBar.appendChild(yearMS);
  filterBar.appendChild(monthMS);
  filterBar.appendChild(streamMS);
  filterBar.appendChild(propMS);
  filterBar.appendChild(typeMS);
  filterBar.appendChild(sourceMS);
  filterBar.appendChild(statusMS);
  filterBar.appendChild(colMS);
  filterBar.appendChild(resetFiltersBtn);
  filterBar.appendChild(el('div', { class: 'flex-1' }));
  filterBar.appendChild(deleteSelBtn);
  filterBar.appendChild(button('Import Airbnb CSV', { onClick: () => openCSVImport() }));
  // Exports exactly the rows the table currently shows (filters + search,
  // all pages); falls back to everything before the first render.
  let exportRows = null;
  filterBar.appendChild(button('Export CSV', { onClick: () => exportCSV(exportRows || listActivePayments()) }));
  filterBar.appendChild(button('+ Add Payment', { variant: 'primary', onClick: () => openPaymentForm() }));
  wrap.appendChild(filterBar);

  // Table declared before the search bar (but appended after) so the
  // "scroll columns" buttons below can reference it.
  const tableWrap = el('div', { class: 'table-wrap' });

  // Data-level search box (filters the whole dataset, not just the visible page)
  const searchWrap = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:8px' });
  const scrollLeftBtn  = button('‹ Columns', { variant: 'sm ghost' });
  const scrollRightBtn = button('Columns ›', { variant: 'sm ghost' });
  scrollLeftBtn.title  = 'Scroll the table left — this table has many columns; scroll to see the rest';
  scrollRightBtn.title = 'Scroll the table right — this table has many columns; scroll to see the rest';
  scrollLeftBtn.onclick  = () => tableWrap.scrollBy({ left: -360, behavior: 'smooth' });
  scrollRightBtn.onclick = () => tableWrap.scrollBy({ left: 360, behavior: 'smooth' });
  searchWrap.appendChild(el('div', { class: 'flex gap-4' }, scrollLeftBtn, scrollRightBtn));
  const searchInput = el('input', { type: 'search', class: 'input', placeholder: 'Filter payments…', style: 'max-width:220px;font-size:13px' });
  searchInput.value = _allPaySearch;
  searchWrap.appendChild(searchInput);
  wrap.appendChild(searchWrap);

  wrap.appendChild(tableWrap);

  const pagerWrap = el('div', { class: 'flex justify-between', style: 'align-items:center;margin-top:10px;flex-wrap:wrap;gap:8px' });
  wrap.appendChild(pagerWrap);

  let _searchTimer;
  searchInput.addEventListener('input', () => {
    clearTimeout(_searchTimer);
    _searchTimer = setTimeout(() => { _allPaySearch = searchInput.value.trim().toLowerCase(); _allPayPage = 0; renderTable(); }, 200);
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

  // Airbnb guest fee/tax settings — read once per render (see renderTable),
  // not once per row inside derive().
  let feePct = AIRBNB_GUEST_FEE_PCT, taxPct = AIRBNB_TAX_PCT;
  const loadFeeSettings = () => {
    const af = state.db.settings?.airbnb || {};
    feePct = af.guestFeePct != null ? af.guestFeePct : AIRBNB_GUEST_FEE_PCT;
    taxPct = af.taxPct      != null ? af.taxPct      : AIRBNB_TAX_PCT;
  };

  // Derive a payment's display + sort/search values once, reused by every consumer.
  const derive = (r) => {
    const prop  = byId('properties', r.propertyId);
    const sMeta = STATUS_META[r.status] || { label: r.status, css: '' };
    const rType = (r.source === 'airbnb' ? (r.airbnbType || r.type) : (r.type || '')).toLowerCase();
    const isAdjustment  = rType === 'resolution adjustment' || rType === 'adjustment';
    const isReservation = rType === 'reservation';
    // Amounts are shown exactly as stored, so the table and its Total agree
    // with every aggregate (which sums stored amounts). This used to force
    // adjustment rows negative for display only, while revenue totals
    // elsewhere added them as positive. Imports now store the CSV's true sign
    // (amountSigned); legacy adjustment rows imported before that were
    // stored unsigned, so their sign is unknown — flagged in the table.
    const signUnknown = r.source === 'airbnb' && isAdjustment && !r.amountSigned;
    const dispAmt   = r.amount;
    const dispGross = r.airbnbGrossEarnings != null ? r.airbnbGrossEarnings : null;
    const typeLabel = r.source === 'airbnb' ? (r.airbnbType || r.type || '-') : (r.type || '-');
    const source    = r.source || 'manual';
    const conf      = r.confirmationCode || r.airbnbRef || '';
    const guest     = r.guestName || (r.source === 'airbnb' ? (r.notes || '').split(' · ')[0] : (r.notes || ''));
    const eur       = toEUR(dispAmt, r.currency, r.date);
    // Estimated guest-facing price. The host CSV has no guest total, so we gross
    // up the host gross earnings by the configured guest service fee + tax.
    const guestBase = r.airbnbGrossEarnings != null ? r.airbnbGrossEarnings : r.amount;
    const nightsVal = isReservation && r.airbnbNights ? r.airbnbNights : null;
    // Booked under the host-only fee (13 Oct 2026 on) → no guest fee on top.
    const guestTotal = isReservation && guestBase != null
      ? Math.round(guestBase * (1 + ((bookingFeeModel(r) === 'host_only' ? 0 : feePct) + taxPct) / 100) * 100) / 100
      : null;
    const guestPerNight = guestTotal != null && nightsVal ? guestTotal / nightsVal : null;
    // The estimated service-fee + tax markup the guest pays on top of the host's gross.
    const guestFee = guestTotal != null && guestBase != null
      ? Math.round((guestTotal - guestBase) * 100) / 100
      : null;
    const ownerName = prop ? getPersonName(prop.owner) : '-';
    return {
      r, prop, sMeta, isReservation, dispAmt, dispGross, signUnknown,
      propName: prop?.name || '-', ownerName, typeLabel, source, statusLabel: sMeta.label, conf, guest, eur,
      serviceFee:  r.airbnbServiceFee  != null ? r.airbnbServiceFee  : null,
      cleaningFee: r.airbnbCleaningFee != null ? r.airbnbCleaningFee : null,
      checkIn:  r.airbnbCheckIn || '',
      checkOut: r.airbnbCheckOut || '',
      nights:   nightsVal,
      avgNight: isReservation ? (r.avgNightExclCleaning != null ? r.avgNightExclCleaning : (r.avgNightlyRate != null ? r.avgNightlyRate : null)) : null,
      avgGross: isReservation && r.avgGross != null ? r.avgGross : null,
      guestFee, guestTotal, guestPerNight,
      searchText: [fmtDate(r.date), prop?.name, ownerName, typeLabel, source, sMeta.label, conf, guest, r.currency].filter(Boolean).join(' ').toLowerCase()
    };
  };

  // Sort accessors, one per data column (matches the header order below).
  const colAccessors = [
    d => d.r.date, d => d.propName, d => d.ownerName, d => d.typeLabel, d => d.source, d => d.statusLabel,
    d => d.conf, d => d.guest,
    d => d.checkIn, d => d.checkOut, d => (d.nights ?? -Infinity),
    d => (d.dispGross ?? -Infinity), d => (d.serviceFee ?? -Infinity), d => (d.cleaningFee ?? -Infinity), d => d.eur, d => d.eur,
    d => (d.avgNight ?? -Infinity), d => (d.avgGross ?? -Infinity),
    d => (d.guestFee ?? -Infinity), d => (d.guestTotal ?? -Infinity), d => (d.guestPerNight ?? -Infinity),
    d => d.r.notes || ''
  ];

  // derive() output per payment record, reused across renders (page change,
  // sort, search, facet filters) until something it reads can have changed:
  // an edit to payments / properties (name, owner) / people (owner name) or
  // settings (FX), a reload/resync (db identity), the active-payments list
  // itself, or the guest fee/tax settings.
  let _derivedCache = null;
  const derivedFor = (pays) => {
    const stamp = dataStamp(['payments', 'properties', 'people']);
    const c = _derivedCache;
    if (!c || !sameDataStamp(c.stamp, stamp) || c.pays !== pays || c.feePct !== feePct || c.taxPct !== taxPct) {
      _derivedCache = { stamp, pays, feePct, taxPct, map: new Map() };
    }
    const map = _derivedCache.map;
    return r => {
      let d = map.get(r);
      if (!d) { d = derive(r); map.set(r, d); }
      return d;
    };
  };

  const renderTable = () => {
    selected.clear();
    syncDeleteBtn();
    tableWrap.innerHTML = '';
    pagerWrap.innerHTML = '';

    loadFeeSettings();
    const allPays = listActivePayments();
    const derivedOf = derivedFor(allPays);
    // 1. Facet filters
    let derived = allPays.filter(r => {
      // A materialized row is a frozen snapshot of a forecast that came
      // true — the real money is the 'paid' record it points at
      // (materializedPaymentId). Showing both by default renders the same
      // reservation/amount twice; only surface the historical row when the
      // user explicitly opts in via the status filter's "Sold" option.
      if (r.status === 'materialized' && !statusFilter.has('materialized')) return false;
      if (yearFilter.size > 0   && !(r.date && yearFilter.has(r.date.slice(0, 4))))  return false;
      if (monthFilter.size > 0  && !(r.date && monthFilter.has(r.date.slice(5, 7)))) return false;
      if (streamFilter.size > 0 && !streamFilter.has(r.stream || ''))                return false;
      if (propFilter.size > 0   && !propFilter.has(r.propertyId))                    return false;
      if (typeFilter.size > 0   && !typeFilter.has(getPayType(r)))                   return false;
      if (sourceFilter.size > 0 && !sourceFilter.has(r.source || 'manual'))          return false;
      if (statusFilter.size > 0 && !statusFilter.has(r.status))                      return false;
      return true;
    }).map(derivedOf);

    // 2. Text search (whole dataset)
    if (_allPaySearch) derived = derived.filter(d => d.searchText.includes(_allPaySearch));

    // 3. Sort (date desc by default, otherwise by clicked column)
    if (_allPaySortCol >= 0 && colAccessors[_allPaySortCol]) {
      const acc = colAccessors[_allPaySortCol], dir = _allPaySortDir;
      derived.sort((a, b) => {
        const av = acc(a), bv = acc(b);
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
        return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
      });
    } else {
      derived.sort((a, b) => (b.r.date || '').localeCompare(a.r.date || ''));
    }

    exportRows = derived.map(d => d.r);
    const total = derived.length;
    if (total === 0) {
      tableWrap.appendChild(el('div', { class: 'empty' }, _allPaySearch ? 'No payments match your search' : 'No payments match your filters'));
      return;
    }

    const totalEUR = derived.reduce((s, d) => s + d.eur, 0);

    // 4. Paginate
    const pageCount = Math.max(1, Math.ceil(total / _allPayPageSize));
    if (_allPayPage >= pageCount) _allPayPage = pageCount - 1;
    if (_allPayPage < 0) _allPayPage = 0;
    const startIdx = _allPayPage * _allPayPageSize;
    const pageRows = derived.slice(startIdx, startIdx + _allPayPageSize);

    // Frozen (sticky) leading columns — Property + Owner stay in view while
    // scrolling through the many financial columns. Offsets depend on which
    // of them are currently visible via the Columns picker.
    const propShown  = colShown(PROP_IDX);
    const ownerShown = colShown(OWNER_IDX);
    const frozenLeft = { chk: 0, [PROP_IDX]: CHK_W, [OWNER_IDX]: CHK_W + (propShown ? PROP_W : 0) };
    const lastFrozenKey = ownerShown ? OWNER_IDX : (propShown ? PROP_IDX : 'chk');
    const applyFrozen = (elm, key, width) => {
      elm.classList.add('frozen-col');
      elm.style.position = 'sticky';
      elm.style.left = frozenLeft[key] + 'px';
      if (width) { elm.style.width = width + 'px'; elm.style.maxWidth = width + 'px'; elm.style.overflow = 'hidden'; elm.style.textOverflow = 'ellipsis'; elm.style.whiteSpace = 'nowrap'; }
      if (key === lastFrozenKey) elm.classList.add('frozen-col-last');
    };

    const t = el('table', { class: 'table table-compact table-frozen' });
    const selectAllChk = el('input', { type: 'checkbox', style: 'cursor:pointer' });
    const htr = el('tr', {});
    const chkTh = el('th', { style: 'width:36px' }); chkTh.appendChild(selectAllChk);
    applyFrozen(chkTh, 'chk');
    htr.appendChild(chkTh);
    HEADERS.forEach(([label, cls], i) => {
      if (!colShown(i)) return;
      const th = mkTh({ label, right: cls === 'right', tip: COL_DESC[label] || '' });
      th.style.cursor = 'pointer';
      th.style.userSelect = 'none';
      if (i === PROP_IDX) applyFrozen(th, PROP_IDX, PROP_W);
      else if (i === OWNER_IDX) applyFrozen(th, OWNER_IDX, OWNER_W);
      const arr = el('span', { style: 'margin-left:4px;font-size:10px;opacity:' + (_allPaySortCol === i ? '1' : '0.4') },
        _allPaySortCol === i ? (_allPaySortDir > 0 ? ' ▲' : ' ▼') : ' ⇅');
      th.appendChild(arr);
      th.onclick = () => {
        if (_allPaySortCol === i) _allPaySortDir *= -1; else { _allPaySortCol = i; _allPaySortDir = 1; }
        _allPayPage = 0;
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
      const { r, sMeta } = d;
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
      applyFrozen(chkTd, 'chk');
      tr.appendChild(chkTd);
      const propTd = el('td', {}, d.propName);
      propTd.title = d.propName;
      // One cell per HEADERS entry, in the same order. Only visible columns are appended.
      const cells = [
        el('td', {}, fmtDate(r.date)),
        propTd,
        el('td', { class: 'muted' }, d.ownerName),
        el('td', {}, d.typeLabel),
        el('td', {}, el('span', { class: 'badge' }, d.source)),
        el('td', {}, el('span', { class: `badge ${sMeta.css}` }, d.statusLabel)),
        el('td', { class: 'muted', style: 'font-size:11px' }, d.conf),
        el('td', { class: 'muted', style: 'font-size:12px;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, d.guest),
        el('td', { class: 'right muted' }, d.checkIn ? fmtDate(d.checkIn) : ''),
        el('td', { class: 'right muted' }, d.checkOut ? fmtDate(d.checkOut) : ''),
        el('td', { class: 'right muted' }, d.nights != null ? String(d.nights) : ''),
        el('td', { class: 'right num muted' }, d.dispGross != null ? formatMoney(d.dispGross, r.currency, { maxFrac: 0 }) : ''),
        el('td', { class: 'right num muted' }, d.serviceFee  != null ? formatMoney(d.serviceFee,  r.currency, { maxFrac: 0 }) : ''),
        el('td', { class: 'right num muted' }, d.cleaningFee != null ? formatMoney(d.cleaningFee, r.currency, { maxFrac: 0 }) : ''),
        d.signUnknown
          ? el('td', { class: 'right num', title: 'Sign unknown — imported before signed amounts were supported; shown as stored (positive). Re-import the payouts CSV to correct.' },
              formatMoney(d.dispAmt, r.currency, { maxFrac: 0 }), el('span', { class: 'muted', style: 'margin-left:3px;font-size:10px;cursor:help' }, '±?'))
          : el('td', { class: 'right num' }, formatMoney(d.dispAmt, r.currency, { maxFrac: 0 })),
        el('td', { class: 'right num muted' }, r.currency === 'EUR' ? '' : formatEUR(d.eur)),
        el('td', { class: 'right num muted' }, d.avgNight != null ? formatMoney(d.avgNight, r.currency, { maxFrac: 0 }) : ''),
        el('td', { class: 'right num muted' }, d.avgGross != null ? formatMoney(d.avgGross, r.currency, { maxFrac: 0 }) : ''),
        el('td', { class: 'right num muted' }, d.guestFee != null ? formatMoney(d.guestFee, r.currency, { maxFrac: 0 }) : ''),
        el('td', { class: 'right num' }, d.guestTotal != null ? formatMoney(d.guestTotal, r.currency, { maxFrac: 0 }) : ''),
        el('td', { class: 'right num muted' }, d.guestPerNight != null ? formatMoney(d.guestPerNight, r.currency, { maxFrac: 0 }) : ''),
        (() => { const td = el('td', { class: 'muted', style: 'font-size:12px;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, r.notes || '—'); td.title = r.notes || ''; return td; })()
      ];
      if (propShown)  applyFrozen(propTd, PROP_IDX, PROP_W);
      if (ownerShown) applyFrozen(cells[OWNER_IDX], OWNER_IDX, OWNER_W);
      cells.forEach((td, i) => { if (colShown(i)) tr.appendChild(td); });
      const actions = el('td', { class: 'right' });
      actions.appendChild(button('Edit', { variant: 'sm ghost', onClick: () => openPaymentForm(r) }));
      actions.appendChild(button('Del', { variant: 'sm ghost', onClick: async () => {
        const ok = await confirmDialog('Delete this payment?', { danger: true, okLabel: 'Delete' });
        if (!ok) return;
        const isAirbnbPending = r.source === 'airbnb' && r.status === 'pending' && r.airbnbKey;
        const propId = r.propertyId;
        const monthKey = (r.airbnbCheckIn || r.date || '').slice(0, 7);
        removeReservationExpenses(r);
        softDelete('payments', r.id);
        if (isAirbnbPending && propId && monthKey) cancelAirbnbForecastEntry(propId, monthKey, r.airbnbKey, { userInitiated: true });
        toast('Deleted', 'success');
        renderTable();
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

    const totalRowSpan = el('span', { style: 'display:inline-flex;align-items:center;gap:4px' },
      'Total: ', el('strong', { class: 'num' }, formatEUR(totalEUR)));
    totalRowSpan.appendChild(mkExplainButton({
      title: 'All Payments — Total',
      formula: 'Σ (EUR-converted stored amount) across every payment row currently passing your filters/search — not just the current page',
      inputs: [
        { label: 'Payments included', value: String(total) },
        { label: 'Total (EUR)', value: formatEUR(totalEUR) }
      ],
      note: 'Excludes materialized ("Sold") rows unless the Status filter explicitly includes them, since a materialized row is a frozen snapshot of a forecast that came true and would otherwise double-count the "Paid" record it points at.',
      source: 'js/modules/payments.js buildAllPayments() renderTable() — totalEUR = derived.reduce((s,d)=>s+d.eur,0)'
    }));
    tableWrap.appendChild(el('div', { class: 'flex justify-between table-footer', style: 'padding:14px 16px;border-top:1px solid var(--border);font-size:13px' },
      el('span', { class: 'muted' }, `${total} payment(s)`),
      totalRowSpan
    ));

    // Pagination controls
    const endIdx = Math.min(startIdx + _allPayPageSize, total);
    const prevBtn = button('‹ Prev', { variant: 'sm ghost', onClick: () => { if (_allPayPage > 0) { _allPayPage--; renderTable(); } } });
    const nextBtn = button('Next ›', { variant: 'sm ghost', onClick: () => { if (_allPayPage < pageCount - 1) { _allPayPage++; renderTable(); } } });
    prevBtn.disabled = _allPayPage === 0;
    nextBtn.disabled = _allPayPage >= pageCount - 1;
    const sizeSel = select(PAGE_SIZES.map(n => ({ value: String(n), label: `${n} / page` })), String(_allPayPageSize));
    sizeSel.style.maxWidth = '120px';
    sizeSel.onchange = () => { _allPayPageSize = Number(sizeSel.value); _allPayPage = 0; renderTable(); };
    pagerWrap.appendChild(el('span', { class: 'muted', style: 'font-size:13px' }, `Showing ${startIdx + 1}–${endIdx} of ${total}`));
    pagerWrap.appendChild(el('div', { class: 'flex gap-8', style: 'align-items:center;flex-wrap:wrap' },
      sizeSel, prevBtn, el('span', { style: 'font-size:13px' }, `Page ${_allPayPage + 1} / ${pageCount}`), nextBtn
    ));
  };

  rebuildFilters();
  requestAnimationFrame(() => renderTable());
  return () => { rebuildFilters(); renderTable(); };
}

// Turns N schedule entries (from generatePaymentSchedule) into real, paid
// payment records in one batch — shared by the single "Mark Paid" button
// below and by tenants.js's "mark this backfilled lease as paid" prompt.
// Both callers decide "unpaid" from a schedule snapshot taken before an
// intervening await (a comment-prompt modal, a confirm dialog) — re-check
// against the current data right here so a month that got paid in the
// meantime doesn't silently get a second "paid" payment record.
// Returns { created, skipped } — skipped entries already had a paid payment
// for that property + month and were left untouched.
export function recordRentPaymentsBulk(prop, entries) {
  const created = [];
  const skipped = [];
  // "Already paid" per the CURRENT schedule (same rent-month and tenant
  // matching the schedule itself uses), keyed month|tenant so a hand-over
  // month's second part-month can still be recorded.
  const key = e => `${e.monthKey}|${e.tenantId || ''}`;
  const paidKeys = new Set(generatePaymentSchedule(prop).filter(e => e.paid).map(key));
  runBatch(() => {
    for (const entry of entries) {
      if (paidKeys.has(key(entry))) { skipped.push(entry); continue; }
      const pay = {
        id: newId('pay'),
        propertyId: prop.id,
        tenantId: entry.tenantId || null,
        amount: entry.outstanding || entry.amount, // only what is still owed
        currency: entry.currency,
        date: entry.date,
        type: 'rental',
        status: 'paid',
        source: 'manual',
        stream: 'long_term_rental',
        rentMonth: entry.monthKey, // the month it settles, whatever date it's paid on
        notes: `Rent ${entry.monthKey}`
      };
      upsert('payments', pay);
      created.push(pay);
      paidKeys.add(key(entry));
    }
  });
  return { created, skipped };
}

// "Collected by" fields: us (default) or a vendor who collected the rent in
// cash and kept it against their own costs — then the vendor's cost is booked
// as a linked expense (setVendorCollection). `payment` gives the current
// link (if any); getAmount() the payment amount the vendor's share defaults
// to. read() → null (collected by us) or { vendorId, category, amount }.
function buildVendorCollectionFields(payment, getAmount) {
  const vendors = listActive('vendors').slice().sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const linked = payment?.linkedExpenseId ? byId('expenses', payment.linkedExpenseId) : null;
  const byS = select([{ value: '', label: 'Us (bank transfer / paid to us)' }, ...vendors.map(v => ({ value: v.id, label: `A vendor: ${v.name}` }))],
    payment?.collectedByVendorId || '');
  const catS = select(Object.entries(EXPENSE_CATEGORIES).map(([v, m]) => ({ value: v, label: m.label })),
    linked?.category || (payment?.collectedByVendorId ? vendorUsualCategory(payment.collectedByVendorId) : 'maintenance'));
  const amtI = input({ type: 'number', min: 0, step: 0.01, value: linked ? linked.amount : (getAmount() || 0) });
  // The property the vendor's cost belongs to — e.g. renovation on another
  // flat — defaulting to the rent's own property.
  const props = listActive('properties').slice().sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const costPropS = select([...props.map(p => ({ value: p.id, label: p.name })), { value: '', label: 'Company (no specific property)' }],
    linked ? (linked.propertyId || '') : (payment?.propertyId || ''));
  let amtTouched = !!linked;
  let costPropTouched = false;
  amtI.addEventListener('input', () => { amtTouched = true; });
  const hint = el('div', { style: 'font-size:11px;color:var(--text-muted);margin:-4px 0 6px' });
  const detail = el('div', {},
    el('div', { class: 'form-row horizontal' }, formRow('Expense category', catS), formRow('Amount the vendor kept', amtI)),
    formRow('Expense for property', costPropS),
    hint);
  const sync = () => {
    detail.style.display = byS.value ? '' : 'none';
    if (!amtTouched) amtI.value = getAmount() || 0;
    const kept = Number(amtI.value) || 0, rent = Number(getAmount()) || 0;
    hint.textContent = byS.value
      ? `Books a ${EXPENSE_CATEGORIES[catS.value]?.label || catS.value} expense for this vendor on ${costPropS.value ? (byId('properties', costPropS.value)?.name || 'that property') : 'the company'}, linked to this payment.` +
        (rent && kept < rent ? ` The other ${(rent - kept).toFixed(2)} stays owed to you by the vendor.` : '') +
        (rent && kept > rent ? ' That is more than the rent collected — check the amount.' : '')
      : '';
  };
  byS.addEventListener('change', () => { if (byS.value && !linked) catS.value = vendorUsualCategory(byS.value); sync(); });
  catS.addEventListener('change', sync);
  amtI.addEventListener('input', sync);
  costPropS.addEventListener('change', () => { costPropTouched = true; sync(); });
  sync();
  return {
    el: el('div', {}, formRow('Collected by', byS), detail),
    sync,
    read: () => byS.value ? { vendorId: byS.value, category: catS.value, amount: Number(amtI.value) || 0, propertyId: costPropS.value } : null,
    // The payment form's property changed: an untouched, unlinked cost
    // property follows it.
    setDefaultProperty: id => { if (!linked && !costPropTouched) costPropS.value = id || ''; }
  };
}

// Opens a small "payment details" modal after a payment is marked paid:
// an optional comment and who collected the rent. Resolves to
// { comment, collection } or null if the user skips/closes.
function promptForPaymentDetails(payment) {
  return new Promise(resolve => {
    let resolved = false;
    const settle = v => { if (!resolved) { resolved = true; resolve(v); } };
    const notesI = textarea({ placeholder: 'Optional comment about this payment...' });
    const coll = buildVendorCollectionFields(payment, () => payment.amount);
    const skipBtn = button('Skip', { variant: 'ghost' });
    const saveBtn = button('Save', { variant: 'primary' });
    const { close } = openModal({
      title: 'Payment details',
      body: el('div', {}, coll.el, formRow('Comment', notesI)),
      footer: [skipBtn, saveBtn],
      onClose: () => settle(null)
    });
    skipBtn.onclick = () => { close(); settle(null); };
    saveBtn.onclick = () => { close(); settle({ comment: notesI.value.trim(), collection: coll.read() }); };
  });
}

// Set or change who collected a paid payment (the Rent Schedule's
// "Collected by" button): same fields as the payment form's section.
function openCollectedByModal(payment, onDone) {
  const coll = buildVendorCollectionFields(payment, () => payment.amount);
  const saveBtn = button('Save', { variant: 'primary' });
  const { close } = openModal({
    title: `Collected by — ${byId('properties', payment.propertyId)?.name || ''} ${payment.rentMonth || (payment.date || '').slice(0, 7)}`,
    body: coll.el,
    footer: [button('Cancel', { variant: 'ghost', onClick: () => close() }), saveBtn]
  });
  saveBtn.onclick = () => {
    const c = coll.read();
    const exp = setVendorCollection(payment.id, c);
    toast(exp ? `Expense booked for ${exp.vendor || 'the vendor'}: ${formatMoney(exp.amount, exp.currency)}` : 'Collected by us — no vendor expense', 'success', 5000);
    close();
    if (onDone) onDone();
  };
}

async function recordRentPayment(prop, entry, onDone) {
  const { created: [created] } = recordRentPaymentsBulk(prop, [entry]);
  if (!created) {
    toast(`A paid rent payment already exists for ${entry.monthKey} — skipped`, 'warning');
    if (onDone) onDone();
    return;
  }
  toast('Payment recorded', 'success');
  if (onDone) onDone();
  const details = await promptForPaymentDetails(created);
  if (!details) return;
  if (details.comment) {
    upsert('payments', { ...byId('payments', created.id), notes: details.comment });
    const shown = details.comment.length > 120 ? details.comment.slice(0, 117) + '…' : details.comment;
    toast(`Comment saved: "${shown}"`, 'success', 5000);
  }
  if (details.collection) {
    const exp = setVendorCollection(created.id, details.collection);
    if (exp) toast(`Expense booked for ${exp.vendor || 'the vendor'}: ${formatMoney(exp.amount, exp.currency)}`, 'success', 5000);
  }
  if (onDone) onDone();
}

function buildScheduleSection(wrap) {
  const allLtProps = (listActive('properties')).filter(p => p.type === 'long_term');
  if (allLtProps.length === 0) {
    wrap.appendChild(el('div', { class: 'empty' }, 'No long-term rental properties configured'));
    return;
  }

  const MONTH_LABELS_S = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const SCHED_STATUS = {
    paid:           { label: 'Paid',           css: 'success' },
    overdue:        { label: 'Overdue',         css: 'danger'  },
    'due-this-month': { label: 'Due This Month', css: 'warning' },
    upcoming:       { label: 'Upcoming',        css: ''        }
  };

  const yearFilter   = new Set();
  const monthFilter  = new Set();
  const ownerFilter  = new Set();
  const propFilter   = new Set();
  const statusFilter = new Set();

  let _schedTimer;
  const debouncedRender = () => { clearTimeout(_schedTimer); _schedTimer = setTimeout(render, 150); };
  _viewCleanup.add(() => clearTimeout(_schedTimer));

  const yearMS   = buildMultiSelect([], yearFilter,   'All Years',      debouncedRender, 'sched_years');
  const monthMS  = buildMultiSelect([], monthFilter,  'All Months',     debouncedRender, 'sched_months');
  const ownerMS  = buildMultiSelect([], ownerFilter,  'All Owners',     debouncedRender, 'sched_owners');
  const propMS   = buildMultiSelect([], propFilter,   'All Properties', debouncedRender, 'sched_props');
  const statusMS = buildMultiSelect([], statusFilter, 'All Statuses',   debouncedRender, 'sched_statuses');

  const showUnpaidOnly = el('label', { class: 'flex gap-8', style: 'align-items:center;cursor:pointer;font-size:13px' });
  const unpaidChk = el('input', { type: 'checkbox' });
  showUnpaidOnly.appendChild(unpaidChk);
  showUnpaidOnly.appendChild(document.createTextNode('Unpaid only'));

  const bar = el('div', { class: 'flex gap-8 mb-16', style: 'align-items:center;flex-wrap:wrap' });
  bar.appendChild(yearMS);
  bar.appendChild(monthMS);
  bar.appendChild(ownerMS);
  bar.appendChild(propMS);
  bar.appendChild(statusMS);
  bar.appendChild(button('Reset Filters', { variant: 'sm ghost', onClick: () => { yearMS.reset(); monthMS.reset(); ownerMS.reset(); propMS.reset(); statusMS.reset(); render(); } }));
  bar.appendChild(el('div', { class: 'flex-1' }));
  bar.appendChild(showUnpaidOnly);
  wrap.appendChild(bar);

  const kpiRow = el('div', { class: 'grid grid-4 mb-16' });
  wrap.appendChild(kpiRow);

  // One row per property per month across the whole lease history, so this
  // grows without bound — data-level paging (attachDataTable): sort + search
  // run on the row objects and only the visible 200 rows (+ "Show more")
  // become DOM. Each render() rebuilds the search box + table inside this
  // host; sort, search and how far the user has paged persist across renders.
  const schedHost = el('div');
  wrap.appendChild(schedHost);
  let schedShown = 200;

  // Selection lives here as payment ids (never read back from DOM
  // checkboxes), so rows paged out or hidden by the search box stay selected
  // and bulk delete acts on exactly this set.
  let selected = new Set();

  const syncDeleteBtn = () => {
    if (selected.size > 0) {
      deleteSelBtn.textContent = `Delete ${selected.size} Selected`;
      deleteSelBtn.style.display = 'inline-flex';
    } else {
      deleteSelBtn.style.display = 'none';
    }
  };

  const getSchedStatus = (s, thisMonthKey) =>
    s.paid ? 'paid' : s.overdue ? 'overdue' : s.monthKey === thisMonthKey ? 'due-this-month' : 'upcoming';

  const rebuildSchedFilters = (allEntries, thisMonthKey) => {
    const matchesExcept = (e, skip) => {
      const st = getSchedStatus(e, thisMonthKey);
      if (skip !== 'year'   && yearFilter.size   > 0 && !yearFilter.has(e.monthKey.slice(0, 4)))  return false;
      if (skip !== 'month'  && monthFilter.size  > 0 && !monthFilter.has(e.monthKey.slice(5, 7))) return false;
      if (skip !== 'owner'  && ownerFilter.size  > 0 && !ownerFilter.has(e.prop.owner))           return false;
      if (skip !== 'prop'   && propFilter.size   > 0 && !propFilter.has(e.propId))                return false;
      if (skip !== 'status' && statusFilter.size > 0 && !statusFilter.has(st))                    return false;
      return true;
    };
    const ys = new Set(), ms = new Set(), os = new Set(), ps = new Set(), ss = new Set();
    for (const e of allEntries) {
      if (matchesExcept(e, 'year'))   ys.add(e.monthKey.slice(0, 4));
      if (matchesExcept(e, 'month'))  ms.add(e.monthKey.slice(5, 7));
      if (matchesExcept(e, 'owner'))  os.add(e.prop.owner);
      if (matchesExcept(e, 'prop'))   ps.add(e.propId);
      if (matchesExcept(e, 'status')) ss.add(getSchedStatus(e, thisMonthKey));
    }
    yearMS.setItems([...ys].sort().reverse().map(y => ({ value: y, label: y })));
    monthMS.setItems([...ms].sort().map(m => ({ value: m, label: MONTH_LABELS_S[parseInt(m, 10) - 1] })));
    // Owner options built from all known people owners, filtered to those present in visible entries
    ownerMS.setItems(getPeopleOwners({ includeBoth: false }).filter(o => os.has(o.value)));
    // Property options: only properties whose owner matches the current owner filter (interdependent)
    propMS.setItems(allLtProps.filter(p => ps.has(p.id)).sort((a, b) => a.name.localeCompare(b.name)).map(p => ({ value: p.id, label: p.name })));
    statusMS.setItems([...ss].sort().map(s => { const m = SCHED_STATUS[s] || { label: s, css: '' }; return { value: s, label: m.label, css: m.css }; }));
  };

  const render = () => {
    selected.clear();
    syncDeleteBtn();

    const now = new Date();
    const thisMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    // Collect all schedule entries from all LT properties
    const allEntries = [];
    for (const prop of allLtProps) {
      for (const e of generatePaymentSchedule(prop)) {
        allEntries.push({ ...e, prop, propId: prop.id });
      }
    }

    rebuildSchedFilters(allEntries, thisMonthKey);

    // Apply filters
    let rows = allEntries;
    if (yearFilter.size   > 0) rows = rows.filter(e => yearFilter.has(e.monthKey.slice(0, 4)));
    if (monthFilter.size  > 0) rows = rows.filter(e => monthFilter.has(e.monthKey.slice(5, 7)));
    if (ownerFilter.size  > 0) rows = rows.filter(e => ownerFilter.has(e.prop.owner));
    if (propFilter.size   > 0) rows = rows.filter(e => propFilter.has(e.propId));
    if (statusFilter.size > 0) rows = rows.filter(e => statusFilter.has(getSchedStatus(e, thisMonthKey)));
    if (unpaidChk.checked) rows = rows.filter(s => !s.paid);
    rows.sort((a, b) => a.date.localeCompare(b.date));

    // KPI cards computed from ALL entries (not filtered) for accurate global view
    const paidThisYear = allEntries.filter(e => e.paid && e.monthKey.startsWith(String(now.getFullYear())));
    const overdueAll   = allEntries.filter(e => e.overdue);
    const upcomingAll  = allEntries.filter(e => !e.paid && !e.overdue);
    const next         = [...upcomingAll].sort((a, b) => a.date.localeCompare(b.date))[0];
    // Calendar-day difference: new Date('YYYY-MM-DD') is UTC midnight, so
    // comparing it with the local "now" was off by up to a day.
    const daysToNext   = next ? diffDaysYmd(todayYmd(), next.date) : null;

    const tenants = listActive('tenants');
    const tenantById = new Map(tenants.map(t => [t.id, t]));
    kpiRow.innerHTML = '';
    kpiRow.appendChild(kpiCard('Paid This Year', String(paidThisYear.length), formatEUR(paidThisYear.reduce((s, e) => s + e.amountEUR, 0)), 'success',
      paidThisYear.length ? () => openSchedByProperty(`Paid This Year — ${now.getFullYear()} by Property`, paidThisYear) : null, {
        title: 'Paid This Year',
        formula: `Count of scheduled rent entries where paid = true and month starts with "${now.getFullYear()}"; € total = Σ amountEUR of those entries`,
        inputs: [
          { label: 'Entries paid this year', value: String(paidThisYear.length) },
          { label: 'Sum (EUR)', value: formatEUR(paidThisYear.reduce((s, e) => s + e.amountEUR, 0)) }
        ],
        note: 'An entry is "paid" when a matching payments record with status=paid exists for that property/month — see _scheduleSegment\'s paidPayment lookup.',
        source: 'js/core/data.js:715-717 _scheduleSegment() (paid flag); js/modules/payments.js:728 buildScheduleSection()'
      }));
    kpiRow.appendChild(kpiCard('Overdue', String(overdueAll.length), overdueAll.length ? formatEUR(overdueAll.reduce((s, e) => s + (e.outstandingEUR ?? e.amountEUR), 0)) : '—', overdueAll.length ? 'danger' : '',
      overdueAll.length ? () => openSchedOverdue('Overdue Rent — Worst First', overdueAll) : null, {
        title: 'Overdue',
        formula: 'Count of scheduled rent entries where paid = false and the due date has already passed; € total = Σ amountEUR of those entries',
        inputs: [
          { label: 'Overdue entries', value: String(overdueAll.length) },
          { label: 'Sum (EUR)', value: overdueAll.length ? formatEUR(overdueAll.reduce((s, e) => s + (e.outstandingEUR ?? e.amountEUR), 0)) : '€0' }
        ],
        source: 'js/core/data.js:729 _scheduleSegment() — overdue = !paid && dueDate < now; js/modules/payments.js:729 buildScheduleSection()'
      }));
    kpiRow.appendChild(kpiCard('Upcoming', String(upcomingAll.length), upcomingAll.length ? formatEUR(upcomingAll.reduce((s, e) => s + (e.outstandingEUR ?? e.amountEUR), 0)) : '—', '',
      upcomingAll.length ? () => openSchedByMonth('Upcoming Rent by Month', upcomingAll) : null, {
        title: 'Upcoming',
        formula: 'Count of scheduled rent entries where paid = false and overdue = false (includes entries due later this month); € total = Σ amountEUR of those entries',
        inputs: [
          { label: 'Upcoming entries', value: String(upcomingAll.length) },
          { label: 'Sum (EUR)', value: upcomingAll.length ? formatEUR(upcomingAll.reduce((s, e) => s + (e.outstandingEUR ?? e.amountEUR), 0)) : '€0' }
        ],
        source: 'js/modules/payments.js:730 buildScheduleSection()'
      }));
    kpiRow.appendChild(kpiCard('Next Due', next ? fmtDate(next.date) : '—', daysToNext !== null ? (daysToNext <= 0 ? 'Today!' : daysToNext === 1 ? 'Tomorrow' : `In ${daysToNext} days`) : '—', daysToNext !== null && daysToNext <= 3 ? 'warning' : '',
      next ? () => openSchedNextDue(`Next Due — ${fmtDate(next.date)}`, upcomingAll.filter(e => e.date === next.date)) : null, next ? {
        title: 'Next Due',
        formula: 'Earliest entry among "Upcoming", sorted by due date ascending; days shown = ceil((due date − today) ÷ 1 day)',
        inputs: [
          { label: 'Due date', value: fmtDate(next.date) },
          { label: 'Days from today', value: String(daysToNext) },
          { label: 'Property', value: next.prop.name }
        ],
        source: 'js/modules/payments.js:731-732 buildScheduleSection()'
      } : null));

    schedHost.innerHTML = '';
    const tableWrap = el('div', { class: 'table-wrap' });
    schedHost.appendChild(tableWrap);
    if (rows.length === 0) { tableWrap.appendChild(el('div', { class: 'empty' }, 'No entries match your filters')); return; }

    const t = el('table', { class: 'table' });
    // Rows that carry a payment record (selectable), in `rows` order.
    const selRows = rows.filter(s => !!s.linkedPaymentId);
    const hasSelectable = selRows.length > 0;
    const selectAllChk = el('input', { type: 'checkbox', style: 'cursor:pointer' });
    const htr = el('tr');
    const chkTh = el('th', { style: 'width:36px' });
    if (hasSelectable) chkTh.appendChild(selectAllChk);
    htr.appendChild(chkTh);
    const SCHED_HEADERS = [
      { label: 'Property', tip: 'Long-term rental property this scheduled rent entry belongs to.' },
      { label: 'Owner', tip: 'Which partner owns this property.' },
      { label: 'Tenant', tip: 'Tenant on the active lease for this month (falls back to the property\'s stored tenant name if no tenant record matches).' },
      { label: 'Due Date', tip: 'Exact date rent is due this month, based on the lease\'s payment-day-of-month.' },
      { label: 'Month', tip: 'Calendar month (YYYY-MM) this scheduled entry covers.' },
      { label: 'Amount', right: true, tip: 'Monthly rent amount from the tenant\'s lease, in the lease currency.' },
      { label: 'Cur.', tip: 'Currency the lease amount is denominated in.' },
      { label: 'Status', tip: 'Paid (a matching payment record exists), Overdue (past due date and unpaid), Due this month, or Upcoming.' },
      { label: 'Comment', tip: 'Free-text note on the linked payment record, if one exists.' },
      { label: '' }
    ];
    SCHED_HEADERS.forEach(col => htr.appendChild(mkTh(col)));
    const thead = el('thead'); thead.appendChild(htr); t.appendChild(thead);

    // Rows currently in inline-edit mode (rendered or not) — Edit on another
    // row cancels them, wherever they are.
    const editingRows = new Set();
    const closeOtherEdits = () => {
      for (const r of [...editingRows]) r.dispatchEvent(new CustomEvent('cancel-edit'));
    };
    // Every live row checkbox, by payment id — so select-all / a toggle can
    // update rows already built (rendered or paged out) without a rebuild.
    const chkEls = new Map();
    // Rows select-all acts on: the filtered rows that also match the search
    // box (kept current by attachDataTable's onFilter). Select-all used to
    // pick rows the search hid too, so "search Flat A → select all → Delete"
    // also deleted other properties' payments.
    let selScope = selRows;
    const syncSelectAll = () => {
      let n = 0;
      for (const s of selScope) if (selected.has(s.linkedPaymentId)) n++;
      selectAllChk.indeterminate = n > 0 && n < selScope.length;
      selectAllChk.checked = selScope.length > 0 && n === selScope.length;
    };

    const schedStatusLabel = (s, isThisMonth) => s.paid ? 'Paid' : s.overdue ? 'Overdue' : isThisMonth ? 'Due this month' : 'Upcoming';
    const linkedNotes = s => (s.linkedPaymentId ? byId('payments', s.linkedPaymentId) : null)?.notes || '—';
    // Each cell's text exactly as the view row renders it (td.textContent) —
    // attachDataTable sorts on cells[col].trim() and searches their
    // concatenation, the same text the DOM sorter/filter used to read.
    const cells = s => {
      const tenantObj = s.tenantId ? tenantById.get(s.tenantId) : null;
      return [
        '',
        s.prop.name,
        getPersonName(s.prop.owner),
        tenantObj?.name || s.prop.tenantName || '—',
        fmtDate(s.date),
        s.monthKey,
        formatMoney(s.amount, s.currency, { maxFrac: 0 }),
        s.currency,
        schedStatusLabel(s, s.monthKey === thisMonthKey),
        linkedNotes(s),
        (s.paid ? '' : 'Mark Paid') + 'Edit' + (s.linkedPaymentId ? 'Delete' : '')
      ];
    };

    const renderRow = (s) => {
      const { prop } = s;
      const isThisMonth = s.monthKey === thisMonthKey;
      const tr = el('tr');
      let rowChk = null;
      const dropRowChk = () => {
        if (rowChk) chkEls.get(s.linkedPaymentId)?.delete(rowChk);
        rowChk = null;
      };

      const renderViewRow = () => {
        tr.innerHTML = '';
        tr.classList.remove('row-editing');
        editingRows.delete(tr);
        dropRowChk();
        tr.style.background = isThisMonth && !s.paid ? 'rgba(99,102,241,0.04)' : '';

        const chkTd = el('td', { style: 'width:36px' });
        if (s.linkedPaymentId) {
          const chk = el('input', { type: 'checkbox', style: 'cursor:pointer' });
          chk.checked = selected.has(s.linkedPaymentId);
          chk.onchange = () => {
            if (chk.checked) selected.add(s.linkedPaymentId); else selected.delete(s.linkedPaymentId);
            for (const c of chkEls.get(s.linkedPaymentId) || []) c.checked = chk.checked;
            syncSelectAll();
            syncDeleteBtn();
          };
          rowChk = chk;
          let set = chkEls.get(s.linkedPaymentId);
          if (!set) { set = new Set(); chkEls.set(s.linkedPaymentId, set); }
          set.add(chk);
          chkTd.appendChild(chk);
        }
        tr.appendChild(chkTd);
        tr.appendChild(el('td', { class: 'muted', style: 'font-size:12px' }, prop.name));
        tr.appendChild(el('td', { class: 'muted', style: 'font-size:12px' }, getPersonName(prop.owner)));
        const tenantObj = s.tenantId ? tenantById.get(s.tenantId) : null;
        tr.appendChild(el('td', { class: 'muted', style: 'font-size:12px' }, tenantObj?.name || prop.tenantName || '—'));
        tr.appendChild(el('td', {}, fmtDate(s.date)));
        tr.appendChild(el('td', { class: 'muted' }, s.monthKey));
        tr.appendChild(el('td', { class: 'right num' }, formatMoney(s.amount, s.currency, { maxFrac: 0 }),
          s.outstanding && s.outstanding < s.amount ? el('div', { class: 'muted', style: 'font-size:11px' }, `${formatMoney(s.outstanding, s.currency, { maxFrac: 0 })} still owed`) : null));
        tr.appendChild(el('td', { class: 'muted', style: 'font-size:12px' }, s.currency));
        tr.appendChild(el('td', {},
          s.paid ? el('span', { class: 'badge success' }, 'Paid')
          : s.overdue ? el('span', { class: 'badge danger' }, 'Overdue')
          : isThisMonth ? el('span', { class: 'badge warning' }, 'Due this month')
          : el('span', { class: 'badge' }, 'Upcoming')
        ));
        tr.appendChild(el('td', { class: 'muted', style: 'font-size:12px;max-width:180px;overflow:hidden;text-overflow:ellipsis' }, linkedNotes(s)));
        const td = el('td', { class: 'right', style: 'white-space:nowrap' });
        if (!s.paid) {
          td.appendChild(button('Mark Paid', { variant: 'sm primary', onClick: () => recordRentPayment(prop, s, render) }));
        }
        td.appendChild(button('Edit', { variant: 'sm ghost', onClick: () => { closeOtherEdits(); renderEditRow(); } }));
        // Paid rent: who collected it (us, or a vendor who kept it for their costs).
        const paidPay = s.paid && s.linkedPaymentId ? byId('payments', s.linkedPaymentId) : null;
        if (paidPay) {
          const vend = paidPay.collectedByVendorId ? byId('vendors', paidPay.collectedByVendorId) : null;
          td.appendChild(button(vend ? `Collected by ${vend.name}` : 'Collected by…', {
            variant: 'sm ghost', onClick: () => openCollectedByModal(paidPay, render)
          }));
        }
        if (s.linkedPaymentId) {
          td.appendChild(button('Delete', { variant: 'sm danger', onClick: async () => {
            const ok = await confirmDialog('Delete this payment record? This cannot be undone.', { danger: true, okLabel: 'Delete' });
            if (!ok) return;
            deletePayment(s.linkedPaymentId);
            toast('Payment record deleted', 'success');
            render();
          }}));
        }
        tr.appendChild(td);
      };

      const renderEditRow = () => {
        tr.innerHTML = '';
        tr.classList.add('row-editing');
        editingRows.add(tr);
        dropRowChk();
        tr.style.background = '';

        tr.appendChild(el('td', {})); // checkbox placeholder
        tr.appendChild(el('td', { class: 'muted', style: 'font-size:12px' }, prop.name)); // property read-only
        tr.appendChild(el('td', { class: 'muted', style: 'font-size:12px' }, getPersonName(prop.owner))); // owner read-only
        tr.appendChild(el('td', {})); // tenant placeholder

        const linked = s.linkedPaymentId ? byId('payments', s.linkedPaymentId) || null : null;

        const dateI = el('input', { type: 'date', class: 'input', value: linked?.date || s.date, style: 'min-width:130px;width:100%' });
        const amtI  = el('input', { type: 'number', class: 'input', value: String(linked?.amount ?? s.amount), min: '0', step: '0.01', style: 'min-width:80px;width:100%' });
        const curS  = el('select', { class: 'select', style: 'width:100%' });
        for (const c of CURRENCIES) {
          const o = el('option', { value: c }, c);
          if (c === (linked?.currency || s.currency)) o.selected = true;
          curS.appendChild(o);
        }

        const statusOpts = [{ value: 'paid', label: 'Paid' }, { value: 'pending', label: 'Pending' }];
        if (s.linkedPaymentId) statusOpts.push({ value: 'revert', label: 'Revert to Scheduled' });
        const currentStatus = linked?.status === 'paid' ? 'paid' : 'pending';
        const statusS = el('select', { class: 'select', style: 'width:100%' });
        for (const o of statusOpts) {
          const opt = el('option', { value: o.value }, o.label);
          if (o.value === currentStatus) opt.selected = true;
          statusS.appendChild(opt);
        }

        const notesI = el('input', { type: 'text', class: 'input', value: linked?.notes || `Rent ${s.monthKey}`, placeholder: 'Notes', style: 'width:100%' });

        // `{ once: true }` — renderEditRow() re-adds this listener on the same
        // persistent `tr` every time Edit is clicked, and without `once` each
        // Edit→Cancel cycle left the previous listener behind, accumulating
        // indefinitely (harmless in effect since renderViewRow is idempotent,
        // but a genuine unbounded leak).
        tr.addEventListener('cancel-edit', renderViewRow, { once: true });

        const saveBtn = button('Save', { variant: 'sm primary', onClick: () => {
          const newDate  = dateI.value, newAmt = Number(amtI.value), newCur = curS.value;
          // Only fall back to the auto-generated label for a brand-new record
          // (no `linked` yet) — an existing payment's comment can be cleared
          // to genuinely empty instead of silently reverting to the default.
          const newStat  = statusS.value, newNotes = notesI.value.trim() || (linked ? '' : `Rent ${s.monthKey}`);
          if (!newDate) { toast('Date is required', 'danger'); return; }
          if (newAmt <= 0) { toast('Amount must be greater than zero', 'danger'); return; }
          if (newStat === 'revert') {
            if (s.linkedPaymentId) deletePayment(s.linkedPaymentId);
            toast('Payment record removed — row reverted to scheduled state', 'success');
          } else {
            const pay = linked ? { ...linked } : {
              id: newId('pay'), propertyId: prop.id, tenantId: s.tenantId || null,
              stream: 'long_term_rental', source: 'manual', type: 'rental'
            };
            // rentMonth pins it to this schedule row's month even if the date moves.
            Object.assign(pay, { amount: newAmt, currency: newCur, date: newDate, status: newStat, notes: newNotes, rentMonth: s.monthKey });
            upsert('payments', pay);
            toast(`Payment ${linked ? 'updated' : 'recorded'} as ${newStat}`, 'success');
          }
          render();
        }});

        const cancelBtn = button('Cancel', { variant: 'sm ghost', onClick: renderViewRow });
        tr.appendChild(el('td', {}, dateI));
        tr.appendChild(el('td', { class: 'muted', style: 'font-size:11px;white-space:nowrap' }, s.monthKey));
        tr.appendChild(el('td', {}, amtI));
        tr.appendChild(el('td', {}, curS));
        tr.appendChild(el('td', {}, statusS));
        tr.appendChild(el('td', {}, notesI));
        const actionsTd = el('td', {});
        const btnRow = el('div', { class: 'flex gap-4', style: 'justify-content:flex-end' });
        btnRow.appendChild(cancelBtn);
        btnRow.appendChild(saveBtn);
        actionsTd.appendChild(btnRow);
        tr.appendChild(actionsTd);
      };

      renderViewRow();
      return tr;
    };

    tableWrap.appendChild(t);

    if (hasSelectable) {
      // Select all = every row with a payment record that passes the filters
      // AND the search box (all pages). Unticking clears the whole selection.
      selectAllChk.onchange = () => {
        selectAllChk.indeterminate = false;
        if (selectAllChk.checked) {
          for (const s of selScope) selected.add(s.linkedPaymentId);
        } else {
          selected.clear();
        }
        for (const [id, set] of chkEls) for (const c of set) c.checked = selected.has(id);
        syncDeleteBtn();
      };
    }

    const totalEUR = rows.reduce((s, e) => s + e.amountEUR, 0);
    const schedTotalSpan = el('span', { style: 'display:inline-flex;align-items:center;gap:4px' },
      el('strong', { class: 'num' }, `Total: ${formatEUR(totalEUR)}`));
    schedTotalSpan.appendChild(mkExplainButton({
      title: 'Rent Schedule — Total',
      formula: 'Σ amountEUR across every schedule row currently passing your filters (Year/Month/Owner/Property/Status/Unpaid-only)',
      inputs: [
        { label: 'Month(s) shown', value: String(rows.length) },
        { label: 'Total (EUR)', value: formatEUR(totalEUR) }
      ],
      source: 'js/modules/payments.js buildScheduleSection() — totalEUR = rows.reduce((s,e)=>s+e.amountEUR,0)'
    }));
    tableWrap.appendChild(el('div', { class: 'flex justify-between', style: 'padding:14px 16px;border-top:1px solid var(--border);font-size:13px' },
      el('span', { class: 'muted' }, `${rows.length} month(s) shown`),
      schedTotalSpan
    ));

    attachDataTable(tableWrap, {
      rows, cells, renderRow, pageSize: 200,
      initialCol: _schedSortCol, initialDir: _schedSortDir, initialSearch: _schedSearch,
      onSortChange: (c, d) => { _schedSortCol = c; _schedSortDir = d; },
      onSearchChange: v => { _schedSearch = v; },
      onFilter: matched => { selScope = matched.filter(s => s.linkedPaymentId); syncSelectAll(); },
      initialShown: schedShown, onShownChange: n => { schedShown = n; }
    });
  };

  const deleteSelBtn = button('', { variant: 'danger', onClick: async () => {
    const count = selected.size;
    if (!count) return;
    const ok = await confirmDialog(`Delete ${count} payment record(s)? This cannot be undone.`, { danger: true, okLabel: `Delete ${count}` });
    if (!ok) return;
    for (const id of [...selected]) deletePayment(id);
    selected.clear();
    toast(`Deleted ${count} payment record(s)`, 'success');
    render();
  }});
  deleteSelBtn.style.display = 'none';
  bar.insertBefore(deleteSelBtn, yearMS);

  unpaidChk.onchange = render;
  render();
  return render;
}

// ── Rent-schedule card breakdowns ─────────────────────────────────────────────
// Each schedule card opens its own table (drillDownModal has no total row of
// its own, so a bold Total row equal to the card's € figure is appended).
// `entries` are generatePaymentSchedule() entries with `prop` attached.
function openScheduleBreakdown(title, rows, cols, total) {
  const out = total && rows.length ? [...rows, { [cols[0].key]: 'Total', ...total, _total: true }] : rows;
  drillDownModal(title, out, cols.map(c => ({ ...c, format: (v, row) => {
    if (!row._total) return c.format ? c.format(v, row) : (v ?? '—');
    if (v == null || v === '') return '';
    const d = c.format && c.key !== cols[0].key ? c.format(v, row) : v;
    return d instanceof Node ? el('strong', {}, d) : el('strong', {}, String(d));
  } })));
}
const schedTenant = e => (e.tenantId ? byId('tenants', e.tenantId)?.name : null) || e.prop.tenantName || '—';
const schedEUR = entries => entries.reduce((s, e) => s + (e.amountEUR || 0), 0);
const rentCell = (v, row) => formatMoney(v, row.currency, { maxFrac: 0 });
const SCHED_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthName = mk => `${SCHED_MONTHS[parseInt(mk.slice(5, 7), 10) - 1]} ${mk.slice(0, 4)}`;

// Paid / expected rent per property (Paid This Year, Total Expected).
function openSchedByProperty(title, entries, { split = false } = {}) {
  const m = new Map();
  for (const e of entries) {
    const x = m.get(e.prop.id) || { property: e.prop.name, owner: getPersonName(e.prop.owner), n: 0, months: [], overdue: 0, upcoming: 0, eur: 0 };
    x.n++; x.months.push(e.monthKey); x.eur += e.amountEUR || 0;
    if (e.overdue) x.overdue += (e.outstandingEUR ?? e.amountEUR) || 0; else x.upcoming += e.amountEUR || 0;
    m.set(e.prop.id, x);
  }
  const rows = [...m.values()].map(x => {
    const ms = [...x.months].sort();
    return { ...x, span: ms.length > 1 ? `${monthName(ms[0])} – ${monthName(ms[ms.length - 1])}` : monthName(ms[0]) };
  }).sort((a, b) => b.eur - a.eur);
  const cols = split ? [
    { key: 'property', label: 'Property' },
    { key: 'n', label: 'Payments', right: true },
    { key: 'overdue', label: 'Overdue (EUR)', right: true, format: v => formatEUR(v), tip: 'Unpaid and past the due date.' },
    { key: 'upcoming', label: '+ Not Yet Due (EUR)', right: true, format: v => formatEUR(v), tip: 'Due within the selected horizon.' },
    { key: 'eur', label: '= Expected (EUR)', right: true, format: v => formatEUR(v) }
  ] : [
    { key: 'property', label: 'Property' },
    { key: 'owner', label: 'Owner' },
    { key: 'span', label: 'Months Paid' },
    { key: 'n', label: 'Payments', right: true },
    { key: 'eur', label: 'Paid (EUR)', right: true, format: v => formatEUR(v), tip: 'Scheduled rent marked paid, converted to EUR.' }
  ];
  openScheduleBreakdown(title, rows, cols, { n: entries.length, overdue: schedEUR(entries.filter(e => e.overdue)), upcoming: schedEUR(entries.filter(e => !e.overdue)), eur: schedEUR(entries) });
}

// Overdue rent, worst first, with days late.
function openSchedOverdue(title, entries) {
  const today = todayYmd();
  const rows = entries.map(e => ({ property: e.prop.name, tenant: schedTenant(e), dueDate: e.date, late: Math.max(0, diffDaysYmd(e.date, today)), amount: e.outstanding ?? e.amount, currency: e.currency, eur: (e.outstandingEUR ?? e.amountEUR) || 0 }))
    .sort((a, b) => b.late - a.late || b.eur - a.eur);
  openScheduleBreakdown(title, rows, [
    { key: 'property', label: 'Property' },
    { key: 'tenant', label: 'Tenant' },
    { key: 'dueDate', label: 'Due Date', format: v => fmtDate(v) },
    { key: 'late', label: 'Days Late', right: true, tip: 'Days since the due date.' },
    { key: 'amount', label: 'Rent', right: true, format: rentCell, tip: 'Rent in the lease currency.' },
    { key: 'eur', label: 'Owed (EUR)', right: true, format: v => formatEUR(v) }
  ], { eur: schedEUR(entries) });
}

// Rent not yet due, grouped by month with a running total.
function openSchedByMonth(title, entries) {
  const m = new Map();
  for (const e of entries) {
    const x = m.get(e.monthKey) || { mk: e.monthKey, n: 0, props: new Set(), eur: 0 };
    x.n++; x.props.add(e.prop.name); x.eur += e.amountEUR || 0; m.set(e.monthKey, x);
  }
  let cum = 0;
  const rows = [...m.values()].sort((a, b) => a.mk.localeCompare(b.mk))
    .map(x => { cum += x.eur; return { month: monthName(x.mk), n: x.n, props: [...x.props].join(', '), eur: x.eur, cum }; });
  openScheduleBreakdown(title, rows, [
    { key: 'month', label: 'Month' },
    { key: 'n', label: 'Payments', right: true },
    { key: 'props', label: 'Properties' },
    { key: 'eur', label: 'Expected (EUR)', right: true, format: v => formatEUR(v) },
    { key: 'cum', label: 'Running Total', right: true, format: v => formatEUR(v) }
  ], { n: entries.length, eur: schedEUR(entries) });
}

// Rent due this month — paid status and days to go.
function openSchedThisMonth(title, entries) {
  const today = todayYmd();
  const rows = entries.map(e => ({ property: e.prop.name, tenant: schedTenant(e), dueDate: e.date,
    when: e.overdue ? `${Math.max(0, diffDaysYmd(e.date, today))} days late` : diffDaysYmd(today, e.date) <= 0 ? 'Today' : `In ${diffDaysYmd(today, e.date)} days`,
    amount: e.amount, currency: e.currency, eur: e.amountEUR || 0 })).sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  openScheduleBreakdown(title, rows, [
    { key: 'property', label: 'Property' },
    { key: 'tenant', label: 'Tenant' },
    { key: 'dueDate', label: 'Due Date', format: v => fmtDate(v) },
    { key: 'when', label: 'When' },
    { key: 'amount', label: 'Rent', right: true, format: rentCell },
    { key: 'eur', label: 'Due (EUR)', right: true, format: v => formatEUR(v) }
  ], { eur: schedEUR(entries) });
}

// Next Due — every payment falling on that date, and the lease behind it.
function openSchedNextDue(title, entries) {
  const rows = entries.map(e => {
    const t = e.tenantId ? byId('tenants', e.tenantId) : null;
    return { property: e.prop.name, tenant: schedTenant(e), owner: getPersonName(e.prop.owner),
      leaseEnd: t?.leaseEndDate || '', amount: e.amount, currency: e.currency, eur: e.amountEUR || 0 };
  });
  openScheduleBreakdown(title, rows, [
    { key: 'property', label: 'Property' },
    { key: 'tenant', label: 'Tenant' },
    { key: 'owner', label: 'Owner' },
    { key: 'leaseEnd', label: 'Lease Ends', format: v => v ? fmtDate(v) : '—' },
    { key: 'amount', label: 'Rent', right: true, format: rentCell },
    { key: 'eur', label: 'EUR', right: true, format: v => formatEUR(v) }
  ], { eur: schedEUR(entries) });
}

function kpiCard(label, value, sub, variant, onClick, explain) {
  const labelEl = el('div', { class: 'kpi-label', style: explain ? 'display:flex;align-items:center;gap:4px' : '' }, label);
  if (explain) labelEl.appendChild(mkExplainButton(explain));
  const card = el('div', { class: `kpi${variant ? ' ' + variant : ''}` },
    labelEl,
    el('div', { class: 'kpi-value num' }, value),
    sub ? el('div', { class: 'fx-hint' }, sub) : null
  );
  if (onClick) { card.onclick = onClick; card.style.cursor = 'pointer'; }
  return card;
}

function buildUpcomingSection(wrap) {
  const tenantPropIds = new Set((listActive('tenants')).filter(t => t.monthlyRent).map(t => t.propertyId));
  const ltProps = (listActive('properties')).filter(p => p.type === 'long_term' && tenantPropIds.has(p.id));
  if (ltProps.length === 0) {
    wrap.appendChild(el('div', { class: 'empty' }, 'No long-term rental properties configured'));
    return;
  }

  const horizonSel = select([
    { value: '1', label: 'Next 1 month' },
    { value: '3', label: 'Next 3 months' },
    { value: '6', label: 'Next 6 months' },
    { value: '12', label: 'Next 12 months' }
  ], '3');
  const bar = el('div', { class: 'flex gap-8 mb-16', style: 'align-items:center' });
  bar.appendChild(el('span', { style: 'font-size:13px;color:var(--text-muted)' }, 'Show:'));
  bar.appendChild(horizonSel);
  wrap.appendChild(bar);

  const kpiRow = el('div', { class: 'grid grid-4 mb-16' });
  wrap.appendChild(kpiRow);

  const tableWrap = el('div', { class: 'table-wrap' });
  wrap.appendChild(tableWrap);
  attachSortFilter(tableWrap, { initialCol: _upcomSortCol, initialDir: _upcomSortDir, initialSearch: _upcomSearch, onSortChange: (c, d) => { _upcomSortCol = c; _upcomSortDir = d; }, onSearchChange: v => { _upcomSearch = v; } });

  const render = () => {
    const now = new Date();
    const horizonMonths = Number(horizonSel.value);
    const cutoff = new Date(now.getFullYear(), now.getMonth() + horizonMonths + 1, 1);
    const cutoffYmd = localYmd(cutoff); // compare calendar dates as strings (no UTC parsing)
    const thisMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    // Collect all overdue + upcoming within horizon across all LT properties
    const allEntries = [];
    for (const prop of ltProps) {
      for (const entry of generatePaymentSchedule(prop)) {
        if (entry.paid) continue;
        if (!entry.overdue && entry.date >= cutoffYmd) continue;
        allEntries.push({ ...entry, prop });
      }
    }
    allEntries.sort((a, b) => a.date.localeCompare(b.date));

    const overdue = allEntries.filter(e => e.overdue);
    const thisMonth = allEntries.filter(e => e.monthKey === thisMonthKey);
    const upcoming = allEntries.filter(e => !e.overdue);
    const totalEUR = allEntries.reduce((s, e) => s + e.amountEUR, 0);

    kpiRow.innerHTML = '';
    kpiRow.appendChild(kpiCard('Overdue', String(overdue.length), overdue.length ? formatEUR(overdue.reduce((s, e) => s + e.amountEUR, 0)) : '—', overdue.length ? 'danger' : '',
      overdue.length ? () => openSchedOverdue('Overdue Rent — Worst First', overdue) : null, {
        title: 'Overdue',
        formula: 'Count of unpaid scheduled entries (within the collected set below) whose due date has already passed; € total = Σ amountEUR of those entries',
        inputs: [
          { label: 'Overdue entries', value: String(overdue.length) },
          { label: 'Sum (EUR)', value: overdue.length ? formatEUR(overdue.reduce((s, e) => s + e.amountEUR, 0)) : '€0' }
        ],
        source: 'js/modules/payments.js buildUpcomingSection() — overdue = allEntries.filter(e => e.overdue)'
      }));
    kpiRow.appendChild(kpiCard('Due This Month', String(thisMonth.length), thisMonth.length ? formatEUR(thisMonth.reduce((s, e) => s + e.amountEUR, 0)) : '—', thisMonth.length ? 'warning' : '',
      thisMonth.length ? () => openSchedThisMonth('Rent Due This Month', thisMonth) : null, {
        title: 'Due This Month',
        formula: 'Count of unpaid scheduled entries whose month key equals the current calendar month; € total = Σ amountEUR of those entries',
        inputs: [
          { label: 'This month\'s key', value: thisMonthKey },
          { label: 'Entries', value: String(thisMonth.length) },
          { label: 'Sum (EUR)', value: thisMonth.length ? formatEUR(thisMonth.reduce((s, e) => s + e.amountEUR, 0)) : '€0' }
        ],
        source: 'js/modules/payments.js buildUpcomingSection() — thisMonth = allEntries.filter(e => e.monthKey === thisMonthKey)'
      }));
    kpiRow.appendChild(kpiCard('Upcoming', String(upcoming.length), upcoming.length ? formatEUR(upcoming.reduce((s, e) => s + e.amountEUR, 0)) : '—', '',
      upcoming.length ? () => openSchedByMonth(`Upcoming Rent by Month — Next ${horizonMonths} Month(s)`, upcoming) : null, {
        title: 'Upcoming',
        formula: 'Count of all not-yet-overdue entries in the collected set (includes entries due later this month); € total = Σ amountEUR of those entries',
        inputs: [
          { label: 'Upcoming entries', value: String(upcoming.length) },
          { label: 'Sum (EUR)', value: upcoming.length ? formatEUR(upcoming.reduce((s, e) => s + e.amountEUR, 0)) : '€0' }
        ],
        note: 'Overlaps with "Due This Month" — this count is not mutually exclusive with it, only with "Overdue".',
        source: 'js/modules/payments.js buildUpcomingSection() — upcoming = allEntries.filter(e => !e.overdue)'
      }));
    kpiRow.appendChild(kpiCard('Total Expected', formatEUR(totalEUR), `${allEntries.length} payment(s)`, '',
      allEntries.length ? () => openSchedByProperty(`Total Expected — Next ${horizonMonths} Month(s) by Property`, allEntries, { split: true }) : null, {
        title: 'Total Expected',
        formula: `Σ amountEUR across every unpaid scheduled entry that is either overdue or due within the selected horizon (Next ${horizonMonths} month(s))`,
        inputs: [
          { label: 'Horizon', value: `Next ${horizonMonths} month(s)` },
          { label: 'Entries', value: String(allEntries.length) },
          { label: 'Total (EUR)', value: formatEUR(totalEUR) }
        ],
        source: 'js/modules/payments.js buildUpcomingSection() — allEntries collection loop + totalEUR = allEntries.reduce((s,e)=>s+e.amountEUR,0)'
      }));

    tableWrap.innerHTML = '';
    if (allEntries.length === 0) {
      tableWrap.appendChild(el('div', { class: 'empty' }, 'No upcoming payments'));
      return;
    }

    const t = el('table', { class: 'table' });
    const UPCOMING_HEADERS = [
      { label: 'Due Date', tip: 'Exact date this rent payment is due, based on the lease\'s payment-day-of-month.' },
      { label: 'Property', tip: 'Long-term rental property this upcoming rent entry belongs to.' },
      { label: 'Owner', tip: 'Which partner owns this property.' },
      { label: 'Tenant', tip: 'Tenant on the active lease for this month (falls back to the property\'s stored tenant name if no tenant record matches).' },
      { label: 'Amount', right: true, tip: 'Monthly rent amount from the tenant\'s lease, in the lease currency.' },
      { label: 'EUR', right: true, tip: 'Rent amount converted to EUR (master currency); blank when the lease is already in EUR.' },
      { label: 'Status', tip: 'Overdue (past due and unpaid), Due this month, or Upcoming (further out, within the selected horizon).' },
      { label: '' }
    ];
    const upcomHtr = el('tr');
    UPCOMING_HEADERS.forEach(col => upcomHtr.appendChild(mkTh(col)));
    t.appendChild(el('thead', {}, upcomHtr));
    const tb = el('tbody');
    for (const entry of allEntries) {
      const { prop } = entry;
      const diffDays = diffDaysYmd(todayYmd(), entry.date); // calendar days, timezone-safe
      const isThisMonth = entry.monthKey === thisMonthKey;

      const statusBadge = entry.overdue
        ? el('span', { class: 'badge danger' }, 'Overdue')
        : isThisMonth
          ? el('span', { class: 'badge warning' }, 'Due this month')
          : el('span', { class: 'badge' }, diffDays <= 7 ? `In ${diffDays}d` : 'Upcoming');

      const tr = el('tr', entry.overdue ? { style: 'background:rgba(239,68,68,.04)' } : {});
      tr.appendChild(el('td', {}, fmtDate(entry.date)));
      tr.appendChild(el('td', {}, prop.name));
      tr.appendChild(el('td', { class: 'muted' }, getPersonName(prop.owner)));
      const entryTenant = entry.tenantId ? byId('tenants', entry.tenantId) : null;
      const tenantCell = el('td', { class: 'muted' }, entryTenant?.name || prop.tenantName || '—');
      const tenantExpiryFlag = entryTenant ? getContractExpiryFlag(entryTenant) : null;
      if (tenantExpiryFlag) {
        tenantCell.appendChild(tenantExpiryFlag.status === 'expired'
          ? el('span', { class: 'badge danger', style: 'margin-left:6px' }, 'Contract expired')
          : el('span', { class: 'badge warning', style: 'margin-left:6px' }, `Expires in ${tenantExpiryFlag.days}d`));
      }
      tr.appendChild(tenantCell);
      tr.appendChild(el('td', { class: 'right num' }, formatMoney(entry.amount, entry.currency, { maxFrac: 0 })));
      tr.appendChild(el('td', { class: 'right num muted' }, entry.currency === 'EUR' ? '' : formatEUR(entry.amountEUR)));
      tr.appendChild(el('td', {}, statusBadge));
      const td = el('td', { class: 'right' });
      td.appendChild(button('Mark Paid', { variant: 'sm primary', onClick: () => recordRentPayment(prop, entry, render) }));
      tr.appendChild(td);
      tb.appendChild(tr);
    }
    t.appendChild(tb);
    tableWrap.appendChild(t);

    const expectedSpan = el('span', { style: 'display:inline-flex;align-items:center;gap:4px' },
      el('strong', { class: 'num' }, `Expected: ${formatEUR(totalEUR)}`));
    expectedSpan.appendChild(mkExplainButton({
      title: 'Total Expected',
      formula: `Σ amountEUR across every unpaid scheduled entry that is either overdue or due within the selected horizon (Next ${horizonMonths} month(s))`,
      inputs: [
        { label: 'Horizon', value: `Next ${horizonMonths} month(s)` },
        { label: 'Entries', value: String(allEntries.length) },
        { label: 'Total (EUR)', value: formatEUR(totalEUR) }
      ],
      source: 'js/modules/payments.js buildUpcomingSection() — totalEUR = allEntries.reduce((s,e)=>s+e.amountEUR,0)'
    }));
    tableWrap.appendChild(el('div', { class: 'flex justify-between', style: 'padding:14px 16px;border-top:1px solid var(--border);font-size:13px' },
      el('span', { class: 'muted' }, `${ltProps.length} propert${ltProps.length === 1 ? 'y' : 'ies'} · ${allEntries.length} payment(s)`),
      expectedSpan
    ));
  };

  horizonSel.onchange = render;
  render();
  return render;
}

// type/stream a NEW manual payment gets from its property: rent on a
// long-term property, an off-platform stay on a short-term one. Every new
// record used to get the STR defaults, so rent entered here never settled
// the rent schedule and was counted as short-term revenue.
function manualPaymentKind(prop) {
  return prop?.type === 'long_term'
    ? { type: 'rental', stream: 'long_term_rental' }
    : { type: 'off_platform_reservation', stream: 'short_term_rental' };
}

// One-time, idempotent fix-up for records saved by that bug: only the
// unambiguous case — a MANUAL payment still carrying the STR form defaults
// (type off_platform_reservation + stream short_term_rental) on a property
// that is long-term. Imported (Airbnb) records and anything with another
// type/stream are left alone.
let _ltTypeFixDone = false;
export function fixMisTypedLongTermPayments() {
  if (_ltTypeFixDone || !listActive('properties').length) return 0; // wait until data has loaded
  _ltTypeFixDone = true;
  const bad = listActivePayments().filter(p =>
    p.source === 'manual' && p.type === 'off_platform_reservation' && p.stream === 'short_term_rental' &&
    byId('properties', p.propertyId)?.type === 'long_term'
  );
  if (!bad.length) return 0;
  runBatch(() => { for (const p of bad) upsert('payments', { ...p, type: 'rental', stream: 'long_term_rental' }); });
  console.info(`[BT] Re-tagged ${bad.length} manual payment(s) on long-term properties as rent`);
  return bad.length;
}

// `defaults` prefills a NEW record (ignored when editing `existing`) — used
// by callers like the STR gap-resolution flow to open this straight from a
// specific property/date range instead of a blank form. `onSaved(record)`
// overrides the default "close + jump to Payments" behavior for callers
// that want to stay put and re-render their own view instead (e.g. the STR
// gap banner, which needs to re-check whether the gap is now covered).
export function openPaymentForm(existing, { defaults = {}, onSaved } = {}) {
  const r = existing ? { ...existing } : {
    id: newId('pay'), propertyId: state.db.properties?.[0]?.id || '',
    amount: 0, currency: 'EUR', date: today(), type: 'off_platform_reservation',
    status: 'paid', source: 'manual', stream: 'short_term_rental', notes: '', guestName: '',
    checkIn: '', checkOut: '',
    ...defaults
  };
  const body = el('div', {});
  const propS = select((listActive('properties')).map(p => ({ value: p.id, label: p.name })), r.propertyId);
  // A signed (negative) amount — e.g. an Airbnb adjustment imported with its
  // true sign — stays editable without being forced positive.
  const allowNegative = !!existing && Number(existing.amount) < 0;
  const amountI = input({ type: 'number', value: r.amount, ...(allowNegative ? {} : { min: 0 }), step: 0.01 });
  const currencyS = select(CURRENCIES, r.currency);
  const dateI = input({ type: 'date', value: r.date });
  // Airbnb-imported records keep their stay dates in airbnbCheckIn/Out.
  const usesAirbnbDates = !!(r.airbnbCheckIn || r.airbnbCheckOut);
  const checkInI = input({ type: 'date', value: r.checkIn || r.airbnbCheckIn || '' });
  const checkOutI = input({ type: 'date', value: r.checkOut || r.airbnbCheckOut || '' });
  const statusS = select(Object.keys(PAYMENT_STATUSES), r.status);
  const sourceS = select(['manual', 'airbnb'], r.source);
  const guestNameI = input({ value: r.guestName || '', placeholder: 'Optional' });
  const notesT = textarea(); notesT.value = r.notes || '';

  const personalChk = el('input', { type: 'checkbox' });
  personalChk.checked = !!r.personal;
  personalChk.id = 'payPersonalChk_' + r.id;
  const personalRow = el('div', { style: 'display:flex;align-items:center;gap:8px;margin-top:6px;padding:6px 10px;background:rgba(99,102,241,0.07);border-radius:4px;border:1px solid rgba(99,102,241,0.15)' },
    personalChk,
    el('label', { for: personalChk.id, style: 'font-size:12px;color:var(--text);cursor:pointer;user-select:none' },
      'Personal / off-platform booking — exclude from company revenue, tax & dividends')
  );

  body.appendChild(formRow('Property', propS));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Amount', amountI), formRow('Currency', currencyS)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Date', dateI)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Check-in Date', checkInI), formRow('Check-out Date', checkOutI)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Status', statusS), formRow('Source', sourceS)));
  body.appendChild(personalRow);
  body.appendChild(formRow('Guest Name', guestNameI));
  body.appendChild(formRow('Notes', notesT));
  // Who collected it — only meaningful once the payment is paid.
  const coll = buildVendorCollectionFields(r, () => Number(amountI.value) || 0);
  body.appendChild(coll.el);
  const syncColl = () => { coll.el.style.display = statusS.value === 'paid' ? '' : 'none'; coll.sync(); };
  statusS.addEventListener('change', syncColl);
  amountI.addEventListener('input', () => coll.sync());
  syncColl();

  // Rent month — which month's rent a long-term payment settles (September
  // rent paid on 2 October is still September's). Shown for long-term
  // properties only; defaults to the payment date's month.
  const rentMonthI = input({ type: 'month', value: r.rentMonth || (r.date || '').slice(0, 7) });
  rentMonthI.dataset.touched = r.rentMonth ? '1' : '';
  rentMonthI.addEventListener('input', () => { rentMonthI.dataset.touched = '1'; });
  dateI.addEventListener('change', () => { if (!rentMonthI.dataset.touched) rentMonthI.value = (dateI.value || '').slice(0, 7); });
  const rentMonthRow = formRow('Rent for month', rentMonthI);
  body.insertBefore(rentMonthRow, personalRow);
  const isLtProp = () => byId('properties', propS.value)?.type === 'long_term';
  const syncRentMonthRow = () => { rentMonthRow.style.display = isLtProp() ? '' : 'none'; };
  syncRentMonthRow();

  // Whose rent it is — the move-out settlement only refunds a tenant money
  // that is tagged as theirs or clearly from their own months.
  const tenantS = select([], '');
  const tenantRow = formRow('Tenant', tenantS);
  body.insertBefore(tenantRow, personalRow);
  const fillTenants = () => {
    const mine = listActive('tenants').filter(t => t.propertyId === propS.value);
    tenantS.innerHTML = '';
    for (const o of [{ id: '', name: '— not set —' }, ...mine]) tenantS.appendChild(el('option', { value: o.id }, o.name));
    tenantS.value = mine.some(t => t.id === r.tenantId) ? r.tenantId : '';
    tenantRow.style.display = isLtProp() ? '' : 'none';
  };
  fillTenants();

  propS.onchange = () => {
    const p = byId('properties', propS.value);
    if (p) { currencyS.value = p.currency; }
    syncRentMonthRow();
    fillTenants();
    coll.setDefaultProperty(propS.value);
  };

  const save = button('Save', { variant: 'primary', onClick: async () => {
    if (!propS.value) { toast('Select a property', 'danger'); return; }
    const amt = Number(amountI.value);
    if (!amt || (amt < 0 && !allowNegative)) { toast(allowNegative ? 'Amount cannot be zero' : 'Amount must be positive', 'danger'); return; }
    if (!existing) {
      const dupe = listActivePayments().find(p =>
        p.propertyId === propS.value && p.date === dateI.value &&
        Number(p.amount) === Number(amountI.value)
      );
      if (dupe) {
        const ok = await confirmDialog(
          `A ${dupe.status} payment of ${formatMoney(dupe.amount, dupe.currency)} already exists for this property on ${fmtDate(dupe.date)}. Save anyway?`,
          { okLabel: 'Save Anyway' }
        );
        if (!ok) return;
      }
    }
    // type/stream are NOT form fields: a new record takes them from the
    // selected property's type (manualPaymentKind — rent on a long-term
    // property, an off-platform stay otherwise) unless the caller passed its
    // own; an edited one keeps its own. Forcing them on every save turned an
    // edited long-term rent payment into an STR reservation (reopening that
    // rent month as unpaid) and stripped Airbnb records of type 'rental'.
    if (!existing) {
      const kind = manualPaymentKind(byId('properties', propS.value));
      if (!('type' in defaults)) r.type = kind.type;
      if (!('stream' in defaults)) r.stream = kind.stream;
    }
    const stayDates = usesAirbnbDates
      // Never blank out imported stay dates (the form may show them empty).
      ? { ...(checkInI.value ? { airbnbCheckIn: checkInI.value } : {}), ...(checkOutI.value ? { airbnbCheckOut: checkOutI.value } : {}) }
      : { checkIn: checkInI.value, checkOut: checkOutI.value };
    Object.assign(r, {
      propertyId: propS.value, amount: amt,
      currency: currencyS.value, date: dateI.value,
      status: statusS.value, source: sourceS.value,
      guestName: guestNameI.value.trim(), notes: notesT.value.trim(),
      ...stayDates,
      personal: personalChk.checked
    });
    // Legacy records missing these get the same defaults a save used to force.
    if (!r.type) r.type = 'off_platform_reservation';
    if (!r.stream) r.stream = 'short_term_rental';
    // Rent month only on long-term rent; dropped when it just repeats the
    // payment date's month (rentMonthOf falls back to that anyway).
    if (isLtProp() && r.type !== 'deposit_withheld' && r.type !== 'termination_fee' &&
        /^\d{4}-\d{2}$/.test(rentMonthI.value) && rentMonthI.value !== (r.date || '').slice(0, 7)) {
      r.rentMonth = rentMonthI.value;
    } else {
      delete r.rentMonth;
    }
    if (isLtProp()) {
      if (tenantS.value) r.tenantId = tenantS.value;
      else delete r.tenantId;
    }
    // Keep any existing vendor-collection link fields from the stored record.
    upsert('payments', r);
    // Vendor collection: book / update / remove the linked expense so it
    // follows the payment's date, currency, property and amount kept.
    const collection = statusS.value === 'paid' ? coll.read() : null;
    if (collection || r.linkedExpenseId) setVendorCollection(r.id, collection);
    // Reservation expense rules (cleaning etc.) only for genuine STR stays —
    // an Airbnb adjustment/resolution row, or any long-term payment, isn't one.
    const isStrStay = r.stream === 'short_term_rental' &&
      (r.source !== 'airbnb' || (r.airbnbType || 'reservation').toLowerCase() === 'reservation');
    if (isStrStay) {
      const warning = formatRuleConflictWarning(applyReservationExpenseRules(r));
      if (warning) toast(warning, 'warning', 8000);
    }
    toast(existing ? 'Payment updated' : 'Payment added', 'success');
    closeModal();
    if (onSaved) onSaved(r);
    else setTimeout(() => navigate('payments'), 200);
  }});
  openModal({ title: existing ? 'Edit Payment' : 'New Payment', body, footer: [historyButton('payments', existing), button('Cancel', { onClick: closeModal }), save].filter(Boolean) });
}

// ===== Airbnb CSV Import =====
function openCSVImport() {
  const props = listActive('properties');
  if (props.length === 0) { toast('Add properties first', 'warning'); return; }

  const stProps = props.filter(p => p.type === 'short_term');
  const normName = s => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const findProp = listing => {
    const n = normName(listing);
    if (!n) return null;
    // Airbnb's own "Listing" title in a CSV export is often nothing like the
    // short internal name a host tracks a property under (e.g. "Rooftop
    // Tenerife" vs. "Colorful 2-Bedroom House|Walk to Beach&ViewTerrace") —
    // an explicit, exact-match alias set on the property beats guessing by
    // name overlap, and prevents a false non-match from ever occurring once set.
    return stProps.find(p => p.airbnbListingName && normName(p.airbnbListingName) === n)
      || stProps.find(p => normName(p.name) === n)
      || stProps.find(p => n.includes(normName(p.name)) || normName(p.name).includes(n))
      || null;
  };

  const body = el('div', {});

  const makeFileSlot = (label, hint) => {
    const fileI = el('input', { type: 'file', accept: '.csv', class: 'input' });
    const wrap = el('div', { class: 'card', style: 'padding:12px 16px;margin-bottom:12px' },
      el('div', { style: 'font-size:11px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--text-muted);margin-bottom:2px' }, label),
      el('div', { style: 'font-size:11px;color:var(--text-muted);margin-bottom:8px' }, hint),
      fileI
    );
    return { fileI, wrap };
  };

  const { fileI: completedFileI, wrap: completedWrap } = makeFileSlot(
    'Completed Payouts',
    'airbnb_.csv — historical paid-out transactions (overwrites/syncs existing records)'
  );
  const { fileI: pendingFileI, wrap: pendingWrap } = makeFileSlot(
    'Future / Pending Payouts',
    'airbnb_pending.csv — upcoming reservations (adds new only, updates forecast)'
  );

  const preview = el('div', { style: 'font-size:13px;min-height:24px' });

  body.appendChild(completedWrap);
  body.appendChild(pendingWrap);
  body.appendChild(preview);

  // Shared columns for the inline detail tables toggled from the preview
  // counts below — one config for CSV rows (new/updated/skipped/pending/
  // materialized), one for existing payment records slated for removal.
  const CSV_ROW_COLS = [
    { key: 'date', label: 'Date' },
    { key: 'propName', label: 'Property' },
    { key: 'listing', label: 'Listing (CSV)' },
    { key: 'guest', label: 'Guest' },
    { key: 'confirmationCode', label: 'Conf. Code' },
    { key: 'amount', label: 'Amount', right: true, format: (v, r) => v != null ? formatMoney(v, r.currency || 'EUR') : '—' },
    { key: 'reason', label: 'Reason' }
  ];
  const REMOVE_COLS = [
    { key: 'date', label: 'Date' },
    { key: 'propName', label: 'Property' },
    { key: 'notes', label: 'Guest / Listing' },
    { key: 'confirmationCode', label: 'Conf. Code' },
    { key: 'amount', label: 'Amount', right: true, format: (v, r) => formatMoney(v, r.currency || 'EUR') },
    { key: 'reason', label: 'Reason' }
  ];

  // Renders a small table for a list of preview rows. Kept inline (not a
  // drillDownModal) because this whole preview already lives inside the
  // Import modal, and the app has a single shared modal overlay — opening
  // another modal on top would destroy this one, along with the selected
  // files. Capped at 200 rows shown; the summary line already states the
  // real total.
  const buildInlineTable = (rowsArr, cols) => {
    const wrap = el('div', { class: 'table-wrap', style: 'margin:6px 0 10px;max-height:240px;overflow:auto' });
    const table = el('table', { class: 'table table-compact' });
    const headRow = el('tr');
    for (const c of cols) headRow.appendChild(el('th', { class: c.right ? 'right' : '' }, c.label));
    table.appendChild(el('thead', {}, headRow));
    const tbody = el('tbody');
    for (const row of rowsArr.slice(0, 200)) {
      const tr = el('tr');
      for (const c of cols) {
        const raw = row[c.key];
        const display = c.format ? c.format(raw, row) : (raw ?? '—');
        const td = el('td', { class: c.right ? 'right num' : '' });
        td.appendChild(display instanceof Node ? display : document.createTextNode(String(display ?? '—')));
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    if (rowsArr.length > 200) {
      wrap.appendChild(el('div', { style: 'padding:4px 8px;font-size:11px;color:var(--text-muted)' }, `Showing first 200 of ${rowsArr.length}`));
    }
    return wrap;
  };

  // Renders a count as plain text when zero, or a toggle that expands/
  // collapses an inline table of the actual affected records into `panelHost`
  // when non-zero — so "24 skipped" or "248 to remove" isn't just a number
  // you have to trust.
  const countToggle = (panelHost, count, text, rowsArr, cols) => {
    if (!count) return document.createTextNode(text);
    const span = el('span', { style: 'text-decoration:underline;text-decoration-style:dotted;cursor:pointer;color:var(--accent)' }, text);
    let panel = null;
    span.onclick = () => {
      if (panel) { panel.remove(); panel = null; return; }
      panel = buildInlineTable(rowsArr, cols);
      panelHost.appendChild(panel);
    };
    return span;
  };

  const updatePreview = async () => {
    preview.innerHTML = '';

    const completedFile = completedFileI.files?.[0];
    if (completedFile) {
      const text = await completedFile.text();
      const rows = mergeReservationRows(parseAirbnbCSV(text));
      const csvKeys = completedCsvKeySet(rows);
      // Only properties this CSV actually mentions can have orphans detected
      // against it — a per-listing/per-account export naturally won't include
      // every other property's transactions, and that's not evidence they
      // were removed from Airbnb. Without this, importing a CSV that only
      // covers e.g. 2 of your 5 properties would wipe out real payment
      // history for the other 3, since none of their codes appear here.
      const csvRanges = csvDateRangesByProperty(rows, findProp);
      const allPays = listActivePayments();
      // status !== 'pending' matches the apply step's own removal loop below —
      // pending payments come from the separate pending-CSV and are never
      // touched by a completed-CSV import. Without this guard here, the
      // preview counted them as "to remove" even though the apply step always
      // skips them, so the preview's count never matched what actually got
      // removed after confirming.
      const toDeleteRows = allPays
        .filter(p => isCompletedCsvOrphan(p, csvKeys, csvRanges))
        .map(p => ({ ...p, propName: byId('properties', p.propertyId)?.name || '—',
          reason: 'Airbnb key no longer present in this completed-payout export — reservation appears cancelled/removed on Airbnb' }));

      const addedRows = [], updatedRows = [], unchangedRows = [], skippedRows = [];
      const removed = new Set(toDeleteRows.map(p => p.id));
      const pairs = matchCompletedRows(
        rows.map(row => ({ row, propertyId: findProp(row.listing)?.id })).filter(x => x.propertyId),
        allPays.filter(p => !removed.has(p.id)));
      let next = 0;
      for (const row of rows) {
        const pmatch = findProp(row.listing);
        if (!pmatch) {
          skippedRows.push({ ...row, propName: '—', reason: `No property matches listing "${row.listing || '—'}" — check property mapping` });
          continue;
        }
        const { existing, row: keyed } = pairs[next++];
        if (!existing) {
          addedRows.push({ ...row, propName: pmatch.name, currency: row.currency || pmatch.currency,
            reason: 'No existing payment matches this Airbnb key — recorded as a new paid transaction' });
          continue;
        }
        const changed = fieldsChanged(existing, buildCompletedPayFields(keyed, pmatch));
        const entry = { ...row, propName: pmatch.name, currency: row.currency || pmatch.currency,
          reason: changed
            ? 'Existing payment matched by Airbnb key — values differ from the CSV and will be overwritten'
            : 'Existing payment matched by Airbnb key — CSV values are identical, nothing to change' };
        (changed ? updatedRows : unchangedRows).push(entry);
      }

      const fileBlock = el('div', { style: 'margin-bottom:10px' });
      const badge = el('span', { class: 'badge success' }, 'Paid');
      const summary = el('span', { class: 'muted' });
      summary.appendChild(document.createTextNode(`— ${rows.length} rows · `));
      summary.appendChild(countToggle(fileBlock, addedRows.length, `${addedRows.length} new`, addedRows, CSV_ROW_COLS));
      summary.appendChild(document.createTextNode(' · '));
      summary.appendChild(countToggle(fileBlock, updatedRows.length, `${updatedRows.length} update`, updatedRows, CSV_ROW_COLS));
      if (unchangedRows.length) {
        summary.appendChild(document.createTextNode(' · '));
        summary.appendChild(countToggle(fileBlock, unchangedRows.length, `${unchangedRows.length} unchanged`, unchangedRows, CSV_ROW_COLS));
      }
      if (skippedRows.length) {
        summary.appendChild(document.createTextNode(' · '));
        summary.appendChild(countToggle(fileBlock, skippedRows.length, `${skippedRows.length} skipped`, skippedRows, CSV_ROW_COLS));
      }
      if (toDeleteRows.length) {
        summary.appendChild(document.createTextNode(' · '));
        summary.appendChild(countToggle(fileBlock, toDeleteRows.length, `${toDeleteRows.length} to remove`, toDeleteRows, REMOVE_COLS));
      }
      fileBlock.appendChild(el('div', { class: 'flex gap-8', style: 'align-items:center' },
        badge,
        el('span', { style: 'font-weight:500' }, completedFile.name),
        summary
      ));
      if (rows.unrecognizedHeaders?.length) {
        fileBlock.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' },
          `⚠ Column${rows.unrecognizedHeaders.length === 1 ? '' : 's'} not recognized (ignored): ${rows.unrecognizedHeaders.join(', ')}`));
      }
      for (const w of rows.warnings || []) {
        fileBlock.appendChild(el('div', { style: 'font-size:12px;margin-top:4px;color:var(--warning, #b45309)' }, `⚠ ${w}`));
      }
      preview.appendChild(fileBlock);
    }

    const pendingFile = pendingFileI.files?.[0];
    if (pendingFile) {
      const text = await pendingFile.text();
      const rows = mergeReservationRows(parseAirbnbCSV(text));
      const allPays = listActivePayments();
      const existingKeySet = new Set(allPays.filter(p => p.airbnbKey).map(p => p.airbnbKey));
      const paidByCodePreview = buildPaidByCode(allPays);

      const addedRows = [], skippedRows = [], materializedRows = [];
      const keyed = keyPendingRows(rows.map(row => {
        const pid = findProp(row.listing)?.id;
        return { row, paidDate: pid ? findPaidMatchForRow(paidByCodePreview, row, pid)?.date : null };
      }), allPays);
      for (const [i, row] of rows.entries()) {
        const pmatch = findProp(row.listing);
        if (!pmatch) {
          skippedRows.push({ ...row, propName: '—', reason: `No property matches listing "${row.listing || '—'}" — check property mapping` });
          continue;
        }
        const entry = { ...row, propName: pmatch.name, currency: row.currency || pmatch.currency };
        const paid = findPaidMatchForRow(paidByCodePreview, row, pmatch.id);
        if (paid && !isLaterInstalment(row, paid.date)) {
          materializedRows.push({ ...entry, reason: 'Confirmation code is already recorded as paid — marked as materialized instead of pending' });
          continue;
        }
        const key = keyed[i].airbnbKey;
        const exists = key ? existingKeySet.has(key) : false;
        if (!exists) addedRows.push({ ...entry, reason: 'No existing pending payment matches this Airbnb key — recorded as a new pending reservation' });
      }

      // Cancellation preview — see detectAirbnbCancellations for the full rule.
      const cancelledRows = detectAirbnbCancellations(rows, findProp).map(p => ({
        date: p.airbnbCheckIn || p.date, propName: byId('properties', p.propertyId)?.name || '—',
        notes: p.notes || '', confirmationCode: p.confirmationCode || p.airbnbRef || '—',
        amount: p.amount, currency: p.currency,
        reason: (p.airbnbCheckIn || p.date || '') > today()
          ? 'No longer present in this pending export — reservation appears cancelled on Airbnb'
          : `Checkout was more than ${CANCEL_GRACE_DAYS} days ago and never materialized — treated as cancelled`
      }));

      const fileBlock = el('div', { style: 'margin-bottom:10px' });
      const badge = el('span', { class: 'badge warning' }, 'Pending');
      const summary = el('span', { class: 'muted' });
      summary.appendChild(document.createTextNode(`— ${rows.length} rows · `));
      summary.appendChild(countToggle(fileBlock, addedRows.length, `${addedRows.length} new`, addedRows, CSV_ROW_COLS));
      summary.appendChild(document.createTextNode(' · forecast updated'));
      if (skippedRows.length) {
        summary.appendChild(document.createTextNode(' · '));
        summary.appendChild(countToggle(fileBlock, skippedRows.length, `${skippedRows.length} skipped`, skippedRows, CSV_ROW_COLS));
      }
      if (materializedRows.length) {
        summary.appendChild(document.createTextNode(' · '));
        summary.appendChild(countToggle(fileBlock, materializedRows.length, `${materializedRows.length} already paid → materialized`, materializedRows, CSV_ROW_COLS));
      }
      if (cancelledRows.length) {
        summary.appendChild(document.createTextNode(' · '));
        summary.appendChild(countToggle(fileBlock, cancelledRows.length, `${cancelledRows.length} cancelled`, cancelledRows, REMOVE_COLS));
      }
      fileBlock.appendChild(el('div', { class: 'flex gap-8', style: 'align-items:center' },
        badge,
        el('span', { style: 'font-weight:500' }, pendingFile.name),
        summary
      ));
      if (rows.unrecognizedHeaders?.length) {
        fileBlock.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' },
          `⚠ Column${rows.unrecognizedHeaders.length === 1 ? '' : 's'} not recognized (ignored): ${rows.unrecognizedHeaders.join(', ')}`));
      }
      for (const w of rows.warnings || []) {
        fileBlock.appendChild(el('div', { style: 'font-size:12px;margin-top:4px;color:var(--warning, #b45309)' }, `⚠ ${w}`));
      }
      preview.appendChild(fileBlock);
    }
  };

  completedFileI.onchange = updatePreview;
  pendingFileI.onchange = updatePreview;

  const importBtn = button('Import', { variant: 'primary', onClick: async () => {
    if (!completedFileI.files?.[0] && !pendingFileI.files?.[0]) {
      toast('Select at least one file', 'warning'); return;
    }

    let totalAdded = 0, totalUpdated = 0, totalRemoved = 0;
    const ruleConflicts = [];
    // Shared across both CSV passes below so a reservation appearing in both
    // (e.g. transitioning from pending to paid) still gets cross-rule
    // same-category dedup — see applyReservationExpenseRules in core/data.js.
    const categoryIndex = buildGeneratedExpenseCategoryIndex();

    // Two bookings "overlap" if their stay ranges share any night — used below
    // to confirm a same-confirmationCode match is genuinely the same stay.
    const staysOverlap = (ci1, co1, ci2, co2) => !!(ci1 && co1 && ci2 && co2 && ci1 < co2 && ci2 < co1);

    // Cheap filename-convention guard, checked before the heavier data-based
    // wrongSlotWarning below (and before the file is even parsed). Airbnb's
    // own exports are named "airbnb_pending....csv" for future/upcoming
    // payouts and "airbnb_....csv" (never containing "pending") for
    // completed ones — a filename that doesn't match the slot it's being
    // dropped into is worth a prompt even before checking its contents.
    function filenameSlotWarning(fileName, { expectPending }) {
      const name = (fileName || '').toLowerCase();
      const looksPending = name.includes('airbnb_pending');
      const looksAirbnb  = name.includes('airbnb');
      if (!looksAirbnb) {
        return `"${fileName}" doesn't look like an Airbnb export by name (expected to start with "airbnb_"${expectPending ? ', e.g. "airbnb_pending.csv"' : ''}). Import it as ${expectPending ? 'Pending' : 'Completed'} anyway?`;
      }
      if (expectPending && !looksPending) {
        return `"${fileName}" doesn't match the usual "airbnb_pending...csv" naming for Pending exports. Import it as Pending anyway?`;
      }
      if (!expectPending && looksPending) {
        return `"${fileName}" is named like a Pending export ("airbnb_pending"), not a Completed one. Import it as Completed anyway?`;
      }
      return null;
    }

    // Heuristic guard against a Completed export landing in the Pending slot,
    // or vice versa — that mistake doesn't fail loudly: a Completed file fed
    // into Pending auto-cancels every currently-upcoming booking it doesn't
    // mention (see detectAirbnbCancellations), and a Pending file fed into
    // Completed records real income as still-pending. A genuine Completed
    // export's reservation rows have almost all already checked out; a
    // genuine Pending export's mostly haven't — a majority pointing the
    // wrong way is a strong signal of the wrong file in the wrong slot.
    function wrongSlotWarning(rows, { expectFutureCheckout }) {
      const todayStr = today();
      const reservationRows = rows.filter(r => r.type?.toLowerCase() === 'reservation');
      if (reservationRows.length === 0) return null;
      const withCheckout = reservationRows.filter(r => r.checkOut);
      if (withCheckout.length === 0) {
        // No check-in/check-out columns at all in this export variant — can't
        // verify direction from dates, which used to mean silently returning
        // null ("looks fine") in exactly the case (a date-signal-less
        // Completed export dropped into Pending) where the resulting mass
        // auto-cancellation is most damaging. Warn on "couldn't verify" too.
        return `This file has no check-in/check-out dates to verify against — could not confirm it belongs in the ${expectFutureCheckout ? 'Pending' : 'Completed'} slot. Double-check you selected the right file before continuing. Import anyway?`;
      }
      const futureCount = withCheckout.filter(r => r.checkOut > todayStr).length;
      const futureRatio = futureCount / withCheckout.length;
      if (expectFutureCheckout && futureRatio < 0.5) {
        return `This file looks like a Completed export, not Pending — ${withCheckout.length - futureCount} of ${withCheckout.length} booking(s) have already checked out. Import it as Pending anyway?`;
      }
      if (!expectFutureCheckout && futureRatio > 0.5) {
        return `This file looks like a Pending export, not Completed — ${futureCount} of ${withCheckout.length} booking(s) haven't checked out yet. Import it as Completed anyway?`;
      }
      return null;
    }

    // Batch all the per-row mutations into a single save/refresh cycle instead
    // of one per upsert (thousands during a large import).
    await runBatch(async () => {
    // ── Completed CSV (airbnb_.csv): full sync / overwrite ──────────────────
    const completedFile = completedFileI.files?.[0];
    completedBlock: if (completedFile) {
      const filenameMsg = filenameSlotWarning(completedFile.name, { expectPending: false });
      if (filenameMsg && !(await confirmDialog(filenameMsg, { danger: true, okLabel: 'Import Anyway' }))) {
        toast('Completed CSV import skipped', 'warning');
        break completedBlock;
      }

      const text = await completedFile.text();
      const rows = mergeReservationRows(parseAirbnbCSV(text));

      const wrongSlotMsg = wrongSlotWarning(rows, { expectFutureCheckout: false });
      if (wrongSlotMsg && !(await confirmDialog(wrongSlotMsg, { danger: true, okLabel: 'Import Anyway' }))) {
        toast('Completed CSV import skipped', 'warning');
        break completedBlock;
      }

      // Collect keys and confirmation codes present in the CSV
      const csvKeys = completedCsvKeySet(rows);
      const csvReservationCodes = new Set(
        rows.filter(r => r.type.toLowerCase() === 'reservation').map(r => r.confirmationCode).filter(Boolean)
      );
      // Only properties this CSV actually mentions can have orphans detected
      // against it — see matching comment in updatePreview above. Otherwise a
      // CSV covering only some properties would wipe out real payment history
      // for every other property, since none of their codes appear here.
      // ...and only within the date span this CSV covers for that property
      // (see csvDateRangesByProperty) — same rule as the preview.
      const csvRanges = csvDateRangesByProperty(rows, findProp);

      // Remove orphaned completed payments (airbnbKey set but not in CSV).
      // Never delete pending payments — they come from a separate CSV and aren't
      // in the completed export until after payout.
      // Pre-index generated expenses by reservationRef so each removal is O(1)
      // instead of scanning all expenses per orphaned payment.
      const orphanRefMap = buildReservationExpenseRefMap();
      for (const p of listActivePayments()) {
        if (isCompletedCsvOrphan(p, csvKeys, csvRanges)) {
          removeReservationExpenses(p, orphanRefMap);
          softDelete('payments', p.id);
          totalRemoved++;
        }
      }

      // Array-valued: more than one pending record can already share a code
      // (see historicNightMap's comment in str-rates.js for how that
      // happens) — a single code->record slot would silently see only one
      // of them, leaving any other to never get materialized/frozen.
      const pendingByCode = new Map();
      const addPendingByCode = (key, p) => {
        if (!key) return;
        (pendingByCode.get(key) || pendingByCode.set(key, []).get(key)).push(p);
      };
      for (const p of listActivePayments()) {
        if (p.source === 'airbnb' && p.status === 'pending') {
          addPendingByCode(p.confirmationCode, p);
          if (p.airbnbRef && p.airbnbRef !== p.confirmationCode) addPendingByCode(p.airbnbRef, p);
        }
      }
      // Index existing generated expenses once so rule application can find an
      // already-generated expense in O(1) (otherwise O(rows × rules × expenses)).
      const genIndex = buildGeneratedExpenseIndex();

      // Upsert each row as a separate payment line item (one per type per code)
      // Which record each line stands for (see core/airbnb-instalments.js).
      const pairs = matchCompletedRows(
        rows.map(row => ({ row, propertyId: findProp(row.listing)?.id })).filter(x => x.propertyId),
        listActivePayments());
      for (const { row, propertyId, existing, duplicates } of pairs) {
        const matched = byId('properties', propertyId);
        for (const dup of duplicates) {
          removeReservationExpenses(dup, orphanRefMap);
          softDelete('payments', dup.id);
        }
        const newFields = buildCompletedPayFields(row, matched);
        const pay = existing ? { ...existing, ...newFields } : {
          id: newId('pay'),
          propertyId: matched.id,
          stream: 'short_term_rental',
          source: 'airbnb',
          ...newFields
        };
        // Skip the write entirely when re-importing a row that hasn't actually
        // changed — upsert() always stamps a fresh updatedAt, so re-running the
        // same CSV was bumping every matched payment's timestamp on every
        // import, needlessly churning the sync history (same root cause as the
        // reservation-expense-rule no-op fix above). Uses the same
        // buildCompletedPayFields/fieldsChanged the preview above uses, so the
        // preview's counts and what actually gets written can't disagree.
        const changed = fieldsChanged(existing, newFields);
        if (changed) {
          upsert('payments', pay);
          if (existing) totalUpdated++; else totalAdded++;
        }
        if (row.type.toLowerCase() === 'reservation') ruleConflicts.push(...applyReservationExpenseRules(pay, genIndex, categoryIndex));

        // Materialize every matching pending reservation for THIS stay (there
        // can be more than one duplicate — see addPendingByCode above) — each
        // one's forecast entry freezes at whatever it was forecasted at,
        // instead of being recalculated away, so past months keep their
        // forecast history. Filtered by date overlap, not just a shared
        // confirmationCode: two genuinely different bookings can end up
        // sharing a reused code (see historicNightMap's comment in
        // str-rates.js), and without this check the other one would be
        // wrongly marked paid/settled and its forecast frozen despite no
        // such payout ever happening. Also excludes pay.id itself: when this
        // row's own `existing` match (found by matchCompletedRows) was still
        // status:'pending' at the top of this import, it's captured in
        // pendingByCode's pre-loop snapshot too — without this check it then
        // "materializes" against itself, clobbering the paid write we just
        // made with a stale, self-referencing materializedPaymentId and
        // leaving the reservation with no real paid record at all.
        if (row.confirmationCode) {
          const pendings = (pendingByCode.get(row.confirmationCode) || [])
            .filter(p => p.id !== pay.id && staysOverlap(p.airbnbCheckIn, p.airbnbCheckOut, row.checkIn, row.checkOut)
              && recordKind(p) === rowKind(row)
              && samePayoutSlot(p, row));
          for (const pending of pendings) {
            const pendingMonthKey = (pending.airbnbCheckIn || pending.date || '').slice(0, 7);
            upsert('payments', {
              ...pending,
              status: 'materialized',
              materializedPaymentId: pay.id,
              materializedAt: todayYmd()
            });
            if (pending.propertyId && pendingMonthKey && pending.airbnbKey) {
              freezeAirbnbForecastEntry(pending.propertyId, pendingMonthKey, pending.airbnbKey);
            }
          }
          // Remove only the matched entries from each key's array, not the
          // whole key — a genuinely different booking sharing this same
          // reused code (see the comment above) must stay discoverable for
          // any later row in this same import that's actually its match.
          // Always purges pay.id too (even if pendings is empty): pay itself
          // may still be sitting in pendingByCode's pre-loop snapshot (it was
          // pending when that snapshot was built) — left in place, a later
          // row sharing this code would find and re-materialize this now-paid
          // record against itself, the same self-reference bug as above.
          {
            const matchedIds = new Set(pendings.map(p => p.id));
            matchedIds.add(pay.id);
            const removeMatched = key => {
              const arr = pendingByCode.get(key);
              if (!arr) return;
              const remaining = arr.filter(p => !matchedIds.has(p.id));
              if (remaining.length) pendingByCode.set(key, remaining); else pendingByCode.delete(key);
            };
            removeMatched(row.confirmationCode);
            if (pay.airbnbRef) removeMatched(pay.airbnbRef);
            for (const pending of pendings) if (pending.airbnbRef) removeMatched(pending.airbnbRef);
          }
        }
      }
    }

    // ── Pending CSV (airbnb_pending.csv): upsert + always sync forecast ────
    const pendingFile = pendingFileI.files?.[0];
    pendingBlock: if (pendingFile) {
      const filenameMsg = filenameSlotWarning(pendingFile.name, { expectPending: true });
      if (filenameMsg && !(await confirmDialog(filenameMsg, { danger: true, okLabel: 'Import Anyway' }))) {
        toast('Pending CSV import skipped', 'warning');
        break pendingBlock;
      }

      const text = await pendingFile.text();
      const rows = mergeReservationRows(parseAirbnbCSV(text));

      const wrongSlotMsg = wrongSlotWarning(rows, { expectFutureCheckout: true });
      if (wrongSlotMsg && !(await confirmDialog(wrongSlotMsg, { danger: true, okLabel: 'Import Anyway' }))) {
        toast('Pending CSV import skipped', 'warning');
        break pendingBlock;
      }

      // Auto-cancellation sweep — run before the upsert loop so a booking that
      // both disappeared from the export AND would otherwise match by key is
      // handled once, consistently. See detectAirbnbCancellations.
      const cancelled = detectAirbnbCancellations(rows, findProp);
      applyAirbnbCancellations(cancelled);
      totalRemoved += cancelled.length;

      // Array-valued: a single slot would starve a second record under the
      // same key of future updates.
      const byAirbnbKeyP = new Map();
      for (const p of listActivePayments()) {
        if (p.airbnbKey) (byAirbnbKeyP.get(p.airbnbKey) || byAirbnbKeyP.set(p.airbnbKey, []).get(p.airbnbKey)).push(p);
      }
      // Array-valued for the same reason as pendingByCode above: more than
      // one pending record can already share an airbnbRef, and a single-slot
      // lookup would silently see only one of them, leaving the other never
      // found/updated by any future import — the exact history behind the
      // "€8/night" bug, where the correct record sat untouched since its
      // original import while a wrong duplicate kept being recreated instead.
      const pendingByRefP = new Map();
      for (const p of listActivePayments()) {
        if (p.source === 'airbnb' && p.status === 'pending' && p.airbnbRef) {
          (pendingByRefP.get(p.airbnbRef) || pendingByRefP.set(p.airbnbRef, []).get(p.airbnbRef)).push(p);
        }
      }
      // Same property + overlapping stay required (see findPaidMatchForRow) —
      // a code-only lookup could mark a genuinely new booking that reuses a
      // code as already paid/materialized.
      const paidByCodeP = buildPaidByCode(listActivePayments());
      const genIndexP = buildGeneratedExpenseIndex();
      const dupRefMapP = buildReservationExpenseRefMap();

      const keyedRows = keyPendingRows(rows.map(row => {
        const pid = findProp(row.listing)?.id;
        return { row, paidDate: pid ? findPaidMatchForRow(paidByCodeP, row, pid)?.date : null };
      }), listActivePayments());

      for (const [i, csvRow] of rows.entries()) {
        const matched = findProp(csvRow.listing);
        if (!matched) continue;
        const paid = findPaidMatchForRow(paidByCodeP, csvRow, matched.id);
        const row = keyedRows[i];
        const later = isInstalmentKey(row.airbnbKey);

        // Dedup: prefer airbnbKey match; fall back to confirmationCode (airbnbRef)
        // for payments imported before the airbnbKey field was introduced.
        let existingByKey = null;
        if (row.airbnbKey) {
          const keyMatches = byAirbnbKeyP.get(row.airbnbKey) || [];
          if (keyMatches.length > 0) {
            existingByKey = keyMatches[0];
            // Exact shared airbnbKey (already encodes the dates) is strong
            // enough evidence these are duplicates of the same booking.
            for (const dup of keyMatches.slice(1)) {
              removeReservationExpenses(dup, dupRefMapP);
              softDelete('payments', dup.id);
            }
          }
        }
        let existingByRef = null;
        if (!existingByKey && row.confirmationCode) {
          const candidates = (pendingByRefP.get(row.confirmationCode) || [])
            .filter(p => isInstalmentKey(p.airbnbKey) === later && recordKind(p) === rowKind(row) && samePayoutSlot(p, row));
          if (candidates.length > 0) {
            // More than one already exists for this booking (see
            // pendingByRefP's comment above) — consolidate onto one and
            // delete the rest so they stop lingering as permanent duplicates.
            // Only ever delete a candidate that actually overlaps this row's
            // dates: a genuinely different booking can end up sharing the
            // same reused code, and blindly deleting every OTHER candidate
            // (as this used to) wiped out that unrelated, still-valid
            // reservation along with its generated expenses.
            const overlapping = candidates.filter(p => staysOverlap(p.airbnbCheckIn, p.airbnbCheckOut, row.checkIn, row.checkOut));
            if (overlapping.length > 0) {
              existingByRef = overlapping[0];
              for (const dup of overlapping) {
                if (dup.id === existingByRef.id) continue;
                removeReservationExpenses(dup, dupRefMapP);
                softDelete('payments', dup.id);
              }
            } else if (candidates.length === 1) {
              // Single candidate with no comparable/overlapping dates (the
              // common legacy-key-format case) — still the expected match.
              existingByRef = candidates[0];
            }
            // Otherwise: multiple candidates share this code but none
            // overlap this row's dates — too ambiguous to guess which one
            // (if any) this row belongs to; fall through to creating a new
            // record rather than risk overwriting an unrelated booking.
          }
        }
        const existing = existingByKey || existingByRef;

        // If a paid payment already exists for this confirmation code, record as materialized
        // (mirrors the completed-CSV logic that materializes a pending when its paid counterpart arrives)
        const paidMatch = !existing && !later ? paid : null;
        if (paidMatch) {
          const freshPay = {
            id: newId('pay'), propertyId: matched.id, stream: 'short_term_rental', source: 'airbnb',
            amount: row.amount, amountSigned: true, currency: row.currency || matched.currency, date: row.date,
            type: 'rental', status: 'materialized',
            airbnbKey: row.airbnbKey, confirmationCode: row.confirmationCode, airbnbRef: row.confirmationCode,
            airbnbType: row.type, airbnbCheckIn: row.checkIn, airbnbCheckOut: row.checkOut,
            airbnbNights: row.nights, airbnbGrossEarnings: row.grossEarnings,
            notes: [row.guest, row.listing].filter(Boolean).join(' · '),
            materializedPaymentId: paidMatch.id, materializedAt: todayYmd()
          };
          upsert('payments', freshPay);
          totalAdded++;
          // First time we're seeing this booking, already paid out — create its
          // forecast entry straight from the pending CSV's own estimate, then
          // freeze it immediately (mirrors the normal pending→materialize path).
          if (row.airbnbKey) {
            syncAirbnbForecastEntry({ ...freshPay, status: 'pending' });
            const monthKey = (row.checkIn || row.date || '').slice(0, 7);
            if (monthKey) freezeAirbnbForecastEntry(matched.id, monthKey, row.airbnbKey);
          }
          continue;
        }

        // An already-realized record (paid, or materialized into one) must
        // never be dragged back to 'pending' by a later import of the
        // upcoming-reservations report — Airbnb's export keeps listing a
        // booking as upcoming right up until checkout, long after its actual
        // payout (or an earlier duplicate's materialization) has already
        // landed. Matching it here via byAirbnbKeyP/pendingByRefP (neither of
        // which filters by status) and then hardcoding status:'pending' onto
        // it below regresses its status while leaving its materializedPaymentId
        // /materializedAt untouched (Object.assign only touches payFields'
        // own keys) — producing a "pending zombie" that still points at a
        // payout, and duplicating this reservation's row in Property Payments.
        if (existing && existing.status !== 'pending') continue;

        const payFields = {
          amount: row.amount,
          amountSigned: true, // true CSV sign — see parseAmtSigned
          currency: row.currency || matched.currency,
          date: row.date,
          type: 'rental',
          status: 'pending',
          airbnbKey: row.airbnbKey,
          confirmationCode: row.confirmationCode,
          airbnbRef: row.confirmationCode,
          airbnbType: row.type,
          airbnbBookingDate: row.bookingDate,
          airbnbCheckIn: row.checkIn,
          airbnbCheckOut: row.checkOut,
          airbnbNights: row.nights,
          airbnbServiceFee: row.serviceFee,
          airbnbCleaningFee: row.cleaningFee,
          airbnbGrossEarnings: row.grossEarnings,
          avgGross: row.avgGross,
          avgNightlyRate: row.avgNightExclCleaning,
          avgNightInclCleaning: row.avgNightInclCleaning,
          avgNightExclCleaning: row.avgNightExclCleaning,
          notes: [row.guest, row.listing].filter(Boolean).join(' · ')
        };

        let pay;
        if (existing) {
          // Skip the write when re-importing a row that hasn't actually
          // changed — upsert() always stamps a fresh updatedAt, so re-running
          // the same CSV was bumping every matched pending payment's timestamp
          // on every import for no real reason.
          const changed = Object.keys(payFields).some(k => (existing[k] ?? null) !== (payFields[k] ?? null));
          // Migrate old-format records (no airbnbKey) to new format
          Object.assign(existing, payFields);
          pay = existing;
          if (changed) {
            upsert('payments', pay);
            totalUpdated++;
          }
        } else {
          pay = { id: newId('pay'), propertyId: matched.id, stream: 'short_term_rental', source: 'airbnb', ...payFields };
          upsert('payments', pay);
          totalAdded++;
        }

        if (row.type?.toLowerCase() === 'reservation') ruleConflicts.push(...applyReservationExpenseRules(pay, genIndexP, categoryIndex));

        syncAirbnbForecastEntry(pay);
        // Keep the lookup current within this same loop — see the matching
        // comment in the completed-CSV block above.
        if (row.airbnbKey) byAirbnbKeyP.set(row.airbnbKey, [pay]);
      }
    }
    });

    const parts = [`${totalAdded} new`, `${totalUpdated} updated`];
    if (totalRemoved > 0) parts.push(`${totalRemoved} removed`);
    toast(`Imported: ${parts.join(', ')}`, 'success');
    const ruleWarning = formatRuleConflictWarning(ruleConflicts);
    if (ruleWarning) toast(ruleWarning, 'warning', 8000);
    closeModal();
    setTimeout(() => navigate('payments'), 200);
  }});

  openModal({
    title: 'Import Airbnb CSV',
    body,
    footer: [button('Cancel', { onClick: closeModal }), importBtn],
    large: true
  });
}

// confirmationCode -> [paid payments] (array: codes can be reused).
function buildPaidByCode(pays) {
  const m = new Map();
  for (const p of pays) {
    if (p.status !== 'paid' || !p.confirmationCode) continue;
    (m.get(p.confirmationCode) || m.set(p.confirmationCode, []).get(p.confirmationCode)).push(p);
  }
  return m;
}

// The paid record a pending-CSV row is already settled by: same code, same
// property, and overlapping stay dates (mirrors the completed path's
// staysOverlap check). When the dates can't be compared at all (a legacy
// record or an export without stay columns), a single same-property
// candidate is still accepted — the same fallback pendingByRefP uses — so
// such rows keep materializing instead of turning into duplicate pendings.
function findPaidMatchForRow(paidByCode, row, propertyId) {
  if (!row.confirmationCode) return null;
  const overlaps = (ci1, co1, ci2, co2) => !!(ci1 && co1 && ci2 && co2 && ci1 < co2 && ci2 < co1);
  // Only a payment of the same kind settles a line, the closest in time first.
  const gap = p => (p.date && row.date ? Math.abs(diffDaysYmd(p.date, row.date)) : 0);
  const sameProp = (paidByCode.get(row.confirmationCode) || [])
    .filter(p => p.propertyId === propertyId && recordKind(p) === rowKind(row))
    .sort((a, b) => gap(a) - gap(b));
  const hit = sameProp.find(p => overlaps(p.airbnbCheckIn, p.airbnbCheckOut, row.checkIn, row.checkOut));
  if (hit) return hit;
  const rowHasDates = !!(row.checkIn && row.checkOut);
  if (sameProp.length === 1 && (!rowHasDates || !(sameProp[0].airbnbCheckIn && sameProp[0].airbnbCheckOut))) return sameProp[0];
  return null;
}

// Per property, the [min, max] payout-date span a completed CSV covers.
// Orphan detection is limited to it: an export filtered to e.g. the last 3
// months says nothing about older payouts, and used to soft-delete every
// older Airbnb payment of each property it mentioned.
function csvDateRangesByProperty(rows, findProp) {
  const ranges = new Map(); // propertyId -> { min, max }
  for (const r of rows) {
    const pid = findProp(r.listing)?.id;
    if (!pid || !r.date) continue;
    const cur = ranges.get(pid);
    if (!cur) ranges.set(pid, { min: r.date, max: r.date });
    else { if (r.date < cur.min) cur.min = r.date; if (r.date > cur.max) cur.max = r.date; }
  }
  return ranges;
}

// Shared by the import preview and the apply step so their counts agree.
// Never touches pending payments — those come from the separate pending CSV.
// Airbnb keys present in a completed CSV. `skippedCodes` holds the
// confirmation codes of rows skipped for an unreadable date: those bookings
// are still in the export, so they must never be treated as removed.
function completedCsvKeySet(rows) {
  const keys = new Set(rows.map(r => r.airbnbKey).filter(Boolean));
  keys.skippedCodes = new Set((rows.invalidRows || []).map(r => r.confirmationCode).filter(Boolean));
  keys.codes = new Set(rows.map(r => r.confirmationCode).filter(Boolean));
  keys.codeKinds = new Set(rows.map(r => `${r.confirmationCode}|${rowKind(r)}`));
  return keys;
}

function isCompletedCsvOrphan(p, csvKeys, csvRanges) {
  if (p.source !== 'airbnb' || p.status === 'pending' || !p.airbnbKey || csvKeys.has(baseKey(p.airbnbKey))) return false;
  if (p.confirmationCode && csvKeys.skippedCodes?.has(p.confirmationCode)) return false;
  // A booking listed only by another kind of line (say just its refund) says
  // nothing about this payment.
  if (csvKeys.codes?.has(p.confirmationCode) && !csvKeys.codeKinds.has(`${p.confirmationCode}|${recordKind(p)}`)) return false;
  const range = csvRanges.get(p.propertyId);
  if (!range || !p.date) return false;
  return p.date >= range.min && p.date <= range.max;
}

// Builds the field set a completed-CSV row would write onto a payment, shared
// between the preview (which needs to know whether a match will actually
// change anything) and the apply step (which needs the same fields to write).
// Keeping this in one place is what lets the preview's "update" count and the
// apply step's actual write count agree — they were computed independently
// before, which is why a byte-identical re-import could preview "232 update"
// while genuinely changing zero records.
function buildCompletedPayFields(row, matched) {
  return {
    amount: row.amount,
    // `amount` carries the CSV's true sign (see parseAmtSigned). Legacy
    // records without this flag were stored unsigned (always positive).
    amountSigned: true,
    currency: row.currency || matched.currency,
    date: row.date,
    type: 'rental',
    status: 'paid',
    airbnbKey: row.airbnbKey,
    confirmationCode: row.confirmationCode,
    airbnbRef: row.confirmationCode,
    airbnbType: row.type,
    airbnbBookingDate: row.bookingDate,
    airbnbCheckIn: row.checkIn,
    airbnbCheckOut: row.checkOut,
    airbnbNights: row.nights,
    airbnbServiceFee: row.serviceFee,
    airbnbCleaningFee: row.cleaningFee,
    airbnbGrossEarnings: row.grossEarnings,
    avgGross: row.avgGross,
    avgNightlyRate: row.avgNightExclCleaning,
    avgNightInclCleaning: row.avgNightInclCleaning,
    avgNightExclCleaning: row.avgNightExclCleaning,
    notes: [row.guest, row.listing].filter(Boolean).join(' · ')
  };
}

function fieldsChanged(existing, newFields) {
  return !existing || Object.keys(newFields).some(k => (existing[k] ?? null) !== (newFields[k] ?? null));
}

// RFC-4180-compliant CSV parser with flexible Airbnb column mapping.
// The returned array carries extra properties for the import preview:
// `unrecognizedHeaders`, `warnings` (strings) and `invalidRows` ({ line,
// reason, confirmationCode, listing, type } — rows skipped because a date
// could not be read as a real calendar date).
function parseAirbnbCSV(text) {
  // Single pass over the whole file; a quoted field may contain newlines
  // (e.g. a multi-line guest note). See core/csv.js.
  const { rows: rawRows, unterminatedQuote } = parseCsvRows(text);
  const warnings = [];
  if (unterminatedQuote) {
    warnings.push(`A quote opened on line ${unterminatedQuote} is never closed — everything after it was read as one field. Check the file; rows from that line on may be missing.`);
  }

  // Amounts: US (1,234.56), European (1.234,56 / 1234,56) and Hungarian
  // (150.000) formatting; parseAmtSigned keeps the CSV's true sign (Airbnb
  // exports deductions such as adjustments as negative amounts; "(12.34)",
  // a leading/trailing minus and a Unicode minus are read as negative).
  // parseAmt is its magnitude, used for fee columns.
  const parseAmtSigned = parseAmountSigned;
  const parseAmt = str => Math.abs(parseAmtSigned(str));

  // Find the header row (first row with any non-empty field)
  const headerRowIdx = rawRows.findIndex(r => r.some(f => f));
  if (headerRowIdx === -1) {
    const empty = [];
    empty.unrecognizedHeaders = []; empty.warnings = warnings; empty.invalidRows = [];
    return empty;
  }
  const headers = rawRows[headerRowIdx].map(h =>
    h.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  );

  // Flexible column lookup — tries each name until a match is found.
  // recognizedIdx records every header index any candidate list actually
  // matches (exact or prefix), independent of the per-row bounds check, so
  // we can report which CSV columns the importer doesn't understand at all —
  // those are silently dropped otherwise, with no signal to the user.
  const headerIdx = new Map(headers.map((h, i) => [h, i]));
  const recognizedIdx = new Set();
  const col = (row, ...candidates) => {
    for (const name of candidates) {
      const exact = headerIdx.get(name);
      if (exact != null) {
        // An exact header match is authoritative for this candidate name —
        // commit to that column and report missing (not fall through to a
        // same-prefix header further down, which used to silently substitute
        // a DIFFERENT column's value) when a short/malformed row doesn't
        // reach that index.
        recognizedIdx.add(exact);
        return exact < row.length ? (row[exact] ?? '').trim() : '';
      }
      for (const [h, i] of headerIdx) {
        if (h.startsWith(name)) {
          recognizedIdx.add(i);
          if (i < row.length) return (row[i] ?? '').trim();
        }
      }
    }
    return '';
  };

  const results = [];
  const invalidRows = [];
  const DATE_COLS = {
    date:     ['date', 'paid date', 'payout date', 'transaction date'],
    booking:  ['booking date', 'booked date', 'booked on'],
    checkIn:  ['start date', 'check in', 'checkin', 'arrival date'],
    checkOut: ['end date', 'checkout', 'check out', 'departure date']
  };
  const dataRows = [];
  rawRows.forEach((r, i) => { if (i > headerRowIdx && r.some(f => f)) dataRows.push({ row: r, lineNo: i + 1 }); });

  // Day/month order is decided once per file: Airbnb's US export is
  // MM/DD/YYYY, an EU-locale export is DD/MM/YYYY. Reading "13/02/2026" as
  // MM/DD used to store "2026-13-02" and file the row under a month that
  // doesn't exist.
  const dateOrder = detectDateOrder(dataRows.flatMap(({ row }) =>
    Object.values(DATE_COLS).map(names => col(row, ...names))));
  const dayFirst = dateOrder.dayFirst;
  if (dateOrder.conflicting) {
    warnings.push('This file mixes DD/MM and MM/DD dates — rows whose date is not a real calendar date in MM/DD order were skipped. Check the dates in the file.');
  } else if (dateOrder.ambiguous) {
    warnings.push('No date in this file has a day above 12, so DD/MM and MM/DD can\'t be told apart — dates were read as MM/DD (Airbnb\'s US format). Check a few dates in the preview.');
  }
  const pd = raw => parseImportDate(raw, { dayFirst });

  for (const { row, lineNo } of dataRows) {

    // Transaction type — skip "Payout" rows (settlement rows, not reservation data)
    const type = col(row, 'type', 'transaction type') || 'Reservation';
    if (type.toLowerCase() === 'payout') continue;

    // Confirmation Code is the reservation idempotency key; combined with type for uniqueness
    const confirmationCode = col(row, 'confirmation code', 'confirmation', 'reservation code', 'reference', 'transaction id', 'trans id', 'code');

    // Dates
    const dateRaw        = col(row, ...DATE_COLS.date);
    const bookingDateRaw = col(row, ...DATE_COLS.booking);
    const checkInRaw     = col(row, ...DATE_COLS.checkIn);
    const checkOutRaw    = col(row, ...DATE_COLS.checkOut);
    // A date cell that is present but isn't a real calendar date makes the
    // row untrustworthy (month keys, sorting, nights) — skip it and report
    // it in the preview rather than storing an invalid date.
    // (A cell without any digit, e.g. "—", counts as empty.)
    const badDate = [dateRaw, bookingDateRaw, checkInRaw, checkOutRaw].find(v => v && /\d/.test(v) && !pd(v));
    const date    = pd(dateRaw) || pd(checkInRaw);
    if (badDate || !date) {
      invalidRows.push({
        line: lineNo,
        reason: badDate ? `Invalid date "${badDate}"` : 'No date',
        confirmationCode,
        listing: col(row, 'listing', 'listing name', 'property'),
        type
      });
      continue;
    }

    const nights = parseInt(col(row, 'nights', 'number of nights'), 10) || 0;

    // Financials
    // Payout amount keeps its TRUE sign (stored as-is, flagged amountSigned on
    // the payment) so a negative adjustment reduces revenue everywhere.
    // Service/cleaning fees stay magnitudes; gross earnings follow the
    // payout's sign when the CSV doesn't provide its own (signed) value.
    const amount      = parseAmtSigned(col(row, 'amount', 'payout', 'total amount', 'paid out'));
    const serviceFee  = parseAmt(col(row, 'service fee', 'host fee', 'airbnb fee'));
    const cleaningFee = parseAmt(col(row, 'cleaning fee'));
    // Use the CSV's own "Gross earnings" column when present; otherwise amount + serviceFee
    const grossRaw    = col(row, 'gross earnings', 'gross earning', 'gross');
    const grossEarnings = grossRaw ? parseAmtSigned(grossRaw) : (amount < 0 ? amount - serviceFee : amount + serviceFee);
    const listing = col(row, 'listing', 'listing name', 'property');

    // Rows without a confirmation code (e.g. "Adjustment"/"Resolution
    // Adjustment" rows Airbnb doesn't code) always fell through the airbnbKey
    // match as brand-new, duplicating on every re-import of the same file.
    // Fall back to a composite key from fields that are stable across
    // identical re-exports of the same historical data.
    // Math.abs: keys were built from the unsigned amount before sign support
    // — keeping that makes a re-import still match (and correct the sign of)
    // existing records instead of treating them as orphans.
    const airbnbKey = confirmationCode
      ? `${confirmationCode}|${type}`
      : `noref|${type}|${date}|${Math.abs(amount).toFixed(2)}|${listing}`;

    results.push({
      date,
      bookingDate:          pd(bookingDateRaw) || '',
      checkIn:              pd(checkInRaw) || '',
      checkOut:             pd(checkOutRaw) || '',
      nights,
      type,
      confirmationCode,
      airbnbKey,
      amount,
      serviceFee,
      cleaningFee,
      grossEarnings,
      avgGross:             nights > 0 ? Math.round((grossEarnings / nights) * 100) / 100 : 0,
      avgNightInclCleaning: nights > 0 ? Math.round((amount / nights) * 100) / 100 : 0,
      avgNightExclCleaning: nights > 0 ? Math.round(((amount - cleaningFee) / nights) * 100) / 100 : 0,
      currency:             col(row, 'currency', 'currency code') || 'EUR',
      guest:                col(row, 'guest', 'guest name'),
      listing
    });
  }

  // Attached as a property on the array (rather than changing the return
  // shape) so every existing call site — which all treat the result as a
  // plain array of rows — keeps working unchanged; callers that want to
  // surface the warning (the import preview) can opt in via this property.
  results.unrecognizedHeaders = headers.filter((h, i) => h && !recognizedIdx.has(i));
  if (invalidRows.length) {
    const sample = invalidRows.slice(0, 3).map(r => `row ${r.line}: ${r.reason}`).join('; ');
    warnings.push(`${invalidRows.length} row${invalidRows.length === 1 ? '' : 's'} skipped — ${sample}${invalidRows.length > 3 ? '; …' : ''}`);
  }
  results.warnings = warnings;
  results.invalidRows = invalidRows;
  return results;
}

// Merge Reservation rows that share the same confirmation code + check-in + check-out
// into a single row with summed monetary fields.  Non-Reservation rows pass through
// unchanged.  The merged row uses a 3-field airbnbKey so it is unique per stay, not
// just per confirmation code.
function mergeReservationRows(rows) {
  const out = [];
  const groups = new Map(); // `${code}|${checkIn}|${checkOut}` → merged row

  for (const row of rows) {
    if (row.type.toLowerCase() === 'reservation' && row.confirmationCode) {
      const gKey = `${row.confirmationCode}|${row.checkIn || ''}|${row.checkOut || ''}`;
      const g = (groups.get(gKey) || []).find(x => samePayout(x, row));
      if (g) {
        g.amount        += row.amount;
        g.serviceFee    += row.serviceFee;
        g.cleaningFee   += row.cleaningFee;
        g.grossEarnings += row.grossEarnings;
      } else {
        const merged = { ...row, airbnbKey: gKey };
        (groups.get(gKey) || groups.set(gKey, []).get(gKey)).push(merged);
        out.push(merged);
      }
    } else {
      out.push(row);
    }
  }

  // Recompute per-night averages from the merged totals
  for (const g of [...groups.values()].flat()) {
    if (g.nights > 0) {
      g.avgGross             = Math.round((g.grossEarnings / g.nights) * 100) / 100;
      g.avgNightInclCleaning = Math.round((g.amount / g.nights) * 100) / 100;
      g.avgNightExclCleaning = Math.round(((g.amount - g.cleaningFee) / g.nights) * 100) / 100;
    }
  }

  out.unrecognizedHeaders = rows.unrecognizedHeaders;
  out.warnings = rows.warnings || [];
  out.invalidRows = rows.invalidRows || [];
  return out;
}

// ── Property forecast revenue: one itemized entry per Airbnb booking ───────
//
// Property forecast revenue is the sum of manual off-platform entries[] plus
// one entry per Airbnb booking — all sharing the same entries[] mechanism
// (see core/data.js upsertForecastEntry, which derives `revenue` from their
// sum). Each Airbnb-sourced entry is keyed by a stable `bookingKey` (the
// payment's airbnbKey) rather than by month, so it can be found and updated
// across re-imports without being confused with any other booking, and so it
// can survive independently of any other booking in the same month.
//
// Lifecycle (entry.bookingStatus):
//   'pending'     — booking not yet paid out; amount keeps syncing from the
//                   pending CSV on every re-import (unless entry.overridden).
//   'materialized'— booking paid out; the entry FREEZES here permanently at
//                   whatever amount it last held as 'pending' — this is what
//                   lets a past month keep its forecast instead of the old
//                   behavior of recalculating it away to zero.
//   'cancelled'   — system-detected cancellation (see cancelAirbnbForecastEntry).
//   'removed'     — user manually deleted this line.
// 'cancelled'/'removed' entries are kept as tombstones (excluded from the
// revenue sum by core/data.js, but never spliced out) so a later re-import of
// the same booking can never resurrect a line the data/user already settled.

function findAirbnbForecastEntry(forecastId, monthKey, bookingKey) {
  return getForecastEntries(forecastId, monthKey).find(e => e.bookingKey === bookingKey);
}

function airbnbEntryFieldsFromPayment(payment) {
  const guest = payment.guestName || (payment.notes || '').split(' · ')[0] || '';
  const nights = payment.airbnbNights || 0;
  return {
    description: [guest, payment.confirmationCode].filter(Boolean).join(' — ') || 'Airbnb reservation',
    notes: `${nights} night${nights === 1 ? '' : 's'} · ${payment.airbnbCheckIn || ''} – ${payment.airbnbCheckOut || ''}`,
    guest, confirmationCode: payment.confirmationCode || '',
    nights, checkIn: payment.airbnbCheckIn || payment.date || '', checkOut: payment.airbnbCheckOut || ''
  };
}

// Create or refresh a single booking's forecast line while it's still
// pending. No-ops once the line has frozen (materialized) or been tombstoned
// (cancelled/removed), and no-ops on the amount/description if the user has
// manually overridden this specific line — so re-importing the same pending
// CSV can keep updating every other booking without clobbering an edit.
function syncAirbnbForecastEntry(payment) {
  if (!payment?.propertyId || payment.source !== 'airbnb' || !payment.airbnbKey) return;
  const monthKey = (payment.airbnbCheckIn || payment.date || '').slice(0, 7);
  if (!monthKey) return;
  const fc = getOrCreateForecast('property', payment.propertyId, monthKey.slice(0, 4));
  const existing = findAirbnbForecastEntry(fc.id, monthKey, payment.airbnbKey);
  if (existing && existing.bookingStatus !== 'pending') return; // frozen or tombstoned
  if (existing?.overridden) return;
  const amount = Math.round(toEUR(payment.amount, payment.currency, payment.date) * 100) / 100;
  if (isInstalmentKey(payment.airbnbKey)) {
    const base = baseKey(payment.airbnbKey);
    const whole = findAirbnbForecastEntry(fc.id, monthKey, base);
    const paid = listActivePayments().filter(p => p.status === 'paid' && p.airbnbKey === base)
      .reduce((s, p) => s + toEUR(p.amount, p.currency, p.date), 0);
    // Money the whole-stay line already stands for: what was paid, and the
    // instalment still waiting under the stay's own key.
    const waiting = listActivePayments().filter(p => p.status === 'pending' && p.airbnbKey === base)
      .reduce((s, p) => s + toEUR(p.amount, p.currency, p.date), 0);
    if (whole && whole.amount >= paid + waiting + amount - 1) return;
  }
  upsertForecastEntry(fc.id, monthKey, {
    id: existing?.id, bookingKey: payment.airbnbKey, amount, auto: true, bookingStatus: 'pending',
    ...airbnbEntryFieldsFromPayment(payment)
  });
}

// Freeze a booking's forecast line once its payment materializes/pays out —
// stops it from ever being recalculated again, preserving whatever it was
// forecasted at rather than deleting or zeroing it.
function freezeAirbnbForecastEntry(propertyId, monthKey, bookingKey) {
  if (!propertyId || !monthKey || !bookingKey) return;
  const fc = getOrCreateForecast('property', propertyId, monthKey.slice(0, 4));
  const existing = findAirbnbForecastEntry(fc.id, monthKey, bookingKey);
  if (!existing || existing.bookingStatus === 'cancelled' || existing.bookingStatus === 'removed') return;
  upsertForecastEntry(fc.id, monthKey, { ...existing, bookingStatus: 'materialized' });
}

// Tombstone a booking's forecast line — used both for an auto-detected
// cancellation (userInitiated: false) and a user manually deleting an
// Airbnb-sourced line (userInitiated: true). Never touches an already-
// materialized (settled/real) entry — a genuine payout is never retracted.
function cancelAirbnbForecastEntry(propertyId, monthKey, bookingKey, { userInitiated = false } = {}) {
  if (!propertyId || !monthKey || !bookingKey) return;
  const fc = getOrCreateForecast('property', propertyId, monthKey.slice(0, 4));
  const existing = findAirbnbForecastEntry(fc.id, monthKey, bookingKey);
  if (!existing || existing.bookingStatus === 'materialized') return;
  upsertForecastEntry(fc.id, monthKey, { ...existing, bookingStatus: userInitiated ? 'removed' : 'cancelled', overridden: userInitiated || existing.overridden });
}

// One-time-per-load, idempotent backfill: reconstructs itemized forecast
// entries for any active/materialized Airbnb payment that doesn't have one
// yet — covers bookings imported before this itemized model existed (whose
// forecast contribution had already been recalculated away to zero under the
// old single-lump-sum-per-month behavior). Safe to call repeatedly; a
// booking that already has an entry is left untouched.
export function backfillAirbnbForecastEntries(propertyId) {
  for (const p of listActivePayments()) {
    if (p.propertyId !== propertyId || p.source !== 'airbnb' || !p.airbnbKey) continue;
    if (p.status !== 'pending' && p.status !== 'materialized') continue;
    const monthKey = (p.airbnbCheckIn || p.date || '').slice(0, 7);
    if (!monthKey) continue;
    const fc = getOrCreateForecast('property', propertyId, monthKey.slice(0, 4));
    if (findAirbnbForecastEntry(fc.id, monthKey, p.airbnbKey)) continue;
    syncAirbnbForecastEntry(p);
    if (p.status === 'materialized') freezeAirbnbForecastEntry(propertyId, monthKey, p.airbnbKey);
  }
}

// Auto-cancellation detection for still-pending Airbnb bookings, evaluated
// each time a pending CSV is imported. Two independent signals, combined:
//   1. Proactive: a pending booking with a FUTURE check-in whose key AND
//      confirmation code are both missing from the freshly imported pending
//      CSV — Airbnb no longer lists it as upcoming. Confirmation code is
//      checked as well as the exact key (not the key alone) because the key's
//      format has changed over app history, so an old-format key can go
//      "missing" for a booking that's still very much active under a newer
//      key. Scoped to properties the CSV actually covers (csvPropertyIds) so
//      a partial/per-property export can't wrongly cancel bookings for
//      properties it doesn't mention, and scoped to future check-in only
//      because the pending export is inherently forward-looking — a
//      past-dated pending record is always "missing" regardless of whether
//      it was cancelled, so that's not a real signal.
//   2. Safety-net: a pending booking whose checkout is more than
//      CANCEL_GRACE_DAYS in the past and that never materialized — catches
//      anything rule 1 missed (e.g. a skipped reimport), independent of
//      property scope since it's purely time-based. The grace period avoids
//      mistaking Airbnb's normal payout lag after checkout for a cancellation.
// Either signal is overridden by a paid-match guard: if a `paid` payment
// already exists for the same confirmation code (e.g. a partial refund under
// a cancellation policy — Airbnb still pays the host something), this is a
// real, if reduced, transaction, not a cancellation — freeze instead of cancel.
const CANCEL_GRACE_DAYS = 7;

function detectAirbnbCancellations(rows, findProp) {
  const csvKeys = new Set(rows.map(r => r.airbnbKey).filter(Boolean));
  // airbnbKey's format has changed over time (e.g. `code|type` -> `code|
  // checkIn|checkOut` — see pendingByRefP's comment above), so a record still
  // holding an old-format key never matches a freshly parsed row for the very
  // same, still-active booking — only its exact key string is "missing", not
  // the booking itself. That false positive is what deleted a dozen genuinely
  // live reservations in one sweep before this fix: each was recreated from
  // the same CSV row seconds later, but the stale-keyed original still got
  // cancelled first. Falling back to confirmationCode closes that gap.
  // Rows skipped for an unreadable date still name a live booking.
  const csvCodes = new Set([...rows, ...(rows.invalidRows || [])].map(r => r.confirmationCode).filter(Boolean));
  const csvPropertyIds = new Set(rows.map(r => findProp(r.listing)?.id).filter(Boolean));
  const paidCodes = new Set(listActivePayments().filter(p => p.status === 'paid' && p.confirmationCode).map(p => p.confirmationCode));
  const todayStr = today();
  const graceMs = CANCEL_GRACE_DAYS * 86400000;

  return listActivePayments().filter(p => {
    if (!(p.source === 'airbnb' && p.status === 'pending' && p.airbnbKey)) return false;
    if (p.confirmationCode && paidCodes.has(p.confirmationCode)) return false; // paid-match guard
    const checkIn = p.airbnbCheckIn || p.date || '';
    const checkOut = p.airbnbCheckOut || '';
    const isFutureCheckIn = checkIn > todayStr;
    const missingFromFreshExport = csvPropertyIds.has(p.propertyId) &&
      !csvKeys.has(p.airbnbKey) &&
      !(p.confirmationCode && csvCodes.has(p.confirmationCode));
    if (isFutureCheckIn && missingFromFreshExport) return true;
    // Safety-net only fires when the booking is ALSO missing from this fresh
    // export — a booking still listed there just has a legitimately delayed
    // payout (bank verification hold, cross-border transfer lag), not a
    // cancellation, and shouldn't be swept up purely by checkout age.
    if (checkOut && missingFromFreshExport &&
        (new Date(`${todayStr}T00:00:00Z`).getTime() - new Date(`${checkOut}T00:00:00Z`).getTime()) > graceMs) return true;
    return false;
  });
}

function applyAirbnbCancellations(cancelledPayments) {
  const refMap = buildReservationExpenseRefMap();
  for (const p of cancelledPayments) {
    const monthKey = (p.airbnbCheckIn || p.date || '').slice(0, 7);
    removeReservationExpenses(p, refMap);
    softDelete('payments', p.id);
    if (monthKey) cancelAirbnbForecastEntry(p.propertyId, monthKey, p.airbnbKey);
  }
}

function exportCSV(rows) {
  const headers = [
    'id', 'date', 'propertyId', 'amount', 'currency', 'type', 'status', 'source', 'stream',
    'confirmationCode', 'notes', 'airbnbCheckIn', 'airbnbCheckOut', 'airbnbNights',
    'airbnbGrossEarnings', 'airbnbServiceFee', 'airbnbCleaningFee', 'avgNightExclCleaning', 'avgGross'
  ];
  // core/csv.js: RFC 4180 quoting, formula-injection guard, UTF-8 BOM.
  downloadCsv(`payments-${today()}.csv`, [headers, ...rows.map(r => headers.map(h => r[h]))]);
  toast(`CSV downloaded (${rows.length} payment(s))`, 'success');
}
