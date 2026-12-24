// Move-out settlement for a lease termination. The app SUGGESTS the figures;
// the user confirms or changes them, and what they confirm is what the rent
// schedule, Reconciliation and warnings use afterwards.
//
//   rent due for the last rent period   suggested: days up to the termination
//                                       date, or up to the day before a new
//                                       tenant pays (full period when the lease
//                                       has pro-rating off)
//   − already paid for it (other currencies converted to the lease's, at that
//     year's rate)
//     → paid more than due: refunded    → paid less: still owed
//   + rent already paid for later months (refunded in full — to keep some of
//     it, raise the rent due for the last period)
//   + deposit
//   − rent still owed (when "take it from the deposit" is on) and deductions
//   = to give back (≥ 0) or tenant owes (< 0)
//
// recordSettlement() books it: refunds as negative 'rent_refund' payments, rent
// settled from the money held as that month's rent, other deductions kept as
// 'deposit_withheld' revenue. applyTermination() also saves the confirmed
// figures on the tenant (`terminationSettlement`), which generatePaymentSchedule
// reads (`rentDue`). Confirming again replaces the earlier settlement records.
import { listActive, generatePaymentSchedule, leaseRentPeriods, isRentPayment, isRentFlow, rentMonthOf, upsert, softDelete, newId, byId, toEUR } from './data.js';
import { addDaysYmd, diffDaysYmd } from './dates.js';

const r2 = n => Math.round(n * 100) / 100;
const sum = (list, f) => list.reduce((s, x) => s + (Number(f(x)) || 0), 0);
// A shortfall this small (rounding, bank fees) isn't suggested as owed.
const shortfallTolerance = amt => Math.max(1, amt * 0.02);

