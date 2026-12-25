// Dividends — Operations module for recording and analysing dividend distributions
import { state, markDirty } from '../core/state.js';
import { el, input, select, button, formRow, toast, openModal, closeModal, fmtDate, drillDownModal } from '../core/ui.js';
import * as charts from '../core/charts.js';
import {
  formatEUR, toEUR,
  listActive, listActivePayments,
  resolveExpenseFields, isCapEx, isAccruedInvoice, isDeductibleExpense,
  newId, upsert, softDelete, companyPropIds, isCompanyRecord,
  getPersonName, drillRevRows, drillExpRows, drillNetRows, drillRevRowsPnL, drillNetRowsPnL
} from '../core/data.js';
import {
  mkSectionLabel, mkSummaryBox, mkSummaryGrid, mkModalTable, mkVarianceBadge, mkEmptyState, mkKpiCard, mkExplainButton, mkDrillValue,
  GHS_ANNUAL_CAP, ghsRateForDate, ghsDividendCap, ghsOtherIncome, ghsByDividend, ghsForDividendAmount,
  isDividendRecipientDomiciled, sdcRateForDate, sdcForDividend
} from './analytics-helpers.js';
import { hasCyprusTaxYearConfig, getCyprusTaxYearConfig } from './cyprus-tax.js';
import { todayYmd } from '../core/dates.js';
import { COST_CATEGORIES } from '../core/config.js';

// ── Constants ─────────────────────────────────────────────────────────────────
// GHS (General Healthcare System/GESY) is withheld on dividends for ALL
// Cyprus tax residents, capped on a person's total annual GHS-able income
// (so salary uses the cap up first). SDC (Special Defence Contribution)
// applies only to Cyprus-domiciled recipients. Rates are dated and the
// per-recipient inputs (other income, domicile) live in
// settings.dividendTax — see analytics-helpers.js ghsRateForDate() and
// sdcRateForDate(), the single source for both this module and Personal
// Income analytics.
const ghsPct = year => `${(ghsRateForDate(`${year}-12-31`) * 100).toFixed(2)}%`;
const CHART_IDS = ['div-history-bar', 'div-recipient-donut'];
const G_COLOR   = '#6366f1';
const R_COLOR   = '#ec4899';
let G_LABEL = 'Giorgos';
let R_LABEL = 'Rita';

// ── Module state ──────────────────────────────────────────────────────────────
let gYear = null;
// This module only ever recognizes exactly two dividend recipients
// ('giorgos'/'rita' — see recipientSel below), while company-structure.js
// supports adding arbitrary partners/directors with a sharePercent for
// dividends. Rather than a full N-recipient redesign, just surface the gap
// once per session so it's visible instead of silently wrong.
let warnedExtraRecipients = false;
function warnIfExtraRecipients() {
  if (warnedExtraRecipients) return;
  const extraCount = (state.db.people || [])
    .filter(p => !p.deletedAt && p.active !== false && ['partner', 'director'].includes(p.role))
    .length - 2;
  if (extraCount > 0) {
    warnedExtraRecipients = true;
    console.warn(`[Dividends] ${extraCount} additional active partner/director person(s) beyond the first two are not supported — dividend tracking currently only recognizes two fixed recipients ('giorgos'/'rita').`);
    toast(`Dividend tracking currently only supports two recipients — ${extraCount} additional partner's/director's dividends can't be recorded here.`, 'warning', 8000);
  }
}

// ── Module export ─────────────────────────────────────────────────────────────
export default {
  id:    'dividends',
  label: 'Dividends',
  icon:  '💰',
  render(container) { container.appendChild(buildView()); },
  refresh() { rebuildView(); },
  destroy() { CHART_IDS.forEach(id => charts.destroy(id)); }
};

// ── Rebuild ────────────────────────────────────────────────────────────────────
function rebuildView() {
  CHART_IDS.forEach(id => charts.destroy(id));
  const c = document.getElementById('content');
  if (!c) return;
  c.innerHTML = '';
  c.appendChild(buildView());
}

