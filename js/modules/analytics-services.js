// Services Analytics Dashboard — track CS + Marketing invoice revenue
import { el, buildMultiSelect, button, fmtDate, drillDownModal, attachDataTable, openModal } from '../core/ui.js';
import * as charts from '../core/charts.js';
import { STREAMS, OWNERS, INVOICE_STATUSES, SERVICE_STREAMS } from '../core/config.js';
import {
  formatEUR, toEUR, byId,
  listActive, listActiveClients
} from '../core/data.js';
import { getMonthKeysForRange, makeMatchers } from './analytics-filters.js';
import { mkSectionLabel, mkCollapsibleCard, mkSummaryBox, mkModalTable, mkSummaryGrid, mkVarianceBadge, mkEmptyState, mkKpiCard, mkInsightsBanner, safePct, mkTh, mkDrillValue, invoiceNetEUR, invoiceGrossEUR, invoiceBuckets, classifyInvoice, invoiceOwner, invoiceDueDate, invoiceDaysPastDue, invoiceAgingBucket, AGING_BUCKETS } from './analytics-helpers.js';
import { todayYmd, diffDaysYmd } from '../core/dates.js';

// ── Filter state ──────────────────────────────────────────────────────────────
// Period/Owner/Stream/Client all come from Revenue's own shared filter state
// now (passed into buildServicesSection) rather than a second, independent
// filter bar stacked on the same page — see buildServicesSection below.
// Invoice Status has no Revenue-side equivalent, so it stays local.
let gStatusFilter = new Set();

// Clears this section's local invoice-status filter (state + its persisted
// localStorage key). This section has no buildFilterBar() call of its own —
// it's embedded in the host dashboard's page (see buildServicesSection below)
// and shares that page's filter bar — so the host's buildFilterBar() Reset
// button needs to invoke this via the `extraReset` hook (see
// analytics-filters.js) for Reset to actually clear this filter too.
export function resetServiceStatusFilter() {
  gStatusFilter.clear();
  try { localStorage.removeItem('btf:svc_statuses'); } catch {}
}

const CHART_IDS     = ['svc-client-bar', 'svc-month-bar', 'svc-status-donut', 'svc-outstanding-bar', 'svc-aging-bar'];
const STATUS_COLORS = { draft: '#8b93b0', sent: '#f59e0b', paid: '#10b981', overdue: '#ef4444' };

let _invoiceTableSortCol = -1, _invoiceTableSortDir = 1, _invoiceTableSearch = '';

// This used to be its own top-level "Services" dashboard/nav item. It's now
// folded into the Revenue dashboard as a section (Revenue already covers all
// streams including these two; this section adds the client-collections
// depth — DSO, cohorts, aging — that Revenue doesn't have) so it no longer
// registers as a router page. Takes Revenue's own shared filter state
// (gF, curRange, cmpRange) instead of building a second independent filter
// bar, and the host page's own rebuild callback since this section's local
// Status filter needs to re-render the *host* page, not manage #content
// itself. `collectionCard` (optional) is a host chart card placed beside the
// Outstanding Aging chart in the Invoice Collection row.
export function buildServicesSection(gF, curRange, cmpRange, onChange, collectionCard) {
  return buildView(gF, curRange, cmpRange, onChange, collectionCard);
}

export function destroyServiceCharts() {
  CHART_IDS.forEach(id => charts.destroy(id));
}

// ── Invoice status predicates — the shared classifyInvoice() rule ────────────
// (overdue = flagged overdue OR past due date; drafts/cancelled never count as
// billed or outstanding). Raw i.status is only used for the status-breakdown
// views (status donut / status filter / status column).
const isPaidInv   = i => classifyInvoice(i) === 'paid';
const isOverInv   = i => classifyInvoice(i) === 'overdue';
const isOutInv    = i => { const c = classifyInvoice(i); return c === 'outstanding' || c === 'overdue'; };
const isBilledInv = i => { const c = classifyInvoice(i); return c !== 'draft' && c !== 'void'; }; // "non-draft" = paid + outstanding

// ── Data aggregation ──────────────────────────────────────────────────────────
// kpiBase: no status filter → KPIs, status donut, outstanding/aging always reflect
//          the true financial picture regardless of status filter.
// base:    status-filtered → monthly bar, client revenue bar, table.
function getData(gF, start, end) {
  // Owner: shared invoiceOwner() rule; property filter drops invoices not
  // tied to a selected property — same as the Revenue dashboard.
  const { mStream, mInvOwner, mProperty, mClient, shareInv } = makeMatchers(gF);

  const matchDate = inv => {
    const d = (inv.issueDate || inv.date || '').slice(0, 10);
    return d >= start && d <= end;
  };

  const kpiBase = listActive('invoices').filter(i =>
    SERVICE_STREAMS.includes(i.stream) &&
    matchDate(i) && mStream(i) && mInvOwner(i) && mProperty(i) && mClient(i)
  ).map(shareInv); // shared invoices at the selected owner's share
  const base = gStatusFilter.size === 0 ? kpiBase : kpiBase.filter(i => gStatusFilter.has(i.status));

  const bk          = invoiceBuckets(kpiBase);
  const paid        = bk.paid;
  const outstanding = bk.outstanding;
  const overdue     = bk.overdue;
  const nonDraft    = [...paid, ...outstanding];

  // Revenue figures (Paid / Invoiced Revenue, concentration) are NET of VAT,
  // like every other revenue figure. Receivables (Outstanding, Overdue) and
  // the collection rate / DSO are VAT-inclusive — the amount clients owe.
  const paidTotal        = bk.paidNet;
  const invoicedTotal    = nonDraft.reduce((s, i) => s + invoiceNetEUR(i), 0);
  const paidGross        = bk.paidGross;
  const invoicedGross    = bk.paidGross + bk.outstandingGross;
  const outstandingTotal = bk.outstandingGross;
  const overdueTotal     = bk.overdueGross;
  const collectionRate   = bk.collectionRate;

  // Client revenue concentration
  const clientRevMap = new Map();
  paid.forEach(i => {
    if (!i.clientId) return;
    clientRevMap.set(i.clientId, (clientRevMap.get(i.clientId) || 0) + invoiceNetEUR(i));
  });

  let topClient = null, topClientRev = 0;
  for (const [cid, rev] of clientRevMap.entries()) {
    if (rev > topClientRev) {
      topClientRev = rev;
      topClient = { clientId: cid, name: byId('clients', cid)?.name || '—', rev };
    }
  }
  const concentration = paidTotal > 0 && topClient ? topClientRev / paidTotal * 100 : null;

  // Active clients: those with at least one non-draft invoice in period
  const activeClientIds = new Set(nonDraft.map(i => i.clientId).filter(Boolean));

  return {
    base, kpiBase,
    paid, outstanding, overdue, nonDraft,
    paidTotal, invoicedTotal, outstandingTotal, overdueTotal, paidGross, invoicedGross,
    collectionRate, topClient, concentration, activeClientIds, clientRevMap
  };
}

