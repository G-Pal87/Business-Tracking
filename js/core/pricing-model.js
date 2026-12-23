// The history model behind STR Daily Rates (docs/airbnb-fees.md → "The model"):
// last year's same month, raised by a yearly growth measured per apartment.
// Pure functions; rates are weekday-equivalent Airbnb daily rates.

export const MIN_BASE_NIGHTS = 15;     // older years are added until the baseline has this many
export const OWN_YEAR_NIGHTS = 15;     // booked nights in the month count n/15; from 15 they stand alone
export const GROWTH_MIN_PCT = 0, GROWTH_MAX_PCT = 8;
export const GROWTH_MIN_MONTHS = 3;    // comparable months needed to measure growth
export const GROWTH_MIN_NIGHTS = 7;    // nights a month needs on both sides to be compared
export const LONG_STAY_NIGHTS = 28;    // discounted long stays…
export const LONG_STAY_WEIGHT = 0.5;   // …count half

// A booking with the money later taken back (adjustment rows, negative) netted
// off: what was really paid for the stay.
export function netOfDeductions(p, deductions) {
  const sum = k => deductions.reduce((s, d) => s + (Number(d[k]) || 0), 0);
  const net = { ...p, amount: Number(p.amount) + sum('amount') };
  if (p.airbnbGrossEarnings != null)
    net.airbnbGrossEarnings = Number(p.airbnbGrossEarnings) + deductions.reduce((s, d) => s + Number(d.airbnbGrossEarnings ?? d.amount), 0);
  if (p.airbnbServiceFee != null)   // the fee returned with a refund comes off too
    net.airbnbServiceFee = Math.abs(Number(p.airbnbServiceFee)) - Math.abs(sum('airbnbServiceFee'));
  return net;
}

const count = arr => arr.reduce((s, e) => s + e.w, 0);
const mean = arr => arr.reduce((s, e) => s + e.base * e.w, 0) / count(arr);

// Typical (median) change of a month against the same month a year earlier,
// over the finished months of the last two years, kept within the limits.
// entries: [{ date, base, w }]. pct is 0 when there is too little to compare.
export function measureGrowth(entries, today) {
  const byYm = new Map();
  for (const e of entries) {
    const ym = e.date.slice(0, 7);
    if (ym < today.slice(0, 7)) (byYm.get(ym) || byYm.set(ym, []).get(ym)).push(e);
  }
  const from = `${Number(today.slice(0, 4)) - 2}${today.slice(4, 7)}`;
  const changes = [];
  for (const [ym, arr] of byYm) {
    const prev = byYm.get(`${Number(ym.slice(0, 4)) - 1}${ym.slice(4)}`);
    if (ym < from || !prev || arr.length < GROWTH_MIN_NIGHTS || prev.length < GROWTH_MIN_NIGHTS) continue;
    changes.push((mean(arr) / mean(prev) - 1) * 100);
  }
  if (changes.length < GROWTH_MIN_MONTHS) return { pct: 0, months: changes.length, measuredPct: null };
  changes.sort((a, b) => a - b);
  const median = (changes[(changes.length - 1) >> 1] + changes[changes.length >> 1]) / 2;
  const pct = Math.round(Math.max(GROWTH_MIN_PCT, Math.min(GROWTH_MAX_PCT, median)) * 10) / 10;
  return { pct, months: changes.length, measuredPct: Math.round(median) };
}

// The yearly growth that applies: the property's own % (0 allowed), else a
// non-zero global %, else the measured one.
export function growthFor(prop, globalPct, entries, today) {
  const own = prop?.growthPct;
  if (own !== undefined && own !== null && own !== '' && Number.isFinite(Number(own))) return { pct: Number(own), source: 'property' };
  if (globalPct) return { pct: globalPct, source: 'global' };
  return { ...measureGrowth(entries, today), source: 'measured' };
}

// Which of a month's yearly pools feed the rate, and how much each counts.
// pools: [{ yearsAgo, entries, … }] for one calendar month, newest first.
// Returns them with rate (grown to the target year), adr, n and weight set;
// the month's rate is the n × weight average.
export function selectPools(pools, growthPct) {
  const own = pools.find(p => p.yearsAgo === 0);
  const ownN = own ? count(own.entries) : 0;
  const base = [];
  let baseN = 0;
  if (ownN < OWN_YEAR_NIGHTS) {
    for (const p of pools) {
      if (p.yearsAgo <= 0) continue;
      base.push(p);
      baseN += count(p.entries);
      if (baseN >= MIN_BASE_NIGHTS) break;
    }
  }
  const chosen = own ? [own, ...base] : base;
  for (const p of chosen) {
    const g = Math.pow(1 + growthPct / 100, p.yearsAgo);
    p.n = count(p.entries);
    p.rate = mean(p.entries) * g;
    p.adr = p.entries.reduce((s, e) => s + e.adrBase * e.w, 0) / p.n * g;
    // A thinly booked target year counts by how close it is to standing alone.
    p.weight = p.yearsAgo > 0 && own ? (OWN_YEAR_NIGHTS - ownN) / baseN : 1;
  }
  return chosen;
}

// With fixed prices, only finished months are learnt from, so new bookings
// don't move the suggestions. With no finished month yet, everything is.
export function finishedNights(histMap, thisMonth) {
  const done = new Map([...histMap].filter(([date, i]) => date.slice(0, 7) < thisMonth && i.learnW > 0));
  return done.size ? done : histMap;
}