// ── Helpers ───────────────────────────────────────────────────────────────────
const safeN = v => (isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
const fmtE  = v => formatEUR(v, { minFrac: 2 });
const fmtEAny = v => formatEUR(v, { minFrac: 2 });

function getDataYears() {
  const y = new Set();
  listActive('invoices').forEach(i => { const yr = (i.issueDate || i.date || '').slice(0, 4); if (yr >= '2000') y.add(yr); });
  listActivePayments().forEach(p => { const yr = (p.date || '').slice(0, 4); if (yr >= '2000') y.add(yr); });
  listActive('expenses').forEach(e => { const yr = (e.date || '').slice(0, 4); if (yr >= '2000') y.add(yr); });
  listActive('dividends').forEach(d => { const yr = (d.date || '').slice(0, 4); if (yr >= '2000') y.add(yr); });
  return [...y].sort().reverse();
}

export function defaultYear() {   // (exported for tests)
  const currentYear = String(new Date().getFullYear());
  const years       = getDataYears(); // newest first
  if (!years.length || years.includes(currentYear)) return currentYear;
  // Nothing this year: the latest past year with data, else the earliest future one.
  return years.find(y => y < currentYear) || years[years.length - 1];
}

function inYear(date, year) {
  return !!date && date.startsWith(year + '-');
}

// GHS applies to the first €180,000 of a recipient's capped income each
// year, not per-payment — so contributions must be computed cumulatively in
// date order per recipient, not as a flat rate on each dividend in isolation.
// Returns a Map of dividend.id -> actual GHS amount for that dividend.
// The cap is reduced by the recipient's other GHS-able income for the year
// and the rate is taken by payment date (analytics-helpers ghsByDividend).
function ghsScheduleForYear(divsForYear) {
  return ghsByDividend(divsForYear);
}

// Cumulative gross dividends already recorded for a recipient in a given
// year, counting only those dated strictly BEFORE `beforeDate` (excluding one
// dividend by id, e.g. the one currently being edited). Used to preview GHS
// for a not-yet-saved amount against the cap — mirrors ghsScheduleForYear's
// actual chronological (date-order) computation so the live preview can't
// diverge from what gets saved by including same-year dividends that fall
// AFTER the one being entered.
function priorCumForRecipientYear(year, recipient, excludeId, beforeDate) {
  return listActive('dividends')
    .filter(d => d.id !== excludeId && d.recipient === recipient && inYear(d.date, year) && (!beforeDate || (d.date || '') < beforeDate))
    .reduce((s, d) => s + (d.grossAmount || 0), 0);
}

function ghsForAmount(amount, priorCum, recipient, date) {
  return ghsForDividendAmount(amount, priorCum, recipient, date);
}

export function getOpProfit(year) {   // (exported for tests)
  const coPropIds = companyPropIds();
  const isCoRec   = r => isCompanyRecord(r, coPropIds);

  const payments = listActivePayments().filter(p =>
    p.status === 'paid' && inYear(p.date, year) && isCoRec(p)
  );
  // Accrual basis (same as the tax estimate): every issued, non-draft,
  // non-cancelled invoice counts on its issue date, paid or not.
  const invoices = listActive('invoices').filter(i =>
    isAccruedInvoice(i) && inYear(i.issueDate || i.date, year) && isCoRec(i)
  );
  // Tax payments, VAT remittances and mortgage repayments aren't operating
  // costs (isDeductibleExpense) — deducting them understated the profit
  // available for dividends (and corporation tax is subtracted separately).
  const opExpenses = listActive('expenses').filter(e =>
    inYear(e.date, year) && !isCapEx(e) && isDeductibleExpense(e) && isCoRec(e)
  );
  const capExpenses = listActive('expenses').filter(e =>
    inYear(e.date, year) && isCapEx(e) && isCoRec(e)
  );

  // VAT-exclusive (subtotal) — Operating Profit is a P&L figure; VAT collected on invoices
  // isn't company revenue and shouldn't inflate the profit available for dividends.
  const totalRevenue = [
    ...payments.map(p => toEUR(p.amount, p.currency, p.date)),
    ...invoices.map(i => toEUR(i.subtotal ?? i.total, i.currency, i.issueDate || i.date))
  ].reduce((s, v) => s + v, 0);

  const totalOpEx = opExpenses.reduce((s, e) => s + toEUR(e.amount, e.currency, e.date), 0);
  const totalCapEx = capExpenses.reduce((s, e) => s + toEUR(e.amount, e.currency, e.date), 0);

  return {
    totalRevenue, totalOpEx, totalCapEx, opProfit: totalRevenue - totalOpEx,
    // Raw records behind the totals above, carried through so callers can
    // drill into the actual payments/invoices/expenses rather than just the sums.
    payments, invoices, opExpenses, capExpenses
  };
}

// ── Drill-down row builders ───────────────────────────────────────────────────
const REV_COLS = [
  { key: 'date',   label: 'Date',   format: v => fmtDate(v) },
  { key: 'type',   label: 'Type'   },
  { key: 'source', label: 'Entity' },
  { key: 'ref',    label: 'Ref'    },
  { key: 'eur',    label: 'EUR',    right: true, format: v => formatEUR(v) }
];
const EXP_COLS = [
  { key: 'date',        label: 'Date',        format: v => fmtDate(v) },
  { key: 'source',      label: 'Property'     },
  { key: 'category',    label: 'Category'     },
  { key: 'description', label: 'Description' },
  { key: 'eur',          label: 'EUR',          right: true, format: v => formatEUR(v) }
];
const NET_COLS = [
  { key: 'date',   label: 'Date',   format: v => fmtDate(v) },
  { key: 'kind',   label: 'Kind'   },
  { key: 'source', label: 'Source' },
  { key: 'eur',    label: 'EUR',    right: true, format: v => formatEUR(v) }
];

function toDivDrillRows(divs, ghsById) {
  return divs.map(d => {
    const ghs = ghsById.get(d.id) || 0;
    return {
      date:      d.date,
      recipient: d.recipient === 'giorgos' ? G_LABEL : R_LABEL,
      gross:     d.grossAmount || 0,
      ghs,
      sdc:       sdcForDividend(d),
      net:       (d.grossAmount || 0) - ghs - sdcForDividend(d),
      notes:     d.notes || '—'
    };
  }).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}
const DIV_DRILL_COLS = [
  { key: 'date',      label: 'Date',      format: v => fmtDate(v) },
  { key: 'recipient', label: 'Recipient' },
  { key: 'gross',     label: 'Gross',     right: true, format: v => formatEUR(v) },
  { key: 'ghs',       label: '− GHS',     right: true, format: v => formatEUR(v) },
  { key: 'sdc',       label: '− SDC',     right: true, format: v => formatEUR(v), tip: 'Special Defence Contribution — only for recipients marked Cyprus-domiciled.' },
  { key: 'net',       label: '= Net',     right: true, format: v => formatEUR(v) },
  { key: 'notes',     label: 'Notes' }
];

// ── Per-figure breakdowns ─────────────────────────────────────────────────────
// drillDownModal() has no total row of its own: `total` (column values) is
// appended as a bold last row, its first column labelled "Total" unless given.
function openBreakdown(title, rows, cols, total = null) {
  const out = total && rows.length ? [...rows, { [cols[0].key]: 'Total', ...total, _total: true }] : rows;
  drillDownModal(title, out, cols.map(c => ({ ...c, format: (v, row) => {
    if (!row._total) return c.format ? c.format(v, row) : (v ?? '—');
    if (v == null || v === '') return '';
    const d = c.format && c.key !== cols[0].key ? c.format(v, row) : v;
    return d instanceof Node ? el('strong', {}, d) : el('strong', {}, String(d));
  } })));
}
const sumKey = (rows, k) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
const signedE = v => (v < 0 ? '−' : '') + fmtE(Math.abs(v));
const linkCell = fmt => (v, row) => row.open ? mkDrillValue(fmt(v), row.open) : fmt(v);
const recLabel = r => r === 'giorgos' ? G_LABEL : R_LABEL;
// Same two-way split as toDivDrillRows / the history chart (anything not
// 'giorgos' is the second recipient), so per-recipient rows add up to the totals.
const recKey = d => d.recipient === 'giorgos' ? 'giorgos' : 'rita';

// Dividend records with their gross / GHS / SDC / net totals.
function openDivRecords(title, divs, ghsById) {
  const rows = toDivDrillRows(divs, ghsById);
  openBreakdown(title, rows, DIV_DRILL_COLS, { gross: sumKey(rows, 'gross'), ghs: sumKey(rows, 'ghs'), sdc: sumKey(rows, 'sdc'), net: sumKey(rows, 'net') });
}
function openRecordList(title, rows, cols) {
  openBreakdown(title, rows, cols, { eur: sumKey(rows, 'eur') });
}

// Operating Profit = revenue (rent received, invoices excl. VAT) − OpEx by category.
function openOpProfitBreakdown(pnl, year) {
  const pays = pnl.payments, invs = pnl.invoices;
  const paysEUR = pays.reduce((s, p) => s + toEUR(p.amount, p.currency, p.date), 0);
  const invsEUR = invs.reduce((s, i) => s + toEUR(i.subtotal ?? i.total, i.currency, i.issueDate || i.date), 0);
  const cats = new Map();
  for (const e of pnl.opExpenses) {
    const f = resolveExpenseFields(e);
    const k = f.costCategory || e.costCategory || e.category || 'other';
    const x = cats.get(k) || { recs: [], amount: 0 };
    x.recs.push(e); x.amount += toEUR(e.amount, e.currency, e.date); cats.set(k, x);
  }
  const rows = [
    { line: 'Rent received', kind: 'Revenue', n: pays.length, amount: paysEUR,
      open: pays.length ? () => openRecordList(`Rent Received — ${year}`, drillRevRows(pays, []), REV_COLS) : null },
    { line: 'Invoices issued (excl. VAT)', kind: 'Revenue', n: invs.length, amount: invsEUR,
      open: invs.length ? () => openRecordList(`Invoices — ${year}`, drillRevRowsPnL([], invs), REV_COLS) : null },
    ...[...cats.entries()].sort((a, b) => b[1].amount - a[1].amount).map(([k, x]) => ({
      line: COST_CATEGORIES[k]?.label || k, kind: 'Operating expense', n: x.recs.length, amount: -x.amount,
      open: () => openRecordList(`${COST_CATEGORIES[k]?.label || k} — ${year}`, drillExpRows(x.recs), EXP_COLS) }))
  ].filter(r => r.n > 0);
  openBreakdown(`Operating Profit — ${year}`, rows, [
    { key: 'line', label: 'Line' },
    { key: 'kind', label: 'Type' },
    { key: 'n', label: 'Records', right: true },
    { key: 'amount', label: 'Profit Effect', right: true, format: linkCell(signedE), tip: 'Revenue adds to profit, operating expenses reduce it. Click for the records.' }
  ], { n: sumKey(rows, 'n'), amount: pnl.opProfit });
}

// Corporation tax on the SAME period as Operating Profit — the year's
// configured rate × this module's (year-to-date, for the current year)
// operating profit. Subtracting the full-year estimate below from a
// year-to-date profit (as this used to) understated after-tax profit for
// most of the year; the full-year figure is still shown for reference.
// null when the year has no Provisional Tax config (no rate to apply).
function getCorpTaxOnProfit(year, opProfit) {
  if (!hasCyprusTaxYearConfig(year)) return null;
  const rate = safeN(getCyprusTaxYearConfig(year).corpTaxRate);
  return Math.max(0, safeN(opProfit)) * (rate / 100);
}

// Full-year projection from the Provisional Tax tab (actuals + forecast).
function getCorpTaxEst(year) {
  // Per-year config now persists independently of whichever year the
  // Provisional Tax tab's dropdown currently shows (see cyprus-tax.js) — so
  // this checks whether `year` has ever actually been configured, not
  // whether it happens to be the tab's active selection right now.
  if (!hasCyprusTaxYearConfig(year)) return null;
  const s = getCyprusTaxYearConfig(year);
  const rate = safeN(s.corpTaxRate);
  const totalRevenue = safeN(s.actualRevenue) + safeN(s.forecastRevenue);
  const totalDeductible = safeN(s.actualExpenses) + safeN(s.forecastExpenses);
  // Deliberately ignores the Provisional Tax tab's safety buffer: that buffer
  // only pads what gets pre-paid in instalments to avoid the 75%-underpayment
  // penalty (and is reconciled back down at the December revision) — it is
  // not part of the real expected tax liability. Dividend decisions (After-Tax
  // Profit, Retained Earnings, Payout Ratio) need the true unbuffered estimate,
  // or the safety margin silently overstates tax and understates profit here.
  const taxableProfit = Math.max(0, totalRevenue - totalDeductible + safeN(s.nonDeductibleExpenses) - safeN(s.taxAllowances));
  return taxableProfit * (rate / 100);
}

// onValue runs on every keystroke (keep it cheap — e.g. just store the
// value, so a Save click always sees the latest amount); onSettled, when
// given, runs once typing pauses for 300 ms and straight away on blur/change
// — for the heavier GHS/SDC preview recomputation.
const mkCurrencyInput = (val, style, onValue, onSettled = null) => {
  const fmt   = v => v > 0 ? new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v) : '';
  const parse = s => { const n = parseFloat((s || '').replace(/[^0-9.]/g, '')); return isFinite(n) && n > 0 ? n : 0; };
  const i = el('input', { class: 'input', type: 'text', style: style || 'width:100%', inputmode: 'decimal', placeholder: '0.00', autocomplete: 'off' });
  const initVal = safeN(val);
  i.value = initVal > 0 ? fmt(initVal) : '';
  i.addEventListener('focus', () => { const n = parse(i.value); i.value = n > 0 ? String(n) : ''; i.select(); });
  i.addEventListener('blur',  () => { const n = parse(i.value); i.value = n > 0 ? fmt(n) : ''; });
  i.addEventListener('input', () => onValue(parse(i.value)));
  if (onSettled) {
    let t = null;
    const run = () => { t = null; onSettled(parse(i.value)); };
    i.addEventListener('input', () => { clearTimeout(t); t = setTimeout(run, 300); });
    const flush = () => { if (t === null) return; clearTimeout(t); run(); };
    i.addEventListener('blur', flush);
    i.addEventListener('change', flush);
  }
  return i;
};