// ── Drill-down row builders ───────────────────────────────────────────────────
function toInvDrillRows(invoices) {
  return invoices.map(i => ({
    date:    i.issueDate || i.date,
    number:  i.number ? `#${i.number}` : '—',
    client:  byId('clients', i.clientId)?.name || '—',
    stream:  STREAMS[i.stream]?.short || i.stream || '—',
    status:  INVOICE_STATUSES[i.status]?.label || i.status || '—',
    dueDate: i.dueDate || null,
    eur:     invoiceNetEUR(i),
    gross:   invoiceGrossEUR(i)
  })).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

const INV_DRILL_COLS = [
  { key: 'date',    label: 'Issue Date', format: v => fmtDate(v),       tip: 'Date the invoice was issued.' },
  { key: 'number',  label: 'Invoice',                                   tip: 'Invoice number.' },
  { key: 'client',  label: 'Client',                                    tip: 'Client billed on this invoice.' },
  { key: 'stream',  label: 'Stream',                                    tip: 'Service stream (CS or Marketing) this invoice belongs to.' },
  { key: 'status',  label: 'Status',                                    tip: 'Invoice status: draft, sent, paid, or overdue.' },
  { key: 'dueDate', label: 'Due Date',   format: v => v ? fmtDate(v) : '—', tip: 'Date payment is due.' },
  { key: 'eur',     label: 'Net EUR',    right: true, format: v => formatEUR(v), tip: 'Invoice amount net of VAT (subtotal), in EUR — the revenue figure.' },
  { key: 'gross',   label: 'Total EUR (incl. VAT)', right: true, format: v => formatEUR(v), tip: 'Invoice total including VAT, in EUR — the amount the client pays / owes.' }
];

// Invoice-record drill-down with a bold Total row (drillDownModal has none):
// sums the Net / incl.-VAT EUR columns the list shows.
function openInvDrill(title, rows, cols) {
  const keys = cols.filter(c => c.key === 'eur' || c.key === 'gross').map(c => c.key);
  const t = { [cols[0].key]: 'Total', _total: true };
  for (const k of keys) t[k] = rows.reduce((s, r) => s + (r[k] || 0), 0);
  drillDownModal(title, rows.length ? [...rows, t] : rows, cols.map(c => ({ ...c, format: (v, row) => {
    if (!row._total) return c.format ? c.format(v, row) : (v ?? '—');
    if (v == null || v === '') return '';
    return el('strong', {}, String(c.key === cols[0].key ? v : (c.format ? c.format(v, row) : v)));
  } })));
}
// A bold Total row for mkModalTable (cells may be text or nodes).
const totalRow = cells => cells.map(c => c instanceof Node ? el('strong', {}, c) : el('strong', {}, String(c ?? '')));
const pctStr = (v, tot, dp = 1) => tot > 0 ? (v / tot * 100).toFixed(dp) + '%' : '—';

function toClientConcentrationRows(clientRevMap, paidTotal) {
  return [...clientRevMap.entries()]
    .map(([cid, rev]) => ({
      clientId: cid,
      client:  byId('clients', cid)?.name || '—',
      paidRev: rev,
      share:   paidTotal > 0 ? rev / paidTotal * 100 : 0
    }))
    .sort((a, b) => b.paidRev - a.paidRev);
}

function toActiveClientRows(kpiBase) {
  const map = new Map();
  kpiBase.forEach(i => {
    if (!i.clientId) return;
    const c = map.get(i.clientId) || { paid: 0, invoiced: 0, outstanding: 0, overdue: 0, count: 0 };
    const net = invoiceNetEUR(i), gross = invoiceGrossEUR(i); // revenue net; receivables incl. VAT
    c.count++;
    if (isPaidInv(i)) c.paid += net;
    if (isBilledInv(i)) c.invoiced += net;
    if (isOutInv(i)) c.outstanding += gross;
    if (isOverInv(i)) c.overdue += gross;
    map.set(i.clientId, c);
  });
  return [...map.entries()]
    .map(([cid, d]) => ({
      clientId:    cid,
      client:      byId('clients', cid)?.name || '—',
      paidRev:     d.paid,
      invoicedRev: d.invoiced,
      outstanding: d.outstanding,
      overdue:     d.overdue,
      count:       d.count
    }))
    .sort((a, b) => b.paidRev - a.paidRev);
}

const AGING_INV_DRILL_COLS = [
  { key: 'client',    label: 'Client',                                         tip: 'Client billed on this invoice.' },
  { key: 'issueDate', label: 'Invoice Date',     format: v => v ? fmtDate(v) : '—', tip: 'Date the invoice was issued.' },
  { key: 'dueDate',   label: 'Due Date',         format: v => v ? fmtDate(v) : '—', tip: 'Date payment is due (issue date + 30 days when none is set).' },
  { key: 'daysOut',   label: 'Days Past Due',    right: true,                    tip: 'Days elapsed since the due date (0 = not yet due).' },
  { key: 'eur',       label: 'Amount',           right: true, format: v => formatEUR(v), tip: 'Outstanding invoice total (incl. VAT) converted to EUR.' }
];

// ── Service Performance Insights ──────────────────────────────────────────────
function computeServiceInsights({
  paidTotal, invoicedTotal, outstandingTotal, overdueTotal, concentration, topClient, collectionRate, nonDraft, cmpData, cmpRange,
  onClickClientConcentration, onClickCollectionRate, onClickOverdue, onClickOutstanding, onClickPaidRevenue
}) {
  const signals = [];

  if (nonDraft.length === 0) {
    signals.push({
      severity: 'Note',
      title: 'NO INVOICE ACTIVITY',
      text: 'No non-draft service invoices found for the selected period and filters.',
      inspect: null
    });
    return signals;
  }

  // Client concentration
  if (concentration !== null && topClient) {
    if (concentration > 60) {
      signals.push({
        severity: 'At Risk',
        title: 'CLIENT CONCENTRATION',
        text: `${topClient.name} drives ${concentration.toFixed(0)}% of paid service revenue — high dependency risk.`,
        inspect: 'Revenue by Client',
        onClick: onClickClientConcentration
      });
    } else if (concentration > 40) {
      signals.push({
        severity: 'Watch',
        title: 'CLIENT CONCENTRATION',
        text: `${topClient.name} accounts for ${concentration.toFixed(0)}% of paid service revenue. Consider diversifying.`,
        inspect: 'Revenue by Client',
        onClick: onClickClientConcentration
      });
    }
  }

  // Collection health
  if (collectionRate !== null) {
    if (collectionRate < 60) {
      signals.push({
        severity: 'At Risk',
        title: 'COLLECTION HEALTH',
        text: `Collection rate is ${collectionRate.toFixed(0)}% — less than 60% of invoiced revenue has been paid.`,
        inspect: 'Invoice Records',
        onClick: onClickCollectionRate
      });
    } else if (collectionRate < 80) {
      signals.push({
        severity: 'Watch',
        title: 'COLLECTION HEALTH',
        text: `Collection rate is ${collectionRate.toFixed(0)}%. A portion of invoiced revenue remains uncollected.`,
        inspect: 'Invoice Records',
        onClick: onClickCollectionRate
      });
    }
  }

  // Overdue risk
  if (overdueTotal > 0) {
    const sev = paidTotal > 0 && overdueTotal > paidTotal * 0.3 ? 'At Risk' : 'Watch';
    signals.push({
      severity: sev,
      title: 'OVERDUE INVOICES',
      text: `${formatEUR(overdueTotal)} in overdue invoices require follow-up.`,
      inspect: 'Invoice Records',
      onClick: onClickOverdue
    });
  }

  // Outstanding risk
  if (outstandingTotal > 0 && paidTotal > 0 && outstandingTotal > paidTotal * 0.5) {
    signals.push({
      severity: 'Watch',
      title: 'OUTSTANDING RISK',
      text: `${formatEUR(outstandingTotal)} outstanding — more than 50% of paid revenue. Monitor collection closely.`,
      inspect: 'Outstanding per Client',
      onClick: onClickOutstanding
    });
  }

  // Revenue growth/decline vs comparison
  if (cmpData && cmpRange) {
    const growth = safePct(paidTotal, cmpData.paidTotal);
    if (growth !== null && growth < -20) {
      signals.push({
        severity: 'Watch',
        title: 'REVENUE DECLINE',
        text: `Paid service revenue is down ${Math.abs(growth).toFixed(0)}% vs ${cmpRange.label}. Investigate service demand.`,
        inspect: 'Monthly Revenue by Stream',
        onClick: onClickPaidRevenue
      });
    } else if (growth !== null && growth > 20) {
      signals.push({
        severity: 'Note',
        title: 'REVENUE GROWTH',
        text: `Paid service revenue grew ${growth.toFixed(0)}% vs ${cmpRange.label}.`,
        inspect: 'Monthly Revenue by Stream',
        onClick: onClickPaidRevenue
      });
    }
  }

  if (signals.length === 0) {
    signals.push({
      severity: 'Note',
      title: 'HEALTHY',
      text: 'No major service revenue or collection risks detected for the selected period.',
      inspect: null
    });
  }

  return signals;
}

// ── Per-stream metric breakdown ───────────────────────────────────────────────
// Same 4 metrics as kpiRow1 (Paid Revenue, Invoiced, Collection Rate,
// Outstanding), split by stream — surfaced as inline `lines` on those cards
// instead of a separate "Stream Performance" card that just re-derived them.
function computeStreamData(kpiBase) {
  const sum      = arr => arr.reduce((s, i) => s + invoiceNetEUR(i), 0);   // revenue (net)
  const sumGross = arr => arr.reduce((s, i) => s + invoiceGrossEUR(i), 0); // receivables (incl. VAT)

  return SERVICE_STREAMS.map(k => {
    const streamInvs    = kpiBase.filter(i => i.stream === k);
    const streamPaidInv = streamInvs.filter(i => isPaidInv(i));
    const streamNonDraft = streamInvs.filter(i => isBilledInv(i));
    const streamOutInv  = streamInvs.filter(i => isOutInv(i));

    const streamPaid         = sum(streamPaidInv);
    const streamInvoiced     = sum(streamNonDraft);
    const streamOutstanding  = sumGross(streamOutInv);
    // Same basis as the headline collection rate (VAT-inclusive paid ÷ billed).
    const streamBilledGross  = sumGross(streamNonDraft);
    const streamCollectionRate = streamBilledGross > 0 ? sumGross(streamPaidInv) / streamBilledGross * 100 : null;
    const invoiceCount       = streamNonDraft.length;

    return {
      k, label: STREAMS[k]?.label || k,
      streamPaid, streamInvoiced, streamOutstanding, streamCollectionRate, invoiceCount,
      streamPaidInv, streamNonDraft, streamOutInv
    };
  });
}

function streamClientModal(title, invs, valueKey) {
  const body = el('div');
  const clientMap = new Map();
  invs.forEach(i => {
    const id = i.clientId; const n = byId('clients', id)?.name || 'Unknown';
    const x = clientMap.get(id) || { n, id, v: 0, overdue: 0, cnt: 0 };
    // Outstanding view is VAT-inclusive (amount owed); paid/invoiced are revenue (net).
    // Collection view: VAT-inclusive billed vs paid, like the headline rate.
    x.v += valueKey === 'outstanding' || valueKey === 'collection' ? invoiceGrossEUR(i) : invoiceNetEUR(i);
    if (isOverInv(i)) x.overdue += invoiceGrossEUR(i);
    if (isPaidInv(i)) x.paid = (x.paid || 0) + invoiceGrossEUR(i);
    x.cnt++; clientMap.set(id, x);
  });
  const clients = [...clientMap.values()].sort((a, b) => b.v - a.v);
  if (clients.length && valueKey === 'collection') {
    const billed = clients.reduce((s, c) => s + c.v, 0), paidG = clients.reduce((s, c) => s + (c.paid || 0), 0);
    body.appendChild(mkSectionLabel('Collection by Client'));
    body.appendChild(mkModalTable([
      { label: 'Client', tip: 'Client billed.' },
      { label: 'Invoices', right: true, muted: true, tip: 'Count of non-draft invoices for this client in this stream.' },
      { label: 'Billed (incl. VAT)', right: true, tip: 'Paid + outstanding invoice totals, incl. VAT.' },
      { label: 'Paid (incl. VAT)', right: true, tip: 'Paid invoice totals, incl. VAT.' },
      { label: 'Collection Rate', right: true, tip: 'Paid ÷ billed.' }
    ], clients.map(c => [c.n, String(c.cnt),
      mkDrillValue(formatEUR(c.v), () => openInvDrill(`${title} — ${c.n}`, toInvDrillRows(invs.filter(i => i.clientId === c.id)), INV_DRILL_COLS)),
      formatEUR(c.paid || 0), pctStr(c.paid || 0, c.v, 0)])
      .concat([totalRow(['Total', String(invs.length), formatEUR(billed), formatEUR(paidG), pctStr(paidG, billed, 0)])])));
    openModal({ title, body, large: true });
    return;
  }
  if (clients.length) {
    body.appendChild(mkSectionLabel('By Client'));
    const cols = valueKey === 'outstanding'
      ? [
          { label: 'Client', tip: 'Client billed.' },
          { label: 'Invoices', right: true, muted: true, tip: 'Count of invoices for this client in this stream.' },
          { label: 'Outstanding', right: true, tip: 'Sum of sent + overdue invoice totals for this client.' },
          { label: 'Overdue', right: true, tip: 'Portion of the outstanding total that is past due.' }
        ]
      : [
          { label: 'Client', tip: 'Client billed.' },
          { label: 'Invoices', right: true, muted: true, tip: 'Count of invoices for this client in this stream.' },
          { label: 'Revenue', right: true, tip: 'Sum of invoice totals for this client in this stream.' },
          { label: '% of Total', right: true, muted: true, tip: 'This client\'s share of the total shown across all clients in this stream.' }
        ];
    const total = clients.reduce((s, c) => s + c.v, 0);
    body.appendChild(mkModalTable(cols, clients.map(c => [
      c.n, String(c.cnt),
      mkDrillValue(formatEUR(c.v), () => openInvDrill(`${title} — ${c.n}`, toInvDrillRows(invs.filter(i => i.clientId === c.id)), INV_DRILL_COLS)),
      valueKey === 'outstanding'
        ? (c.overdue > 0 ? mkDrillValue(formatEUR(c.overdue), () => openInvDrill(`${title} — ${c.n} — Overdue`, toInvDrillRows(invs.filter(i => i.clientId === c.id && isOverInv(i))), INV_DRILL_COLS)) : '—')
        : (total > 0 ? (c.v / total * 100).toFixed(1) + '%' : '—')
    ]).concat([totalRow(valueKey === 'outstanding'
      ? ['Total', String(invs.length), formatEUR(total), formatEUR(clients.reduce((s, c) => s + c.overdue, 0))]
      : ['Total', String(invs.length), formatEUR(total), total > 0 ? '100%' : '—'])])));
  } else {
    body.appendChild(mkEmptyState('No invoices for this stream in the selected period.'));
  }
  openModal({ title, body, large: true });
}

// ── Main view ─────────────────────────────────────────────────────────────────
function buildView(gF, curRange, cmpRange, onChange, collectionCard) {
  const wrap = el('div', {});
  // (No header of its own: the host's tab label and scope note introduce it.)

  // Local invoice status filter — the one filter dimension with no Revenue-side
  // equivalent, so it's the only filter control this section still owns.
  const streamWrap = el('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:16px;flex-wrap:wrap' });
  streamWrap.appendChild(el('span', { style: 'font-size:12px;color:var(--text-muted)' }, 'Status:'));
  const statusMS = buildMultiSelect(
    Object.entries(INVOICE_STATUSES).map(([k, v]) => ({ value: k, label: v.label })),
    gStatusFilter, 'All Statuses', onChange, 'svc_statuses'
  );
  streamWrap.appendChild(statusMS);
  wrap.appendChild(streamWrap);

  const { start, end } = curRange;

  const curData = getData(gF, start, end);
  const cmpData = cmpRange ? getData(gF, cmpRange.start, cmpRange.end) : null;

  const {
    paid, outstanding, overdue, nonDraft, kpiBase,
    paidTotal, invoicedTotal, outstandingTotal, overdueTotal, paidGross, invoicedGross,
    collectionRate, topClient, concentration, activeClientIds, clientRevMap
  } = curData;

  // Deltas (suppress when unavailable)
  const deltaPaid       = safePct(paidTotal,        cmpData?.paidTotal);
  const deltaInvoiced   = safePct(invoicedTotal,     cmpData?.invoicedTotal);
  const deltaOutstanding = safePct(outstandingTotal, cmpData?.outstandingTotal);
  const deltaCollection  = (collectionRate !== null && cmpData?.collectionRate !== null && cmpData?.collectionRate !== undefined)
    ? collectionRate - cmpData.collectionRate : null;

  // ── KPI row 1: Paid Revenue, Invoiced Revenue, Collection Rate, Outstanding ─
  // Per-stream splits render inline via `lines` — folded in from the former
  // standalone "Stream Performance" card, which just re-derived these same
  // 4 metrics × 2 streams below these cards.
  const streamData = computeStreamData(kpiBase);
  const pct = (num, den) => den > 0 ? (num / den * 100).toFixed(0) + '%' : '—';
  const kpiRow1 = el('div', { class: 'grid grid-4 mb-16' });
  const onClickPaidRevenue = () => {
    const body = el('div');
    const streamMap = new Map();
    paid.forEach(i => { const s = i.stream; streamMap.set(s, (streamMap.get(s) || 0) + invoiceNetEUR(i)); });
    const streams = [...streamMap.entries()].sort((a, b) => b[1] - a[1]);
    if (streams.length > 1) {
      const sgrid = el('div', { style: `display:grid;grid-template-columns:repeat(${Math.min(streams.length, 3)},1fr);gap:10px;margin-bottom:20px` });
      streams.forEach(([s, v]) => sgrid.appendChild(mkSummaryBox(STREAMS[s]?.label || s,
        mkDrillValue(formatEUR(v), () => openInvDrill(`Paid Revenue — ${STREAMS[s]?.label || s}`, toInvDrillRows(paid.filter(i => i.stream === s)), INV_DRILL_COLS)),
        paidTotal > 0 ? `${(v / paidTotal * 100).toFixed(0)}%` : null)));
      body.appendChild(sgrid);
    }
    const clientMap = new Map();
    paid.forEach(i => { const id = i.clientId; const n = byId('clients', id)?.name || 'Unknown'; const x = clientMap.get(id) || { n, id, v: 0, cnt: 0 }; x.v += invoiceNetEUR(i); x.cnt++; clientMap.set(id, x); });
    const clients = [...clientMap.values()].sort((a, b) => b.v - a.v);
    if (clients.length) {
      body.appendChild(mkSectionLabel('By Client'));
      body.appendChild(mkModalTable(
        [
          { label: 'Client', tip: 'Client billed.' },
          { label: 'Invoices', right: true, muted: true, tip: 'Count of paid invoices for this client.' },
          { label: 'Revenue', right: true, tip: 'Sum of this client\'s paid invoice totals.' },
          { label: '% of Paid', right: true, muted: true, tip: 'This client\'s share of total paid revenue.' }
        ],
        clients.map(c => [c.n, String(c.cnt),
          mkDrillValue(formatEUR(c.v), () => openInvDrill(`Paid Revenue — ${c.n}`, toInvDrillRows(paid.filter(i => i.clientId === c.id)), INV_DRILL_COLS)),
          paidTotal > 0 ? (c.v / paidTotal * 100).toFixed(1) + '%' : '—'])
          .concat([totalRow(['Total', String(paid.length), formatEUR(paidTotal), paidTotal > 0 ? '100%' : '—'])])
      ));
    }
    openModal({ title: `Paid Revenue — ${formatEUR(paidTotal)}`, body, large: true });
  };
  kpiRow1.appendChild(mkKpiCard({
    label:     'Paid Revenue',
    value:     formatEUR(paidTotal),
    variant:   'success',
    delta:     deltaPaid,
    compLabel: cmpRange?.label,
    compValue: cmpData ? formatEUR(cmpData.paidTotal) : undefined,
    onClick:   onClickPaidRevenue,
    explain: {
      title: 'Paid Revenue', formula: 'Sum of EUR-converted invoice subtotals (net of VAT) for CS/Marketing invoices with status = paid, dated within the selected period.',
      inputs: [
        { label: 'Paid invoices', value: String(paid.length) },
        { label: 'Total', value: formatEUR(paidTotal) }
      ],
      source: 'analytics-services.js:85 getData() — `paidTotal = sum(paid)`'
    },
    lines: streamData.map(d => ({
      label: d.label, value: formatEUR(d.streamPaid), pct: pct(d.streamPaid, paidTotal),
      onClick: () => streamClientModal(`Paid Revenue — ${d.label} — ${formatEUR(d.streamPaid)}`, d.streamPaidInv, 'paid')
    }))
  }));
  kpiRow1.appendChild(mkKpiCard({
    label:     'Invoiced Revenue',
    value:     formatEUR(invoicedTotal),
    delta:     deltaInvoiced,
    compLabel: cmpRange?.label,
    compValue: cmpData ? formatEUR(cmpData.invoicedTotal) : undefined,
    onClick:   () => {
      const body = el('div');
      const statusMap = new Map();
      nonDraft.forEach(i => { statusMap.set(i.status, (statusMap.get(i.status) || 0) + invoiceNetEUR(i)); });
      const statuses = [...statusMap.entries()].sort((a, b) => b[1] - a[1]);
      if (statuses.length) {
        const sgrid = el('div', { style: `display:grid;grid-template-columns:repeat(${Math.min(statuses.length, 4)},1fr);gap:10px;margin-bottom:20px` });
        statuses.forEach(([s, v]) => sgrid.appendChild(mkSummaryBox(INVOICE_STATUSES[s]?.label || s,
          mkDrillValue(formatEUR(v), () => openInvDrill(`Invoiced Revenue — ${INVOICE_STATUSES[s]?.label || s}`, toInvDrillRows(nonDraft.filter(i => i.status === s)), INV_DRILL_COLS)),
          invoicedTotal > 0 ? `${(v / invoicedTotal * 100).toFixed(0)}%` : null)));
        body.appendChild(sgrid);
      }
      const clientMap = new Map();
      nonDraft.forEach(i => { const id = i.clientId; const n = byId('clients', id)?.name || 'Unknown'; const x = clientMap.get(id) || { n, id, v: 0, cnt: 0 }; x.v += invoiceNetEUR(i); x.cnt++; clientMap.set(id, x); });
      const clients = [...clientMap.values()].sort((a, b) => b.v - a.v);
      if (clients.length) {
        body.appendChild(mkSectionLabel('By Client'));
        body.appendChild(mkModalTable(
          [
            { label: 'Client', tip: 'Client billed.' },
            { label: 'Invoices', right: true, muted: true, tip: 'Count of non-draft invoices for this client.' },
            { label: 'Invoiced', right: true, tip: 'Sum of this client\'s non-draft invoice totals.' },
            { label: '% of Total', right: true, muted: true, tip: 'This client\'s share of total invoiced revenue.' }
          ],
          clients.map(c => [c.n, String(c.cnt),
            mkDrillValue(formatEUR(c.v), () => openInvDrill(`Invoiced Revenue — ${c.n}`, toInvDrillRows(nonDraft.filter(i => i.clientId === c.id)), INV_DRILL_COLS)),
            invoicedTotal > 0 ? (c.v / invoicedTotal * 100).toFixed(1) + '%' : '—'])
            .concat([totalRow(['Total', String(nonDraft.length), formatEUR(invoicedTotal), invoicedTotal > 0 ? '100%' : '—'])])
        ));
      }
      openModal({ title: `Invoiced Revenue — ${formatEUR(invoicedTotal)}`, body, large: true });
    },
    explain: {
      title: 'Invoiced Revenue', formula: 'Sum of EUR-converted invoice subtotals (net of VAT) for all non-draft, non-cancelled CS/Marketing invoices (sent, paid, or overdue) in the selected period.',
      inputs: [
        { label: 'Non-draft invoices', value: String(nonDraft.length) },
        { label: 'Total', value: formatEUR(invoicedTotal) }
      ],
      source: 'analytics-services.js:86 getData() — `invoicedTotal = sum(nonDraft)`',
      note: 'Draft invoices are excluded — they aren\'t yet committed revenue.'
    },
    lines: streamData.map(d => ({
      label: d.label, value: formatEUR(d.streamInvoiced), pct: pct(d.streamInvoiced, invoicedTotal),
      onClick: () => streamClientModal(`Invoiced Revenue — ${d.label} — ${formatEUR(d.streamInvoiced)}`, d.streamNonDraft, 'invoiced')
    }))
  }));
  const onClickCollectionRate = () => {
    const body = el('div');
    const sgrid = el('div', { style: 'display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:20px' });
    // Collection view — all VAT-inclusive (what clients paid / owe).
    sgrid.appendChild(mkSummaryBox('Paid (incl. VAT)', mkDrillValue(formatEUR(paidGross), () => openInvDrill('Collection Rate — Paid', toInvDrillRows(paid), INV_DRILL_COLS)), collectionRate != null ? `${collectionRate.toFixed(0)}% collected` : null));
    sgrid.appendChild(mkSummaryBox('Outstanding (incl. VAT)', mkDrillValue(formatEUR(outstandingTotal), () => openInvDrill('Collection Rate — Outstanding', toInvDrillRows(outstanding), INV_DRILL_COLS)), invoicedGross > 0 ? `${(outstandingTotal / invoicedGross * 100).toFixed(0)}% of invoiced` : null));
    sgrid.appendChild(mkSummaryBox('Overdue (incl. VAT)', mkDrillValue(formatEUR(overdueTotal), () => openInvDrill('Collection Rate — Overdue', toInvDrillRows(overdue), INV_DRILL_COLS)), outstandingTotal > 0 ? `${(overdueTotal / outstandingTotal * 100).toFixed(0)}% of outstanding` : null));
    body.appendChild(sgrid);
    const clientMap = new Map();
    nonDraft.forEach(i => { const id = i.clientId; const n = byId('clients', id)?.name || 'Unknown'; const x = clientMap.get(id) || { n, id, paid: 0, total: 0 }; x.total += invoiceGrossEUR(i); if (isPaidInv(i)) x.paid += invoiceGrossEUR(i); clientMap.set(id, x); });
    const clients = [...clientMap.values()].sort((a, b) => b.total - a.total);
    if (clients.length) {
      body.appendChild(mkSectionLabel('Collection by Client'));
      body.appendChild(mkModalTable(
        [
          { label: 'Client', tip: 'Client billed.' },
          { label: 'Invoiced', right: true, tip: 'Sum of this client\'s paid + outstanding invoice totals (incl. VAT).' },
          { label: 'Paid', right: true, tip: 'Sum of this client\'s paid invoice totals (incl. VAT).' },
          { label: 'Rate', right: true, muted: true, tip: 'Paid ÷ Invoiced × 100 for this client.' }
        ],
        clients.map(c => [
          c.n,
          mkDrillValue(formatEUR(c.total), () => openInvDrill(`Collection Rate — ${c.n} — Invoiced`, toInvDrillRows(nonDraft.filter(i => i.clientId === c.id)), INV_DRILL_COLS)),
          mkDrillValue(formatEUR(c.paid), () => openInvDrill(`Collection Rate — ${c.n} — Paid`, toInvDrillRows(nonDraft.filter(i => i.clientId === c.id && isPaidInv(i))), INV_DRILL_COLS)),
          c.total > 0 ? (c.paid / c.total * 100).toFixed(0) + '%' : '—'
        ]).concat([totalRow(['Total', formatEUR(invoicedGross), formatEUR(paidGross), collectionRate != null ? collectionRate.toFixed(0) + '%' : '—'])])
      ));
    }
    openModal({ title: `Collection Rate — ${collectionRate != null ? collectionRate.toFixed(0) + '%' : 'N/A'}`, body, large: true });
  };
  kpiRow1.appendChild(mkKpiCard({
    label:     'Collection Rate',
    value:     collectionRate !== null ? collectionRate.toFixed(0) + '%' : '—',
    variant:   collectionRate !== null && collectionRate < 60 ? 'danger' : collectionRate !== null && collectionRate < 80 ? 'warning' : '',
    subtitle:  'Paid ÷ (paid + outstanding), incl. VAT',
    delta:     deltaCollection,
    deltaIsPp: true,
    compLabel: cmpRange?.label,
    compValue: cmpData?.collectionRate != null ? cmpData.collectionRate.toFixed(0) + '%' : undefined,
    onClick:   onClickCollectionRate,
    explain: {
      title: 'Collection Rate', formula: 'Paid ÷ (Paid + Outstanding) × 100, on VAT-inclusive invoice totals',
      inputs: [
        { label: 'Paid (incl. VAT)', value: formatEUR(paidGross) },
        { label: 'Paid + Outstanding (incl. VAT)', value: formatEUR(invoicedGross) }
      ],
      source: 'analytics-helpers.js invoiceBuckets() — `collectionRate`',
      note: 'Drafts and cancelled invoices are excluded. Null (shown as —) when nothing was invoiced in the period.'
    },
    lines: streamData.map(d => ({
      label: d.label, value: d.streamCollectionRate !== null ? d.streamCollectionRate.toFixed(0) + '%' : '—',
      onClick: () => streamClientModal(`Collection Rate — ${d.label} — ${d.streamCollectionRate !== null ? d.streamCollectionRate.toFixed(0) + '%' : 'N/A'}`, d.streamNonDraft, 'collection')
    }))
  }));
  const onClickOutstanding = () => {
    const body = el('div');
    const clientMap = new Map();
    outstanding.forEach(i => { const id = i.clientId; const n = byId('clients', id)?.name || 'Unknown'; const x = clientMap.get(id) || { n, id, v: 0, overdue: 0, cnt: 0 }; x.v += invoiceGrossEUR(i); if (isOverInv(i)) x.overdue += invoiceGrossEUR(i); x.cnt++; clientMap.set(id, x); });
    const clients = [...clientMap.values()].sort((a, b) => b.v - a.v);
    if (clients.length) {
      body.appendChild(mkSectionLabel('Outstanding by Client'));
      body.appendChild(mkModalTable(
        [
          { label: 'Client', tip: 'Client billed.' },
          { label: 'Invoices', right: true, muted: true, tip: 'Count of sent/overdue invoices for this client.' },
          { label: 'Outstanding', right: true, tip: 'Sum of this client\'s sent + overdue invoice totals.' },
          { label: 'Overdue', right: true, tip: 'Portion of this client\'s outstanding total that is past due.' }
        ],
        clients.map(c => [
          c.n, String(c.cnt),
          mkDrillValue(formatEUR(c.v), () => openInvDrill(`Outstanding — ${c.n}`, toInvDrillRows(outstanding.filter(i => i.clientId === c.id)), INV_DRILL_COLS)),
          c.overdue > 0 ? mkDrillValue(formatEUR(c.overdue), () => openInvDrill(`Outstanding — ${c.n} — Overdue`, toInvDrillRows(outstanding.filter(i => i.clientId === c.id && isOverInv(i))), INV_DRILL_COLS)) : '—'
        ]).concat([totalRow(['Total', String(outstanding.length), formatEUR(outstandingTotal), formatEUR(overdueTotal)])])
      ));
    }
    openModal({ title: `Outstanding — ${formatEUR(outstandingTotal)}`, body, large: true });
  };
  kpiRow1.appendChild(mkKpiCard({
    label:       'Outstanding',
    value:       formatEUR(outstandingTotal),
    subtitle:    'Unpaid sent/overdue, incl. VAT',
    variant:     outstandingTotal > 0 ? 'warning' : '',
    delta:       deltaOutstanding,
    invertDelta: true,
    compLabel:   cmpRange?.label,
    compValue:   cmpData ? formatEUR(cmpData.outstandingTotal) : undefined,
    onClick:     onClickOutstanding,
    explain: {
      title: 'Outstanding', formula: 'Sum of EUR-converted invoice totals (incl. VAT) for unpaid sent/overdue invoices, dated within the selected period.',
      inputs: [
        { label: 'Outstanding invoices', value: String(outstanding.length) },
        { label: 'Total', value: formatEUR(outstandingTotal) }
      ],
      source: 'analytics-helpers.js invoiceBuckets() — `outstandingGross`'
    },
    lines: streamData.map(d => ({
      label: d.label, value: formatEUR(d.streamOutstanding), pct: pct(d.streamOutstanding, outstandingTotal),
      onClick: () => streamClientModal(`Outstanding — ${d.label} — ${formatEUR(d.streamOutstanding)}`, d.streamOutInv, 'outstanding')
    }))
  }));
  wrap.appendChild(kpiRow1);

  // ── KPI row 2: Overdue, Client Concentration, Top Client, Active Clients ───
  const concVariant = concentration === null ? '' : concentration > 60 ? 'danger' : concentration > 40 ? 'warning' : 'success';
  const kpiRow2 = el('div', { class: 'grid grid-4 mb-16' });
  const onClickOverdue = () => {
    const body = el('div');
    const clientMap = new Map();
    overdue.forEach(i => { const id = i.clientId; const n = byId('clients', id)?.name || 'Unknown'; const x = clientMap.get(id) || { n, id, v: 0, cnt: 0, worst: 0 }; x.v += invoiceGrossEUR(i); x.cnt++; x.worst = Math.max(x.worst, invoiceDaysPastDue(i)); clientMap.set(id, x); });
    const clients = [...clientMap.values()].sort((a, b) => b.v - a.v);
    if (clients.length) {
      body.appendChild(mkSectionLabel('Overdue by Client'));
      body.appendChild(mkModalTable(
        [
          { label: 'Client', tip: 'Client billed.' },
          { label: 'Invoices', right: true, muted: true, tip: 'Count of overdue invoices for this client.' },
          { label: 'Most Days Late', right: true, muted: true, tip: 'Days past the due date of this client\'s oldest overdue invoice.' },
          { label: 'Overdue Amount', right: true, tip: 'Sum of this client\'s overdue invoice totals (incl. VAT).' },
          { label: '% of Total Overdue', right: true, muted: true, tip: 'This client\'s share of total overdue across all clients.' }
        ],
        clients.map(c => [
          c.n, String(c.cnt), String(c.worst),
          mkDrillValue(formatEUR(c.v), () => openInvDrill(`Overdue — ${c.n}`, toInvDrillRows(overdue.filter(i => i.clientId === c.id)), INV_DRILL_COLS)),
          overdueTotal > 0 ? (c.v / overdueTotal * 100).toFixed(1) + '%' : '—'
        ]).concat([totalRow(['Total', String(overdue.length), '', formatEUR(overdueTotal), overdueTotal > 0 ? '100%' : '—'])])
      ));
    } else {
      body.appendChild(el('div', { style: 'color:var(--text-muted);font-size:13px' }, 'No overdue invoices for the selected period.'));
    }
    openModal({ title: `Overdue — ${formatEUR(overdueTotal)}`, body, large: true });
  };
  kpiRow2.appendChild(mkKpiCard({
    label:   'Overdue',
    value:   formatEUR(overdueTotal),
    subtitle: 'Past due date, incl. VAT',
    variant: overdueTotal > 0 ? 'danger' : '',
    onClick: onClickOverdue,
    explain: {
      title: 'Overdue', formula: 'Sum of EUR-converted invoice totals (incl. VAT) for outstanding invoices marked overdue or past their due date (issue date + 30 days when none is set), dated within the selected period.',
      inputs: [
        { label: 'Overdue invoices', value: String(overdue.length) },
        { label: 'Total', value: formatEUR(overdueTotal) }
      ],
      source: 'analytics-helpers.js invoiceBuckets() — `overdueGross`'
    }
  }));
  const onClickClientConcentration = () => {
    const rows = toClientConcentrationRows(clientRevMap, paidTotal);
    const body = el('div');
    body.appendChild(mkSectionLabel('Summary'));
    body.appendChild(mkSummaryGrid([
      { label: 'Top Client',    value: topClient ? topClient.name : '—' },
      { label: 'Concentration', value: concentration !== null ? concentration.toFixed(0) + '%' : '—',
        explain: {
          title: 'Client Concentration', formula: 'Top client\'s paid revenue ÷ total paid revenue × 100',
          inputs: [
            { label: 'Top Client Paid Revenue', value: topClient ? formatEUR(topClient.rev) : '—' },
            { label: 'Total Paid Revenue', value: formatEUR(paidTotal) }
          ],
          source: 'analytics-services.js:105 getData() — `concentration = topClientRev / paidTotal * 100`'
        }
      },
      { label: 'Paid Revenue',  value: mkDrillValue(formatEUR(paidTotal), () => openInvDrill('Revenue by Client — Paid Revenue', toInvDrillRows(paid), INV_DRILL_COLS)) }
    ], 3));
    if (rows.length) {
      body.appendChild(mkSectionLabel('By Client'));
      body.appendChild(mkModalTable(
        [
          { label: 'Client', tip: 'Client billed.' },
          { label: 'Paid Revenue', right: true, tip: 'Sum of this client\'s paid invoice totals.' },
          { label: 'Share', right: true, tip: 'This client\'s paid revenue as a percentage of total paid revenue — the top row is the card\'s figure.' },
          { label: 'Cumulative Share', right: true, muted: true, tip: 'Share held by this client and every larger one — how concentrated revenue is.' }
        ],
        (() => { let cum = 0; return rows.map(r => { cum += r.share; return [
          r.client,
          mkDrillValue(formatEUR(r.paidRev), () => openInvDrill(`Revenue by Client — ${r.client}`, toInvDrillRows(paid.filter(i => i.clientId === r.clientId)), INV_DRILL_COLS)),
          r.share.toFixed(1) + '%', cum.toFixed(1) + '%'
        ]; }); })().concat([totalRow(['Total', formatEUR(rows.reduce((s, r) => s + r.paidRev, 0)), pctStr(rows.reduce((s, r) => s + r.paidRev, 0), paidTotal), ''])])
      ));
    } else {
      body.appendChild(mkEmptyState('No paid revenue for the selected period.'));
    }
    openModal({ title: `Client Concentration — ${concentration !== null ? concentration.toFixed(0) + '%' : 'N/A'}`, body, large: true });
  };
  kpiRow2.appendChild(mkKpiCard({
    label:   'Client Concentration',
    value:   concentration !== null ? concentration.toFixed(0) + '%' : '—',
    variant: concVariant,
    subtitle: 'Top client share of paid revenue',
    onClick: onClickClientConcentration,
    explain: {
      title: 'Client Concentration', formula: 'Top client\'s paid revenue ÷ total paid revenue × 100',
      inputs: [
        { label: 'Top Client', value: topClient ? topClient.name : '—' },
        { label: 'Top Client Paid Revenue', value: topClient ? formatEUR(topClient.rev) : '—' },
        { label: 'Total Paid Revenue', value: formatEUR(paidTotal) }
      ],
      source: 'analytics-services.js:105 getData() — `concentration = topClientRev / paidTotal * 100`',
      note: 'Measures dependency risk — a high share means revenue is concentrated in one client.'
    }
  }));
  kpiRow2.appendChild(mkKpiCard({
    label:   'Top Client',
    value:   topClient ? topClient.name : '—',
    subtitle: topClient ? `${formatEUR(topClient.rev)} · ${concentration !== null ? concentration.toFixed(0) + '%' : '—'} of paid` : null,
    onClick: () => {
      if (!topClient) return;
      const topInvs = kpiBase.filter(i => i.clientId === topClient.clientId);
      const paid_ = topInvs.filter(i => isPaidInv(i)).reduce((s, i) => s + invoiceNetEUR(i), 0);
      const out_ = topInvs.filter(i => isOutInv(i)).reduce((s, i) => s + toEUR(i.total, i.currency, i.issueDate), 0);
      const inv_ = topInvs.filter(i => isBilledInv(i)).reduce((s, i) => s + invoiceNetEUR(i), 0);
      const body = el('div');
      const sgrid = el('div', { style: 'display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:20px' });
      sgrid.appendChild(mkSummaryBox('Invoiced', mkDrillValue(formatEUR(inv_), () => openInvDrill(`${topClient.name} — Invoiced`, toInvDrillRows(topInvs.filter(i => isBilledInv(i))), INV_DRILL_COLS)), null));
      sgrid.appendChild(mkSummaryBox('Paid', mkDrillValue(formatEUR(paid_), () => openInvDrill(`${topClient.name} — Paid`, toInvDrillRows(topInvs.filter(i => isPaidInv(i))), INV_DRILL_COLS)), inv_ > 0 ? `${(paid_ / inv_ * 100).toFixed(0)}% collected` : null));
      sgrid.appendChild(mkSummaryBox('Outstanding', mkDrillValue(formatEUR(out_), () => openInvDrill(`${topClient.name} — Outstanding`, toInvDrillRows(topInvs.filter(i => isOutInv(i))), INV_DRILL_COLS)), out_ > 0 ? 'Follow-up needed' : 'None'));
      body.appendChild(sgrid);
      const streamMap = new Map();
      topInvs.filter(i => isBilledInv(i)).forEach(i => { const x = streamMap.get(i.stream) || { inv: 0, paid: 0 }; x.inv += invoiceNetEUR(i); if (isPaidInv(i)) x.paid += invoiceNetEUR(i); streamMap.set(i.stream, x); });
      const streams = [...streamMap.entries()].sort((a, b) => b[1].paid - a[1].paid);
      if (streams.length) {
        body.appendChild(mkSectionLabel('Paid Revenue by Stream'));
        body.appendChild(mkModalTable(
          [
            { label: 'Stream', tip: 'Service stream (CS or Marketing).' },
            { label: 'Invoiced', right: true, muted: true, tip: 'This client\'s non-draft invoices in this stream, net of VAT.' },
            { label: 'Paid', right: true, tip: 'This client\'s paid invoices in this stream, net of VAT — adds up to the card\'s figure.' },
            { label: '% of Paid', right: true, muted: true, tip: 'This stream\'s share of the client\'s paid revenue.' }
          ],
          streams.map(([s, v]) => [STREAMS[s]?.label || s,
            mkDrillValue(formatEUR(v.inv), () => openInvDrill(`${topClient.name} — ${STREAMS[s]?.label || s}`, toInvDrillRows(topInvs.filter(i => isBilledInv(i) && i.stream === s)), INV_DRILL_COLS)),
            formatEUR(v.paid), pctStr(v.paid, paid_)])
            .concat([totalRow(['Total', formatEUR(inv_), formatEUR(paid_), paid_ > 0 ? '100%' : '—'])])
        ));
      }
      body.appendChild(el('div', { style: 'margin-top:8px;font-size:12px;color:var(--text-muted)' },
        `${formatEUR(topClient.rev)} of ${formatEUR(paidTotal)} paid revenue = ${concentration !== null ? concentration.toFixed(0) + '%' : '—'} of the total.`));
      openModal({ title: `${topClient.name} — Client Profile`, body, large: true });
    }
  }));
  const onClickActiveClients = () => {
    const rows = toActiveClientRows(kpiBase);
    const body = el('div');
    body.appendChild(mkSectionLabel('Summary'));
    body.appendChild(mkSummaryGrid([
      { label: 'Active Clients',   value: String(activeClientIds.size) },
      { label: 'Invoiced Revenue', value: mkDrillValue(formatEUR(invoicedTotal), () => openInvDrill('Client Summary — Invoiced Revenue', toInvDrillRows(nonDraft), INV_DRILL_COLS)) },
      { label: 'Outstanding',      value: mkDrillValue(formatEUR(outstandingTotal), () => openInvDrill('Client Summary — Outstanding', toInvDrillRows(outstanding), INV_DRILL_COLS)) }
    ], 3));
    if (rows.length) {
      body.appendChild(mkSectionLabel('By Client'));
      body.appendChild(mkModalTable(
        [
          { label: 'Client', tip: 'Client with at least one non-draft invoice in the period.' },
          { label: 'Paid Revenue', right: true, tip: 'Sum of this client\'s paid invoice totals.' },
          { label: 'Invoiced Revenue', right: true, tip: 'Sum of this client\'s non-draft invoice totals.' },
          { label: 'Outstanding', right: true, tip: 'Sum of this client\'s sent + overdue invoice totals.' },
          { label: 'Overdue', right: true, tip: 'Sum of this client\'s overdue invoice totals.' },
          { label: 'Invoices', right: true, muted: true, tip: 'Count of invoices for this client in the period.' }
        ],
        rows.map(r => {
          const clientInvs = kpiBase.filter(i => i.clientId === r.clientId);
          return [
            r.client,
            mkDrillValue(formatEUR(r.paidRev), () => openInvDrill(`${r.client} — Paid Revenue`, toInvDrillRows(clientInvs.filter(i => isPaidInv(i))), INV_DRILL_COLS)),
            mkDrillValue(formatEUR(r.invoicedRev), () => openInvDrill(`${r.client} — Invoiced Revenue`, toInvDrillRows(clientInvs.filter(i => isBilledInv(i))), INV_DRILL_COLS)),
            mkDrillValue(formatEUR(r.outstanding), () => openInvDrill(`${r.client} — Outstanding`, toInvDrillRows(clientInvs.filter(i => isOutInv(i))), INV_DRILL_COLS)),
            mkDrillValue(formatEUR(r.overdue), () => openInvDrill(`${r.client} — Overdue`, toInvDrillRows(clientInvs.filter(i => isOverInv(i))), INV_DRILL_COLS)),
            String(r.count)
          ];
        }).concat([totalRow([`Total (${rows.length} clients)`,
          formatEUR(rows.reduce((s, r) => s + r.paidRev, 0)), formatEUR(rows.reduce((s, r) => s + r.invoicedRev, 0)),
          formatEUR(rows.reduce((s, r) => s + r.outstanding, 0)), formatEUR(rows.reduce((s, r) => s + r.overdue, 0)),
          String(rows.reduce((s, r) => s + r.count, 0))])])
      ));
    } else {
      body.appendChild(mkEmptyState('No client activity for the selected period.'));
    }
    openModal({ title: 'Client Summary', body, large: true });
  };
  kpiRow2.appendChild(mkKpiCard({
    label:   'Active Clients',
    value:   String(activeClientIds.size),
    subtitle: 'Clients with invoiced activity',
    onClick: onClickActiveClients,
    explain: {
      title: 'Active Clients', formula: 'Count of distinct clients with at least one non-draft (sent, paid, or overdue) invoice in the selected period.',
      inputs: [{ label: 'Active Clients', value: String(activeClientIds.size) }],
      source: 'analytics-services.js:108 getData() — `activeClientIds = new Set(nonDraft.map(i => i.clientId)...)`'
    }
  }));
  wrap.appendChild(kpiRow2);

  // ── KPI row 3: DSO, Avg Invoice Size, New vs Recurring Clients ───────────
  // Fix 4 — Days Sales Outstanding: (Outstanding / Invoiced) × Days in Period
  const periodDays = diffDaysYmd(start, end) + 1;
  // Receivables basis: both sides VAT-inclusive.
  const dso = invoicedGross > 0 ? (outstandingTotal / invoicedGross) * periodDays : null;
  const dsoVariant = dso === null ? '' : dso < 30 ? 'success' : dso <= 60 ? 'warning' : 'danger';
  const dsoSubtitle = dso === null ? 'No invoiced activity' :
    dso < 30  ? 'Healthy collection speed' :
    dso <= 60 ? 'Review follow-up cadence' : 'Collections at risk';

  // Fix 6 — Average Invoice Size: total invoiced ÷ count of non-draft invoices
  // Credit notes lower the total but are not invoices themselves.
  const billed = list => list.filter(i => i.docType !== 'credit_note').length;
  const avgInvValue = billed(nonDraft) > 0 ? invoicedTotal / billed(nonDraft) : null;
  const deltaAvgInv = (avgInvValue !== null && cmpData && billed(cmpData.nonDraft) > 0)
    ? safePct(avgInvValue, cmpData.invoicedTotal / billed(cmpData.nonDraft)) : null;

  // Draft invoice totals for Fix 6 draft summary
  const draftInvs  = kpiBase.filter(i => i.status === 'draft');
  const draftCount = draftInvs.length;
  const draftTotal = draftInvs.reduce((s, i) => s + invoiceNetEUR(i), 0);

  // New vs Recurring Clients: compare clientIds in kpiBase against ALL historical invoices
  const allHistoricalInvs = listActive('invoices').filter(i => SERVICE_STREAMS.includes(i.stream));
  const periodStart = start;
  // Only real (non-draft, non-cancelled) invoices count as history — an old
  // draft that was never sent doesn't make a client "recurring".
  const clientsBeforePeriod = new Set(
    allHistoricalInvs
      .filter(i => isBilledInv(i) && (i.issueDate || i.date || '').slice(0, 10) < periodStart)
      .map(i => i.clientId)
      .filter(Boolean)
  );
  const periodClientIds = new Set(nonDraft.map(i => i.clientId).filter(Boolean));
  const newClientIds       = [...periodClientIds].filter(id => !clientsBeforePeriod.has(id));
  const recurringClientIds = [...periodClientIds].filter(id =>  clientsBeforePeriod.has(id));

  const newClientRevenue = nonDraft
    .filter(i => newClientIds.includes(i.clientId))
    .reduce((s, i) => s + invoiceNetEUR(i), 0);
  const recurringClientRevenue = nonDraft
    .filter(i => recurringClientIds.includes(i.clientId))
    .reduce((s, i) => s + invoiceNetEUR(i), 0);

  const kpiRow3 = el('div', { class: 'grid grid-4 mb-16' });

  // Fix 4 — DSO KPI card
  kpiRow3.appendChild(mkKpiCard({
    label:   'Days Sales Outstanding',
    value:   dso !== null ? `${Math.round(dso)}d` : '—',
    variant: dsoVariant,
    subtitle: dsoSubtitle,
    explain: {
      title: 'Days Sales Outstanding', formula: '(Outstanding ÷ Invoiced) × Days in Period',
      inputs: [
        { label: 'Outstanding (incl. VAT)', value: formatEUR(outstandingTotal) },
        { label: 'Invoiced (non-draft, incl. VAT)', value: formatEUR(invoicedGross) },
        { label: 'Days in Period', value: String(periodDays) }
      ],
      source: 'analytics-services.js buildView() — `dso = (outstandingTotal / invoicedGross) * periodDays`',
      note: 'Estimates how many days of invoiced revenue are still uncollected, on average — lower is healthier.'
    },
    onClick: () => {
      const body = el('div');
      body.appendChild(mkSectionLabel('DSO Formula'));
      body.appendChild(mkModalTable(
        [{ label: 'Metric', tip: 'Component of the DSO calculation.' }, { label: 'Value', right: true, tip: 'Value of the component for the selected period.' }],
        [
          ['Outstanding Invoices Balance', mkDrillValue(formatEUR(outstandingTotal), () => openInvDrill('DSO — Outstanding Invoices Balance', toInvDrillRows(outstanding), INV_DRILL_COLS))],
          ['Total Invoiced (non-draft, incl. VAT)', mkDrillValue(formatEUR(invoicedGross), () => openInvDrill('DSO — Total Invoiced (non-draft)', toInvDrillRows(nonDraft), INV_DRILL_COLS))],
          ['Days in Period',               String(periodDays)],
          ['DSO = (Outstanding / Invoiced) × Days', dso !== null ? `${Math.round(dso)} days` : '—']
        ]
      ));
      // Per-client DSO
      const clientDsoMap = new Map();
      nonDraft.forEach(i => {
        if (!i.clientId) return;
        const id = i.clientId;
        const eur = invoiceGrossEUR(i);
        const rec = clientDsoMap.get(id) || { invoiced: 0, outstanding: 0 };
        rec.invoiced += eur;
        if (isOutInv(i)) rec.outstanding += eur;
        clientDsoMap.set(id, rec);
      });
      const clientDsoRows = [...clientDsoMap.entries()]
        .map(([cid, d]) => ({
          clientId: cid,
          client: byId('clients', cid)?.name || '—',
          dso: d.invoiced > 0 ? (d.outstanding / d.invoiced) * periodDays : 0,
          outstanding: d.outstanding,
          invoiced: d.invoiced
        }))
        .filter(r => r.outstanding > 0)
        .sort((a, b) => b.dso - a.dso);

      if (clientDsoRows.length) {
        body.appendChild(mkSectionLabel('Per-Client DSO (worst first)'));
        body.appendChild(mkModalTable(
          [
            { label: 'Client', tip: 'Client with outstanding non-draft invoices.' },
            { label: 'DSO (days)', right: true, tip: '(Outstanding ÷ Invoiced) × Days in Period, for this client.' },
            { label: 'Outstanding', right: true, tip: 'Sum of this client\'s sent + overdue invoice totals.' },
            { label: 'Invoiced', right: true, muted: true, tip: 'Sum of this client\'s non-draft invoice totals.' }
          ],
          clientDsoRows.map(r => [
            r.client,
            String(Math.round(r.dso)),
            mkDrillValue(formatEUR(r.outstanding), () => openInvDrill(`DSO — ${r.client} — Outstanding`, toInvDrillRows(nonDraft.filter(i => i.clientId === r.clientId && (isOutInv(i)))), INV_DRILL_COLS)),
            mkDrillValue(formatEUR(r.invoiced), () => openInvDrill(`DSO — ${r.client} — Invoiced`, toInvDrillRows(nonDraft.filter(i => i.clientId === r.clientId)), INV_DRILL_COLS))
          ])
        ));
      } else {
        body.appendChild(el('div', { style: 'color:var(--text-muted);font-size:13px;margin-top:12px' }, 'No outstanding invoices — DSO is 0.'));
      }
      openModal({ title: `Days Sales Outstanding — ${dso !== null ? Math.round(dso) + 'd' : 'N/A'}`, body, large: true });
    }
  }));

  // Fix 6 — Average Invoice Size KPI
  kpiRow3.appendChild(mkKpiCard({
    label:    'Avg Invoice Size',
    value:    avgInvValue !== null ? formatEUR(avgInvValue) : '—',
    subtitle: avgInvValue !== null ? `${billed(nonDraft)} invoice${billed(nonDraft) !== 1 ? 's' : ''}` : 'No invoices',
    delta:    deltaAvgInv,
    compLabel: cmpRange?.label,
    compValue: (cmpData && billed(cmpData.nonDraft) > 0) ? formatEUR(cmpData.invoicedTotal / billed(cmpData.nonDraft)) : undefined,
    explain: {
      title: 'Avg Invoice Size', formula: 'Invoiced Revenue ÷ Count of non-draft invoices',
      inputs: [
        { label: 'Invoiced Revenue', value: formatEUR(invoicedTotal) },
        { label: 'Non-draft Invoices', value: String(nonDraft.length) }
      ],
      source: 'analytics-services.js:767 buildView() — `avgInvValue = invoicedTotal / nonDraft.length`'
    },
    onClick:  () => {
      const body = el('div');

      // Distribution buckets
      const DIST_BUCKETS = [
        { label: '0 – 500',   min: 0,    max: 500,      items: [] },
        { label: '500 – 1k',  min: 500,  max: 1000,     items: [] },
        { label: '1k – 5k',   min: 1000, max: 5000,     items: [] },
        { label: '5k+',       min: 5000, max: Infinity,  items: [] }
      ];
      nonDraft.forEach(i => {
        const eur = invoiceNetEUR(i);
        for (const b of DIST_BUCKETS) {
          if (eur >= b.min && eur < b.max) { b.items.push({ i, eur }); break; }
        }
      });

      body.appendChild(mkSectionLabel('Invoice Distribution'));
      body.appendChild(mkModalTable(
        [
          { label: 'Range', tip: 'Invoice amount bucket (EUR).' },
          { label: 'Count', right: true, tip: 'Number of non-draft invoices in this amount range.' },
          { label: 'Invoiced', right: true, tip: 'Sum of invoice amounts (net of VAT) in this amount range.' },
          { label: 'Avg Invoice', right: true, tip: 'Invoiced ÷ count — the Total row is the card\'s figure.' },
          { label: '% of Invoiced', right: true, muted: true, tip: 'This bucket\'s total as a percentage of overall invoiced revenue.' }
        ],
        DIST_BUCKETS.map(b => {
          const bTotal = b.items.reduce((s, x) => s + x.eur, 0);
          return [
            b.label,
            String(b.items.length),
            b.items.length ? mkDrillValue(formatEUR(bTotal), () => openInvDrill(`Avg Invoice Size — ${b.label}`, toInvDrillRows(b.items.map(x => x.i)), INV_DRILL_COLS)) : '—',
            b.items.length ? formatEUR(bTotal / b.items.length) : '—',
            invoicedTotal > 0 && b.items.length ? (bTotal / invoicedTotal * 100).toFixed(1) + '%' : '—'
          ];
        }).concat([totalRow(['Total', String(nonDraft.length), formatEUR(invoicedTotal), avgInvValue !== null ? formatEUR(avgInvValue) : '—', invoicedTotal > 0 ? '100%' : '—'])])
      ));


      // Top 5 largest invoices
      const top5 = [...nonDraft]
        .map(i => ({ i, eur: invoiceNetEUR(i) }))
        .sort((a, b) => b.eur - a.eur)
        .slice(0, 5);

      if (top5.length) {
        body.appendChild(mkSectionLabel('Top 5 Largest Invoices'));
        body.appendChild(mkModalTable(
          [
            { label: 'Client', tip: 'Client billed.' },
            { label: 'Issue Date', tip: 'Date the invoice was issued.' },
            { label: 'Amount', right: true, tip: 'Invoice total converted to EUR.' }
          ],
          top5.map(({ i, eur }) => [
            byId('clients', i.clientId)?.name || '—',
            fmtDate(i.issueDate || i.date),
            formatEUR(eur)
          ])
        ));
      }

      openModal({ title: `Avg Invoice Size — ${avgInvValue !== null ? formatEUR(avgInvValue) : 'N/A'}`, body, large: true });
    }
  }));

  // New vs Recurring Clients KPI
  kpiRow3.appendChild(mkKpiCard({
    label:   'New vs Recurring',
    value:   `${newClientIds.length} new / ${recurringClientIds.length} recurring`,
    variant: 'info',
    subtitle: 'Clients in selected period',
    explain: {
      title: 'New vs Recurring', formula: 'A client with a non-draft invoice in the selected period is "new" if it has no non-draft service invoice dated before the period start, otherwise "recurring".',
      inputs: [
        { label: 'New Clients', value: String(newClientIds.length) },
        { label: 'Recurring Clients', value: String(recurringClientIds.length) }
      ],
      source: 'analytics-services.js:786 buildView() — `newClientIds`/`recurringClientIds` (vs. `clientsBeforePeriod`)',
      note: 'Compares against ALL historical CS/Marketing invoices, not just the current filter\'s date range, so "new" means new to the business, not just to this period\'s filters.'
    },
    onClick: () => {
      const body = el('div');
      const sgrid = el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:20px' });
      sgrid.appendChild(mkSummaryBox('New Client Revenue',
        mkDrillValue(formatEUR(newClientRevenue), () => openInvDrill('New vs Recurring — New Client Revenue', toInvDrillRows(nonDraft.filter(i => newClientIds.includes(i.clientId))), INV_DRILL_COLS)),
        `${newClientIds.length} client(s)`));
      sgrid.appendChild(mkSummaryBox('Recurring Client Revenue',
        mkDrillValue(formatEUR(recurringClientRevenue), () => openInvDrill('New vs Recurring — Recurring Client Revenue', toInvDrillRows(nonDraft.filter(i => recurringClientIds.includes(i.clientId))), INV_DRILL_COLS)),
        `${recurringClientIds.length} client(s)`));
      body.appendChild(sgrid);

      if (newClientIds.length) {
        body.appendChild(mkSectionLabel('New Clients (first invoice in period)'));
        const newRows = newClientIds.map(id => {
          const name = byId('clients', id)?.name || '—';
          const invs = nonDraft.filter(i => i.clientId === id);
          const rev  = invs.reduce((s, i) => s + invoiceNetEUR(i), 0);
          return { name, invs, rev, count: invs.length };
        }).sort((a, b) => b.rev - a.rev);
        body.appendChild(mkModalTable(
          [
            { label: 'Client', tip: 'Client with no non-draft invoices before the selected period.' },
            { label: 'Invoices', right: true, muted: true, tip: 'Count of this client\'s non-draft invoices in the period.' },
            { label: 'Revenue', right: true, tip: 'Sum of this client\'s non-draft invoice totals in the period.' }
          ],
          newRows.map(r => [r.name, String(r.count), mkDrillValue(formatEUR(r.rev), () => openInvDrill(`New Client — ${r.name}`, toInvDrillRows(r.invs), INV_DRILL_COLS))])
            .concat([totalRow([`Total (${newRows.length} new)`, String(newRows.reduce((s, r) => s + r.count, 0)), formatEUR(newClientRevenue)])])
        ));
      }

      if (recurringClientIds.length) {
        body.appendChild(mkSectionLabel('Recurring Clients (with historical revenue)'));
        const recurRows = recurringClientIds.map(id => {
          const name = byId('clients', id)?.name || '—';
          const periodInvs = nonDraft.filter(i => i.clientId === id);
          const periodRev  = periodInvs.reduce((s, i) => s + invoiceNetEUR(i), 0);
          const allInvs    = allHistoricalInvs.filter(i => i.clientId === id && isBilledInv(i));
          const histRev    = allInvs.reduce((s, i) => s + invoiceNetEUR(i), 0);
          return { name, periodInvs, periodRev, allInvs, histRev, count: periodInvs.length };
        }).sort((a, b) => b.histRev - a.histRev);
        body.appendChild(mkModalTable(
          [
            { label: 'Client', tip: 'Client with non-draft invoice activity before the selected period.' },
            { label: 'Period Revenue', right: true, tip: 'Sum of this client\'s non-draft invoice totals within the selected period.' },
            { label: 'Historical Revenue', right: true, muted: true, tip: 'Sum of this client\'s non-draft invoice totals across all time (all service invoices ever recorded, any period).' }
          ],
          recurRows.map(r => [
            r.name,
            mkDrillValue(formatEUR(r.periodRev), () => openInvDrill(`Recurring Client — ${r.name} — Period Revenue`, toInvDrillRows(r.periodInvs), INV_DRILL_COLS)),
            mkDrillValue(formatEUR(r.histRev), () => openInvDrill(`Recurring Client — ${r.name} — Historical Revenue`, toInvDrillRows(r.allInvs), INV_DRILL_COLS))
          ]).concat([totalRow([`Total (${recurRows.length} recurring)`, formatEUR(recurringClientRevenue), formatEUR(recurRows.reduce((s, r) => s + r.histRev, 0))])])
        ));
      }

      openModal({ title: 'New vs Recurring Clients', body, large: true });
    }
  }));

  // 4th slot — leave empty (grid-4 still looks balanced with 3)
  kpiRow3.appendChild(el('div'));

  wrap.appendChild(kpiRow3);

  // Fix 6 — Draft summary line (always show draft count/amount so they are visible)
  if (draftCount > 0) {
    wrap.appendChild(el('div', {
      style: 'font-size:12px;color:var(--text-muted);margin:-8px 0 16px;padding:6px 10px;background:var(--bg-elev-1);border:1px solid var(--border);border-radius:var(--radius-sm);display:inline-block'
    }, `${draftCount} draft${draftCount !== 1 ? 's' : ''} · ${formatEUR(draftTotal)} not yet sent`));
  }

  // ── Service Performance Insights ──────────────────────────────────────────
  const signals = computeServiceInsights({
    paidTotal, invoicedTotal, outstandingTotal, overdueTotal,
    concentration, topClient, collectionRate, nonDraft, cmpData, cmpRange,
    onClickClientConcentration, onClickCollectionRate, onClickOverdue, onClickOutstanding, onClickPaidRevenue
  });
  wrap.appendChild(mkInsightsBanner(signals, 'Service Performance Insights'));

  // ── Service Revenue Trends ─────────────────────────────────────────────────
  wrap.appendChild(el('div', { style: 'margin:8px 0 12px' },
    el('h3', { style: 'margin:0;font-size:14px;font-weight:700;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px' }, 'Service Revenue Trends')
  ));
  const row1 = el('div', { style: 'display:grid;grid-template-columns:2fr 1fr;gap:16px;margin-bottom:16px' });
  row1.appendChild(el('div', { class: 'card' },
    el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, 'Monthly Invoiced by Stream (net of VAT)')),
    el('div', { class: 'chart-wrap tall' }, el('canvas', { id: 'svc-month-bar' }))
  ));
  row1.appendChild(el('div', { class: 'card' },
    el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, 'Invoice Status')),
    el('div', { class: 'chart-wrap tall' }, el('canvas', { id: 'svc-status-donut' }))
  ));
  wrap.appendChild(row1);

  // ── Client Revenue and Concentration ──────────────────────────────────────
  wrap.appendChild(el('div', { style: 'margin:8px 0 12px' },
    el('h3', { style: 'margin:0;font-size:14px;font-weight:700;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px' }, 'Client Revenue and Concentration')
  ));
  const row2 = el('div', { class: 'grid grid-2 mb-16' });
  row2.appendChild(el('div', { class: 'card' },
    el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, 'Revenue by Client')),
    el('div', { class: 'chart-wrap tall' }, el('canvas', { id: 'svc-client-bar' }))
  ));
  row2.appendChild(el('div', { class: 'card' },
    el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, 'Outstanding per Client')),
    el('div', { class: 'chart-wrap tall' }, el('canvas', { id: 'svc-outstanding-bar' }))
  ));
  wrap.appendChild(row2);

  // ── Invoice Collection ─────────────────────────────────────────────────────
  wrap.appendChild(el('div', { style: 'margin:8px 0 12px' },
    el('h3', { style: 'margin:0;font-size:14px;font-weight:700;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px' }, 'Invoice Collection')
  ));
  const agingCard = el('div', { class: collectionCard ? 'card' : 'card mb-16' },
    el('div', { class: 'card-header' },
      el('div', { class: 'card-title' }, 'Outstanding Aging'),
      el('div', { style: 'font-size:12px;color:var(--text-muted)' }, 'Aged by due date — click a bucket for invoices')
    ),
    el('div', { class: collectionCard ? 'chart-wrap tall' : 'chart-wrap' }, el('canvas', { id: 'svc-aging-bar' }))
  );
  wrap.appendChild(collectionCard ? el('div', { class: 'grid grid-2 mb-16' }, collectionCard, agingCard) : agingCard);

  // ── Invoice Records (collapsed until opened) ───────────────────────────────
  wrap.appendChild(mkCollapsibleCard({
    title: 'Invoice Records',
    subtitle: el('div', { style: 'font-size:12px;color:var(--text-muted)' }, gStatusFilter.size > 0 ? 'Status filter active' : 'All statuses'),
    build: body => buildInvoiceTable(body, curData)
  }));

  const { keys: monthKeys } = getMonthKeysForRange(start, end);
  setTimeout(() => {
    renderMonthBar(curData, monthKeys);
    renderStatusDonut(curData);
    renderClientBar(curData);
    renderOutstandingBar(curData);
    renderAgingBar(curData);
  }, 0);

  return wrap;
}

