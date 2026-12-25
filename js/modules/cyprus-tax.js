// Cyprus Provisional Corporation Tax Calculator
import { state, markDirty } from '../core/state.js';
import { el, input, select, button, formRow, toast, openModal, today } from '../core/ui.js';
import { formatEUR, toEUR, listActivePayments, listActive, availableYears, isCapEx, byId, companyPropIds, isCompanyRecord, generatePaymentSchedule, isAccruedInvoice, isDeductibleExpense } from '../core/data.js';
import { mkKpiCard, mkModalTable, mkSectionLabel, mkSummaryGrid, mkDrillValue } from './analytics-helpers.js';

// Per-year figures only — `year` itself lives once at the root (see
// getCyprusTaxRoot), never inside a year's own bucket.
//
// Cyprus's standard corporate tax rate rose from 12.5% to 15% for tax years
// starting 1 January 2026 (OECD Pillar Two alignment). Existing saved
// configs keep whatever rate they were set to — this only affects the
// default a brand-new (never-configured) year starts from. The rate below is
// the 2026+ figure; use cyprusTaxYearDefaults(year) for a year-correct
// default (12.5% for tax years before 2026).
export const CYPRUS_TAX_YEAR_DEFAULTS = {
  corpTaxRate: 15,
  bufferEnabled: true,
  bufferPct: 10,
  actualRevenue: 0,
  forecastRevenue: 0,
  actualExpenses: 0,
  forecastExpenses: 0,
  nonDeductibleExpenses: 0,
  taxAllowances: 0,
  estimatedFinalTax: 0,
  julPayment: 0,
  decRevRevenue: 0,
  decRevExpenses: 0,
  decRevNonDeductible: 0,
  decRevAllowances: 0,
};

export function defaultCorpTaxRate(year) {
  return Number(year) >= 2026 ? 15 : 12.5;
}

export function cyprusTaxYearDefaults(year) {
  return { ...CYPRUS_TAX_YEAR_DEFAULTS, corpTaxRate: defaultCorpTaxRate(year) };
}

// Legacy shape (before per-year isolation) stored every field flat on
// `cyprusTax` itself, with a single `year` field selecting which year's
// figures were "currently" being edited — switching that dropdown never
// reset the other fields, so one year's revenue/payments/estimates silently
// bled into the next. This runs at most once per device: it moves whatever
// was already there into `byYear[year]` so existing data isn't lost, and
// `root.byYear` existing afterward is what marks the migration as done.
function migrateLegacyCyprusTax(root) {
  const legacyYear = root.year || String(new Date().getFullYear());
  const legacyData = {};
  for (const k of Object.keys(CYPRUS_TAX_YEAR_DEFAULTS)) {
    if (root[k] !== undefined) { legacyData[k] = root[k]; delete root[k]; }
  }
  root.byYear = { [legacyYear]: { ...cyprusTaxYearDefaults(legacyYear), ...legacyData } };
}

export function getCyprusTaxRoot() {
  if (!state.db.settings) state.db.settings = {};
  if (!state.db.settings.cyprusTax) {
    state.db.settings.cyprusTax = { year: String(new Date().getFullYear()), byYear: {} };
  }
  const root = state.db.settings.cyprusTax;
  if (!root.byYear) migrateLegacyCyprusTax(root);
  return root;
}

// Read-only existence check — unlike getCyprusTaxYearConfig, never creates a
// default entry as a side effect of checking, so callers (e.g. dividends.js,
// deciding whether to show a tax estimate at all) can probe a year without
// silently persisting an empty bucket for it.
export function hasCyprusTaxYearConfig(year) {
  const root = getCyprusTaxRoot();
  return !!root.byYear[String(year)];
}

// Returns a merged, read-only VIEW `{ year, ...yearFigures }` — kept in this
// shape so every existing call site here and in analytics-tax.js (which reads
// `cfg().year`/`s.corpTaxRate`/etc. throughout) keeps working unchanged.
// Never mutate the returned object directly — use persistCyprusTaxYearConfig.
// Read-only: a never-configured year returns its defaults WITHOUT creating a
// bucket (only persistCyprusTaxYearConfig does), so merely viewing a year
// can't make hasCyprusTaxYearConfig() true for it.
export function getCyprusTaxYearConfig(year) {
  const root = getCyprusTaxRoot();
  const yr = year != null ? String(year) : (root.year || String(new Date().getFullYear()));
  return { year: yr, ...(root.byYear[yr] || cyprusTaxYearDefaults(yr)) };
}

export function setCyprusTaxYear(year) {
  getCyprusTaxRoot().year = String(year);
  markDirty();
}

export function persistCyprusTaxYearConfig(patch, year) {
  const root = getCyprusTaxRoot();
  const yr = year != null ? String(year) : (root.year || String(new Date().getFullYear()));
  if (!root.byYear[yr]) root.byYear[yr] = cyprusTaxYearDefaults(yr);
  Object.assign(root.byYear[yr], patch);
  markDirty();
}

function cfg() { return getCyprusTaxYearConfig(); }

function persist(patch) {
  if ('year' in patch) {
    const { year: newYear, ...rest } = patch;
    if (newYear !== undefined) setCyprusTaxYear(newYear);
    if (Object.keys(rest).length) persistCyprusTaxYearConfig(rest);
  } else {
    persistCyprusTaxYearConfig(patch);
  }
}

const safeN = v => (isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
const fmtE  = v => formatEUR(Math.max(0, v), { minFrac: 2 });

// Per-keystroke handler, debounced: runs `fn` once typing pauses for `ms`,
// and straight away when the field is left (blur/change) so the last value
// is never lost or applied late (e.g. after switching the tax year). A timer
// still pending when the view is torn down still fires — nothing is dropped.
function debouncedInput(inputEl, fn, ms = 300) {
  let t = null;
  const run = () => { t = null; fn(); };
  inputEl.addEventListener('input', () => { clearTimeout(t); t = setTimeout(run, ms); });
  const flush = () => { if (t === null) return; clearTimeout(t); run(); };
  inputEl.addEventListener('blur', flush);
  inputEl.addEventListener('change', flush);
}

// { debounce: ms } — for handlers that persist + re-render: see debouncedInput.
const mkCurrencyInput = (val, style, onValue, { debounce = 0 } = {}) => {
  const fmt   = v => v > 0 ? new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v) : '';
  const parse = s => { const n = parseFloat((s || '').replace(/[^0-9.]/g, '')); return isFinite(n) && n > 0 ? n : 0; };
  const i = el('input', { class: 'input', type: 'text', style: style || 'width:100%', inputmode: 'decimal', placeholder: '0.00', autocomplete: 'off' });
  const initVal = safeN(val);
  i.value = initVal > 0 ? fmt(initVal) : '';
  i.addEventListener('focus', () => { const n = parse(i.value); i.value = n > 0 ? String(n) : ''; i.select(); });
  i.addEventListener('blur',  () => { const n = parse(i.value); i.value = n > 0 ? fmt(n) : ''; });
  if (debounce > 0) debouncedInput(i, () => onValue(parse(i.value)), debounce);
  else i.addEventListener('input', () => onValue(parse(i.value)));
  return i;
};

function calcAll(s) {
  const rate       = safeN(s.corpTaxRate);
  const bufPct     = safeN(s.bufferPct);
  const bufEnabled = !!s.bufferEnabled;

  const totalRevenue    = safeN(s.actualRevenue) + safeN(s.forecastRevenue);
  const totalDeductible = safeN(s.actualExpenses) + safeN(s.forecastExpenses);
  const estProfit       = Math.max(0, totalRevenue - totalDeductible + safeN(s.nonDeductibleExpenses) - safeN(s.taxAllowances));
  const bufferedProfit  = bufEnabled ? estProfit * (1 + bufPct / 100) : estProfit;
  const taxableProfit   = Math.max(0, bufferedProfit);
  const corpTax         = taxableProfit * (rate / 100);
  const julyPayment     = corpTax / 2;
  const decPayment      = corpTax / 2;

  const finalTax      = safeN(s.estimatedFinalTax);
  const minRequired75 = finalTax * 0.75;
  const shortfall     = Math.max(0, minRequired75 - corpTax);

  const revProfit        = Math.max(0, safeN(s.decRevRevenue) - safeN(s.decRevExpenses) + safeN(s.decRevNonDeductible) - safeN(s.decRevAllowances));
  const revisedAnnualTax = revProfit * (rate / 100);
  const alreadyPaid      = safeN(s.julPayment);
  const addDecRaw        = revisedAnnualTax - alreadyPaid;
  const reqDecPayment    = Math.max(0, addDecRaw);
  const overpayment      = addDecRaw < 0 ? Math.abs(addDecRaw) : 0;

  return {
    rate, bufPct, bufEnabled,
    totalRevenue, totalDeductible, estProfit, bufferedProfit, taxableProfit, corpTax,
    julyPayment, decPayment,
    finalTax, minRequired75, shortfall, safe: minRequired75 - corpTax <= 0,
    revProfit, revisedAnnualTax, alreadyPaid, reqDecPayment, overpayment,
  };
}

// ── Modal utilities ───────────────────────────────────────────────────────────
const pct = (v, tot) => tot > 0 ? `${((v / tot) * 100).toFixed(1)}%` : '—';

export function daysLabel(dateStr) {
  // Compare local calendar dates only (both at local midnight) so the result
  // doesn't depend on what time of day "now" is or the machine's UTC offset —
  // parsing dateStr with `new Date(dateStr)` treats it as UTC midnight, which
  // can read as "overdue" a day early in UTC+ timezones (e.g. Cyprus) well
  // before the deadline day has actually finished locally.
  const [y, m, d] = dateStr.split('-').map(Number);
  const due   = new Date(y, m - 1, d);
  const now   = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff  = Math.round((due - today) / 86400000);
  if (diff > 0)  return `${diff}d remaining`;
  if (diff === 0) return 'Due today';
  return `${Math.abs(diff)}d overdue`;
}

// Fraction of the current month still ahead of `cutoff` (the last date
// already folded into "actuals"). Used so a forecast entry for the current,
// still-in-progress month contributes only its not-yet-elapsed portion to
// "forecast remaining" — counting the whole month would double-count days
// already in actuals; excluding the month entirely (the old `mk > curMonth`
// check) silently dropped its remaining days from both totals.
export function monthRemainingFraction(cutoff) {
  const y = Number(cutoff.slice(0, 4)), m = Number(cutoff.slice(5, 7)), d = Number(cutoff.slice(8, 10));
  const daysInMonth = new Date(y, m, 0).getDate();
  return Math.max(0, (daysInMonth - d) / daysInMonth);
}

// Records without a propertyId (service invoices, salary expenses, etc.) are
// always company-scope; records tied to a 'personal'-channel property, or
// individually flagged `personal` (e.g. off-platform bookings), are
// excluded — corporation tax is a company-only liability, and Dividends
// (getOpProfit) already applies this same filter.
// Pass a precomputed companyPropIds() Set as `coPropIds` when filtering many
// records (rebuilding it per record is O(properties) each time); omitted (or
// a non-Set, e.g. an Array.filter index) it's computed on the spot as before.
export function isCoRec(r, coPropIds) {
  return isCompanyRecord(r, coPropIds instanceof Set ? coPropIds : companyPropIds());
}