// ── Main view ─────────────────────────────────────────────────────────────────
function buildView() {
  G_LABEL = getPersonName('you');
  R_LABEL = getPersonName('rita');
  warnIfExtraRecipients();

  const years = getDataYears();
  if (!gYear || !years.includes(gYear)) gYear = defaultYear();

  const wrap = el('div', { class: 'view active' });

  wrap.appendChild(el('div', { style: 'margin-bottom:16px' },
    el('h2', { style: 'margin:0 0 4px;font-size:20px;font-weight:700' }, 'Dividends'),
    el('p',  { style: 'margin:0;font-size:13px;color:var(--text-muted)' },
      'Record, review and analyse dividend distributions with GHS liability tracking')
  ));

  // Year bar
  const yearBar = el('div', {
    style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:20px;padding:12px 16px;background:var(--bg-elev-1);border:1px solid var(--border);border-radius:var(--radius-sm)'
  });
  yearBar.appendChild(el('span', { style: 'font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--text-muted);margin-right:4px' }, 'Year'));
  for (const yr of (years.length ? years : [String(new Date().getFullYear())])) {
    const isActive = yr === gYear;
    const pill = el('button', {
      style: ['padding:4px 12px;border-radius:14px;border:1px solid',
        isActive ? 'var(--accent);background:var(--accent);color:#fff;font-weight:600'
                 : 'var(--border);background:transparent;color:var(--text-muted)',
        ';font-size:12px;cursor:pointer;transition:all 120ms'].join(' ')
    }, yr);
    pill.onclick = () => { if (gYear !== yr) { gYear = yr; rebuildView(); } };
    yearBar.appendChild(pill);
  }
  wrap.appendChild(yearBar);

  // Gather data for selected year
  const allDivs  = listActive('dividends');
  const yearDivs = allDivs.filter(d => inYear(d.date, gYear)).sort((a, b) => b.date.localeCompare(a.date));
  const pnlData  = getOpProfit(gYear);
  // Tax on the same period as Operating Profit (see getCorpTaxOnProfit);
  // the Provisional Tax tab's full-year projection is shown alongside.
  const corpTaxEst = getCorpTaxOnProfit(gYear, pnlData.opProfit);
  const fullYearTaxEst = getCorpTaxEst(gYear);

  const totalGross = yearDivs.reduce((s, d) => s + (d.grossAmount || 0), 0);
  const ghsById    = ghsScheduleForYear(yearDivs);
  const ghsAmount  = [...ghsById.values()].reduce((s, v) => s + v, 0);
  // SDC only for recipients marked Cyprus-domiciled (0 otherwise).
  const sdcAmount  = yearDivs.reduce((s, d) => s + sdcForDividend(d), 0);
  const netTotal   = totalGross - ghsAmount - sdcAmount;
  const gTotal    = yearDivs.filter(d => d.recipient === 'giorgos').reduce((s, d) => s + (d.grossAmount || 0), 0);
  const rTotal     = yearDivs.filter(d => d.recipient === 'rita').reduce((s, d) => s + (d.grossAmount || 0), 0);
  const afterTax   = corpTaxEst !== null ? pnlData.opProfit - corpTaxEst : pnlData.opProfit;
  const retained   = afterTax - totalGross;
  const payoutRatio = afterTax > 0 ? (totalGross / afterTax) * 100 : 0;

  // ── KPI cards ────────────────────────────────────────────────────────────────
  wrap.appendChild(el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:16px;margin-bottom:20px' },
    mkKpiCard({
      label: 'Operating Profit',
      value: fmtE(pnlData.opProfit),
      subtitle: 'Revenue minus OpEx (company scope)',
      explain: {
        title: 'Operating Profit',
        formula: 'Total Revenue (issued invoices, accrual) − Total OpEx (company-channel properties only; CapEx and non-deductible payments — tax, VAT paid over, mortgage — excluded).',
        inputs: [
          { label: 'Total Revenue', value: fmtE(pnlData.totalRevenue) },
          { label: 'Total OpEx', value: fmtE(pnlData.totalOpEx) },
          { label: 'Operating Profit', value: fmtE(pnlData.opProfit) }
        ],
        source: 'dividends.js:135 getOpProfit()'
      },
      onClick: () => openOpProfitBreakdown(pnlData, gYear)
    }),
    mkKpiCard({
      label: 'Est. Corporation Tax',
      value: corpTaxEst !== null ? fmtE(corpTaxEst) : '—',
      subtitle: corpTaxEst !== null ? `On profit to date · full year ${fmtE(fullYearTaxEst ?? 0)}` : 'Set in Tax → Provisional tab',
      variant: corpTaxEst !== null && corpTaxEst > 0 ? 'warning' : '',
      explain: corpTaxEst !== null ? {
        title: 'Est. Corporation Tax',
        formula: 'Operating Profit (same period) × the corporation tax rate set in the Provisional Tax tab for this year.',
        inputs: [
          { label: 'Operating Profit', value: fmtE(pnlData.opProfit) },
          { label: 'Tax rate', value: `${getCyprusTaxYearConfig(gYear).corpTaxRate}%` },
          { label: 'Est. Corporation Tax', value: fmtE(corpTaxEst) },
          { label: 'Full-year projection (Provisional Tax)', value: fmtE(fullYearTaxEst ?? 0) }
        ],
        source: 'dividends.js getCorpTaxOnProfit() / getCorpTaxEst()',
        note: 'Tax is taken on the same period as the profit it is subtracted from. The full-year projection (actuals + forecast) is for reference only.'
      } : null,
      onClick: () => {
        if (corpTaxEst === null) {
          openModal({ title: `Est. Corporation Tax — ${gYear}`, body: el('p', { style: 'font-size:13px;color:var(--text-muted);line-height:1.6;margin:0' },
            `No corporation tax estimate is linked to ${gYear}. Configure the Provisional Tax tab under Tax (Analysis) for the same year.`) });
          return;
        }
        const rate = getCyprusTaxYearConfig(gYear).corpTaxRate;
        openBreakdown(`Est. Corporation Tax — ${gYear}`, [
          { step: 'Operating Profit', detail: 'Revenue − operating expenses, company scope', amount: signedE(pnlData.opProfit), open: () => openOpProfitBreakdown(pnlData, gYear) },
          { step: 'Taxable profit', detail: pnlData.opProfit < 0 ? 'Loss — floored at €0' : 'Same as operating profit', amount: fmtE(Math.max(0, pnlData.opProfit)) },
          { step: '× Corporation tax rate', detail: `Set on the Provisional Tax tab for ${gYear}`, amount: `${rate}%` }
        ], [
          { key: 'step', label: 'Step' },
          { key: 'detail', label: 'Detail' },
          { key: 'amount', label: 'Amount', right: true, format: linkCell(v => v) }
        ], { step: 'Est. Corporation Tax', detail: `Full-year projection: ${fmtE(fullYearTaxEst ?? 0)}`, amount: fmtE(corpTaxEst) });
      }
    }),
    mkKpiCard({
      label: 'Gross Dividends',
      value: fmtE(totalGross),
      subtitle: yearDivs.length ? `${yearDivs.length} payment${yearDivs.length > 1 ? 's' : ''}` : 'None recorded',
      explain: {
        title: 'Gross Dividends',
        formula: 'Sum of grossAmount across every dividend record dated in the selected year.',
        inputs: [
          { label: G_LABEL, value: fmtE(gTotal) },
          { label: R_LABEL, value: fmtE(rTotal) },
          { label: 'Total', value: fmtE(totalGross) }
        ],
        source: 'dividends.js:232,236 buildView()'
      },
      onClick: totalGross > 0 ? () => {
        const rows = ['giorgos', 'rita'].map(r => {
          const divs = yearDivs.filter(d => recKey(d) === r);
          const gross = divs.reduce((s, d) => s + (d.grossAmount || 0), 0);
          return { who: recLabel(r), n: divs.length, last: divs[0]?.date || '', gross, share: totalGross > 0 ? `${(gross / totalGross * 100).toFixed(1)}%` : '—',
            open: divs.length ? () => openDivRecords(`${recLabel(r)} — Dividends — ${gYear}`, divs, ghsById) : null };
        }).filter(r => r.n > 0).sort((a, b) => b.gross - a.gross);
        openBreakdown(`Gross Dividends — ${gYear}`, rows, [
          { key: 'who', label: 'Recipient' },
          { key: 'n', label: 'Payments', right: true },
          { key: 'last', label: 'Latest Payment', format: v => v ? fmtDate(v) : '' },
          { key: 'gross', label: 'Gross Declared', right: true, format: linkCell(fmtE), tip: 'Click for that recipient\'s dividend records.' },
          { key: 'share', label: 'Share', right: true }
        ], { n: yearDivs.length, gross: totalGross, share: '100%' });
      } : null
    }),
    mkKpiCard({
      label: `GHS Contribution (${ghsPct(gYear)})`,
      value: fmtE(ghsAmount),
      subtitle: totalGross > 0 ? `On ${fmtE(totalGross)} gross` : 'No dividends declared',
      variant: ghsAmount > 0 ? 'warning' : '',
      explain: {
        title: `GHS Contribution (${ghsPct(gYear)})`,
        formula: 'Sum per recipient of min(gross dividends, annual GHS cap − prior cumulative gross) × GHS rate. The cap is reduced by the recipient\'s other GHS-able income (salary etc.) for the year.',
        inputs: [
          { label: 'Gross Dividends', value: fmtE(totalGross) },
          { label: 'GHS Rate', value: ghsPct(gYear) },
          { label: 'GHS Amount', value: fmtE(ghsAmount) }
        ],
        source: 'dividends.js:102 ghsScheduleForYear()',
        note: `Capped at the first €${GHS_ANNUAL_CAP.toLocaleString('en-US')} of a recipient's annual GHS-able income per year.`
      },
      onClick: () => {
        const body = el('div', { style: 'display:flex;flex-direction:column;gap:12px' });
        const ghsRows = ['giorgos', 'rita'].map(r => {
          const divs = yearDivs.filter(d => recKey(d) === r);
          const gross = divs.reduce((s, d) => s + (d.grossAmount || 0), 0);
          const ghs = divs.reduce((s, d) => s + (ghsById.get(d.id) || 0), 0);
          const subject = divs.reduce((s, d) => { const rt = ghsRateForDate(d.date); return s + (rt > 0 ? (ghsById.get(d.id) || 0) / rt : 0); }, 0);
          return { key: r, who: recLabel(r), other: ghsOtherIncome(r, gYear), cap: ghsDividendCap(r, gYear), gross, subject, ghs };
        }).filter(r => r.gross > 0);
        body.appendChild(mkSectionLabel('GHS by Recipient'));
        const tbl = el('div');
        body.appendChild(tbl);
        const ghsCols = [
          { label: 'Recipient' }, { label: 'Other GHS-able Income', right: true }, { label: 'Cap Left for Dividends', right: true },
          { label: 'Gross Dividends', right: true }, { label: 'Subject to GHS', right: true }, { label: `GHS (${ghsPct(gYear)})`, right: true }
        ];
        const strong = v => el('strong', {}, v);
        tbl.appendChild(mkModalTable(ghsCols, ghsRows.map(r => [r.who, fmtE(r.other), fmtE(r.cap), fmtE(r.gross), fmtE(r.subject),
            mkDrillValue(fmtE(r.ghs), () => openDivRecords(`GHS — ${r.who} — ${gYear}`, yearDivs.filter(d => recKey(d) === r.key), ghsById))])
          .concat([[strong('Total'), '', '', strong(fmtE(totalGross)), strong(fmtE(ghsRows.reduce((s, r) => s + r.subject, 0))), strong(fmtE(ghsAmount))]])));
        body.appendChild(mkSummaryGrid([
          { label: 'Gross Dividends', value: mkDrillValue(fmtE(totalGross), () =>
              openDivRecords(`Dividends — ${gYear}`, yearDivs, ghsById)) },
          { label: 'GHS Rate',        value: ghsPct(gYear) },
          { label: 'GHS Amount',      value: mkDrillValue(fmtE(ghsAmount), () =>
              openDivRecords(`GHS Withheld — ${gYear}`, yearDivs, ghsById)) },
          ...(sdcAmount > 0 ? [{ label: `SDC (${(sdcRateForDate(`${gYear}-12-31`) * 100).toFixed(0)}%, domiciled)`, value: fmtE(sdcAmount) }] : []),
          { label: 'Net to Shareholders', value: mkDrillValue(fmtE(netTotal), () =>
              openDivRecords(`Net to Shareholders — ${gYear}`, yearDivs, ghsById)) },
        ], 2));
        body.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted);padding:10px 12px;background:rgba(251,191,36,0.07);border-left:2px solid var(--warning,#f59e0b);border-radius:4px;line-height:1.6' },
          `General Healthcare System (GHS/GESY) contribution of ${ghsPct(gYear)} is withheld at source on dividends for ALL Cyprus tax residents, regardless of domicile status, up to €${GHS_ANNUAL_CAP.toLocaleString('en-US')} of a recipient's TOTAL annual GHS-able income — salary and other income use the cap up first (set it under Tax settings). Special Defence Contribution (SDC) applies only to Cyprus-domiciled recipients (17% before 2026, 5% from 2026); non-domiciled residents are exempt.`
        ));
        body.appendChild(el('div', {}, button('Tax settings', { variant: 'sm ghost', onClick: () => openDividendTaxSettings(gYear) })));
        openModal({ title: `GHS Contribution — ${gYear}`, body });
      }
    }),
    mkKpiCard({
      label: 'Retained Earnings',
      value: fmtEAny(retained),
      subtitle: corpTaxEst !== null ? 'After tax & dividends' : 'After dividends (no tax est.)',
      variant: retained < 0 ? 'danger' : retained < pnlData.opProfit * 0.1 ? 'warning' : 'success',
      explain: {
        title: 'Retained Earnings',
        formula: 'Operating Profit − Est. Corporation Tax (if set) − Gross Dividends.',
        inputs: [
          { label: 'Operating Profit', value: fmtE(pnlData.opProfit) },
          { label: 'Est. Corporation Tax', value: corpTaxEst !== null ? fmtE(corpTaxEst) : '— (not deducted)' },
          { label: 'Gross Dividends', value: fmtE(totalGross) },
          { label: 'Retained Earnings', value: fmtEAny(retained) }
        ],
        source: 'dividends.js:242-243 buildView()'
      },
      onClick: () => {
        const rows = [
          { line: 'Operating Profit', detail: 'Revenue − operating expenses', amount: pnlData.opProfit, open: () => openOpProfitBreakdown(pnlData, gYear) },
          { line: '− Est. Corporation Tax', detail: corpTaxEst !== null ? `${getCyprusTaxYearConfig(gYear).corpTaxRate}% of taxable profit` : 'Not set — configure the Provisional Tax tab', amount: corpTaxEst !== null ? -corpTaxEst : 0 },
          ...['giorgos', 'rita'].map(r => {
            const divs = yearDivs.filter(d => recKey(d) === r);
            const g = divs.reduce((s, d) => s + (d.grossAmount || 0), 0);
            return { line: `− Dividends to ${recLabel(r)}`, detail: `${divs.length} payment(s), gross`, amount: -g, n: divs.length,
              open: divs.length ? () => openDivRecords(`${recLabel(r)} — Dividends — ${gYear}`, divs, ghsById) : null };
          }).filter(r => r.n > 0)
        ];
        openBreakdown(`Retained Earnings — ${gYear}`, rows, [
          { key: 'line', label: 'From Profit to Retained' },
          { key: 'detail', label: 'What It Is' },
          { key: 'amount', label: 'Effect on Earnings', right: true, format: linkCell(signedE), tip: 'Profit adds; tax and dividends paid out reduce what the company keeps.' }
        ], { line: 'Retained Earnings', amount: retained });
      }
    }),
    mkKpiCard({
      label: 'Payout Ratio',
      value: afterTax > 0 ? `${payoutRatio.toFixed(1)}%` : '—',
      subtitle: afterTax > 0 ? `of ${fmtE(afterTax)} after-tax profit` : corpTaxEst === null ? 'Set corp tax estimate for ratio' : 'No after-tax profit',
      variant: payoutRatio > 90 ? 'danger' : payoutRatio > 70 ? 'warning' : payoutRatio > 0 ? 'success' : '',
      explain: afterTax > 0 ? {
        title: 'Payout Ratio',
        formula: 'Gross Dividends ÷ After-Tax Profit × 100.',
        inputs: [
          { label: 'After-Tax Profit', value: fmtE(afterTax) },
          { label: 'Gross Dividends', value: fmtE(totalGross) },
          { label: 'Payout Ratio', value: `${payoutRatio.toFixed(1)}%` }
        ],
        source: 'dividends.js:244 buildView()'
      } : null,
      onClick: afterTax > 0 ? () => {
        const pctOf = v => `${(v / afterTax * 100).toFixed(1)}%`;
        const rows = ['giorgos', 'rita'].map(r => {
          const divs = yearDivs.filter(d => recKey(d) === r);
          const g = divs.reduce((s, d) => s + (d.grossAmount || 0), 0);
          return { who: `Dividends to ${recLabel(r)}`, amount: g, ratio: pctOf(g), n: divs.length,
            open: divs.length ? () => openDivRecords(`${recLabel(r)} — Dividends — ${gYear}`, divs, ghsById) : null };
        }).filter(r => r.n > 0).sort((a, b) => b.amount - a.amount);
        openBreakdown(`Payout Ratio — ${gYear} (of ${fmtE(afterTax)} after-tax profit)`, rows, [
          { key: 'who', label: 'Paid Out' },
          { key: 'amount', label: 'Gross Dividends', right: true, format: linkCell(fmtE) },
          { key: 'ratio', label: '% of After-Tax Profit', right: true, tip: `After-tax profit = operating profit − est. corporation tax = ${fmtE(afterTax)}.` }
        ], { who: `Total paid out (${(100 - payoutRatio).toFixed(1)}% of after-tax profit kept)`, amount: totalGross, ratio: `${payoutRatio.toFixed(1)}%` });
      } : null
    })
  ));

  // ── Insights ──────────────────────────────────────────────────────────────────
  const insights = buildInsights(gYear, yearDivs, pnlData, corpTaxEst, retained, payoutRatio, afterTax, ghsAmount);
  if (insights) wrap.appendChild(insights);

  // ── Charts ────────────────────────────────────────────────────────────────────
  wrap.appendChild(buildChartsSection(allDivs));

  // ── Add form ──────────────────────────────────────────────────────────────────
  wrap.appendChild(buildAddForm(gYear));

  // ── Dividend log ──────────────────────────────────────────────────────────────
  wrap.appendChild(buildLogTable(gYear, yearDivs, gTotal, rTotal, totalGross, ghsAmount, netTotal, ghsById));

  // ── Footnote ──────────────────────────────────────────────────────────────────
  wrap.appendChild(el('div', { style: 'margin-top:12px;font-size:11px;color:var(--text-muted);padding:10px 14px;background:var(--bg-elev-1);border:1px solid var(--border);border-radius:var(--radius-sm);line-height:1.7' },
    `⚖️  GHS (GESY) at ${ghsPct(gYear)} is withheld at source on dividends for all Cyprus tax residents, up to €${GHS_ANNUAL_CAP.toLocaleString('en-US')} of a recipient's total annual GHS-able income (salary included). ` +
    'Special Defence Contribution (SDC) is added only for recipients marked Cyprus-domiciled under Tax settings; non-domiciled residents are exempt. ' +
    'Gross amounts entered here are the declared distribution; net = gross − GHS − SDC. ' +
    'This module does not constitute tax advice — consult your Cyprus-licensed tax adviser.',
    el('div', { style: 'margin-top:6px' }, button('Tax settings', { variant: 'sm ghost', onClick: () => openDividendTaxSettings(gYear) }))
  ));

  return wrap;
}