// ── Chart 1: Horizontal bar — Client revenue (paid, from kpiBase) ─────────────
function renderClientBar({ paid, kpiBase }) {
  const map = new Map();
  paid.forEach(i => {
    if (!i.clientId) return;
    const cur = map.get(i.clientId) || { eur: 0, name: byId('clients', i.clientId)?.name || 'Unknown', id: i.clientId };
    map.set(i.clientId, { eur: cur.eur + invoiceNetEUR(i), name: cur.name, id: cur.id });
  });

  const sorted = [...map.values()].sort((a, b) => b.eur - a.eur);
  if (!sorted.length) return;

  charts.bar('svc-client-bar', {
    labels: sorted.map(d => d.name),
    datasets: [{
      label:           'Paid Revenue (EUR)',
      data:            sorted.map(d => Math.round(d.eur)),
      backgroundColor: sorted.map((_, i) => `hsla(${(160 + i * 35) % 360}, 65%, 55%, 0.85)`)
    }],
    horizontal: true,
    onClickItem: (_label, idx) => {
      const d = sorted[idx];
      const clientInvs = kpiBase.filter(i => i.clientId === d.id);
      const out_ = clientInvs.filter(i => isOutInv(i)).reduce((s, i) => s + invoiceGrossEUR(i), 0);
      // Collection rate on the headline basis: paid ÷ billed, both incl. VAT.
      const billedG = clientInvs.filter(i => isBilledInv(i)).reduce((s, i) => s + invoiceGrossEUR(i), 0);
      const paidG = clientInvs.filter(i => isPaidInv(i)).reduce((s, i) => s + invoiceGrossEUR(i), 0);
      const body = el('div');
      const sgrid = el('div', { style: 'display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:20px' });
      sgrid.appendChild(mkSummaryBox('Paid Revenue', mkDrillValue(formatEUR(d.eur), () => openInvDrill(`${d.name} — Paid Revenue`, toInvDrillRows(clientInvs.filter(i => isPaidInv(i))), INV_DRILL_COLS)), null));
      sgrid.appendChild(mkSummaryBox('Outstanding', mkDrillValue(formatEUR(out_), () => openInvDrill(`${d.name} — Outstanding`, toInvDrillRows(clientInvs.filter(i => isOutInv(i))), INV_DRILL_COLS)), null));
      sgrid.appendChild(mkSummaryBox('Collection Rate', billedG > 0 ? `${(paidG / billedG * 100).toFixed(0)}%` : '—', 'Paid ÷ billed, incl. VAT'));
      body.appendChild(sgrid);
      const streamMap = new Map();
      clientInvs.filter(i => isPaidInv(i)).forEach(i => { streamMap.set(i.stream, (streamMap.get(i.stream) || 0) + invoiceNetEUR(i)); });
      const streams = [...streamMap.entries()].sort((a, b) => b[1] - a[1]);
      if (streams.length) {
        body.appendChild(mkSectionLabel('By Stream (Paid)'));
        body.appendChild(mkModalTable(
          [
            { label: 'Stream', tip: 'Service stream (CS or Marketing).' },
            { label: 'Revenue', right: true, tip: 'Sum of this client\'s paid invoice totals in this stream.' },
            { label: '% of Paid', right: true, muted: true, tip: 'This stream\'s share of this client\'s total paid revenue.' }
          ],
          streams.map(([s, v]) => [
            STREAMS[s]?.label || s,
            mkDrillValue(formatEUR(v), () => openInvDrill(`${d.name} — ${STREAMS[s]?.label || s} (Paid)`, toInvDrillRows(clientInvs.filter(i => isPaidInv(i) && i.stream === s)), INV_DRILL_COLS)),
            d.eur > 0 ? (v / d.eur * 100).toFixed(0) + '%' : '—'
          ]).concat([totalRow(['Total', formatEUR(d.eur), d.eur > 0 ? '100%' : '—'])])
        ));
      }
      openModal({ title: `${d.name} — Paid Revenue`, body, large: true });
    }
  });
}