// Forecast revenue/expenses for the REST of `year` (from `cutoff`, default
// today or year-end), for corporation-tax estimates. Mirrors what the
// Forecast grid shows (data.js getForecastVsActual): one forecast per
// entity, and a long-term property month with no forecast revenue entered
// (revenue == null) falls back to its still-unpaid lease-schedule rent.
// In the cutoff month only manual monthly totals are prorated
// (monthRemainingFraction); pending bookings and unpaid rent count whole,
// and materialized (already paid) bookings not at all.
// scope 'company' (default): company-channel, non-deleted properties + all
// service forecasts; 'all': any non-deleted property + services.
// excludeSettled false keeps already-paid rent and materialized bookings in
// (for a whole-year forecast rather than the remainder).
// Returns { revenue, expenses, byEntity: { [entityId]: { rev, exp, months, type } },
//           revIds: Set, expIds: Set, cutoff, curMonth }.
export function forecastRemainingForYear(year, { cutoff = null, scope = 'company', excludeSettled = true } = {}) {
  const yr = Number(year);
  if (!cutoff) { const t = today(); cutoff = t < `${yr}-12-31` ? t : `${yr}-12-31`; }
  const curMonth = cutoff.slice(0, 7);
  const curMonthFrac = monthRemainingFraction(cutoff);
  const allowedProps = scope === 'all' ? new Set(listActive('properties').map(p => p.id)) : companyPropIds();

  const out = { revenue: 0, expenses: 0, byEntity: {}, revIds: new Set(), expIds: new Set(), cutoff, curMonth };
  // rawRev / rawExp are manual monthly totals — in the cutoff month only
  // their not-yet-elapsed fraction counts. lumpRev is money that arrives
  // whole (a still-pending booking, still-unpaid scheduled rent) and is
  // never prorated: 5 Sep → September rent not yet paid counts in full, not
  // as 26/30 of it.
  const add = (eid, type, mk, rawRev, rawExp, lumpRev = 0) => {
    if (mk < curMonth || !mk.startsWith(String(yr))) return;
    const frac = mk === curMonth ? curMonthFrac : 1;
    const rev = (Number(rawRev) || 0) * frac + (Number(lumpRev) || 0), exp = (Number(rawExp) || 0) * frac;
    if (!(rev > 0) && !(exp > 0)) return;
    const d = out.byEntity[eid] || (out.byEntity[eid] = { rev: 0, exp: 0, months: 0, type });
    d.months++;
    if (rev > 0) { d.rev += rev; out.revenue += rev; out.revIds.add(eid); }
    if (exp > 0) { d.exp += exp; out.expenses += exp; out.expIds.add(eid); }
  };

  const seen = new Set();
  const propForecast = new Map();
  for (const fc of (state.db.forecasts || [])) {
    if (fc.deletedAt || fc.year !== yr || fc.type === 'portfolio') continue;
    const isProp = fc.type === 'property' || (!fc.type && !!fc.propertyId);
    const eid = fc.entityId || fc.propertyId || fc.id;
    if (isProp && !allowedProps.has(eid)) continue;
    const key = `${isProp ? 'property' : fc.type}:${eid}`;
    if (seen.has(key)) continue; // one forecast per entity, like getForecastVsActual
    seen.add(key);
    if (isProp) { propForecast.set(eid, fc); continue; }
    for (const [mk, md] of Object.entries(fc.months || {})) {
      const { manual, lump } = splitForecastMonthRevenue(md, excludeSettled);
      add(eid, fc.type || 'service', mk, manual, md?.expenses, lump);
    }
  }

  for (const pid of allowedProps) {
    const prop = byId('properties', pid);
    const fc = propForecast.get(pid);
    if (!prop || (!fc && prop.type !== 'long_term')) continue;
    // Lease-schedule fallback. Already-paid rent is in the actuals, so only
    // still-unpaid schedule entries are forecast — in full, never prorated.
    const ltRentByMonth = {};
    if (prop.type === 'long_term') {
      for (const entry of generatePaymentSchedule(prop)) {
        if (!entry.monthKey?.startsWith(String(yr)) || (excludeSettled && entry.paid)) continue;
        ltRentByMonth[entry.monthKey] = (ltRentByMonth[entry.monthKey] || 0) + toEUR(entry.amount, entry.currency, yr);
      }
    }
    for (let m = 1; m <= 12; m++) {
      const mk = `${yr}-${String(m).padStart(2, '0')}`;
      const fd = fc?.months?.[mk] || {};
      if (fd.revenue != null) {
        const { manual, lump } = splitForecastMonthRevenue(fd, excludeSettled);
        add(pid, 'property', mk, manual, fd.expenses, lump);
      } else {
        add(pid, 'property', mk, 0, fd.expenses, ltRentByMonth[mk] ?? 0);
      }
    }
  }
  return out;
}

// Splits a forecast month's revenue for the rest-of-year estimate:
//   lump   — booking-linked entries still pending (paid out whole, later);
//   manual — plain manual entries, or the month's manual revenue total when
//            it has no itemized entries (prorated in the cutoff month).
// Materialized entries (bookings that already paid out, so already in the
// actuals) and cancelled/removed tombstones are left out — unless
// excludeSettled is false (a whole-year forecast, not "what's still to come"),
// where materialized entries count like pending ones.
export function splitForecastMonthRevenue(md, excludeSettled = true) {
  const entries = Array.isArray(md?.entries) ? md.entries : [];
  if (!entries.length) return { manual: Number(md?.revenue) || 0, lump: 0 };
  let manual = 0, lump = 0;
  for (const e of entries) {
    if (!e.bookingStatus) manual += Number(e.amount) || 0;
    else if (e.bookingStatus === 'pending' || (!excludeSettled && e.bookingStatus === 'materialized')) lump += Number(e.amount) || 0;
  }
  return { manual, lump };
}

// Year-to-date actuals for the corporation-tax estimate.
// Invoices are on an accrual basis — every issued (non-draft, non-cancelled)
// invoice counts on its issue date, paid or not, so a December invoice paid
// in February stays in the year it was issued. Expenses count only when
// deductible (isDeductibleExpense): tax payments, VAT remittances and
// mortgage repayments are cash out, not deductible costs.
export function getActualsForYear(year) {
  const todayStr = today();
  const cutoff = todayStr < `${year}-12-31` ? todayStr : `${year}-12-31`;
  const s1     = `${year}-01-01`;
  const coIds  = companyPropIds();
  const invDate = i => i.issueDate || i.date || '';
  return {
    pays:   listActivePayments().filter(p => p.status === 'paid' && p.date >= s1 && p.date <= cutoff && isCoRec(p, coIds)),
    invs:   listActive('invoices').filter(i => isAccruedInvoice(i) && invDate(i) >= s1 && invDate(i) <= cutoff && isCoRec(i, coIds)),
    exps:   listActive('expenses').filter(e => !isCapEx(e) && isDeductibleExpense(e) && e.date >= s1 && e.date <= cutoff && isCoRec(e, coIds)),
    cutoff, year,
  };
}

function emptyModal(title, msg) {
  openModal({ title, body: el('div', { style: 'padding:24px;text-align:center;color:var(--text-muted)' }, msg) });
}

// A bold Total row for mkModalTable (cells may be text or nodes).
const totalRow = cells => cells.map(c => c instanceof Node ? el('strong', {}, c) : el('strong', {}, String(c ?? '')));
// A step-by-step calculation table: rows of [item, operator, amount, onClick?];
// the last row (the figure on the card) is bold.
function mkCalcTable(rows, itemTip = 'Line item in the calculation.') {
  return mkModalTable([
    { label: 'Item', tip: itemTip },
    { label: '', tip: 'How this line combines with the ones above (+, −, ×, or = for the result).' },
    { label: 'Amount', right: true, tip: 'Value of this line, in EUR (or a percentage for a rate).' }
  ], rows.map((r, i) => {
    const amt = r[3] ? mkDrillValue(r[2], r[3]) : r[2];
    return i === rows.length - 1 ? totalRow([r[0], r[1], amt]) : [r[0], r[1], amt];
  }));
}

// ── Breakdown sub-row modals ──────────────────────────────────────────────────

function modalRentalPayments() {
  const year   = cfg().year || String(new Date().getFullYear());
  const { pays } = getActualsForYear(year);
  if (!pays.length) { emptyModal('Rental Payments', 'No paid rental payments for this period.'); return; }

  const propMap = Object.fromEntries((state.db.properties || []).map(p => [p.id, p]));
  const byProp = {}, byMonth = {};
  for (const p of pays) {
    const rev = toEUR(p.amount, p.currency, year);
    const pid = p.propertyId || '_';
    if (!byProp[pid]) byProp[pid] = { rev: 0, n: 0 };
    byProp[pid].rev += rev; byProp[pid].n++;
    const mo = p.date.slice(0, 7);
    byMonth[mo] = (byMonth[mo] || 0) + rev;
  }
  const total    = Object.values(byProp).reduce((a, d) => a + d.rev, 0);
  const propRows = Object.entries(byProp).sort(([, a], [, b]) => b.rev - a.rev);
  const moRows   = Object.entries(byMonth).sort(([a], [b]) => a.localeCompare(b));

  const body = el('div');
  body.appendChild(mkSummaryGrid([
    { label: 'Total Revenue',  value: fmtE(total),
      explain: { title: 'Total Revenue', formula: 'Sum of EUR-converted paid rental payments for the year.',
        inputs: [{ label: 'Payments counted', value: String(pays.length) }, { label: 'Total', value: fmtE(total) }],
        source: 'cyprus-tax.js:211 modalRentalPayments()' } },
    { label: 'Payments',       value: String(pays.length) },
    { label: 'Avg / Payment',  value: fmtE(total / pays.length),
      explain: { title: 'Avg / Payment', formula: 'Total Revenue ÷ number of payments.',
        inputs: [{ label: 'Total Revenue', value: fmtE(total) }, { label: 'Payments', value: String(pays.length) }],
        source: 'cyprus-tax.js:211 modalRentalPayments()' } },
    { label: 'Properties',     value: String(propRows.length) },
  ], 4));
  body.appendChild(mkSectionLabel('Revenue by Property'));
  body.appendChild(mkModalTable(
    [{ label: 'Property', tip: 'Property this rental payment is linked to (Unknown if none).' }, { label: 'Pmts', right: true, tip: 'Number of paid rental payments for this property this year.' }, { label: 'Revenue', right: true, tip: 'Sum of EUR-converted paid rental payments for this property.' }, { label: 'Share', right: true, muted: true, tip: 'This property’s revenue as a percentage of total rental revenue.' }],
    propRows.map(([id, d]) => { const p = propMap[id]; return [p?.name || p?.address || 'Unknown', String(d.n), fmtE(d.rev), pct(d.rev, total)]; })
      .concat([totalRow(['Total', String(pays.length), fmtE(total), '100%'])])
  ));
  body.appendChild(mkSectionLabel('Monthly Collections'));
  body.appendChild(mkModalTable(
    [{ label: 'Month', tip: 'Calendar month the payment date falls in (YYYY-MM).' }, { label: 'Revenue', right: true, tip: 'Sum of EUR-converted paid rental payments collected that month.' }, { label: 'Share', right: true, muted: true, tip: 'That month’s revenue as a percentage of total rental revenue for the year.' }],
    moRows.map(([mo, v]) => [mo, fmtE(v), pct(v, total)]).concat([totalRow(['Total', fmtE(total), '100%'])])
  ));
  openModal({ title: `Rental Payments — ${year}`, body, large: true });
}

function modalInvoiceRevenue() {
  const year   = cfg().year || String(new Date().getFullYear());
  const { invs } = getActualsForYear(year);
  if (!invs.length) { emptyModal('Invoice Revenue', 'No issued invoices for this period.'); return; }

  const clientMap = Object.fromEntries((state.db.clients || []).map(c => [c.id, c]));
  const byClient  = {};
  for (const i of invs) {
    const rev = toEUR(i.subtotal ?? i.total, i.currency, year); // VAT-exclusive — taxable revenue, not VAT collected
    const id  = i.clientId || '_';
    if (!byClient[id]) byClient[id] = { rev: 0, n: 0 };
    byClient[id].rev += rev; byClient[id].n++;
  }
  const total  = Object.values(byClient).reduce((a, d) => a + d.rev, 0);
  const clRows = Object.entries(byClient).sort(([, a], [, b]) => b.rev - a.rev);

  const body = el('div');
  body.appendChild(mkSummaryGrid([
    { label: 'Total Invoiced', value: fmtE(total),
      explain: { title: 'Total Invoiced', formula: 'Sum of EUR-converted issued (non-draft) invoice subtotals for the year.',
        inputs: [{ label: 'Invoices counted', value: String(invs.length) }, { label: 'Total', value: fmtE(total) }],
        source: 'cyprus-tax.js:256 modalInvoiceRevenue()' } },
    { label: 'Invoices',       value: String(invs.length) },
    { label: 'Avg Invoice',    value: fmtE(total / invs.length),
      explain: { title: 'Avg Invoice', formula: 'Total Invoiced ÷ number of invoices.',
        inputs: [{ label: 'Total Invoiced', value: fmtE(total) }, { label: 'Invoices', value: String(invs.length) }],
        source: 'cyprus-tax.js:256 modalInvoiceRevenue()' } },
    { label: 'Clients',        value: String(clRows.length) },
  ], 4));
  body.appendChild(mkSectionLabel('Revenue by Client'));
  body.appendChild(mkModalTable(
    [{ label: 'Client', tip: 'Client this invoice is billed to (Unknown if none).' }, { label: 'Invoices', right: true, tip: 'Number of issued invoices for this client this year.' }, { label: 'Revenue', right: true, tip: 'Sum of EUR-converted issued (non-draft) invoice subtotals for this client.' }, { label: 'Share', right: true, muted: true, tip: 'This client’s revenue as a percentage of total invoice revenue.' }],
    clRows.map(([id, d]) => { const c = clientMap[id]; return [c?.name || c?.company || 'Unknown', String(d.n), fmtE(d.rev), pct(d.rev, total)]; })
      .concat([totalRow(['Total', String(invs.length), fmtE(total), '100%'])])
  ));
  openModal({ title: `Invoice Revenue — ${year}`, body, large: true });
}