// ── Insights section ──────────────────────────────────────────────────────────
function buildInsights(year, yearDivs, pnlData, corpTaxEst, retained, payoutRatio, afterTax, ghsAmount) {
  const items = [];

  if (!yearDivs.length) {
    items.push({ type: 'info', text: `No dividends declared for ${year}. Use the form below to record the first distribution.` });
  }

  if (payoutRatio > 90 && afterTax > 0) {
    items.push({ type: 'danger', text: `Payout ratio is ${payoutRatio.toFixed(1)}% — only ${fmtE(Math.max(0, retained))} retained. Consider holding more profit in the company for tax provisioning and working capital.` });
  } else if (payoutRatio > 75 && afterTax > 0) {
    items.push({ type: 'warning', text: `Payout ratio is ${payoutRatio.toFixed(1)}%. Retaining at least 25% is generally recommended to cover corporation tax, reinvestment, and unexpected costs.` });
  }

  if (retained < 0) {
    items.push({ type: 'danger', text: `Retained earnings are negative (${fmtEAny(retained)}). Dividends exceed after-tax profit — this depletes accumulated reserves or signals over-distribution.` });
  }

  if (corpTaxEst === null && yearDivs.length > 0) {
    items.push({ type: 'warning', text: `No corporation tax estimate set for ${year}. Open Tax → Provisional Tax tab to configure it, then the Payout Ratio and Retained Earnings here will reflect the full picture.` });
  }

  if (ghsAmount > 0) {
    items.push({ type: 'info', text: `GHS due: ${fmtE(ghsAmount)} for ${year}. Remit to the Cyprus Tax Department promptly; late payment incurs interest and penalties.` });
  }

  // Non-dom reminder — show in Q2/Q3
  const month = new Date().getMonth() + 1;
  if (month >= 4 && month <= 8) {
    items.push({ type: 'info', text: `Reminder: non-domicile status must be declared annually by 31 July using the TD98 form to maintain SDC exemption on dividends (separate from the GHS contribution, which applies regardless of domicile).` });
  }

  if (!items.length) return null;

  const colors = { info: 'var(--accent)', warning: 'var(--warning,#f59e0b)', danger: 'var(--danger,#ef4444)' };
  const bgs    = { info: 'rgba(99,102,241,0.07)', warning: 'rgba(251,191,36,0.07)', danger: 'rgba(239,68,68,0.07)' };
  const icons  = { info: 'ℹ', warning: '⚠', danger: '🔴' };

  const section = el('div', { style: 'margin-bottom:20px' });
  section.appendChild(mkSectionLabel('Insights'));
  const grid = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });
  for (const { type, text } of items) {
    grid.appendChild(el('div', {
      style: `font-size:13px;line-height:1.6;padding:10px 14px;background:${bgs[type]};border-left:3px solid ${colors[type]};border-radius:4px;color:var(--text)`
    }, `${icons[type]}  ${text}`));
  }
  section.appendChild(grid);
  return section;
}