// ── Chart 2: Stacked bar — Month × (CS, Marketing) ───────────────────────────
function renderMonthBar({ base: allBase }, monthKeys) {
  if (!monthKeys.length) return;
  // "Invoiced" (not "revenue"): billed, net-of-VAT amounts by issue month —
  // cancelled invoices never, drafts only when the Status filter explicitly
  // asks for them. Paid-only revenue is the "Paid Revenue" KPI.
  const base = allBase.filter(i => { const c = classifyInvoice(i); return c !== 'void' && (c !== 'draft' || gStatusFilter.has('draft')); });

  const streamMonthMap = new Map();
  base.forEach(i => {
    const sk = i.stream;
    const mk = (i.issueDate || i.date || '').slice(0, 7);
    if (!mk || !SERVICE_STREAMS.includes(sk)) return;
    if (!streamMonthMap.has(sk)) streamMonthMap.set(sk, new Map());
    const m = streamMonthMap.get(sk);
    m.set(mk, (m.get(mk) || 0) + invoiceNetEUR(i));
  });

  const orderedKeys = SERVICE_STREAMS.filter(k => streamMonthMap.has(k));
  if (!orderedKeys.length) return;

  charts.bar('svc-month-bar', {
    labels: monthKeys.map(m => m.label),
    datasets: orderedKeys.map(sk => ({
      label:           STREAMS[sk]?.label || sk,
      data:            monthKeys.map(m => Math.round(streamMonthMap.get(sk)?.get(m.key) || 0)),
      backgroundColor: STREAMS[sk]?.color || '#8b93b0'
    })),
    stacked: true,
    onClickItem: (label, idx, dsIdx) => {
      const mk = monthKeys[idx]?.key;
      if (!mk) return;
      const sk = orderedKeys[dsIdx];
      const streamRows = base.filter(i => (i.issueDate || i.date || '').slice(0, 7) === mk && i.stream === sk);
      const streamTotal = streamRows.reduce((s, i) => s + invoiceNetEUR(i), 0);
      const body = el('div');
      const statusMap = new Map();
      streamRows.forEach(i => { statusMap.set(i.status, (statusMap.get(i.status) || 0) + invoiceNetEUR(i)); });
      const statuses = [...statusMap.entries()].sort((a, b) => b[1] - a[1]);
      if (statuses.length) {
        const sgrid = el('div', { style: `display:grid;grid-template-columns:repeat(${Math.min(statuses.length, 4)},1fr);gap:10px;margin-bottom:20px` });
        statuses.forEach(([s, v]) => sgrid.appendChild(mkSummaryBox(INVOICE_STATUSES[s]?.label || s,
          mkDrillValue(formatEUR(v), () => openInvDrill(`${label} — ${STREAMS[sk]?.label || sk} — ${INVOICE_STATUSES[s]?.label || s}`, toInvDrillRows(streamRows.filter(i => i.status === s)), INV_DRILL_COLS)),
          streamTotal > 0 ? `${(v / streamTotal * 100).toFixed(0)}%` : null)));
        body.appendChild(sgrid);
      }
      const clientMap = new Map();
      streamRows.forEach(i => { const id = i.clientId; const n = byId('clients', id)?.name || 'Unknown'; const x = clientMap.get(id) || { n, id, v: 0 }; x.v += invoiceNetEUR(i); clientMap.set(id, x); });
      const clients = [...clientMap.values()].sort((a, b) => b.v - a.v);
      if (clients.length) {
        body.appendChild(mkSectionLabel(`${STREAMS[sk]?.label || sk} — By Client`));
        body.appendChild(mkModalTable(
          [
            { label: 'Client', tip: 'Client billed.' },
            { label: 'Invoiced', right: true, tip: 'Sum of this client\'s invoice amounts (net of VAT) for this month and stream.' },
            { label: '% of Stream', right: true, muted: true, tip: 'This client\'s share of the stream\'s total for this month.' }
          ],
          clients.map(c => [
            c.n,
            mkDrillValue(formatEUR(c.v), () => openInvDrill(`${label} — ${STREAMS[sk]?.label || sk} — ${c.n}`, toInvDrillRows(streamRows.filter(i => i.clientId === c.id)), INV_DRILL_COLS)),
            streamTotal > 0 ? (c.v / streamTotal * 100).toFixed(0) + '%' : '—'
          ]).concat([totalRow(['Total', formatEUR(streamTotal), streamTotal > 0 ? '100%' : '—'])])
        ));
      }
      openModal({ title: `${label} — ${STREAMS[sk]?.label || sk}`, body, large: true });
    }
  });
}