function modalExpenseCategory(cat) {
  const year     = cfg().year || String(new Date().getFullYear());
  const { exps } = getActualsForYear(year);
  const catExps  = exps.filter(e => (e.category || 'Other') === cat);
  if (!catExps.length) { emptyModal(cat, 'No expenses found for this category.'); return; }

  const allTotal = exps.reduce((a, e) => a + toEUR(e.amount, e.currency, year), 0);
  const total    = catExps.reduce((a, e) => a + toEUR(e.amount, e.currency, year), 0);
  const byMonth  = {};
  for (const e of catExps) {
    const mo = e.date.slice(0, 7);
    byMonth[mo] = (byMonth[mo] || 0) + toEUR(e.amount, e.currency, year);
  }
  const moRows  = Object.entries(byMonth).sort(([a], [b]) => a.localeCompare(b));
  const topRecs = [...catExps].sort((a, b) => toEUR(b.amount, b.currency, year) - toEUR(a.amount, a.currency, year)).slice(0, 8);

  const body = el('div');
  body.appendChild(mkSummaryGrid([
    { label: 'Category Total',    value: fmtE(total),
      explain: { title: 'Category Total', formula: 'Sum of EUR-converted, non-CapEx expense amounts in this category, dated within the year.',
        inputs: [{ label: 'Records counted', value: String(catExps.length) }, { label: 'Total', value: fmtE(total) }],
        source: 'cyprus-tax.js:293 modalExpenseCategory()' } },
    { label: 'Records',           value: String(catExps.length) },
    { label: 'Avg / Record',      value: fmtE(total / catExps.length),
      explain: { title: 'Avg / Record', formula: 'Category Total ÷ number of records.',
        inputs: [{ label: 'Category Total', value: fmtE(total) }, { label: 'Records', value: String(catExps.length) }],
        source: 'cyprus-tax.js:293 modalExpenseCategory()' } },
    { label: '% of All Expenses', value: pct(total, allTotal),
      explain: { title: '% of All Expenses', formula: 'Category Total ÷ Total (all non-CapEx expenses this year) × 100.',
        inputs: [{ label: 'Category Total', value: fmtE(total) }, { label: 'All Expenses Total', value: fmtE(allTotal) }],
        source: 'cyprus-tax.js:293 modalExpenseCategory()' } },
  ], 4));
  body.appendChild(mkSectionLabel('Monthly Distribution'));
  body.appendChild(mkModalTable(
    [{ label: 'Month', tip: 'Calendar month the expense date falls in (YYYY-MM).' }, { label: 'Amount', right: true, tip: 'Sum of EUR-converted amounts for this category in that month.' }, { label: '% of Category', right: true, muted: true, tip: 'That month’s amount as a percentage of this category’s total for the year.' }],
    moRows.map(([mo, v]) => [mo, fmtE(v), pct(v, total)]).concat([totalRow(['Total', fmtE(total), '100%'])])
  ));
  body.appendChild(mkSectionLabel(`Top Records (${topRecs.length} of ${catExps.length})`));
  body.appendChild(mkModalTable(
    [{ label: 'Description / Vendor', tip: 'Expense description, or linked vendor name, whichever is available.' }, { label: 'Date', tip: 'Expense date.' }, { label: 'Amount', right: true, tip: 'EUR-converted expense amount.' }],
    topRecs.map(e => {
      const vendorName = e.vendorId ? byId('vendors', e.vendorId)?.name : null;
      const label = e.description || vendorName || e.vendor || '—';
      return [label, e.date || '', fmtE(toEUR(e.amount, e.currency, year))];
    })
  ));
  openModal({ title: `${cat} — ${year}`, body, large: true });
}

function modalForecastEntities(forRevenue) {
  const s        = cfg();
  const year     = s.year || String(new Date().getFullYear());
  const todayStr = today();
  const cutoff   = todayStr < `${year}-12-31` ? todayStr : `${year}-12-31`;
  const curMonth = cutoff.slice(0, 7);
  const propMap  = Object.fromEntries((state.db.properties || []).map(p => [p.id, p]));
  const humanize = id => id.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

  // Company-scope only (+ lease-schedule fallback) — see forecastRemainingForYear.
  const fcData = forecastRemainingForYear(year, { cutoff }).byEntity;

  const rows = Object.entries(fcData)
    .filter(([, d]) => forRevenue ? d.rev > 0 : d.exp > 0)
    .sort(([, a], [, b]) => forRevenue ? b.rev - a.rev : b.exp - a.exp);
  if (!rows.length) { emptyModal('Forecast', 'No forecast data found for remaining months.'); return; }

  const total    = rows.reduce((a, [, d]) => a + (forRevenue ? d.rev : d.exp), 0);
  const propCount = rows.filter(([id, d]) => d.type === 'property' || !!propMap[id]).length;
  const svcCount  = rows.length - propCount;

  const body = el('div');
  body.appendChild(mkSummaryGrid([
    { label: forRevenue ? 'Forecast Revenue' : 'Forecast Expenses', value: fmtE(total),
      explain: { title: forRevenue ? 'Forecast Revenue' : 'Forecast Expenses',
        formula: 'Sum, across all forecast entities, of each remaining month\'s forecast revenue/expenses from the cutoff month onward; the cutoff month itself is scaled by the fraction of that month still remaining (days left ÷ days in month), so already-elapsed days aren\'t double-counted against actuals.',
        inputs: [{ label: 'Entities with forecast', value: String(rows.length) }, { label: 'From month (partial)', value: curMonth }, { label: 'Total', value: fmtE(total) }],
        source: 'cyprus-tax.js:342 modalForecastEntities() (via monthRemainingFraction())' } },
    { label: 'Properties', value: String(propCount) },
    { label: 'Services', value: String(svcCount) },
    { label: 'From Month', value: `${curMonth} (partial) onwards` },
  ], 4));
  body.appendChild(mkSectionLabel(`${forRevenue ? 'Revenue' : 'Expense'} Forecast by Entity`));
  body.appendChild(mkModalTable(
    [{ label: 'Entity', tip: 'Property or service the forecast entry belongs to.' }, { label: 'Type', tip: 'Whether the entity is a Property or a Service.' }, { label: 'Months', right: true, tip: 'Number of remaining forecast months (from the cutoff onward) with a non-zero value for this entity.' }, { label: forRevenue ? 'Revenue' : 'Expenses', right: true, tip: forRevenue ? 'Forecast revenue for this entity from the cutoff month onward, with the cutoff month pro-rated.' : 'Forecast expenses for this entity from the cutoff month onward, with the cutoff month pro-rated.' }, { label: 'Share', right: true, muted: true, tip: 'This entity’s forecast total as a percentage of the overall forecast total shown above.' }],
    rows.map(([id, d]) => {
      const prop = propMap[id];
      const isProperty = d.type === 'property' || !!prop;
      const name = prop ? (prop.name || prop.address || id) : humanize(id);
      const val  = forRevenue ? d.rev : d.exp;
      return [name, isProperty ? 'Property' : 'Service', String(d.months), fmtE(val), pct(val, total)];
    }).concat([totalRow(['Total', '', '', fmtE(total), '100%'])])
  ));
  openModal({ title: `Forecast ${forRevenue ? 'Revenue' : 'Expenses'} — ${year}`, body, large: true });
}

// ── Provisional Tax Result KPI modals ────────────────────────────────────────

function modalRevenueDetail() {
  const s      = cfg();
  const year   = s.year || String(new Date().getFullYear());
  const { pays, invs } = getActualsForYear(year);
  const byMonth = {};
  for (const p of pays) { const mo = p.date.slice(0, 7); byMonth[mo] = (byMonth[mo] || 0) + toEUR(p.amount, p.currency, year); }
  for (const i of invs) { const mo = (i.issueDate || i.date || '').slice(0, 7); if (mo) byMonth[mo] = (byMonth[mo] || 0) + toEUR(i.subtotal ?? i.total, i.currency, year); }
  const moRows   = Object.entries(byMonth).sort(([a], [b]) => a.localeCompare(b));
  const actTotal = moRows.reduce((a, [, v]) => a + v, 0);
  const paysTotal = pays.reduce((a, p) => a + toEUR(p.amount, p.currency, year), 0);
  // VAT-exclusive — this feeds the taxable-revenue estimate (s.actualRevenue), not a cash figure.
  const invsTotal = invs.reduce((a, i) => a + toEUR(i.subtotal ?? i.total, i.currency, year), 0);

  const body = el('div');
  const c = calcAll(s);
  const actual = safeN(s.actualRevenue);
  body.appendChild(mkSectionLabel('How This Figure Adds Up'));
  body.appendChild(mkCalcTable([
    ['Actual revenue to date (used in the estimate)', '', fmtE(actual)],
    ['Forecast for the rest of the year', '+', fmtE(safeN(s.forecastRevenue)), () => modalForecastEntities(true)],
    ['Est. Annual Revenue', '=', fmtE(c.totalRevenue)]
  ], 'Part of the estimated annual revenue.'));
  body.appendChild(mkSectionLabel('Actual to Date — From Your Records'));
  body.appendChild(mkCalcTable([
    [`Rental payments received (${pays.length})`, '', fmtE(paysTotal), pays.length ? modalRentalPayments : null],
    [`Invoices issued, excl. VAT (${invs.length})`, '+', fmtE(invsTotal), invs.length ? modalInvoiceRevenue : null],
    ['Actual from records', '=', fmtE(actTotal)]
  ], 'Company records counted as actual revenue.'));
  if (Math.abs(actTotal - actual) >= 0.5) {
    body.appendChild(el('div', { style: 'margin:4px 0 12px;font-size:12px;color:var(--text-muted);line-height:1.5' },
      `The actual figure in the estimate (${fmtE(actual)}) differs from today's records (${fmtE(actTotal)}) by ${fmtE(Math.abs(actTotal - actual))} — it was typed in or prefilled earlier. Use "Prefill from actuals & forecast" to refresh it.`));
  }
  body.appendChild(mkSummaryGrid([
    { label: 'Actual Collected',       value: fmtE(actTotal),
      explain: { title: 'Actual Collected', formula: 'Sum of paid rental payments + issued invoices (accrual), dated up to today (or year-end).',
        inputs: [{ label: 'Rental payments', value: fmtE(paysTotal) }, { label: 'Invoices', value: fmtE(invsTotal) }, { label: 'Total', value: fmtE(actTotal) }],
        source: 'cyprus-tax.js:401 modalRevenueDetail()' } },
    { label: 'Forecast Remaining',     value: fmtE(safeN(s.forecastRevenue)) },
    { label: 'Rental Share',           value: pct(paysTotal, actTotal),
      explain: { title: 'Rental Share', formula: 'Rental payments collected ÷ Actual Collected × 100.',
        inputs: [{ label: 'Rental payments', value: fmtE(paysTotal) }, { label: 'Actual Collected', value: fmtE(actTotal) }],
        source: 'cyprus-tax.js:401 modalRevenueDetail()' } },
    { label: 'Invoice Share',          value: pct(invsTotal, actTotal),
      explain: { title: 'Invoice Share', formula: 'Issued invoices ÷ Actual Collected × 100.',
        inputs: [{ label: 'Invoices', value: fmtE(invsTotal) }, { label: 'Actual Collected', value: fmtE(actTotal) }],
        source: 'cyprus-tax.js:401 modalRevenueDetail()' } },
  ], 4));
  if (moRows.length) {
    body.appendChild(mkSectionLabel('Month-by-Month Actual Collections'));
    let cum = 0;
    body.appendChild(mkModalTable(
      [{ label: 'Month', tip: 'Calendar month the payment/invoice date falls in (YYYY-MM).' }, { label: 'Revenue', right: true, tip: 'Sum of EUR-converted paid rental payments and issued invoices dated that month.' }, { label: 'Cumulative', right: true, muted: true, tip: 'Running total of Actual Collected revenue from January through this month.' }],
      moRows.map(([mo, v]) => { cum += v; return [mo, fmtE(v), fmtE(cum)]; }).concat([totalRow(['Total', fmtE(actTotal), ''])])
    ));
  }
  openModal({ title: `Est. Annual Revenue — ${year}`, body, large: true });
}