// ── Charts section ────────────────────────────────────────────────────────────
function buildChartsSection(allDivs) {
  const section = el('div', { style: 'margin-bottom:20px' });
  section.appendChild(mkSectionLabel('History'));

  const row = el('div', { style: 'display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:16px' });

  // Precompute the same groupings the charts render, purely so the explain
  // popups below can show the actual input figures — does not change what
  // gets drawn (see renderHistoryBar/renderRecipientDonut for the real calc).
  const yearsWithData = [...new Set(allDivs.map(d => (d.date || '').slice(0, 4)).filter(y => y >= '2000'))].sort();
  const allTimeGross  = allDivs.reduce((s, d) => s + (d.grossAmount || 0), 0);
  const yearSplitDivs = allDivs.filter(d => inYear(d.date, gYear));
  const yearSplitG    = yearSplitDivs.filter(d => d.recipient === 'giorgos').reduce((s, d) => s + (d.grossAmount || 0), 0);
  const yearSplitR    = yearSplitDivs.filter(d => d.recipient === 'rita').reduce((s, d) => s + (d.grossAmount || 0), 0);

  // History bar — stacked Giorgos + Rita by year
  const histCard = el('div', { class: 'card' });
  const histTitleRow = el('div', { class: 'card-title', style: 'display:flex;align-items:center;gap:4px' }, 'Dividends by Year');
  histTitleRow.appendChild(mkExplainButton({
    title: 'Dividends by Year',
    formula: 'Sum of grossAmount per calendar year, grouped by recipient (Giorgos vs Rita).',
    inputs: [
      { label: 'Years plotted', value: yearsWithData.length ? yearsWithData.join(', ') : '—' },
      { label: 'All-time gross total', value: fmtE(allTimeGross) },
    ],
    source: 'js/modules/dividends.js renderHistoryBar()',
    note: 'Uses every non-deleted dividend regardless of the year filter above — clicking a bar switches the selected year.'
  }));
  histCard.appendChild(el('div', { class: 'card-header' },
    histTitleRow,
    el('div', { style: 'font-size:12px;color:var(--text-muted)' }, 'Gross declared — click a bar to select year')
  ));
  histCard.appendChild(el('div', { style: 'padding:16px;height:220px' },
    el('canvas', { id: 'div-history-bar' })
  ));
  row.appendChild(histCard);

  // Recipient donut — current year split
  const donutCard = el('div', { class: 'card' });
  const donutTitleRow = el('div', { class: 'card-title', style: 'display:flex;align-items:center;gap:4px' }, `${gYear} Split`);
  donutTitleRow.appendChild(mkExplainButton({
    title: `${gYear} Split`,
    formula: `Sum of grossAmount for ${gYear}, grouped by recipient (Giorgos vs Rita).`,
    inputs: [
      { label: G_LABEL, value: fmtE(yearSplitG) },
      { label: R_LABEL, value: fmtE(yearSplitR) },
    ],
    source: 'js/modules/dividends.js renderRecipientDonut()',
    note: 'Only dividends dated in the currently selected year are included.'
  }));
  donutCard.appendChild(el('div', { class: 'card-header' },
    donutTitleRow,
    el('div', { style: 'font-size:12px;color:var(--text-muted)' }, 'Gross by recipient')
  ));
  donutCard.appendChild(el('div', { style: 'padding:16px;height:220px' },
    el('canvas', { id: 'div-recipient-donut' })
  ));
  row.appendChild(donutCard);
  section.appendChild(row);

  // Render charts on next tick
  requestAnimationFrame(() => renderHistoryBar(allDivs));
  requestAnimationFrame(() => renderRecipientDonut(allDivs));

  return section;
}

