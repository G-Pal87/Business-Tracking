// Income spread over the stay: each payment is shared over the nights of its
// booking, one row per month, instead of sitting whole on its payout date (how
// Airbnb reports it). Only a view — stored payments are never changed. Pure.
import { addDaysYmd, addMonthsYmd, diffDaysYmd } from './dates.js';

const cents = v => Math.round(v * 100) / 100;

// The rows of `records` that fall inside [start, end]. A row's `date` is the
// month it counts in and `paidDate` the payout date (use it for FX rates).
// Records without stay dates stay whole on their payout date.
export function spreadOverStay(records, start, end) {
  const endExcl = addDaysYmd(end, 1);
  const rows = [];
  for (const p of records) {
    const ci = p.airbnbCheckIn || p.checkIn || '', co = p.airbnbCheckOut || p.checkOut || '';
    if (!(ci && co && co > ci)) {
      if ((p.date || '') >= start && (p.date || '') <= end) rows.push(p);
      continue;
    }
    const nights = diffDaysYmd(ci, co);
    for (let month = `${ci.slice(0, 7)}-01`; month < co; month = addMonthsYmd(month, 1)) {
      const next = addMonthsYmd(month, 1);
      const from = [ci, month, start].sort().pop();
      const toExcl = [co, next, endExcl].sort()[0];
      if (toExcl <= from) continue;
      const a = diffDaysYmd(ci, from), b = diffDaysYmd(ci, toExcl);
      // Differences of running totals, so the pieces add back to the cent.
      const share = v => cents(cents((Number(v) || 0) * b / nights) - cents((Number(v) || 0) * a / nights));
      const row = { ...p, date: from, paidDate: p.date, amount: share(p.amount) };
      if (p.airbnbCleaningFee != null) row.airbnbCleaningFee = share(p.airbnbCleaningFee);
      if (p.airbnbNights) row.airbnbNights = b - a;
      rows.push(row);
    }
  }
  return rows;
}