function modalExpensesDetail() {
  const s      = cfg();
  const year   = s.year || String(new Date().getFullYear());
  const { exps } = getActualsForYear(year);
  const byCat  = {};
  for (const e of exps) { const cat = e.category || 'Other'; byCat[cat] = (byCat[cat] || 0) + toEUR(e.amount, e.currency, year); }
  const actTotal = Object.values(byCat).reduce((a, v) => a + v, 0);
  const catRows  = Object.entries(byCat).sort(([, a], [, b]) => b - a);
  const c = calcAll(s);
  const actual = safeN(s.actualExpenses);

  const body = el('div');
  body.appendChild(mkSectionLabel('How This Figure Adds Up'));
  body.appendChild(mkCalcTable([
    ['Actual deductible expenses to date (used in the estimate)', '', fmtE(actual)],
    ['Forecast for the rest of the year', '+', fmtE(safeN(s.forecastExpenses)), () => modalForecastEntities(false)],
    ['Est. Deductible Expenses', '=', fmtE(c.totalDeductible)]
  ], 'Part of the estimated deductible expenses.'));
  if (Math.abs(actTotal - actual) >= 0.5) {
    body.appendChild(el('div', { style: 'margin:4px 0 12px;font-size:12px;color:var(--text-muted);line-height:1.5' },
      `The actual figure in the estimate (${fmtE(actual)}) differs from today's records (${fmtE(actTotal)}) by ${fmtE(Math.abs(actTotal - actual))} — it was typed in or prefilled earlier. Use "Prefill from actuals & forecast" to refresh it.`));
  }
  body.appendChild(mkSummaryGrid([
    { label: 'Actual to Date',       value: fmtE(actTotal),
      explain: { title: 'Actual to Date', formula: 'Sum of EUR-converted, non-CapEx expenses across all categories, dated up to today (or year-end).',
        inputs: [{ label: 'Categories', value: String(catRows.length) }, { label: 'Total', value: fmtE(actTotal) }],
        source: 'cyprus-tax.js:440 modalExpensesDetail()' } },
    { label: 'Forecast Remaining',   value: fmtE(safeN(s.forecastExpenses)) },
    { label: 'Expense Categories',   value: String(catRows.length) },
    { label: 'Largest Category',     value: catRows[0]?.[0] || '—', sub: catRows[0] ? fmtE(catRows[0][1]) : '',
      explain: { title: 'Largest Category', formula: 'Category with the highest actual-to-date expense total.',
        inputs: catRows[0] ? [{ label: 'Category', value: catRows[0][0] }, { label: 'Amount', value: fmtE(catRows[0][1]) }] : [],
        source: 'cyprus-tax.js:440 modalExpensesDetail()' } },
  ], 4));
  if (catRows.length) {
    body.appendChild(mkSectionLabel('All Categories — Actual to Date'));
    body.appendChild(mkModalTable(
      [{ label: 'Category', tip: 'Expense category (e.g. Utilities, Maintenance).' }, { label: 'Amount', right: true, tip: 'Sum of EUR-converted, non-CapEx expenses in that category, dated up to today (or year-end).' }, { label: '% of Actual', right: true, muted: true, tip: 'That category’s amount as a percentage of Actual to Date.' }],
      catRows.map(([cat, v]) => [cat, mkDrillValue(fmtE(v), () => modalExpenseCategory(cat)), pct(v, actTotal)])
        .concat([totalRow(['Total', fmtE(actTotal), actTotal > 0 ? '100%' : '—'])])
    ));
  }
  openModal({ title: `Est. Deductible Expenses — ${year}`, body, large: true });
}

function modalTaxableProfit() {
  const s = cfg();
  const c = calcAll(s);
  const margin = c.totalRevenue > 0 ? (c.estProfit / c.totalRevenue * 100).toFixed(1) : null;
  const rows = [
    ['Est. Annual Revenue', '', fmtE(c.totalRevenue)],
    ['Est. Deductible Expenses', '−', fmtE(c.totalDeductible)],
  ];
  if (safeN(s.nonDeductibleExpenses) > 0) rows.push(['Non-deductible add-back', '+', fmtE(safeN(s.nonDeductibleExpenses))]);
  if (safeN(s.taxAllowances)         > 0) rows.push(['Tax allowances', '−', fmtE(safeN(s.taxAllowances))]);
  rows.push(['Est. Taxable Profit', '=', fmtE(c.estProfit)]);

  const body = el('div');
  body.appendChild(mkSummaryGrid([
    { label: 'Est. Revenue',    value: fmtE(c.totalRevenue),
      explain: { title: 'Est. Revenue', formula: 'Actual revenue to date + forecast revenue for the rest of the year.',
        inputs: [{ label: 'Actual revenue', value: fmtE(safeN(s.actualRevenue)) }, { label: 'Forecast revenue', value: fmtE(safeN(s.forecastRevenue)) }],
        source: 'cyprus-tax.js:123 calcAll() — `totalRevenue`' } },
    { label: 'Est. Expenses',   value: fmtE(c.totalDeductible),
      explain: { title: 'Est. Expenses', formula: 'Actual deductible expenses to date + forecast deductible expenses for the rest of the year.',
        inputs: [{ label: 'Actual expenses', value: fmtE(safeN(s.actualExpenses)) }, { label: 'Forecast expenses', value: fmtE(safeN(s.forecastExpenses)) }],
        source: 'cyprus-tax.js:124 calcAll() — `totalDeductible`' } },
    { label: 'Taxable Profit',  value: fmtE(c.estProfit),
      explain: { title: 'Est. Taxable Profit', formula: 'max(0, Est. Revenue − Est. Expenses + Non-deductible add-back − Tax allowances)',
        inputs: [
          { label: 'Est. Revenue', value: fmtE(c.totalRevenue) }, { label: 'Est. Expenses', value: fmtE(c.totalDeductible) },
          { label: 'Non-deductible add-back', value: fmtE(safeN(s.nonDeductibleExpenses)) }, { label: 'Tax allowances', value: fmtE(safeN(s.taxAllowances)) },
        ],
        source: 'cyprus-tax.js:125 calcAll() — `estProfit`',
        note: 'Floored at 0 — a projected loss shows as €0.00 taxable profit here, not a negative figure.' } },
    { label: 'Profit Margin',   value: margin ? `${margin}%` : '—', sub: 'Profit ÷ Revenue',
      explain: { title: 'Profit Margin', formula: 'Est. Taxable Profit ÷ Est. Revenue × 100.',
        inputs: [{ label: 'Taxable Profit', value: fmtE(c.estProfit) }, { label: 'Est. Revenue', value: fmtE(c.totalRevenue) }],
        source: 'cyprus-tax.js:472 modalTaxableProfit()' } },
  ], 4));
  body.appendChild(mkSectionLabel('Calculation'));
  body.appendChild(mkModalTable([{ label: 'Item', tip: 'Line item in the taxable profit build-up.' }, { label: '' }, { label: 'Amount', right: true, tip: 'EUR value of the line item.' }], rows));
  openModal({ title: 'Taxable Profit — Calculation', body, large: false });
}

function modalBufferedProfit() {
  const s = cfg();
  const c = calcAll(s);
  if (!c.bufEnabled) return;
  const bufferAmt = c.taxableProfit - c.estProfit;
  const extraTax  = bufferAmt * c.rate / 100;

  const body = el('div');
  body.appendChild(mkSectionLabel('Calculation'));
  body.appendChild(mkCalcTable([
    ['Est. Taxable Profit', '', fmtE(c.estProfit), modalTaxableProfit],
    [`Safety buffer (${c.bufPct}% of profit)`, '+', fmtE(bufferAmt)],
    ['Buffered Taxable Profit', '=', fmtE(c.taxableProfit)]
  ]));
  body.appendChild(mkSummaryGrid([
    { label: 'Base Taxable Profit',   value: fmtE(c.estProfit),
      explain: { title: 'Base Taxable Profit', formula: 'max(0, Est. Revenue − Est. Expenses + Non-deductible add-back − Tax allowances), before the safety buffer.',
        inputs: [{ label: 'Base Taxable Profit', value: fmtE(c.estProfit) }],
        source: 'cyprus-tax.js:125 calcAll() — `estProfit`' } },
    { label: `Buffer (${c.bufPct}%)`, value: `+ ${fmtE(bufferAmt)}`,
      explain: { title: `Buffer (${c.bufPct}%)`, formula: 'Base Taxable Profit × Buffer % ÷ 100.',
        inputs: [{ label: 'Base Taxable Profit', value: fmtE(c.estProfit) }, { label: 'Buffer %', value: `${c.bufPct}%` }],
        source: 'cyprus-tax.js:126 calcAll() — `bufferedProfit` minus `estProfit`',
        note: `Buffer % is user-set in Tax Settings (default ${CYPRUS_TAX_YEAR_DEFAULTS.bufferPct}%) — this year it is set to ${c.bufPct}%.` } },
    { label: 'Buffered Profit',       value: fmtE(c.taxableProfit),
      explain: { title: 'Buffered Profit', formula: 'max(0, Base Taxable Profit × (1 + Buffer % ÷ 100)) — the figure corporation tax is actually calculated on.',
        inputs: [{ label: 'Base Taxable Profit', value: fmtE(c.estProfit) }, { label: 'Buffer %', value: `${c.bufPct}%` }],
        source: 'cyprus-tax.js:126-127 calcAll() — `bufferedProfit`, `taxableProfit`' } },
    { label: 'Extra Tax Cost',        value: fmtE(extraTax), sub: 'Cost of the safety margin',
      explain: { title: 'Extra Tax Cost', formula: 'Buffer amount × Corp Tax Rate ÷ 100 — the additional provisional tax caused only by the buffer.',
        inputs: [{ label: 'Buffer amount', value: fmtE(bufferAmt) }, { label: 'Corp Tax Rate', value: `${c.rate}%` }],
        source: 'cyprus-tax.js:512 modalBufferedProfit() — `extraTax`' } },
  ], 4));
  body.appendChild(el('div', { style: 'margin-top:4px;padding:12px;border-radius:6px;background:rgba(251,191,36,0.08);border-left:3px solid var(--warning);font-size:12px;color:var(--text-muted);line-height:1.6' },
    `The ${c.bufPct}% buffer inflates the taxable profit estimate so provisional tax is less likely to fall below 75% of the final liability. Cyprus imposes a 10% surcharge on any shortfall below that threshold. The buffer costs ~${fmtE(extraTax)} in extra provisional tax but protects against the penalty.`
  ));
  openModal({ title: `Safety Buffer — ${c.bufPct}%`, body });
}