function renderHistoryBar(allDivs) {
  // Group by year × recipient
  const byYear = {};
  for (const d of allDivs) {
    const yr = (d.date || '').slice(0, 4);
    if (!yr || yr < '2000') continue;
    if (!byYear[yr]) byYear[yr] = { giorgos: 0, rita: 0 };
    if (d.recipient === 'giorgos') byYear[yr].giorgos += d.grossAmount || 0;
    else byYear[yr].rita += d.grossAmount || 0;
  }
  const labels = Object.keys(byYear).sort();
  if (!labels.length) return;

  charts.bar('div-history-bar', {
    labels,
    stacked: true,
    datasets: [
      { label: G_LABEL, data: labels.map(yr => byYear[yr].giorgos), color: G_COLOR },
      { label: R_LABEL, data: labels.map(yr => byYear[yr].rita),    color: R_COLOR },
    ],
    onClickItem: (_label, idx) => {
      const yr = labels[idx];
      if (yr && gYear !== yr) { gYear = yr; rebuildView(); }
    }
  });
}

function renderRecipientDonut(allDivs) {
  const yearDivs = allDivs.filter(d => inYear(d.date, gYear));
  const gTotal   = yearDivs.filter(d => d.recipient === 'giorgos').reduce((s, d) => s + (d.grossAmount || 0), 0);
  const rTotal   = yearDivs.filter(d => d.recipient === 'rita').reduce((s, d) => s + (d.grossAmount || 0), 0);

  if (gTotal + rTotal === 0) return;

  charts.doughnut('div-recipient-donut', {
    labels: [G_LABEL, R_LABEL],
    data:   [gTotal, rTotal],
    colors: [G_COLOR, R_COLOR],
    onClickItem: (_label, idx) => {
      const r = idx === 0 ? 'giorgos' : 'rita';
      const divs = yearDivs.filter(d => recKey(d) === r).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
      if (divs.length) openDivRecords(`${recLabel(r)} — Dividends — ${gYear}`, divs, ghsScheduleForYear(yearDivs));
    }
  });
}

// ── Add dividend form ─────────────────────────────────────────────────────────
// Per-recipient inputs for GHS/SDC (stored in settings.dividendTax):
// other GHS-able income per year (reduces the €180k GHS cap) and whether the
// recipient is Cyprus-domiciled (SDC applies).
function openDividendTaxSettings(year) {
  const cur = state.db.settings?.dividendTax || {};
  const rows = [['giorgos', G_LABEL], ['rita', R_LABEL]].map(([key, label]) => {
    const incomeI = input({ type: 'number', min: 0, step: 0.01, value: ghsOtherIncome(key, year) || '' , placeholder: '0' });
    const domChk = el('input', { type: 'checkbox' });
    domChk.checked = isDividendRecipientDomiciled(key);
    domChk.id = `divDom_${key}`;
    const wrap = el('div', { class: 'card', style: 'padding:10px 14px;margin-bottom:10px' },
      el('div', { style: 'font-weight:600;margin-bottom:6px' }, label),
      formRow(`Other GHS-able income in ${year} (salary etc., EUR)`, incomeI),
      el('div', { style: 'display:flex;align-items:center;gap:8px' }, domChk,
        el('label', { for: domChk.id, style: 'font-size:12px;cursor:pointer' }, 'Cyprus-domiciled (SDC applies to dividends)'))
    );
    return { key, incomeI, domChk, wrap };
  });
  const body = el('div', {},
    el('p', { style: 'font-size:12px;color:var(--text-muted);margin:0 0 10px;line-height:1.6' },
      `The €${GHS_ANNUAL_CAP.toLocaleString('en-US')} GHS cap covers all of a person's GHS-able income for the year, so salary uses it up first. SDC is only withheld for domiciled recipients.`),
    ...rows.map(r => r.wrap)
  );
  const save = button('Save', { variant: 'primary', onClick: () => {
    const otherIncome = { ...(cur.otherIncome || {}) };
    const yearMap = { ...(otherIncome[String(year)] || {}) };
    const domiciled = { ...(cur.domiciled || {}) };
    for (const r of rows) {
      const v = Math.max(0, Number(r.incomeI.value) || 0);
      if (v > 0) yearMap[r.key] = v; else delete yearMap[r.key];
      domiciled[r.key] = r.domChk.checked;
    }
    otherIncome[String(year)] = yearMap;
    if (!state.db.settings) state.db.settings = {};
    state.db.settings.dividendTax = { ...cur, otherIncome, domiciled };
    markDirty();
    closeModal();
    toast('Dividend tax settings saved', 'success');
    rebuildView();
  }});
  openModal({ title: `Dividend tax settings — ${year}`, body, footer: [button('Cancel', { onClick: closeModal }), save] });
}