// ── Chart 3: Donut — Invoice Status distribution (from kpiBase) ───────────────
function renderStatusDonut({ kpiBase }) {
  const statusMap = new Map();
  kpiBase.forEach(i => {
    const s = i.status || 'draft';
    statusMap.set(s, (statusMap.get(s) || 0) + toEUR(i.total, i.currency, i.issueDate));
  });

  const entries = Object.keys(INVOICE_STATUSES)
    .filter(k => (statusMap.get(k) || 0) > 0)
    .map(k => [k, statusMap.get(k)]);
  if (!entries.length) return;

  charts.doughnut('svc-status-donut', {
    labels: entries.map(([k]) => INVOICE_STATUSES[k]?.label || k),
    data:   entries.map(([, v]) => Math.round(v)),
    colors: entries.map(([k]) => STATUS_COLORS[k] || '#8b93b0'),
    onClickItem: (_label, idx) => {
      const sk    = entries[idx][0];
      const rows  = kpiBase.filter(i => i.status === sk);
      const label = INVOICE_STATUSES[sk]?.label || sk;
      const total = rows.reduce((s, i) => s + toEUR(i.total, i.currency, i.issueDate), 0);

      const body = el('div');
      body.appendChild(mkSectionLabel('Summary'));
      body.appendChild(mkSummaryGrid([
        { label: 'Invoices',   value: String(rows.length) },
        { label: 'Total Value', value: mkDrillValue(formatEUR(total), () => openInvDrill(`Invoices — ${label}`, toInvDrillRows(rows), INV_DRILL_COLS)) }
      ], 2));

      const clientMap = new Map();
      rows.forEach(i => {
        const id = i.clientId; const n = byId('clients', id)?.name || 'Unknown';
        const x = clientMap.get(id) || { n, id, v: 0, cnt: 0 };
        x.v += toEUR(i.total, i.currency, i.issueDate); x.cnt++;
        clientMap.set(id, x);
      });
      const clients = [...clientMap.values()].sort((a, b) => b.v - a.v);
      if (clients.length) {
        body.appendChild(mkSectionLabel('By Client'));
        body.appendChild(mkModalTable(
          [
            { label: 'Client', tip: 'Client billed.' },
            { label: 'Invoices', right: true, muted: true, tip: 'Count of invoices in this status for this client.' },
            { label: 'Total', right: true, tip: 'Sum of this client\'s invoice totals in this status.' },
            { label: '% of Total', right: true, muted: true, tip: 'This client\'s share of the total value in this status.' }
          ],
          clients.map(c => [
            c.n, String(c.cnt),
            mkDrillValue(formatEUR(c.v), () => openInvDrill(`Invoices — ${label} — ${c.n}`, toInvDrillRows(rows.filter(i => i.clientId === c.id)), INV_DRILL_COLS)),
            total > 0 ? (c.v / total * 100).toFixed(1) + '%' : '—'
          ]).concat([totalRow(['Total', String(rows.length), formatEUR(total), total > 0 ? '100%' : '—'])])
        ));
      }

      const footer = el('div', { style: 'margin-top:16px;padding-top:12px;border-top:1px solid rgba(255,255,255,0.08);display:flex;justify-content:space-between;align-items:center' });
      footer.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted)' }, `${rows.length} invoice${rows.length === 1 ? '' : 's'} in this status`));
      const link = el('a', { style: 'font-size:12px;cursor:pointer;color:var(--accent)' }, 'View all invoices →');
      link.onclick = () => openInvDrill(`Invoices — ${label}`, toInvDrillRows(rows), INV_DRILL_COLS);
      footer.appendChild(link);
      body.appendChild(footer);

      openModal({ title: `Invoices — ${label}`, body, large: true });
    }
  });
}