function modalCorpTax() {
  const s        = cfg();
  const c        = calcAll(s);
  const year     = s.year || String(new Date().getFullYear());
  const nextYear = String(Number(year) + 1);
  const effRate  = c.totalRevenue > 0 ? (c.corpTax / c.totalRevenue * 100).toFixed(2) : '0.00';
  const netRetained = Math.max(0, c.estProfit - c.corpTax);

  const body = el('div');
  body.appendChild(mkSectionLabel('Calculation'));
  body.appendChild(mkCalcTable([
    [c.bufEnabled ? `Buffered taxable profit (+${c.bufPct}%)` : 'Est. Taxable Profit', '', fmtE(c.taxableProfit), c.bufEnabled ? modalBufferedProfit : modalTaxableProfit],
    ['Corporation tax rate', '×', `${c.rate}%`],
    ['Est. Corporation Tax', '=', fmtE(c.corpTax)]
  ]));
  body.appendChild(mkSummaryGrid([
    { label: 'Corp Tax Rate',              value: `${c.rate}%`,
      explain: { title: 'Corp Tax Rate', formula: 'Rate set in Tax Settings for this tax year.',
        inputs: [{ label: 'Rate', value: `${c.rate}%` }],
        source: 'cyprus-tax.js defaultCorpTaxRate(year) (default for new years)',
        note: `Default for a never-configured year is ${defaultCorpTaxRate(year)}% (code comment: standard rate rises from 12.5% to 15% for tax years starting 1 Jan 2026). Existing saved years keep whatever rate they were already set to — changing the default doesn't retroactively change past years.` } },
    { label: 'Taxable Profit',             value: fmtE(c.taxableProfit),
      explain: { title: 'Taxable Profit', formula: 'Buffered taxable profit if the safety buffer is enabled, otherwise Est. Taxable Profit unchanged.',
        inputs: [{ label: 'Taxable Profit', value: fmtE(c.taxableProfit) }],
        source: 'cyprus-tax.js:127 calcAll() — `taxableProfit`' } },
    { label: 'Total Corp Tax',             value: fmtE(c.corpTax),
      explain: { title: 'Total Corp Tax', formula: 'Taxable Profit × Corp Tax Rate ÷ 100.',
        inputs: [{ label: 'Taxable Profit', value: fmtE(c.taxableProfit) }, { label: 'Corp Tax Rate', value: `${c.rate}%` }],
        source: 'cyprus-tax.js:128 calcAll() — `corpTax`' } },
    { label: 'Effective Rate on Revenue',  value: `${effRate}%`, sub: 'Tax ÷ Est. Revenue',
      explain: { title: 'Effective Rate on Revenue', formula: 'Total Corp Tax ÷ Est. Revenue × 100.',
        inputs: [{ label: 'Total Corp Tax', value: fmtE(c.corpTax) }, { label: 'Est. Revenue', value: fmtE(c.totalRevenue) }],
        source: 'cyprus-tax.js:545 modalCorpTax() — `effRate`' } },
  ], 4));
  body.appendChild(mkSectionLabel('Payment Schedule'));
  body.appendChild(mkModalTable(
    [{ label: 'Instalment', tip: 'Which provisional-tax instalment this row is (1st, 2nd, or the post-audit final balance).' }, { label: 'Due Date', tip: 'Statutory due date for this instalment.' }, { label: 'Amount', right: true, tip: 'Amount due for this instalment — the 1st and 2nd instalments each equal 50% of Total Corp Tax.' }, { label: 'Status', right: true, muted: true, tip: 'Days remaining/overdue relative to today, based on the due date.' }],
    [
      ['1st — 50%',     `31 Jul ${year}`,       fmtE(c.julyPayment), daysLabel(`${year}-07-31`)],
      ['2nd — 50%',     `31 Dec ${year}`,        fmtE(c.decPayment),  daysLabel(`${year}-12-31`)],
      ['Final balance', `1 Aug ${nextYear}`,     '—',                 'After audit'],
    ]
  ));
  if (c.estProfit > 0) {
    body.appendChild(el('div', { style: 'margin-top:12px;font-size:12px;color:var(--text-muted)' },
      `Net profit retained after tax: ${fmtE(netRetained)} (${(netRetained / c.estProfit * 100).toFixed(1)}% of taxable profit)`));
  }
  openModal({ title: `Corporation Tax — ${year}`, body, large: true });
}

function modalInstalment(which) {
  const s      = cfg();
  const c      = calcAll(s);
  const year   = s.year || String(new Date().getFullYear());
  const isJuly = which === 'july';
  const dueDate = `${year}-${isJuly ? '07-31' : '12-31'}`;
  const amount  = isJuly ? c.julyPayment : c.decPayment;

  const body = el('div');
  body.appendChild(mkSummaryGrid([
    { label: 'Amount Due',       value: fmtE(amount),
      explain: { title: 'Amount Due', formula: 'Total Corp Tax ÷ 2 — each instalment is 50% of the estimated annual corporation tax.',
        inputs: [{ label: 'Total Corp Tax', value: fmtE(c.corpTax) }],
        source: `cyprus-tax.js:${isJuly ? '129' : '130'} calcAll() — \`${isJuly ? 'julyPayment' : 'decPayment'}\`` } },
    { label: 'Due Date',         value: isJuly ? `31 Jul ${year}` : `31 Dec ${year}` },
    { label: 'Deadline Status',  value: daysLabel(dueDate) },
    { label: 'Total Corp Tax',   value: fmtE(c.corpTax), sub: 'Both instalments combined',
      explain: { title: 'Total Corp Tax', formula: 'Taxable Profit × Corp Tax Rate ÷ 100.',
        inputs: [{ label: 'Taxable Profit', value: fmtE(c.taxableProfit) }, { label: 'Corp Tax Rate', value: `${c.rate}%` }],
        source: 'cyprus-tax.js:128 calcAll() — `corpTax`' } },
  ], 4));
  body.appendChild(el('div', { style: 'margin-top:4px;padding:12px;border-radius:6px;background:rgba(251,191,36,0.08);border-left:3px solid var(--warning);font-size:12px;color:var(--text-muted);line-height:1.6' },
    isJuly
      ? `Pay ${fmtE(amount)} to the Cyprus Tax Department by 31 July ${year}. Late payment attracts a 10% additional charge. The 2nd instalment is due 31 December ${year}.`
      : `Pay ${fmtE(amount)} by 31 December ${year}. Before paying, use the December Revision section to check whether this amount needs adjusting based on updated year-end estimates. Late payment attracts a 10% additional charge.`
  ));
  openModal({ title: `${isJuly ? '1st' : '2nd'} Instalment — ${isJuly ? '31 Jul' : '31 Dec'} ${year}`, body });
}

function modalFinalBalance() {
  const s        = cfg();
  const c        = calcAll(s);
  const year     = s.year || String(new Date().getFullYear());
  const nextYear = String(Number(year) + 1);

  const body = el('div');
  body.appendChild(mkSummaryGrid([
    { label: 'Provisional Tax Paid', value: fmtE(c.corpTax), sub: 'Jul + Dec instalments',
      explain: { title: 'Provisional Tax Paid', formula: 'Taxable Profit × Corp Tax Rate ÷ 100 (July + December instalments combined, each 50%).',
        inputs: [{ label: 'Taxable Profit', value: fmtE(c.taxableProfit) }, { label: 'Corp Tax Rate', value: `${c.rate}%` }],
        source: 'cyprus-tax.js:128 calcAll() — `corpTax`' } },
    { label: 'Current Estimate',     value: fmtE(c.corpTax), sub: 'Based on your inputs',
      explain: { title: 'Current Estimate', formula: 'Same as Total Corp Tax above — this screen has no separate "actual audited" figure yet, so the current estimate and the amount paid are shown as equal until the audit is filed.',
        inputs: [{ label: 'Total Corp Tax', value: fmtE(c.corpTax) }],
        source: 'cyprus-tax.js:128 calcAll() — `corpTax`' } },
    { label: 'Final Balance',        value: '—',             sub: 'Determined after audit' },
    { label: 'Deadline',             value: `1 Aug ${nextYear}` },
  ], 4));
  body.appendChild(el('div', { style: 'margin-top:4px;padding:12px;border-radius:6px;background:rgba(99,102,241,0.08);border-left:3px solid var(--accent);font-size:12px;color:var(--text-muted);line-height:1.6' },
    `The final balance is settled after submitting audited accounts. If actual profit exceeded estimates, pay the difference plus any applicable interest. If lower, you receive a credit or refund. The deadline for the final balance payment is 1 August ${nextYear}.`
  ));
  openModal({ title: `Final Balance — 1 Aug ${nextYear}`, body });
}

// ── December Revision KPI modals ─────────────────────────────────────────────

function modalDecRevProfit() {
  const s = cfg();
  const c = calcAll(s);
  const delta = c.revProfit - c.estProfit;
  const rows = [['Revised Revenue', '', fmtE(safeN(s.decRevRevenue))], ['Revised Expenses', '−', fmtE(safeN(s.decRevExpenses))]];
  if (safeN(s.decRevNonDeductible) > 0) rows.push(['Non-deductible add-back', '+', fmtE(safeN(s.decRevNonDeductible))]);
  if (safeN(s.decRevAllowances)    > 0) rows.push(['Tax allowances', '−', fmtE(safeN(s.decRevAllowances))]);
  rows.push(['Revised Taxable Profit', '=', fmtE(c.revProfit)]);

  const body = el('div');
  body.appendChild(mkSummaryGrid([
    { label: 'Original Estimate', value: fmtE(c.estProfit),
      explain: { title: 'Original Estimate', formula: 'max(0, Est. Revenue − Est. Expenses + Non-deductible add-back − Tax allowances), from the Annual Estimate section.',
        inputs: [{ label: 'Original Estimate', value: fmtE(c.estProfit) }],
        source: 'cyprus-tax.js:125 calcAll() — `estProfit`' } },
    { label: 'Revised Estimate',  value: fmtE(c.revProfit),
      explain: { title: 'Revised Estimate', formula: 'max(0, Revised Revenue − Revised Expenses + Revised non-deductible add-back − Revised tax allowances).',
        inputs: [
          { label: 'Revised Revenue', value: fmtE(safeN(s.decRevRevenue)) }, { label: 'Revised Expenses', value: fmtE(safeN(s.decRevExpenses)) },
          { label: 'Revised non-deductible', value: fmtE(safeN(s.decRevNonDeductible)) }, { label: 'Revised allowances', value: fmtE(safeN(s.decRevAllowances)) },
        ],
        source: 'cyprus-tax.js:136 calcAll() — `revProfit`',
        note: 'Floored at 0, same as the original estimate.' } },
    { label: 'Change',            value: (delta >= 0 ? '+' : '−') + fmtE(Math.abs(delta)), sub: delta > 0 ? 'Profit up' : delta < 0 ? 'Profit down' : 'No change',
      explain: { title: 'Change', formula: 'Revised Estimate − Original Estimate.',
        inputs: [{ label: 'Revised Estimate', value: fmtE(c.revProfit) }, { label: 'Original Estimate', value: fmtE(c.estProfit) }],
        source: 'cyprus-tax.js:645 modalDecRevProfit() — `delta`' } },
    { label: 'Tax Impact',        value: (delta >= 0 ? '+' : '−') + fmtE(Math.abs(delta) * c.rate / 100), sub: `At ${c.rate}% rate`,
      explain: { title: 'Tax Impact', formula: '|Change| × Corp Tax Rate ÷ 100 — the change in profit converted to a change in corporation tax.',
        inputs: [{ label: 'Change', value: fmtE(Math.abs(delta)) }, { label: 'Corp Tax Rate', value: `${c.rate}%` }],
        source: 'cyprus-tax.js:645 modalDecRevProfit()' } },
  ], 4));
  body.appendChild(mkSectionLabel('Revised Calculation'));
  body.appendChild(mkModalTable([{ label: 'Item', tip: 'Line item in the revised taxable profit build-up.' }, { label: '' }, { label: 'Amount', right: true, tip: 'EUR value of the line item.' }], rows));
  openModal({ title: 'Revised Taxable Profit vs Original', body, large: false });
}

function modalDecRevTax() {
  const s     = cfg();
  const c     = calcAll(s);
  const delta = c.revisedAnnualTax - c.corpTax;

  const body = el('div');
  body.appendChild(mkSectionLabel('Calculation'));
  body.appendChild(mkCalcTable([
    ['Revised Taxable Profit', '', fmtE(c.revProfit), modalDecRevProfit],
    ['Corporation tax rate', '×', `${c.rate}%`],
    ['Revised Corp Tax', '=', fmtE(c.revisedAnnualTax)]
  ]));
  body.appendChild(mkSummaryGrid([
    { label: 'Original Corp Tax',  value: fmtE(c.corpTax),          sub: 'From Annual Estimate',
      explain: { title: 'Original Corp Tax', formula: 'Taxable Profit × Corp Tax Rate ÷ 100.',
        inputs: [{ label: 'Taxable Profit', value: fmtE(c.taxableProfit) }, { label: 'Corp Tax Rate', value: `${c.rate}%` }],
        source: 'cyprus-tax.js:128 calcAll() — `corpTax`' } },
    { label: 'Revised Corp Tax',   value: fmtE(c.revisedAnnualTax),
      explain: { title: 'Revised Corp Tax', formula: 'Revised Taxable Profit × Corp Tax Rate ÷ 100.',
        inputs: [{ label: 'Revised Taxable Profit', value: fmtE(c.revProfit) }, { label: 'Corp Tax Rate', value: `${c.rate}%` }],
        source: 'cyprus-tax.js:137 calcAll() — `revisedAnnualTax`' } },
    { label: 'Tax Change',         value: (delta >= 0 ? '+' : '−') + fmtE(Math.abs(delta)), sub: delta > 0 ? 'More tax required' : delta < 0 ? 'Less tax required' : 'No change',
      explain: { title: 'Tax Change', formula: 'Revised Corp Tax − Original Corp Tax.',
        inputs: [{ label: 'Revised Corp Tax', value: fmtE(c.revisedAnnualTax) }, { label: 'Original Corp Tax', value: fmtE(c.corpTax) }],
        source: 'cyprus-tax.js:682 modalDecRevTax() — `delta`' } },
    { label: 'Rate Applied',       value: `${c.rate}%` },
  ], 4));
  body.appendChild(el('div', { style: 'margin-top:4px;padding:12px;border-radius:6px;background:rgba(99,102,241,0.08);border-left:3px solid var(--accent);font-size:12px;color:var(--text-muted);line-height:1.6' },
    delta > 0
      ? `Your revised estimates show ${fmtE(delta)} more in corporation tax than originally planned. Check the Required Dec Payment card to see how much more you owe in December.`
      : delta < 0
        ? `Your revised estimates show ${fmtE(Math.abs(delta))} less in corporation tax than originally planned. You may have overpaid in July — see the Overpayment card.`
        : 'Your revised estimates match the original — no adjustment to the December payment needed.'
  ));
  openModal({ title: 'Revised Corp Tax vs Original Estimate', body, large: false });
}