function buildAddForm(year) {
  const formCard = el('div', { class: 'card mb-16' });
  formCard.appendChild(el('div', { class: 'card-header' },
    el('div', { class: 'card-title' }, 'Record Dividend Payment'),
    el('div', { style: 'font-size:12px;color:var(--text-muted)' }, 'Log a gross dividend distribution')
  ));
  const formBody = el('div', { style: 'padding:0 16px 16px' });

  // Today when it falls in the selected year, otherwise that year's last day.
  const todayStr    = todayYmd();
  let formDate      = todayStr.startsWith(`${year}-`) ? todayStr : `${year}-12-31`;
  let formAmount    = 0;
  let formRecipient = 'giorgos';
  let formNotes     = '';

  const dateI = input({ type: 'date', value: formDate, style: 'width:150px' });
  // The GHS preview is now chronological (only counts prior dividends dated
  // before this one — see priorCumForRecipientYear), so changing the date
  // itself must refresh it too, not just changing the amount/recipient.
  dateI.oninput = () => { formDate = dateI.value; updateGhsPreview(formAmount); };

  const ghsPreviewEl = el('div', { style: 'font-size:11px;color:var(--text-muted);margin-top:4px;min-height:16px;transition:opacity 120ms' });
  const updateGhsPreview = v => {
    if (v > 0) {
      const prior = priorCumForRecipientYear((formDate || '').slice(0, 4) || year, formRecipient, null, formDate);
      const ghs   = ghsForAmount(v, prior, formRecipient, formDate);
      const sdc   = sdcForDividend({ grossAmount: v, recipient: formRecipient, date: formDate });
      ghsPreviewEl.textContent = `GHS ${fmtE(ghs)}${sdc ? ` · SDC ${fmtE(sdc)}` : ''} · Net received ${fmtE(v - ghs - sdc)}`;
      ghsPreviewEl.style.opacity = '1';
    } else {
      ghsPreviewEl.textContent = '';
      ghsPreviewEl.style.opacity = '0';
    }
  };

  const amountWrap = el('div');
  const amountI    = mkCurrencyInput(0, 'width:160px', v => { formAmount = v; }, v => updateGhsPreview(v));
  amountWrap.appendChild(amountI);
  amountWrap.appendChild(ghsPreviewEl);

  const recipientSel = select([{ value: 'giorgos', label: G_LABEL }, { value: 'rita', label: R_LABEL }], 'giorgos');
  recipientSel.onchange = () => { formRecipient = recipientSel.value; updateGhsPreview(formAmount); };

  const notesI = input({ type: 'text', placeholder: 'Notes (optional)', style: 'flex:1;min-width:0;width:100%' });
  notesI.oninput = () => { formNotes = notesI.value; };

  const addBtn = button('+ Add Dividend', { variant: 'primary sm' });
  addBtn.onclick = () => {
    if (!formDate) { toast('Select a date', 'error'); return; }
    if (formAmount <= 0) {
      amountI.style.borderColor = 'var(--danger,#ef4444)';
      toast('Enter a gross amount greater than zero', 'error');
      setTimeout(() => { amountI.style.borderColor = ''; }, 2000);
      return;
    }
    upsert('dividends', { id: newId('div'), date: formDate, grossAmount: formAmount, recipient: formRecipient, notes: formNotes });
    // The date picker isn't constrained to the year currently being viewed —
    // without this, saving a dividend for a different year made it vanish
    // from the list the instant the view rebuilt, reading as a failed save.
    const savedYear = formDate.slice(0, 4);
    if (savedYear !== String(year)) {
      gYear = savedYear;
      toast(`Dividend recorded for ${savedYear} — switched the view to that year`, 'success', 5000);
    } else {
      toast('Dividend recorded', 'success');
    }
    rebuildView();
  };

  formBody.appendChild(el('div', { style: 'display:grid;grid-template-columns:150px 180px 130px minmax(0,1fr) auto;gap:0 14px;align-items:start' },
    formRow('Date', dateI),
    formRow('Gross Amount (€)', amountWrap),
    formRow('Recipient', recipientSel),
    formRow('Notes', notesI),
    el('div', { style: 'padding-top:22px' }, addBtn)
  ));

  formBody.appendChild(el('div', { style: 'margin-top:10px;font-size:12px;color:var(--text-muted);padding:8px 12px;background:rgba(99,102,241,0.06);border-left:2px solid var(--accent);border-radius:4px' },
    `GHS (GESY) of ${ghsPct(year)} is withheld on the gross dividend, up to the recipient's €${GHS_ANNUAL_CAP.toLocaleString('en-US')} annual cap. Net received = gross − GHS.`
  ));

  formCard.appendChild(formBody);
  return formCard;
}

// ── Dividend log table ────────────────────────────────────────────────────────
function buildLogTable(year, yearDivs, gTotal, rTotal, totalGross, ghsAmount, netTotal, ghsById) {
  const logCard = el('div', { class: 'card mb-16' });
  logCard.appendChild(el('div', { class: 'card-header' },
    el('div', { class: 'card-title' }, `Dividend Log — ${year}`),
    el('div', { style: 'font-size:12px;color:var(--text-muted)' },
      `${yearDivs.length} payment${yearDivs.length !== 1 ? 's' : ''} · GHS rate ${ghsPct(year)} (capped)`)
  ));

  if (!yearDivs.length) {
    logCard.appendChild(el('div', { style: 'padding:24px;text-align:center;color:var(--text-muted);font-size:13px;font-style:italic' },
      `No dividends recorded for ${year}. Use the form above to add one.`
    ));
    return logCard;
  }

  const tbl  = el('table', { style: 'width:100%;border-collapse:collapse;font-size:13px' });
  const hrow = el('tr');
  [
    ['Date', 'left', 'Date the dividend was declared/paid.'],
    ['Recipient', 'left', 'Which director received this dividend.'],
    ['Gross Amount', 'right', 'The declared dividend amount before GHS withholding.'],
    [`GHS (${ghsPct(year)})`, 'right', 'GHS/GESY contribution withheld at the dated GHS rate, capped at the recipient\'s annual GHS-able income cap.'],
    ['Net Amount', 'right', 'Gross Amount minus GHS — what the recipient actually receives.'],
    ['Notes', 'left', ''],
    ['', 'right', '']
  ].forEach(([h, align, tip]) => {
    hrow.appendChild(el('th', {
      title: tip || '',
      style: `padding:8px 12px;text-align:${align};font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--text-muted);border-bottom:1px solid rgba(255,255,255,0.08);${tip ? 'cursor:help' : ''}`
    }, h));
  });
  tbl.appendChild(el('thead', {}, hrow));

  const tbody = el('tbody');
  yearDivs.forEach((d, ri) => {
    const ghs  = ghsById.get(d.id) || 0;
    const net  = (d.grossAmount || 0) - ghs - sdcForDividend(d);
    const isG  = d.recipient === 'giorgos';
    const tr   = el('tr', { style: ri % 2 === 1 ? 'background:rgba(255,255,255,0.02)' : '' });

    [
      [d.date || '—',            'left',  'var(--text-muted)'],
      [isG ? G_LABEL : R_LABEL,  'left',  isG ? 'var(--accent)' : '#f472b6'],
      [fmtE(d.grossAmount || 0), 'right', 'var(--text)'],
      [fmtE(ghs),                'right', 'var(--text-muted)'],
      [fmtE(net),                'right', 'var(--success,#10b981)'],
      [d.notes || '—',           'left',  'var(--text-muted)'],
    ].forEach(([text, align, color]) => {
      tr.appendChild(el('td', { style: `padding:8px 12px;text-align:${align};color:${color}` }, text));
    });

    // Actions cell
    const actTd = el('td', { style: 'padding:8px 12px;text-align:right;white-space:nowrap' });
    const editBtn = el('button', { style: 'padding:2px 8px;font-size:11px;border:1px solid var(--accent);background:transparent;color:var(--accent);border-radius:4px;cursor:pointer;margin-right:6px' }, 'Edit');
    editBtn.onclick = () => openEditModal(d);
    const delBtn = el('button', { style: 'padding:2px 8px;font-size:11px;border:1px solid var(--border);background:transparent;color:var(--text-muted);border-radius:4px;cursor:pointer' }, '×');
    delBtn.onclick = () => {
      if (confirm(`Remove dividend of ${fmtE(d.grossAmount || 0)} for ${isG ? G_LABEL : R_LABEL} on ${d.date}?`)) {
        softDelete('dividends', d.id);
        rebuildView();
      }
    };
    actTd.appendChild(editBtn);
    actTd.appendChild(delBtn);
    tr.appendChild(actTd);
    tbody.appendChild(tr);
  });

  // Totals row
  const totRow = el('tr', { style: 'border-top:2px solid var(--border);font-weight:700' });
  [['Total', 'left', ''], ['', 'left', ''], [fmtE(totalGross), 'right', ''], [fmtE(ghsAmount), 'right', ''], [fmtE(netTotal), 'right', 'var(--success,#10b981)'], ['', 'left', ''], ['', 'right', '']].forEach(([text, align, color]) => {
    totRow.appendChild(el('td', { style: `padding:8px 12px;text-align:${align};color:${color || 'var(--text)'}` }, text));
  });
  tbody.appendChild(totRow);
  tbl.appendChild(tbody);
  logCard.appendChild(el('div', { style: 'padding:0 0 8px;overflow-x:auto;-webkit-overflow-scrolling:touch' }, tbl));

  // Per-recipient split footer
  if (gTotal > 0 || rTotal > 0) {
    const gGhs = yearDivs.filter(d => d.recipient === 'giorgos').reduce((s, d) => s + (ghsById.get(d.id) || 0) + sdcForDividend(d), 0);
    const rGhs = yearDivs.filter(d => d.recipient === 'rita').reduce((s, d) => s + (ghsById.get(d.id) || 0) + sdcForDividend(d), 0);
    const parts = [];
    if (gTotal > 0) parts.push(el('span', {}, `${G_LABEL}: ${fmtE(gTotal)} gross · ${fmtE(gTotal - gGhs)} net`));
    if (rTotal > 0) parts.push(el('span', {}, `${R_LABEL}: ${fmtE(rTotal)} gross · ${fmtE(rTotal - rGhs)} net`));
    if (gTotal > 0 && rTotal > 0) {
      parts.push(el('span', { style: 'color:var(--text-muted);font-style:italic' }, 'GHS applies to all dividends, capped per recipient'));
    }
    logCard.appendChild(el('div', { style: 'padding:0 16px 16px;display:flex;gap:24px;flex-wrap:wrap;font-size:12px;color:var(--text-muted)' }, ...parts));
  }

  return logCard;
}