// ── Chart 4: Horizontal bar — Outstanding per client ─────────────────────────
function renderOutstandingBar({ outstanding }) {
  const map = new Map();
  outstanding.forEach(i => {
    if (!i.clientId) return;
    const cur = map.get(i.clientId) || { eur: 0, name: byId('clients', i.clientId)?.name || 'Unknown', id: i.clientId };
    map.set(i.clientId, { eur: cur.eur + toEUR(i.total, i.currency, i.issueDate), name: cur.name, id: cur.id });
  });

  const sorted = [...map.values()].sort((a, b) => b.eur - a.eur);
  if (!sorted.length) return;

  charts.bar('svc-outstanding-bar', {
    labels: sorted.map(d => d.name),
    datasets: [{
      label:           'Outstanding (EUR)',
      data:            sorted.map(d => Math.round(d.eur)),
      backgroundColor: sorted.map(d => {
        const hasOverdue = outstanding.some(i => i.clientId === d.id && isOverInv(i));
        return hasOverdue ? 'rgba(239,68,68,0.8)' : 'rgba(245,158,11,0.8)';
      })
    }],
    horizontal: true,
    onClickItem: (_label, idx) => {
      const d = sorted[idx];
      const clientInvs = outstanding.filter(i => i.clientId === d.id);
      const overdueAmt = clientInvs.filter(i => isOverInv(i)).reduce((s, i) => s + toEUR(i.total, i.currency, i.issueDate), 0);

      const body = el('div');
      body.appendChild(mkSectionLabel('Summary'));
      body.appendChild(mkSummaryGrid([
        { label: 'Invoices',    value: String(clientInvs.length) },
        { label: 'Outstanding', value: mkDrillValue(formatEUR(d.eur), () => openInvDrill(`Outstanding — ${d.name}`, toInvDrillRows(clientInvs), INV_DRILL_COLS)) },
        { label: 'Overdue',     value: overdueAmt > 0 ? mkDrillValue(formatEUR(overdueAmt), () => openInvDrill(`Outstanding — ${d.name} — Overdue`, toInvDrillRows(clientInvs.filter(i => isOverInv(i))), INV_DRILL_COLS)) : '—' }
      ], 3));

      const streamMap = new Map();
      clientInvs.forEach(i => { streamMap.set(i.stream, (streamMap.get(i.stream) || 0) + toEUR(i.total, i.currency, i.issueDate)); });
      const streams = [...streamMap.entries()].sort((a, b) => b[1] - a[1]);
      if (streams.length) {
        body.appendChild(mkSectionLabel('By Stream'));
        body.appendChild(mkModalTable(
          [
            { label: 'Stream', tip: 'Service stream (CS or Marketing).' },
            { label: 'Outstanding', right: true, tip: 'Sum of this client\'s sent + overdue invoice totals in this stream.' },
            { label: '% of Total', right: true, muted: true, tip: 'This stream\'s share of this client\'s total outstanding.' }
          ],
          streams.map(([s, v]) => [
            STREAMS[s]?.label || s,
            mkDrillValue(formatEUR(v), () => openInvDrill(`Outstanding — ${d.name} — ${STREAMS[s]?.label || s}`, toInvDrillRows(clientInvs.filter(i => i.stream === s)), INV_DRILL_COLS)),
            d.eur > 0 ? (v / d.eur * 100).toFixed(0) + '%' : '—'
          ]).concat([totalRow(['Total', formatEUR(d.eur), d.eur > 0 ? '100%' : '—'])])
        ));
      }

      const footer = el('div', { style: 'margin-top:16px;padding-top:12px;border-top:1px solid rgba(255,255,255,0.08);display:flex;justify-content:space-between;align-items:center' });
      footer.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted)' }, `${clientInvs.length} invoice${clientInvs.length === 1 ? '' : 's'} outstanding`));
      const link = el('a', { style: 'font-size:12px;cursor:pointer;color:var(--accent)' }, 'View all invoices →');
      link.onclick = () => openInvDrill(`Outstanding — ${d.name}`, toInvDrillRows(clientInvs), INV_DRILL_COLS);
      footer.appendChild(link);
      body.appendChild(footer);

      openModal({ title: `Outstanding — ${d.name}`, body, large: true });
    }
  });
}