function modalJulyPaid() {
  const s = cfg();
  const c = calcAll(s);
  const coverOrig    = c.corpTax        > 0 ? (c.alreadyPaid / c.corpTax        * 100).toFixed(1) : '—';
  const coverRevised = c.revisedAnnualTax > 0 ? (c.alreadyPaid / c.revisedAnnualTax * 100).toFixed(1) : '—';
  const surplus = c.alreadyPaid - c.revisedAnnualTax;

  const body = el('div');
  body.appendChild(mkSectionLabel('Paid vs Owed'));
  body.appendChild(mkCalcTable([
    ['July payment (entered on the December Revision form)', '', fmtE(c.alreadyPaid)],
    ['Revised Corp Tax', '−', fmtE(c.revisedAnnualTax), modalDecRevTax],
    [surplus >= 0 ? 'Paid in excess so far' : 'Still owed for the year', '=', fmtE(Math.abs(surplus))]
  ]));
  body.appendChild(mkSummaryGrid([
    { label: 'July Payment',             value: fmtE(c.alreadyPaid) },
    { label: '% of Original Tax',        value: `${coverOrig}%`,    sub: `Original: ${fmtE(c.corpTax)}`,
      explain: { title: '% of Original Tax', formula: 'July Payment ÷ Original Corp Tax × 100.',
        inputs: [{ label: 'July Payment', value: fmtE(c.alreadyPaid) }, { label: 'Original Corp Tax', value: fmtE(c.corpTax) }],
        source: 'cyprus-tax.js:713 modalJulyPaid() — `coverOrig`' } },
    { label: '% of Revised Tax',         value: `${coverRevised}%`, sub: `Revised: ${fmtE(c.revisedAnnualTax)}`,
      explain: { title: '% of Revised Tax', formula: 'July Payment ÷ Revised Corp Tax × 100.',
        inputs: [{ label: 'July Payment', value: fmtE(c.alreadyPaid) }, { label: 'Revised Corp Tax', value: fmtE(c.revisedAnnualTax) }],
        source: 'cyprus-tax.js:713 modalJulyPaid() — `coverRevised`' } },
    { label: surplus >= 0 ? 'Surplus Paid' : 'Still Owed', value: fmtE(Math.abs(surplus)), sub: surplus >= 0 ? 'Overpaid so far' : 'Remaining liability',
      explain: { title: surplus >= 0 ? 'Surplus Paid' : 'Still Owed', formula: 'July Payment − Revised Annual Tax (positive = surplus already paid, negative = still owed).',
        inputs: [{ label: 'July Payment', value: fmtE(c.alreadyPaid) }, { label: 'Revised Annual Tax', value: fmtE(c.revisedAnnualTax) }],
        source: 'cyprus-tax.js:713 modalJulyPaid() — `surplus`' } },
  ], 4));
  openModal({ title: 'July Payment — Coverage Analysis', body, large: false });
}

function modalReqDecPayment() {
  const s    = cfg();
  const c    = calcAll(s);
  const year = s.year || String(new Date().getFullYear());
  const delta = c.reqDecPayment - c.decPayment;

  const body = el('div');
  body.appendChild(mkSectionLabel('Calculation'));
  body.appendChild(mkCalcTable([
    ['Revised Corp Tax', '', fmtE(c.revisedAnnualTax), modalDecRevTax],
    ['Already paid in July', '−', fmtE(c.alreadyPaid), modalJulyPaid],
    [c.revisedAnnualTax - c.alreadyPaid < 0 ? 'Required 2nd instalment (July already covers it)' : 'Required 2nd Instalment', '=', fmtE(c.reqDecPayment)]
  ]));
  body.appendChild(mkSummaryGrid([
    { label: 'Original Dec Plan',     value: fmtE(c.decPayment),     sub: '50% of original estimate',
      explain: { title: 'Original Dec Plan', formula: 'Total Corp Tax ÷ 2 (the originally planned 2nd instalment).',
        inputs: [{ label: 'Total Corp Tax', value: fmtE(c.corpTax) }],
        source: 'cyprus-tax.js:130 calcAll() — `decPayment`' } },
    { label: 'Required Dec Payment',  value: fmtE(c.reqDecPayment),  sub: delta > 0 ? '↑ More than planned' : delta < 0 ? '↓ Less than planned' : 'Same as planned',
      explain: { title: 'Required Dec Payment', formula: 'max(0, Revised Corp Tax − July Payment already paid).',
        inputs: [{ label: 'Revised Corp Tax', value: fmtE(c.revisedAnnualTax) }, { label: 'July Payment', value: fmtE(c.alreadyPaid) }],
        source: 'cyprus-tax.js:140 calcAll() — `reqDecPayment`',
        note: 'Floored at 0 — if July already covers the revised liability, the required December payment shows as €0.00 (see Overpayment instead).' } },
    { label: 'Change vs Plan',        value: (delta >= 0 ? '+' : '−') + fmtE(Math.abs(delta)),
      explain: { title: 'Change vs Plan', formula: 'Required Dec Payment − Original Dec Plan.',
        inputs: [{ label: 'Required Dec Payment', value: fmtE(c.reqDecPayment) }, { label: 'Original Dec Plan', value: fmtE(c.decPayment) }],
        source: 'cyprus-tax.js:739 modalReqDecPayment() — `delta`' } },
    { label: 'Deadline Status',       value: daysLabel(`${year}-12-31`) },
  ], 4));
  body.appendChild(el('div', { style: 'margin-top:4px;padding:12px;border-radius:6px;' + (c.reqDecPayment > 0 ? 'background:rgba(251,191,36,0.08);border-left:3px solid var(--warning)' : 'background:rgba(16,185,129,0.08);border-left:3px solid var(--success)') + ';font-size:12px;color:var(--text-muted);line-height:1.6' },
    c.reqDecPayment > 0
      ? `Pay ${fmtE(c.reqDecPayment)} by 31 December ${year}. Failure to pay the correct amount results in a 10% surcharge on the underpaid portion.`
      : `Your July payment fully covers the revised annual tax liability. No December payment is required.`
  ));
  openModal({ title: `Required December Payment — 31 Dec ${year}`, body, large: false });
}

function modalOverpayment() {
  const s = cfg();
  const c = calcAll(s);

  const body = el('div');
  body.appendChild(mkSectionLabel('Calculation'));
  body.appendChild(mkCalcTable([
    ['Already paid in July', '', fmtE(c.alreadyPaid), modalJulyPaid],
    ['Revised Corp Tax', '−', fmtE(c.revisedAnnualTax), modalDecRevTax],
    ['July Overpayment', '=', fmtE(c.overpayment)]
  ]));
  body.appendChild(mkSummaryGrid([
    { label: 'July Payment',       value: fmtE(c.alreadyPaid) },
    { label: 'Revised Annual Tax', value: fmtE(c.revisedAnnualTax),
      explain: { title: 'Revised Annual Tax', formula: 'Revised Taxable Profit × Corp Tax Rate ÷ 100.',
        inputs: [{ label: 'Revised Taxable Profit', value: fmtE(c.revProfit) }, { label: 'Corp Tax Rate', value: `${c.rate}%` }],
        source: 'cyprus-tax.js:137 calcAll() — `revisedAnnualTax`' } },
    { label: 'Overpayment',        value: fmtE(c.overpayment),
      explain: { title: 'Overpayment', formula: 'July Payment − Revised Annual Tax, when that is positive (i.e. July payment exceeds the revised liability).',
        inputs: [{ label: 'July Payment', value: fmtE(c.alreadyPaid) }, { label: 'Revised Annual Tax', value: fmtE(c.revisedAnnualTax) }],
        source: 'cyprus-tax.js:141 calcAll() — `overpayment`' } },
    { label: 'No Dec Payment Due', value: 'Confirmed' },
  ], 4));
  body.appendChild(mkSectionLabel('Your Options'));
  body.appendChild(mkModalTable(
    [{ label: 'Option', tip: 'What you can do with the overpaid amount.' }, { label: 'Description', right: true, tip: 'Details of that option.' }],
    [
      ['Offset against final balance', `Apply the ${fmtE(c.overpayment)} credit toward the final corporation tax balance due after the year-end audit (1 Aug).`],
      ['Claim a refund', 'Request a refund from the Cyprus Tax Department after the final assessment is issued. Processing times vary.'],
    ]
  ));
  openModal({ title: 'July Overpayment — Options', body, large: true });
}

// The three 75% safety-check cards each explain their own figure:
// 'planned' (the two instalments), 'min' (75% of the estimated final tax)
// and 'shortfall' (minimum − planned).
function modalSafetyCheck(focus = 'shortfall') {
  const s    = cfg();
  const c    = calcAll(s);
  const year = s.year || String(new Date().getFullYear());
  const body = el('div');
  let title;
  if (focus === 'planned') {
    title = `Planned Provisional Tax — ${year}`;
    body.appendChild(mkSectionLabel('The Two Instalments'));
    body.appendChild(mkModalTable([
      { label: 'Instalment', tip: 'Which provisional tax instalment.' },
      { label: 'Due Date', tip: 'Statutory due date for this instalment.' },
      { label: 'Status', muted: true, tip: 'Days remaining or overdue relative to the due date.' },
      { label: 'Amount', right: true, tip: '50% of the estimated corporation tax.' }
    ], [
      ['1st — 50%', `31 Jul ${year}`, daysLabel(`${year}-07-31`), mkDrillValue(fmtE(c.julyPayment), () => modalInstalment('july'))],
      ['2nd — 50%', `31 Dec ${year}`, daysLabel(`${year}-12-31`), mkDrillValue(fmtE(c.decPayment), () => modalInstalment('dec'))],
      totalRow(['Planned Provisional Tax', '', '', fmtE(c.corpTax)])
    ]));
  } else if (focus === 'min') {
    title = `Minimum Required (75%) — ${year}`;
    body.appendChild(mkSectionLabel('Calculation'));
    body.appendChild(mkCalcTable([
      ['Estimated final tax liability (your year-end estimate)', '', fmtE(c.finalTax)],
      ['Safe-harbour threshold', '×', '75%'],
      ['Minimum Required Provisional Tax', '=', fmtE(c.minRequired75)]
    ]));
  } else {
    title = `Shortfall — ${year}`;
    body.appendChild(mkSectionLabel('Calculation'));
    body.appendChild(mkCalcTable([
      ['Minimum Required (75% of final tax)', '', fmtE(c.minRequired75), () => modalSafetyCheck('min')],
      ['Planned Provisional Tax (Jul + Dec)', '−', fmtE(c.corpTax), () => modalSafetyCheck('planned')],
      [c.minRequired75 - c.corpTax < 0 ? 'Shortfall (plan already covers it)' : 'Shortfall', '=', fmtE(c.shortfall)]
    ]));
  }
  body.appendChild(el('div', { style: 'margin-top:12px;font-size:12px;color:var(--text-muted);line-height:1.6' },
    c.safe ? 'Your planned provisional tax covers at least 75% of the estimated final tax — no 10% additional charge.'
           : `Increase provisional tax by ${fmtE(c.shortfall)} to reach the 75% threshold and avoid the 10% additional charge.`));
  openModal({ title, body });
}

// ─────────────────────────────────────────────────────────────────────────────

export default {
  id: 'cyprus-tax',
  label: 'Cyprus Corp Tax',
  icon: '§',
  render(container) { container.appendChild(build()); },
  refresh() {
    const c = document.getElementById('content');
    if (!c) return;
    c.innerHTML = '';
    c.appendChild(build());
  },
  destroy() {}
};