// ── Edit dividend modal ───────────────────────────────────────────────────────
function openEditModal(d) {
  let editDate      = d.date || '';
  let editAmount    = d.grossAmount || 0;
  let editRecipient = d.recipient || 'giorgos';
  let editNotes     = d.notes || '';

  const body = el('div', { style: 'display:flex;flex-direction:column;gap:16px' });

  const dateI = input({ type: 'date', value: editDate, style: 'width:160px' });
  dateI.oninput = () => { editDate = dateI.value; updateGhsPreview(editAmount); };

  const ghsPreviewEl   = el('div', { style: 'font-size:11px;color:var(--text-muted);margin-top:4px;min-height:16px;transition:opacity 120ms;display:flex;align-items:center;gap:4px' });
  const ghsPreviewText = el('span', {});
  const ghsExplainSlot = el('span');
  ghsPreviewEl.appendChild(ghsPreviewText);
  ghsPreviewEl.appendChild(ghsExplainSlot);
  const updateGhsPreview = v => {
    if (v > 0 && editDate) {
      const prior = priorCumForRecipientYear(editDate.slice(0, 4), editRecipient, d.id, editDate);
      const ghs   = ghsForAmount(v, prior, editRecipient, editDate);
      const sdc   = sdcForDividend({ grossAmount: v, recipient: editRecipient, date: editDate });
      const cap   = ghsDividendCap(editRecipient, editDate.slice(0, 4));
      ghsPreviewText.textContent = `GHS ${fmtE(ghs)}${sdc ? ` · SDC ${fmtE(sdc)}` : ''} · Net received ${fmtE(v - ghs - sdc)}`;
      ghsPreviewEl.style.opacity = '1';
      ghsExplainSlot.innerHTML = '';
      ghsExplainSlot.appendChild(mkExplainButton({
        title: 'GHS Withholding (this dividend)',
        formula: `min(Gross Amount, (€${GHS_ANNUAL_CAP.toLocaleString('en-US')} − other GHS-able income) − prior cumulative gross this year) × GHS rate`,
        inputs: [
          { label: 'Gross Amount (this dividend)', value: fmtE(v) },
          { label: `Other GHS-able income (salary etc.) in ${editDate.slice(0, 4)}`, value: fmtE(ghsOtherIncome(editRecipient, editDate.slice(0, 4))) },
          { label: `Prior cumulative gross for ${editRecipient === 'giorgos' ? G_LABEL : R_LABEL} in ${editDate.slice(0, 4)} (before this date)`, value: fmtE(prior) },
          { label: 'GHS-able capacity remaining', value: fmtE(Math.max(0, cap - prior)) },
          { label: 'GHS rate', value: `${(ghsRateForDate(editDate) * 100).toFixed(2)}%` },
          { label: 'GHS amount', value: fmtE(ghs) },
          ...(sdc ? [{ label: `SDC (${(sdcRateForDate(editDate) * 100).toFixed(0)}%, domiciled)`, value: fmtE(sdc) }] : []),
          { label: 'Net received', value: fmtE(v - ghs - sdc) },
        ],
        source: 'analytics-helpers.js ghsForDividendAmount() / sdcForDividend()',
        note: 'GHS is capped on the recipient\'s total GHS-able income for the year, applied in chronological (date) order. Other income and domicile are set under "Tax settings" on this page.'
      }));
    } else {
      ghsPreviewText.textContent = '';
      ghsPreviewEl.style.opacity = '0';
      ghsExplainSlot.innerHTML = '';
    }
  };
  const amountWrap = el('div');
  const amountI    = mkCurrencyInput(editAmount, 'width:160px', v => { editAmount = v; }, v => updateGhsPreview(v));
  amountWrap.appendChild(amountI);
  amountWrap.appendChild(ghsPreviewEl);
  updateGhsPreview(editAmount);

  const recipientSel = select([{ value: 'giorgos', label: G_LABEL }, { value: 'rita', label: R_LABEL }], editRecipient);
  recipientSel.onchange = () => { editRecipient = recipientSel.value; updateGhsPreview(editAmount); };

  const notesI = input({ type: 'text', value: editNotes, placeholder: 'Notes (optional)', style: 'width:100%' });
  notesI.oninput = () => { editNotes = notesI.value; };

  body.appendChild(el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:12px' },
    formRow('Date', dateI),
    formRow('Gross Amount (€)', amountWrap)
  ));
  body.appendChild(el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:12px' },
    formRow('Recipient', recipientSel),
    formRow('Notes', notesI)
  ));

  const saveBtn = button('Save Changes', { variant: 'primary' });
  saveBtn.onclick = () => {
    if (!editDate) { toast('Select a date', 'error'); return; }
    if (editAmount <= 0) {
      amountI.style.borderColor = 'var(--danger,#ef4444)';
      toast('Enter a gross amount greater than zero', 'error');
      setTimeout(() => { amountI.style.borderColor = ''; }, 2000);
      return;
    }
    upsert('dividends', { ...d, date: editDate, grossAmount: editAmount, recipient: editRecipient, notes: editNotes });
    closeModal();
    toast('Dividend updated', 'success');
    rebuildView();
  };

  openModal({
    title: `Edit Dividend — ${d.date || ''}`,
    body,
    footer: saveBtn
  });
}
