// The "Enter into Airbnb" list on STR Daily Rates: the next 12 months as the
// few prices to type into Airbnb — one row per month, plus one per special-date
// period — and whether each is still what was last entered.

// A suggestion that moved less than this (whole currency units) isn't worth
// re-typing.
export const CHANGE_MIN = 2;

const nextDay = d => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };

// priceOf(date) → { price, weekend, special: label | null } | null.
// Returns [{ key, type: 'month'|'special', ym, from, to, label, wd, we }] in
// date order, months first within the same start. wd / we: the Sun–Thu and
// Fri/Sat price (null when the row has no such night or nothing to price).
export function buildAirbnbList(priceOf, today, months = 12) {
  const rows = [];
  let [y, m] = today.split('-').map(Number);
  let special = null;
  const set = (row, p) => { const k = p.weekend ? 'we' : 'wd'; if (row[k] == null) row[k] = Math.round(p.price); };
  for (let i = 0; i < months; i++) {
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const month = { key: ym, type: 'month', ym, from: null, to: null, label: null, wd: null, we: null };
    for (let d = 1; d <= dim; d++) {
      const date = `${ym}-${String(d).padStart(2, '0')}`;
      if (date < today) continue;
      if (!month.from) month.from = date;
      month.to = date;
      const p = priceOf(date);
      if (!p) continue;
      if (!p.special) { set(month, p); continue; }
      if (!special || special.label !== p.special || nextDay(special.to) !== date) {
        special = { key: '', type: 'special', ym, from: date, to: date, label: p.special, wd: null, we: null };
        rows.push(special);
      }
      special.to = date;
      set(special, p);
    }
    if (month.from) rows.push(month);
    if (++m > 12) { m = 1; y++; }
  }
  // Keyed by the year the period ends in, so it keeps its "entered" mark while
  // its first days pass.
  for (const r of rows) if (r.type === 'special') r.key = `${r.label}:${r.to.slice(0, 4)}`;
  return rows.sort((a, b) => a.from.localeCompare(b.from) || (a.type === 'month' ? -1 : 1));
}

// 'none' (nothing to price), 'todo' (never entered), 'entered', or 'changed'
// (the price has moved since it was entered).
export function rowStatus(row, entered) {
  if (row.wd == null && row.we == null) return 'none';
  if (!entered) return 'todo';
  const moved = k => row[k] != null && (entered[k] == null || Math.abs(row[k] - entered[k]) >= CHANGE_MIN);
  return moved('wd') || moved('we') ? 'changed' : 'entered';
}