// ── Chart 5: Bar — Outstanding Aging ─────────────────────────────────────────
function renderAgingBar({ outstanding }) {
  // Shared aging rule (analytics-helpers invoiceAgingBucket): days past the
  // due date (issue date + 30 when none is set); not-yet-due invoices get
  // their own "Not due" bucket.
  const BUCKETS = AGING_BUCKETS.map(label => ({ label, items: [] }));
  const AGING_COLORS = [
    'rgba(99,102,241,0.7)',
    'rgba(245,158,11,0.8)',
    'rgba(239,68,68,0.6)',
    'rgba(239,68,68,0.8)',
    'rgba(185,28,28,0.85)'
  ];

  outstanding.forEach(i => BUCKETS[invoiceAgingBucket(i)].items.push(i));

  if (BUCKETS.every(b => !b.items.length)) return;

  charts.bar('svc-aging-bar', {
    labels: BUCKETS.map(b => b.label),
    datasets: [{
      label:           'Outstanding (EUR, incl. VAT)',
      data:            BUCKETS.map(b => Math.round(b.items.reduce((s, i) => s + invoiceGrossEUR(i), 0))),
      backgroundColor: AGING_COLORS
    }],
    onClickItem: (_label, idx) => {
      const b = BUCKETS[idx];
      if (!b.items.length) return;

      const bucketTotal = b.items.reduce((s, i) => s + invoiceGrossEUR(i), 0);

      // Build client-level aggregation
      const clientMap = new Map();
      b.items.forEach(i => {
        const id = i.clientId;
        const name = byId('clients', id)?.name || 'Unknown';
        const eur = invoiceGrossEUR(i);
        const due = invoiceDueDate(i);
        const existing = clientMap.get(id) || { name, id, total: 0, count: 0, oldestDue: '' };
        existing.total += eur;
        existing.count++;
        if (!existing.oldestDue || due < existing.oldestDue) existing.oldestDue = due;
        clientMap.set(id, existing);
      });
      const clientRows = [...clientMap.values()].sort((a, b2) => b2.total - a.total);

      const body = el('div');
      const sgrid = el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:20px' });
      sgrid.appendChild(mkSummaryBox('Invoices in Bucket', String(b.items.length), null));
      sgrid.appendChild(mkSummaryBox('Total Outstanding', mkDrillValue(formatEUR(bucketTotal), () => openInvDrill(`Aging — ${b.label}`, toInvDrillRows(b.items), INV_DRILL_COLS)), null));
      body.appendChild(sgrid);

      body.appendChild(mkSectionLabel('By Client (worst first)'));
      body.appendChild(mkModalTable(
        [
          { label: 'Client', tip: 'Client with an invoice in this aging bucket.' },
          { label: 'Invoices', right: true, muted: true, tip: 'Count of this client\'s invoices in this aging bucket.' },
          { label: 'Outstanding', right: true, tip: 'Sum of this client\'s invoice totals in this aging bucket.' },
          { label: 'Oldest Due Date', right: true, muted: true, tip: 'Earliest due date among this client\'s invoices in this bucket.' }
        ],
        clientRows.map(c => [
          c.name,
          String(c.count),
          mkDrillValue(formatEUR(c.total), () => openInvDrill(`Aging — ${b.label} — ${c.name}`, toInvDrillRows(b.items.filter(i => i.clientId === c.id)), INV_DRILL_COLS)),
          c.oldestDue ? fmtDate(c.oldestDue) : '—'
        ]).concat([totalRow(['Total', String(b.items.length), formatEUR(bucketTotal), ''])])
      ));

      // Individual invoice rows are demoted behind a link — the "By Client" table
      // above already covers the aggregated view, so the raw per-invoice list is
      // one click away rather than always-rendered.
      const footer = el('div', { style: 'margin-top:16px;padding-top:12px;border-top:1px solid rgba(255,255,255,0.08);display:flex;justify-content:space-between;align-items:center' });
      footer.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted)' }, `${b.items.length} invoice${b.items.length === 1 ? '' : 's'} in this bucket`));
      const link = el('a', { style: 'font-size:12px;cursor:pointer;color:var(--accent)' }, 'View individual invoices →');
      link.onclick = () => {
        const invRows = b.items.map(i => {
          const daysOut = invoiceDaysPastDue(i);
          return {
            client:   byId('clients', i.clientId)?.name || '—',
            issueDate: i.issueDate || i.date || '',
            dueDate:  invoiceDueDate(i),
            daysOut,
            eur:      invoiceGrossEUR(i)
          };
        }).sort((a, b2) => b2.daysOut - a.daysOut);
        openInvDrill(`Aging — ${b.label} — Individual Invoices`, invRows, AGING_INV_DRILL_COLS);
      };
      footer.appendChild(link);
      body.appendChild(footer);

      openModal({ title: `Aging — ${b.label}`, body, large: true });
    }
  });
}