// edits: { 'YYYY-MM': amount } — the user's own figures. For the last rent
// period it is the TOTAL rent due; for an earlier month, what is still owed.
// excludeIds: records of the settlement being replaced.
//
// A payment with no tenant on it may be someone else's: it is left out (and
// listed in `untagged`) when another lease of the property covers that month,
// or the month is after the last rent period. It is never refunded to the
// leaving tenant unless it is tagged as theirs.
export function computeSettlement({ tenant, termDate, replacementFrom = '', edits = {}, deductions = [], includeUnpaidRent = true, excludeIds = [] }) {
  const prop = byId('properties', tenant.propertyId);
  const periods = prop ? leaseRentPeriods(tenant) : [];
  const period = periods.find(e => e.covFrom <= termDate && termDate <= e.covTo) || null;
  const skip = new Set(excludeIds);
  const flows = listActive('payments').filter(p => p.propertyId === tenant.propertyId && p.status === 'paid' &&
    isRentFlow(p) && !skip.has(p.id) && (!p.tenantId || p.tenantId === tenant.id));
  const currency = tenant.currency || prop?.currency || 'EUR';
  const otherLeases = listActive('tenants').filter(t => t.propertyId === tenant.propertyId && t.id !== tenant.id);
  const coveredByOther = mk => otherLeases.some(t => (t.leaseStartDate || '').slice(0, 7) <= mk &&
    mk <= (t.terminationDate || t.leaseEndDate || '9999-12').slice(0, 7));
  const lastMonth = period?.monthKey || termDate.slice(0, 7);
  const isTheirs = p => !!p.tenantId || (rentMonthOf(p) <= lastMonth && !coveredByOther(rentMonthOf(p)));
  const untagged = flows.filter(p => !isTheirs(p) && rentMonthOf(p) >= (tenant.leaseStartDate || '').slice(0, 7))
    .map(p => ({ id: p.id, monthKey: rentMonthOf(p), date: p.date, amount: p.amount, currency: p.currency || currency }));
  const unconverted = new Set();
  // A payment's amount in the lease's currency.
  const inLease = p => {
    const amount = Number(p.amount) || 0;
    if (!p.currency || p.currency === currency || !amount) return amount;
    const year = Number(rentMonthOf(p).slice(0, 4));
    const from = toEUR(1, p.currency, year), to = toEUR(1, currency, year);
    if (!from || !to) { unconverted.add(p.currency === 'EUR' ? currency : p.currency); return 0; }
    return amount * from / to;
  };
  const mine = flows.filter(isTheirs);
  // Months the settlement being replaced had put money against.
  const redo = new Set(listActive('payments').filter(p => skip.has(p.id)).map(rentMonthOf));
  const paidFor = mk => r2(sum(mine.filter(p => rentMonthOf(p) === mk), inLease));
  const edited = mk => (edits[mk] === undefined || edits[mk] === '' ? null : r2(Math.max(0, Number(edits[mk]) || 0)));

  const out = {
    currency, untagged, unconverted: [],
    termDate, replacementFrom, edits: { ...edits }, period: null, rentRows: [], aheadRows: [], rentDue: [],
    refund: 0, deductions: [], deposit: Number(tenant.deposit) || 0, includeUnpaidRent, changed: false
  };

  // Earlier months still (partly) unpaid.
  if (prop) {
    const sched = generatePaymentSchedule(prop).filter(e => e.tenantId === tenant.id);
    for (const e of sched) {
      if ((period && e.monthKey >= period.monthKey) || e.date >= termDate) continue;
      const full = periods.find(x => x.monthKey === e.monthKey)?.amount ?? e.amount;
      const rentPaid = sum(mine.filter(p => isRentPayment(p) && rentMonthOf(p) === e.monthKey), inLease);
      const own = edited(e.monthKey);
      // Not due yet and nothing paid: the schedule carries on expecting it.
      if (own === null && !e.overdue && !e.settled && !redo.has(e.monthKey)) continue;
      const short = r2(full - paidFor(e.monthKey));
      const suggested = rentPaid > 0 && short <= shortfallTolerance(full) ? 0 : Math.max(0, short);
      const amount = own ?? suggested;
      if (suggested <= 0 && own === null) continue;
      if (own !== null && own !== suggested) out.changed = true;
      out.rentRows.push({ kind: 'rent', monthKey: e.monthKey, reason: `Unpaid rent ${e.monthKey}`, amount, suggested });
      out.rentDue.push({ monthKey: e.monthKey, amount: r2(paidFor(e.monthKey) + amount) });
    }
  }

  if (period) {
    const days = diffDaysYmd(period.covFrom, period.covTo) + 1;
    let chargedTo = replacementFrom ? addDaysYmd(replacementFrom, -1) : termDate;
    if (chargedTo > period.covTo) chargedTo = period.covTo;
    const chargedDays = Math.max(0, diffDaysYmd(period.covFrom, chargedTo) + 1);
    const suggestedDue = tenant.prorateRent === false ? period.amount : r2(period.amount * chargedDays / days);
    const due = edited(period.monthKey) ?? suggestedDue;
    if (due !== suggestedDue) out.changed = true;
    // Rent paid in another currency rarely converts to the exact figure: a
    // full month within the rounding tolerance counts as the full month.
    let paid = paidFor(period.monthKey);
    const converted = mine.some(p => rentMonthOf(p) === period.monthKey && p.currency && p.currency !== currency);
    let fxGap = 0;
    if (converted && Math.abs(period.amount - paid) <= shortfallTolerance(period.amount)) {
      fxGap = r2(period.amount - paid);
      paid = period.amount;
    }
    out.period = {
      from: period.covFrom, to: period.covTo, monthKey: period.monthKey, fullAmount: period.amount,
      paid, days, chargedDays, suggestedDue, due
    };
    // The saved figure is less the gap, so the schedule agrees the month is settled.
    out.rentDue.push({ monthKey: period.monthKey, amount: r2(Math.max(0, due - fxGap)) });
    if (paid > due) out.refund = r2(paid - due);
    else if (due > paid) out.rentRows.push({ kind: 'rent', monthKey: period.monthKey, reason: `Rent still due for ${period.monthKey}`, amount: r2(due - paid), suggested: r2(Math.max(0, suggestedDue - paid)), final: true });
    // Money already received for months after the last period goes back.
    const later = [...new Set(mine.map(rentMonthOf))].filter(mk => mk > period.monthKey).sort();
    out.aheadRows = later.map(mk => ({ monthKey: mk, amount: paidFor(mk) })).filter(r => r.amount > 0);
  }
  out.rentRows.sort((a, b) => a.monthKey.localeCompare(b.monthKey));
  out.unconverted = [...unconverted];

  out.deductions = deductions.filter(d => Number(d.amount) > 0).map(d => ({ reason: String(d.reason || '').trim() || 'Deduction', amount: r2(Number(d.amount)) }));
  out.totalRefund = r2(out.refund + sum(out.aheadRows, r => r.amount));
  const rentOwed = sum(out.rentRows, r => r.amount);
  const other = sum(out.deductions, d => d.amount);
  // Rent left off the deposit is still owed — it stays unpaid in the schedule.
  out.stillOwedRent = includeUnpaidRent ? 0 : r2(rentOwed);
  out.totalDeductions = r2((includeUnpaidRent ? rentOwed : 0) + other);
  out.net = r2(out.totalRefund + out.deposit - out.totalDeductions);
  out.toGiveBack = out.net > 0 ? out.net : 0;
  out.tenantOwes = out.net < 0 ? r2(-out.net) : 0;
  return out;
}