function build() {
  const wrap = el('div', { style: 'padding:16px;max-width:1100px' });

  wrap.appendChild(el('div', { style: 'margin-bottom:20px' },
    el('div', { style: 'font-size:18px;font-weight:700;color:var(--text)' }, 'Cyprus Provisional Tax Calculator'),
    el('div', { style: 'font-size:12px;color:var(--text-muted);margin-top:4px' },
      'Estimate corporate income tax instalments and avoid the 10% additional charge for underestimation.')
  ));

  const resultsEl       = el('div');
  const safetyDisplayEl = el('div');

  const renderSafetyDisplay = () => {
    safetyDisplayEl.innerHTML = '';
    const c = calcAll(cfg());
    if (c.finalTax === 0) {
      safetyDisplayEl.appendChild(el('div', { style: 'color:var(--text-muted);font-size:13px;font-style:italic' }, 'Enter an estimated final tax liability above to see the safety check.'));
      return;
    }
    safetyDisplayEl.appendChild(el('div', { class: 'grid grid-3', style: 'margin-bottom:12px' },
      mkKpiCard({ label: 'Planned Provisional Tax', value: fmtE(c.corpTax), onClick: () => modalSafetyCheck('planned'),
        explain: { title: 'Planned Provisional Tax', formula: 'Taxable Profit × Corp Tax Rate ÷ 100.',
          inputs: [{ label: 'Taxable Profit', value: fmtE(c.taxableProfit) }, { label: 'Corp Tax Rate', value: `${c.rate}%` }],
          source: 'cyprus-tax.js:128 calcAll() — `corpTax`' } }),
      mkKpiCard({ label: 'Minimum Required (75%)',  value: fmtE(c.minRequired75), subtitle: `75% of ${fmtE(c.finalTax)}`, onClick: () => modalSafetyCheck('min'),
        explain: { title: 'Minimum Required (75%)', formula: 'Estimated final actual tax liability × 0.75.',
          inputs: [{ label: 'Estimated final tax', value: fmtE(c.finalTax) }],
          source: 'cyprus-tax.js:133 calcAll() — `minRequired75`',
          note: 'The 75% threshold is hard-coded (Cyprus\'s minimum-cover requirement) — provisional tax must reach at least this to avoid the additional charge.' } }),
      mkKpiCard({ label: 'Shortfall',               value: fmtE(c.shortfall), variant: c.shortfall > 0 ? 'danger' : 'success', onClick: () => modalSafetyCheck('shortfall'),
        explain: { title: 'Shortfall', formula: 'max(0, Minimum Required (75%) − Planned Provisional Tax).',
          inputs: [{ label: 'Minimum Required (75%)', value: fmtE(c.minRequired75) }, { label: 'Planned Provisional Tax', value: fmtE(c.corpTax) }],
          source: 'cyprus-tax.js:134 calcAll() — `shortfall`',
          note: 'Zero means the plan already covers the 75% threshold; a positive value is how much more provisional tax is needed to avoid the additional charge.' } })
    ));
    const safe = c.safe;
    safetyDisplayEl.appendChild(el('div', {
      style: `padding:12px 14px;border-radius:var(--radius-sm);border-left:4px solid var(--${safe ? 'success' : 'danger'});background:rgba(${safe ? '16,185,129' : '239,68,68'},0.07)`
    },
      el('span', { class: `badge ${safe ? 'success' : 'danger'}` }, safe ? '✓ No additional charge risk' : '⚠ Risk of 10% additional charge'),
      el('div', { style: 'font-size:12px;color:var(--text-muted);margin-top:6px' },
        safe ? 'Your planned provisional tax covers at least 75% of the estimated final tax liability.'
             : `Increase provisional tax by ${fmtE(c.shortfall)} to reach the 75% threshold.`)
    ));
  };

  const decDisplayEl = el('div', { style: 'margin-top:16px' });
  const renderDecDisplay = () => {
    decDisplayEl.innerHTML = '';
    const c    = calcAll(cfg());
    const s    = cfg();
    const year = s.year || String(new Date().getFullYear());
    if (c.revProfit === 0 && safeN(s.decRevRevenue) === 0) {
      decDisplayEl.appendChild(el('div', { style: 'color:var(--text-muted);font-size:13px;font-style:italic' }, 'Enter revised year-end estimates above to see the required December payment.'));
      return;
    }
    decDisplayEl.appendChild(el('div', { class: 'grid grid-3 mb-16' },
      mkKpiCard({ label: 'Revised Taxable Profit',          value: fmtE(c.revProfit),         onClick: modalDecRevProfit }),
      mkKpiCard({ label: `Revised Corp Tax (${c.rate}%)`,   value: fmtE(c.revisedAnnualTax),  onClick: modalDecRevTax }),
      mkKpiCard({ label: 'Already Paid in July',            value: fmtE(c.alreadyPaid),       onClick: modalJulyPaid })
    ));
    decDisplayEl.appendChild(el('div', { class: 'grid grid-2' },
      mkKpiCard({
        label:   `Required 2nd Instalment — 31 Dec ${year}`,
        value:   fmtE(c.reqDecPayment),
        variant: c.reqDecPayment > 0 ? 'warning' : 'success',
        subtitle: c.reqDecPayment > 0 ? 'Pay by 31 December' : 'No additional payment required',
        onClick: modalReqDecPayment,
      }),
      c.overpayment > 0
        ? mkKpiCard({ label: 'July Overpayment', value: fmtE(c.overpayment), variant: 'success', subtitle: 'Offset or refund — click for options', onClick: modalOverpayment })
        : mkKpiCard({ label: 'Overpayment', value: fmtE(0), subtitle: 'None' })
    ));
  };

  const recalc = () => {
    resultsEl.innerHTML = '';
    resultsEl.appendChild(buildResultsCard(calcAll(cfg()), cfg()));
    renderSafetyDisplay();
    renderDecDisplay();
  };

  // Switching the tax year must reload every input with that year's figures
  // (recalc alone left the previous year's values in the fields).
  const rebuild = () => { if (wrap.parentNode) wrap.replaceWith(build()); else recalc(); };
  wrap.appendChild(buildSettingsCard(recalc, rebuild));
  wrap.appendChild(buildEstimateCard(recalc));
  wrap.appendChild(resultsEl);
  wrap.appendChild(buildSafetyCard(safetyDisplayEl, renderSafetyDisplay, recalc));
  wrap.appendChild(buildDecRevisionCard(decDisplayEl, renderDecDisplay, recalc));

  recalc();
  return wrap;
}

// ── Section 1 ────────────────────────────────────────────────────────────────
function buildSettingsCard(onChange, onYearChange = onChange) {
  const s    = cfg();
  const card = el('div', { class: 'card mb-16' });
  card.appendChild(el('div', { class: 'card-header' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Tax Settings'),
      el('div', { class: 'card-subtitle' }, 'Corporate tax rate and safety buffer')
    )
  ));
  const body = el('div', { style: 'padding:0 16px 16px' });

  const curYear = String(new Date().getFullYear());
  const years   = [...new Set([curYear, ...availableYears()])].sort().reverse();
  const yearSel = select(years.map(y => ({ value: y, label: y })), s.year || curYear);
  yearSel.onchange = () => { persist({ year: yearSel.value }); onYearChange(); };

  const rateI = input({ type: 'number', value: s.corpTaxRate ?? 15, min: 0, max: 100, step: 0.1, style: 'width:110px' });
  debouncedInput(rateI, () => { persist({ corpTaxRate: safeN(rateI.value) }); onChange(); });

  const bufChk = el('input', { type: 'checkbox' });
  bufChk.checked = !!s.bufferEnabled;
  const bufPctI = input({ type: 'number', value: s.bufferPct ?? 10, min: 0, max: 100, step: 0.1, style: 'width:80px' });
  debouncedInput(bufPctI, () => { persist({ bufferPct: safeN(bufPctI.value) }); onChange(); });
  bufChk.onchange = () => { persist({ bufferEnabled: bufChk.checked }); onChange(); };

  body.appendChild(el('div', { style: 'display:grid;grid-template-columns:1fr 1fr 1fr;gap:16px' },
    formRow('Tax Year', yearSel),
    formRow('Corporate Tax Rate',
      el('div', { style: 'display:flex;align-items:center;gap:6px' }, rateI, el('span', { style: 'color:var(--text-muted);font-size:13px' }, '%')),
      'Cyprus standard rate: 15% from tax year 2026 onwards (12.5% for years before 2026)'),
    formRow('Safety Buffer',
      el('div', { style: 'display:flex;align-items:center;gap:10px' },
        el('label', { style: 'display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px;white-space:nowrap' }, bufChk, 'Enable'),
        bufPctI, el('span', { style: 'color:var(--text-muted);font-size:13px' }, '%')),
      'Inflates estimate to reduce underpayment risk')
  ));
  card.appendChild(body);
  return card;
}

// ── Section 2 ────────────────────────────────────────────────────────────────
function buildEstimateCard(onChange) {
  const s    = cfg();
  const card = el('div', { class: 'card mb-16' });

  const prefillBtn = button('↓ Prefill from actuals & forecast', { variant: 'sm ghost', onClick: () => prefillFromActuals(onChange) });
  card.appendChild(el('div', { class: 'card-header' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Annual Estimate'),
      el('div', { class: 'card-subtitle' }, 'Expected full-year revenue and expenses')
    ),
    prefillBtn
  ));
  const body = el('div', { style: 'padding:0 16px 16px' });

  const breakdownEl = el('div');
  const renderBreakdown = () => {
    const s2 = cfg();
    breakdownEl.innerHTML = '';
    const totalRev = safeN(s2.actualRevenue) + safeN(s2.forecastRevenue);
    const totalExp = safeN(s2.actualExpenses) + safeN(s2.forecastExpenses);
    if (totalRev === 0 && totalExp === 0) return;

    const bd = s2._prefillBreakdown || null;

    const row = (label, value, isTot) => el('div', {
      style: `display:flex;justify-content:space-between;align-items:center;padding:${isTot ? '6px 0 2px' : '4px 0'};${isTot ? 'border-top:1px solid var(--border);margin-top:4px;font-weight:600' : ''}`
    },
      el('span', { style: `font-size:12px;color:${isTot ? 'var(--text)' : 'var(--text-muted)'}` }, label),
      el('span', { style: `font-size:12px;color:${isTot ? 'var(--text)' : 'var(--text-muted)'};font-weight:${isTot ? '700' : '400'}` }, fmtE(value))
    );
    const subRow = (label, value, onClick) => {
      const d = el('div', {
        style: `display:flex;justify-content:space-between;align-items:center;padding:2px 0 2px 14px${onClick ? ';cursor:pointer' : ''}`
      },
        el('span', { style: `font-size:11px;color:var(--text-muted);opacity:.75${onClick ? ';text-decoration:underline;text-decoration-style:dotted;text-underline-offset:2px' : ''}` }, label),
        el('span', { style: 'font-size:11px;color:var(--text-muted);opacity:.75' }, fmtE(value))
      );
      if (onClick) d.onclick = onClick;
      return d;
    };

    // Revenue column
    const revEl = el('div');
    revEl.appendChild(el('div', { style: 'font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px' }, 'Revenue breakdown'));
    revEl.appendChild(row('Actual (paid to date)', safeN(s2.actualRevenue)));
    if (bd) {
      if (bd.paysCount > 0) revEl.appendChild(subRow(`↳ Rental payments (${bd.paysCount})`, bd.paysRevenue, modalRentalPayments));
      if (bd.invsCount > 0) revEl.appendChild(subRow(`↳ Invoices (${bd.invsCount})`, bd.invsRevenue, modalInvoiceRevenue));
    }
    revEl.appendChild(row('Forecast (remaining months)', safeN(s2.forecastRevenue)));
    if (bd && bd.fcRevCount > 0) revEl.appendChild(subRow(`↳ ${bd.fcRevLabel} in forecast`, safeN(s2.forecastRevenue), () => modalForecastEntities(true)));
    if (safeN(s2.nonDeductibleExpenses) > 0) revEl.appendChild(row('Non-deductible add-back', safeN(s2.nonDeductibleExpenses)));
    if (safeN(s2.taxAllowances) > 0) {
      revEl.appendChild(el('div', { style: 'display:flex;justify-content:space-between;align-items:center;padding:4px 0' },
        el('span', { style: 'font-size:12px;color:var(--text-muted)' }, 'Tax allowances'),
        el('span', { style: 'font-size:12px;color:var(--text-muted)' }, `−${fmtE(safeN(s2.taxAllowances))}`)
      ));
    }
    revEl.appendChild(row('Est. taxable revenue', totalRev + safeN(s2.nonDeductibleExpenses) - safeN(s2.taxAllowances), true));

    // Expenses column
    const expEl = el('div');
    expEl.appendChild(el('div', { style: 'font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px' }, 'Expenses breakdown'));
    expEl.appendChild(row('Actual (to date)', safeN(s2.actualExpenses)));
    if (bd && bd.expsByCat) {
      const cats = Object.entries(bd.expsByCat);
      for (const [cat, amt] of cats.slice(0, 5)) expEl.appendChild(subRow(`↳ ${cat}`, amt, () => modalExpenseCategory(cat)));
      if (cats.length > 5) {
        const rest = cats.slice(5).reduce((a, [, v]) => a + v, 0);
        expEl.appendChild(subRow(`↳ ${cats.length - 5} more categor${cats.length - 5 === 1 ? 'y' : 'ies'}`, rest));
      }
    }
    expEl.appendChild(row('Forecast (remaining months)', safeN(s2.forecastExpenses)));
    if (bd && bd.fcExpCount > 0 && safeN(s2.forecastExpenses) > 0) expEl.appendChild(subRow(`↳ ${bd.fcExpLabel} in forecast`, safeN(s2.forecastExpenses), () => modalForecastEntities(false)));
    expEl.appendChild(row('Total deductible expenses', totalExp, true));

    breakdownEl.appendChild(el('div', {
      style: 'margin-top:16px;padding:12px 14px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-sm);display:grid;grid-template-columns:1fr 1fr;gap:16px 24px'
    }, revEl, expEl));
  };

  const MAIN_FIELDS = new Set(['actualRevenue', 'forecastRevenue', 'actualExpenses', 'forecastExpenses']);
  const fi = (key, val, label, hint) => {
    const i = mkCurrencyInput(val, 'width:100%', v => {
      const patch = { [key]: v };
      if (MAIN_FIELDS.has(key)) patch._prefillBreakdown = null;
      persist(patch);
      onChange();
      renderBreakdown();
    }, { debounce: 300 });
    return formRow(label, i, hint);
  };

  body.appendChild(el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:20px' },
    el('div', {},
      el('div', { style: 'font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:10px;padding-bottom:6px;border-bottom:1px solid var(--border)' }, 'Revenue (€)'),
      fi('actualRevenue',   s.actualRevenue,   'Actual revenue to date'),
      fi('forecastRevenue', s.forecastRevenue, 'Forecast revenue, rest of year')
    ),
    el('div', {},
      el('div', { style: 'font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:10px;padding-bottom:6px;border-bottom:1px solid var(--border)' }, 'Expenses (€)'),
      fi('actualExpenses',   s.actualExpenses,   'Actual deductible expenses to date'),
      fi('forecastExpenses', s.forecastExpenses, 'Forecast deductible expenses, rest of year')
    )
  ));
  body.appendChild(el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-top:12px' },
    fi('nonDeductibleExpenses', s.nonDeductibleExpenses, 'Non-deductible expenses (€)', 'Entertainment, fines, etc. — added back to taxable profit'),
    fi('taxAllowances',         s.taxAllowances,         'Tax allowances / deductions (€)', 'Depreciation, R&D credits, etc. — reduces taxable profit')
  ));

  body.appendChild(breakdownEl);
  renderBreakdown();
  card.appendChild(body);
  return card;
}