// ── Invoice Records table ─────────────────────────────────────────────────────
function buildInvoiceTable(container, { base }) {
  const today = todayYmd();

  const TABLE_COLS = [
    { key: 'number',      label: 'Invoice',                  tip: 'Invoice number.' },
    { key: 'client',      label: 'Client',                   tip: 'Client billed on this invoice.' },
    { key: 'stream',      label: 'Stream',                   tip: 'Service stream (CS or Marketing) this invoice belongs to.' },
    { key: 'owner',       label: 'Owner',                    tip: 'Owner attributed to this invoice, falling back to the linked property\'s owner, then the client\'s owner, if not set on the invoice itself.' },
    { key: 'status',      label: 'Status',      badge: true, tip: 'Invoice status: draft, sent, paid, or overdue.' },
    { key: 'issueDate',   label: 'Issue Date',                tip: 'Date the invoice was issued.' },
    { key: 'dueDate',     label: 'Due Date',                  tip: 'Date payment is due.' },
    { key: 'amountEUR',   label: 'Amount EUR (incl. VAT)', right: true, tip: 'Invoice total including VAT, converted to EUR.' },
    { key: 'overdueDays', label: 'Overdue Days', right: true, tip: 'Days elapsed since the due date (issue date + 30 days when none is set), for unpaid sent/overdue invoices only.' }
  ];

  const rows = base.map(i => {
    const status  = i.status || 'draft';
    const isOut   = isOutInv(i);
    const days    = isOut ? invoiceDaysPastDue(i, today) : 0;
    const ownerKey = invoiceOwner(i);
    return {
      _date:        i.issueDate || i.date,
      _eur:         toEUR(i.total, i.currency, i.issueDate),
      number:       i.number ? `#${i.number}` : '—',
      client:       byId('clients', i.clientId)?.name || '—',
      stream:       STREAMS[i.stream]?.short || i.stream || '—',
      owner:        OWNERS[ownerKey] || ownerKey || '—',
      status:       INVOICE_STATUSES[status]?.label || status,
      _statusCss:   INVOICE_STATUSES[status]?.css || '',
      issueDate:    fmtDate(i.issueDate || i.date),
      dueDate:      i.dueDate ? fmtDate(i.dueDate) : '—',
      amountEUR:    formatEUR(toEUR(i.total, i.currency, i.issueDate)),
      overdueDays:  isOut && days > 0 ? String(days) : '—'
    };
  }).sort((a, b) => (b._date || '').localeCompare(a._date || ''));

  const table = el('table', { class: 'table' });
  const htr   = el('tr');
  TABLE_COLS.forEach(col => htr.appendChild(mkTh(col)));
  table.appendChild(el('thead', {}, htr));

  // Only the first page of rows becomes DOM (attachDataTable, 200 per page —
  // "Show more" adds the rest); search and sort still cover every row, and
  // the totals below cover every row as before.
  const renderRow = r => {
    const tr = el('tr');
    TABLE_COLS.forEach(col => {
      const td = el('td', { class: col.right ? 'right num' : '' });
      if (col.badge) {
        td.appendChild(el('span', { class: `badge ${r._statusCss}` }, r[col.key]));
      } else {
        td.textContent = r[col.key] ?? '—';
      }
      tr.appendChild(td);
    });
    return tr;
  };
  // Each cell's text exactly as renderRow writes it (sort keys + search).
  const cells = r => TABLE_COLS.map(col => col.badge ? r[col.key] : (r[col.key] ?? '—'));
  table.appendChild(el('tbody'));

  const tableWrap = el('div', { class: 'table-wrap' });
  tableWrap.appendChild(table);
  container.appendChild(tableWrap);
  attachDataTable(tableWrap, { rows, cells, renderRow, initialCol: _invoiceTableSortCol, initialDir: _invoiceTableSortDir, initialSearch: _invoiceTableSearch, onSortChange: (c, d) => { _invoiceTableSortCol = c; _invoiceTableSortDir = d; }, onSearchChange: v => { _invoiceTableSearch = v; }, pageSize: 200 });

  const totalEUR = rows.reduce((s, r) => s + r._eur, 0);
  container.appendChild(el('div', {
    style: 'display:flex;justify-content:space-between;margin-top:8px;font-size:13px'
  },
    el('span', { style: 'color:var(--text-muted)' }, `${rows.length} record(s)`),
    el('strong', { class: 'num' }, `Total (incl. VAT): ${formatEUR(totalEUR)}`)
  ));
}