// Books a computed settlement (see the header). Returns the payments created.
export function recordSettlement(tenant, s) {
  const base = { propertyId: tenant.propertyId, tenantId: tenant.id, currency: s.currency, date: s.termDate, status: 'paid', source: 'manual', stream: 'long_term_rental' };
  const made = [];
  const add = p => { const rec = { id: newId('pay'), ...base, ...p }; upsert('payments', rec); made.push(rec); };
  if (s.refund > 0 && s.period) {
    add({ type: 'rent_refund', amount: -s.refund, rentMonth: s.period.monthKey,
      notes: `Rent refund for ${s.period.monthKey} (lease termination, ${tenant.name})` });
  }
  for (const r of s.aheadRows) {
    add({ type: 'rent_refund', amount: -r.amount, rentMonth: r.monthKey,
      notes: `Refund of rent paid ahead for ${r.monthKey} (lease termination, ${tenant.name})` });
  }
  // What the tenant owes is settled from the money held (deposit + refunds),
  // unpaid rent first; anything beyond that stays owed (recorded when paid).
  let pool = r2(s.deposit + s.totalRefund);
  for (const row of s.includeUnpaidRent ? s.rentRows : []) {
    const amt = r2(Math.min(row.amount, pool));
    if (amt <= 0) continue;
    add({ type: 'rental', amount: amt, rentMonth: row.monthKey, notes: `${row.reason} — settled from the deposit at termination` });
    pool = r2(pool - amt);
  }
  const kept = r2(Math.min(sum(s.deductions, d => d.amount), pool));
  if (kept > 0) {
    add({ type: 'deposit_withheld', amount: kept,
      notes: `Kept at termination (${tenant.name}): ${s.deductions.map(d => `${d.reason} ${d.amount}`).join(', ')}` });
  }
  return made;
}

// Terminates the lease with the confirmed figures, replacing the records of an
// earlier settlement of the same lease. Call inside runBatch().
export function applyTermination(tenant, s, { note = '' } = {}) {
  const before = tenant.terminationSettlement;
  for (const id of before?.paymentIds || []) softDelete('payments', id);
  const made = recordSettlement(tenant, s);
  const kept = Math.min(s.deposit, s.totalDeductions);
  let notes = tenant.notes || '';
  if (note && note !== tenant.terminationComments) notes = (notes ? notes + '\n\n' : '') + `[Terminated ${s.termDate}] ${note}`;
  upsert('tenants', {
    ...tenant,
    status: 'past',
    leaseEndDate: s.termDate,
    terminationDate: s.termDate,
    terminationDepositAction: !s.deposit ? 'none' : kept <= 0 ? 'returned' : kept >= s.deposit ? 'withheld' : 'partial',
    terminationComments: note || null,
    terminationSettlement: {
      termDate: s.termDate, replacementFrom: s.replacementFrom || null, includeUnpaidRent: s.includeUnpaidRent,
      refund: s.totalRefund, deposit: s.deposit,
      deductions: [...(s.includeUnpaidRent ? s.rentRows : []), ...s.deductions].map(d => ({ reason: d.reason, amount: d.amount })),
      otherDeductions: s.deductions,
      toGiveBack: s.toGiveBack, tenantOwes: s.tenantOwes,
      period: s.period ? { from: s.period.from, to: s.period.to, paid: s.period.paid } : null,
      rentDue: s.rentDue,
      edits: s.edits,
      paymentIds: made.map(p => p.id)
    },
    notes
  });
  return made;
}