function prefillFromActuals(onChange) {
  const s        = cfg();
  const year     = s.year || String(new Date().getFullYear());
  const todayStr = today();
  const cutoff   = todayStr < `${year}-12-31` ? todayStr : `${year}-12-31`;
  const curMonth = cutoff.slice(0, 7);

  // Same definition as every breakdown modal (accrual invoices, deductible
  // expenses only) — see getActualsForYear.
  const { pays, invs, exps } = getActualsForYear(year);

  const rnd = v => Math.round(v * 100) / 100;
  const paysRevenue = pays.reduce((a, p) => a + toEUR(p.amount, p.currency, year), 0);
  // VAT-exclusive (subtotal) — taxable revenue for the provisional/corporate tax estimate.
  const invsRevenue = invs.reduce((a, i) => a + toEUR(i.subtotal ?? i.total, i.currency, year), 0);
  const actualRevenue  = paysRevenue + invsRevenue;
  const actualExpenses = exps.reduce((a, e) => a + toEUR(e.amount, e.currency, year), 0);

  const expsByCat = {};
  for (const e of exps) {
    const cat = e.category || 'Other';
    expsByCat[cat] = (expsByCat[cat] || 0) + toEUR(e.amount, e.currency, year);
  }

  // Company-scope forecast (personal-channel and deleted properties
  // excluded) with the long-term lease-schedule fallback, matching the
  // Forecast grid — see forecastRemainingForYear.
  const fcRem = forecastRemainingForYear(year, { cutoff });
  const forecastRevenue = fcRem.revenue, forecastExpenses = fcRem.expenses;
  const fcRevIds = fcRem.revIds, fcExpIds = fcRem.expIds;
  const propIds  = new Set((state.db.properties || []).map(p => p.id));

  const fcLabel = ids => {
    const pCount = [...ids].filter(id => propIds.has(id)).length;
    const sCount = ids.size - pCount;
    if (pCount && sCount) return `${pCount} propert${pCount === 1 ? 'y' : 'ies'} + ${sCount} service${sCount === 1 ? '' : 's'}`;
    if (pCount) return `${pCount} propert${pCount === 1 ? 'y' : 'ies'}`;
    return `${sCount} service${sCount === 1 ? '' : 's'}`;
  };

  persist({
    actualRevenue:    rnd(actualRevenue),
    actualExpenses:   rnd(actualExpenses),
    forecastRevenue:  rnd(forecastRevenue),
    forecastExpenses: rnd(forecastExpenses),
    _prefillBreakdown: {
      paysRevenue: rnd(paysRevenue), paysCount: pays.length,
      invsRevenue: rnd(invsRevenue), invsCount: invs.length,
      expsByCat: Object.fromEntries(Object.entries(expsByCat).sort(([, a], [, b]) => b - a).map(([k, v]) => [k, rnd(v)])),
      expsCount: exps.length,
      fcRevLabel: fcLabel(fcRevIds), fcRevCount: fcRevIds.size,
      fcExpLabel: fcLabel(fcExpIds), fcExpCount: fcExpIds.size,
      cutoff,
    }
  });

  const c = document.getElementById('content');
  if (c) { c.innerHTML = ''; c.appendChild(build()); }
  toast(`Prefilled: actuals to ${cutoff}, forecast from ${curMonth} onwards`, 'success');
}

// ── Section 3 ────────────────────────────────────────────────────────────────
function buildResultsCard(c, s) {
  const year     = s.year || String(new Date().getFullYear());
  const nextYear = String(Number(year) + 1);
  const card     = el('div', { class: 'card mb-16' });

  card.appendChild(el('div', { class: 'card-header' },
    el('div', {},
      el('div', { class: 'card-title' }, 'Provisional Tax Result'),
      el('div', { class: 'card-subtitle' }, `Estimated corporation tax liability for ${year}`)
    )
  ));
  const body = el('div', { style: 'padding:0 16px 16px' });

  const revSub = [
    safeN(s.actualRevenue)   > 0 ? `Actual ${fmtE(safeN(s.actualRevenue))}`   : null,
    safeN(s.forecastRevenue) > 0 ? `Forecast ${fmtE(safeN(s.forecastRevenue))}` : null,
  ].filter(Boolean).join(' + ') || null;
  const expSub = [
    safeN(s.actualExpenses)   > 0 ? `Actual ${fmtE(safeN(s.actualExpenses))}`   : null,
    safeN(s.forecastExpenses) > 0 ? `Forecast ${fmtE(safeN(s.forecastExpenses))}` : null,
  ].filter(Boolean).join(' + ') || null;

  body.appendChild(el('div', { class: 'grid grid-3 mb-16' },
    mkKpiCard({ label: 'Est. Annual Revenue',      value: fmtE(c.totalRevenue),    subtitle: revSub,  onClick: modalRevenueDetail }),
    mkKpiCard({ label: 'Est. Deductible Expenses', value: fmtE(c.totalDeductible), subtitle: expSub,  onClick: modalExpensesDetail }),
    mkKpiCard({ label: 'Est. Taxable Profit',      value: fmtE(c.estProfit),                          onClick: modalTaxableProfit })
  ));

  const taxRow = [];
  if (c.bufEnabled) {
    taxRow.push(mkKpiCard({
      label:    `Buffered Taxable Profit (+${c.bufPct}%)`,
      value:    fmtE(c.taxableProfit),
      subtitle: `${c.bufPct}% safety margin applied`,
      onClick:  modalBufferedProfit,
    }));
  }
  taxRow.push(mkKpiCard({
    label:   `Est. Corporation Tax (${c.rate}%)`,
    value:   fmtE(c.corpTax),
    variant: c.corpTax > 0 ? 'warning' : '',
    onClick: modalCorpTax,
  }));
  body.appendChild(el('div', { style: `display:grid;grid-template-columns:repeat(${taxRow.length},1fr);gap:16px;margin-bottom:16px` }, ...taxRow));

  body.appendChild(el('div', { style: 'font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px' }, 'Payment Schedule'));
  body.appendChild(el('div', { class: 'grid grid-3' },
    mkKpiCard({ label: `1st Instalment — 31 Jul ${year}`,   value: fmtE(c.julyPayment), subtitle: '50% of estimated corporation tax', onClick: () => modalInstalment('july') }),
    mkKpiCard({ label: `2nd Instalment — 31 Dec ${year}`,   value: fmtE(c.decPayment),  subtitle: '50% — revise in Dec if needed',   onClick: () => modalInstalment('dec') }),
    mkKpiCard({ label: `Final Balance — 1 Aug ${nextYear}`, value: '—',                 subtitle: 'Based on actual audited profit',  onClick: modalFinalBalance })
  ));

  card.appendChild(body);
  return card;
}

// ── Section 4 ────────────────────────────────────────────────────────────────
function buildSafetyCard(displayEl, renderDisplay, onChange) {
  const s    = cfg();
  const card = el('div', { class: 'card mb-16' });
  card.appendChild(el('div', { class: 'card-header' },
    el('div', {},
      el('div', { class: 'card-title' }, '75% Safety Check'),
      el('div', { class: 'card-subtitle' }, 'Provisional tax must cover ≥ 75% of actual final tax to avoid the 10% penalty')
    )
  ));
  const body = el('div', { style: 'padding:0 16px 16px' });

  const finalTaxI = mkCurrencyInput(s.estimatedFinalTax, 'width:220px', v => { persist({ estimatedFinalTax: v }); renderDisplay(); onChange(); }, { debounce: 300 });

  body.appendChild(formRow('Estimated final actual tax liability (€)', finalTaxI, 'Your best estimate of the audited year-end tax. Leave 0 if unknown.'));
  body.appendChild(displayEl);
  card.appendChild(body);
  return card;
}

// ── Section 5 ────────────────────────────────────────────────────────────────
function buildDecRevisionCard(displayEl, renderDisplay, onChange) {
  const s    = cfg();
  const year = s.year || String(new Date().getFullYear());
  const card = el('div', { class: 'card mb-16' });

  card.appendChild(el('div', { class: 'card-header' },
    el('div', {},
      el('div', { class: 'card-title' }, 'December Revision Check'),
      el('div', { class: 'card-subtitle' }, `Revise estimates before 31 December ${year} to determine the correct 2nd instalment`)
    )
  ));
  const body = el('div', { style: 'padding:0 16px 16px' });

  body.appendChild(el('p', { style: 'font-size:12px;color:var(--text-muted);margin:0 0 14px' },
    'Use revised full-year figures to check whether the second instalment needs increasing.'
  ));

  const fi = (key, val, label) => {
    const i = mkCurrencyInput(val, 'width:100%', v => { persist({ [key]: v }); renderDisplay(); }, { debounce: 300 });
    return formRow(label, i);
  };
  const julI = mkCurrencyInput(s.julPayment, 'width:220px', v => { persist({ julPayment: v }); renderDisplay(); }, { debounce: 300 });

  body.appendChild(el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:16px' },
    fi('decRevRevenue',       s.decRevRevenue,       'Revised expected annual revenue (€)'),
    fi('decRevExpenses',      s.decRevExpenses,      'Revised deductible expenses (€)')
  ));
  body.appendChild(el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:16px' },
    fi('decRevNonDeductible', s.decRevNonDeductible, 'Revised non-deductible expenses (€)'),
    fi('decRevAllowances',    s.decRevAllowances,    'Revised tax allowances / deductions (€)')
  ));
  body.appendChild(el('div', { style: 'margin-top:4px' },
    formRow('Amount already paid in July (€)', julI, 'Your actual first instalment payment')
  ));
  body.appendChild(displayEl);
  card.appendChild(body);
  return card;
}
