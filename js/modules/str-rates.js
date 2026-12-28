// STR Daily Rates — historic per-night rates derived from bookings, projected
// into a month calendar with suggested prices for open days. Booked/blocked
// days can be overlaid from an Airbnb iCal feed.
import { state, dataRev } from '../core/state.js';
import { el, openModal, closeModal, toast, select, input, textarea, button, formRow, fmtDate, confirmDialog } from '../core/ui.js';
import { listActive, listActivePayments, byId, upsert, softDelete, newId, formatMoney, isReservationNight, derivedCache, memoGet, paymentsOfProperty } from '../core/data.js';
import { fetchICal, parseICal, mergeBlocksChecked, isOwnerBlockSummary } from '../core/ical.js';
import { publishSnapshotBranch, fetchBranchFileText, dispatchRepoEvent } from '../core/github.js';
import { AIRBNB_CLEANING_FEE } from '../core/config.js';
import { feeSettings, propertyFeeSettings, bookingFeeModel, bookingFeeRate, airbnbRatePerNight, payoutPerNight, payoutForRate, airbnbCheckoutFor, feedGuestFeePct, targetBase, cleaningFeeFor, weekendFactor, isWeekendNight, leadDays, isLastMinute, LAST_MINUTE_DAYS, LAST_MINUTE_WEIGHT, FEE_MODEL_LABEL } from '../core/airbnb-fees.js';
import { combineInstalments } from '../core/airbnb-instalments.js';
import { growthFor, selectPools, netOfDeductions, finishedNights, OWN_YEAR_NIGHTS, LONG_STAY_NIGHTS, LONG_STAY_WEIGHT } from '../core/pricing-model.js';
import { buildAirbnbList, rowStatus } from '../core/airbnb-list.js';
import { openPaymentForm } from './payments.js';
import { todayYmd, addDaysYmd, addMonthsYmd } from '../core/dates.js';
import { strategySettings, resolveStrategy, strategyEffect, STRATEGY_LABEL, STRATEGIES, SOURCE_LABEL, gapRunLength, specialDateFor, clampRate, adjustFor, upliftNote, GAP_DEFAULTS } from '../core/pricing-strategy.js';
import { calendarSyncTick, renderSyncBanner, syncLine, refreshNow, calSyncSettings } from './calsync-app.js';

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const WEEKDAYS = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];

// Persisted view selection across refreshes/navigation.
let _propId  = null;
let _anchor  = null; // "YYYY-MM" of the month being displayed
let _view    = 'prices';   // 'prices' | 'calendar' | 'insights'
let _drawerOpen = false;   // the property settings drawer

// Track in-flight iCal refreshes so concurrent renders don't spawn duplicate fetches.
const _icalRefreshing = new Set();
// Last automatic attempt per property (in memory). A failed fetch leaves the
// record's updatedAt stale, so without this every rerender re-fetched.
const _icalLastAttempt = new Map();
// Why the last calendar refresh of a property failed ({ msg, at }), shown under its calendar.
const _icalLastError = new Map();
const ICAL_RETRY_MS = 10 * 60 * 1000;

export default {
  id: 'str-rates',
  label: 'STR Daily Rates',
  icon: '🛏️',
  render(container) { container.appendChild(build()); },
  refresh() { const c = document.getElementById('content'); c.innerHTML = ''; c.appendChild(build()); },
  destroy() {}
};

// ── UTC-safe date helpers (avoid local-timezone drift on YYYY-MM-DD strings) ──
function parseYMD(s) { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
function ymd(date)   { return date.toISOString().slice(0, 10); }
function addDays(s, n) { const d = parseYMD(s); d.setUTCDate(d.getUTCDate() + n); return ymd(d); }
// Nights of a stay/block [start, end), day by day. Both ends must be real
// 'YYYY-MM-DD' dates and the span is capped: a malformed stored value (e.g.
// a raw "TBD" DTEND kept by the old iCal parser) compares greater than every
// date string, and the loop used to run towards the year 10000, freezing the
// view.
const MAX_SPAN_NIGHTS = 1500;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const _p2 = n => (n < 10 ? '0' : '') + n;
function nightsOf(start, end) {
  const out = [];
  const s = typeof start === 'string' ? start.slice(0, 10) : '';
  const e = typeof end === 'string' ? end.slice(0, 10) : '';
  if (!YMD_RE.test(s) || !YMD_RE.test(e)) return out;
  if (!(s < e)) return out;
  // Same keys as stepping with addDays() (the first night is `s` verbatim,
  // every later one the normalized next calendar day), but with integer
  // y/m/d arithmetic instead of a parse + Date + toISOString per night.
  // Years outside 1000–9000 (Date.UTC maps 0–99 to 19xx; 4-digit padding;
  // overflow past 9999) keep the original Date-based stepping.
  const d0 = parseYMD(s);
  let y = d0.getUTCFullYear();
  if (y < 1000 || y > 9000) {
    for (let cur = s; cur < e && out.length < MAX_SPAN_NIGHTS; cur = addDays(cur, 1)) out.push(cur);
    return out;
  }
  let m = d0.getUTCMonth() + 1, d = d0.getUTCDate();
  let dim = daysInMonth(y, m);
  out.push(s);
  while (out.length < MAX_SPAN_NIGHTS) {
    if (++d > dim) { d = 1; if (++m > 12) { m = 1; y++; } dim = daysInMonth(y, m); }
    const cur = `${y}-${_p2(m)}-${_p2(d)}`;
    if (!(cur < e)) break;
    out.push(cur);
  }
  return out;
}
// Local calendar date — the UTC date is still "yesterday" for the first hours
// after local midnight in Cyprus (feed started a day early, confirmedAt
// stamped a day early).
function todayStr()  { return todayYmd(); }
function thisMonth() { return todayStr().slice(0, 7); }
function daysInMonth(year, month1) { return new Date(Date.UTC(year, month1, 0)).getUTCDate(); }

// ── Booking → per-night rate extraction ──────────────────────────────────────
// A reservation earns `avgNight` for each night from check-in (inclusive) to
// check-out (exclusive). We prefer the rate excluding the cleaning fee so the
// nightly price reflects what a guest is charged per night.
function checkInOf(p)  { return p.airbnbCheckIn  || p.checkIn  || ''; }
function checkOutOf(p) { return p.airbnbCheckOut || p.checkOut || ''; }

function avgNightOf(p) {
  if (p.avgNightExclCleaning != null) return p.avgNightExclCleaning;
  if (p.avgNightlyRate != null)       return p.avgNightlyRate;
  const ci = checkInOf(p), co = checkOutOf(p);
  const n = p.airbnbNights || (ci && co ? Math.max(0, Math.round((parseYMD(co) - parseYMD(ci)) / 86400000)) : 0);
  if (n > 0 && p.amount) return p.amount / n;
  return null;
}

// ADR = total payout per night (cleaning fee amortised in). Used for pricing benchmarks.
function adrNightOf(p) {
  const ci = checkInOf(p), co = checkOutOf(p);
  const n = p.airbnbNights || (ci && co ? Math.max(0, Math.round((parseYMD(co) - parseYMD(ci)) / 86400000)) : 0);
  if (n > 0 && p.amount) return p.amount / n;
  if (p.avgNightlyRate != null) return p.avgNightlyRate;
  return null;
}

// Two bookings on the same property "overlap" if their stay ranges share any
// night — half-open interval overlap, consistent with the check-in-inclusive,
// check-out-exclusive convention used everywhere else in this file.
function staysOverlap(ci1, co1, ci2, co2) {
  return !!(ci1 && co1 && ci2 && co2 && ci1 < co2 && ci2 < co1);
}

// Build date → { rate, currency, label } for every historic night of an STR property.
//
// A single real-world reservation can end up as more than one payment record
// here — e.g. two "pending" records for the same confirmationCode already
// coexisted (a past import matched pending records by a single code→record
// lookup, so when more than one shared a code the lookup could only ever see
// one of them, leaving the other to keep being recreated/re-touched on every
// later import instead of converging into one). Both then carry the same
// confirmationCode and overlapping dates. These are NOT separate money —
// they're competing snapshots of the exact same reservation — so summing
// them (as this used to do) produces a different, still-wrong number rather
// than a merge. Keep the one with the larger amount: a spuriously-shrunk
// duplicate can never outrank the real total by claiming to be bigger, so
// this can't be gamed into hiding the true figure.
// Memoized per property until a payments edit, sync or db swap (derivedCache) —
// the STR Daily Rates view needs it several times per rerender (calendar,
// analysis, gap banner) and the sidebar badge (countUnresolvedGapNights) on
// every edit. Callers only read the returned Map and its values.
const _histCache = derivedCache(['payments']);
function historicNightMap(propertyId) {
  return memoGet(_histCache(), propertyId, () => buildHistoricNightMap(propertyId));
}

const feesFor = propertyId => propertyFeeSettings(state.db.settings?.airbnb, byId('properties', propertyId));

function buildHistoricNightMap(propertyId) {
  const map = new Map();
  const rawBookings = combineInstalments(paymentsOfProperty(propertyId).filter(p =>
    p.stream === 'short_term_rental' &&
    p.status !== 'materialized' &&          // materialized duplicates a paid record
    checkInOf(p) && checkOutOf(p) &&
    isReservationNight(p)
  ));

  const bookings = [];
  const byCode = new Map(); // confirmationCode -> chosen booking so far
  const slotOf = new Map(); // booking entry -> its index in `bookings`
  for (const p of rawBookings) {
    const code = p.confirmationCode;
    const ci = checkInOf(p), co = checkOutOf(p);
    const prior = code ? byCode.get(code) : null;
    if (prior && staysOverlap(prior._ci, prior._co, ci, co)) {
      if ((p.amount ?? 0) > (prior.amount ?? 0)) {
        const entry = { ...p, _ci: ci, _co: co };
        const slot = slotOf.get(prior);
        bookings[slot] = entry;
        slotOf.set(entry, slot);
        byCode.set(code, entry);
      }
      continue;
    }
    const entry = { ...p, _ci: ci, _co: co };
    if (code) byCode.set(code, entry);
    slotOf.set(entry, bookings.length);
    bookings.push(entry);
  }

  // A manual/off-platform payment entered against the same stay dates (e.g. a
  // placeholder logged before the Airbnb CSV was imported) has no
  // confirmationCode to merge on above, so it can still collide with the real
  // Airbnb record on shared nights. Processing Airbnb-sourced bookings last
  // means they always win that per-night overwrite below, instead of
  // whichever happened to load later from storage.
  bookings.sort((a, b) => (a.source === 'airbnb' ? 1 : 0) - (b.source === 'airbnb' ? 1 : 0));

  // Money taken back after booking sits in separate adjustment rows (negative,
  // same confirmation code). It is money, not price, so it never lowers the
  // nightly rate; a stay refunded in full teaches no price at all. A stay other reservations now overlap was cut short
  // and rebooked: its real nights are unknown, so it isn't learnt from (and goes
  // first, so the new bookings win those nights).
  const deductions = new Map();
  for (const p of paymentsOfProperty(propertyId)) {
    if (!p.confirmationCode || !(p.amount < 0) || p.status === 'materialized' || isReservationNight(p)) continue;
    (deductions.get(p.confirmationCode) || deductions.set(p.confirmationCode, []).get(p.confirmationCode)).push(p);
  }
  const cutShort = new Set(bookings.filter(b => deductions.has(b.confirmationCode) &&
    bookings.some(o => o.confirmationCode !== b.confirmationCode && o.source === 'airbnb' && staysOverlap(b._ci, b._co, o._ci, o._co))));
  bookings.sort((a, b) => (cutShort.has(b) ? 1 : 0) - (cutShort.has(a) ? 1 : 0));

  const fs = feesFor(propertyId);
  for (const booking of bookings) {
    const ci = booking._ci, co = booking._co;
    const taken = deductions.get(booking.confirmationCode);
    const p = booking;
    // nothing left after refunds: still a booked night, but no price to learn
    const refunded = taken && !(airbnbRatePerNight(netOfDeductions(booking, taken),
      Math.max(1, Math.round((parseYMD(co) - parseYMD(ci)) / 86400000)), fs) > 0);
    const nights = Math.max(0, Math.round((parseYMD(co) - parseYMD(ci)) / 86400000)) || p.airbnbNights;
    // The booking's AIRBNB DAILY RATE in today's host-only terms, excl.
    // cleaning (js/core/airbnb-fees.js): old split-fee bookings × (1 + guest
    // fee) — what their guests paid per night — new host-only ones as they
    // are, so both blend on one scale. Recomputed from the import's figures;
    // the cached avgNightExclCleaning/avgNightlyRate only when amount itself
    // is missing.
    const rate = nights > 0 && p.amount != null ? airbnbRatePerNight(p, nights, fs) : avgNightOf(p);
    const feeModel = bookingFeeModel(p);
    const feeRate = bookingFeeRate(p, fs);
    if (rate == null || rate <= 0) continue;
    const cleaningPerNight = nights > 0 ? (Number(p.airbnbCleaningFee) || 0) / nights : 0;
    const adr  = nights > 0 && p.amount != null ? rate + cleaningPerNight : (adrNightOf(p) || rate);
    const payout = payoutPerNight(p, nights, fs);
    const gross = feeModel ? (Number(p.airbnbGrossEarnings) > 0 ? Number(p.airbnbGrossEarnings) : p.amount / (1 - feeRate)) : (p.amount ?? null);
    // Recommendations learn from Airbnb bookings only (a direct booking's
    // price is the discounted website price, which would pull the rate
    // down), and count last-minute ones — often priced down to fill the
    // night — at reduced weight.
    const lead = leadDays(p.airbnbBookingDate, ci);
    const learnW = feeModel && !refunded && !cutShort.has(booking) ? (isLastMinute(lead) ? LAST_MINUTE_WEIGHT : 1) * (nights >= LONG_STAY_NIGHTS ? LONG_STAY_WEIGHT : 1) : 0;
    const guest = p.guestName || (p.notes || '').split(' · ')[0] || '';
    for (const cur of nightsOf(ci, co)) {
      map.set(cur, {
        rate, adr, payout, gross, learnW, lead,
        // weekday-equivalent rate: weekend nights back to the weekday level
        base: rate / weekendFactor(cur, fs),
        currency: p.currency || 'EUR',
        label: guest,
        code: p.confirmationCode || '',
        nights,
        amount: p.amount ?? null,
        cleaningFee: p.airbnbCleaningFee ?? null,
        feeModel, feeRate,
        bookingDate: p.airbnbBookingDate || '',
        checkIn: ci, checkOut: co
      });
    }
  }
  return map;
}

// ── Suggestion engine ─────────────────────────────────────────────────────────
// Last year's same month, raised by the apartment's yearly growth
// (js/core/pricing-model.js). Older years only fill in a thin last year; nights
// already booked in the target month take over once there are enough.
function buildSuggester(histMap, prop = null) {
  const byYearMonth = new Map();
  const all = [];
  const fs = propertyFeeSettings(state.db.settings?.airbnb, prop);
  const learnFrom = state.db.settings?.airbnb?.fixedPrices === true ? finishedNights(histMap, thisMonth()) : histMap;
  for (const [date, info] of learnFrom) {
    if (!(info.learnW > 0)) continue;           // direct bookings aren't learnt from
    const ym = date.slice(0, 7);
    const wf = weekendFactor(date, fs);
    const entry = {
      date, rate: info.rate, adr: info.adr || info.rate,
      // weekday-equivalent values the blend averages (weekend uplift re-applied per target night)
      base: info.base ?? info.rate / wf, adrBase: (info.adr || info.rate) / wf,
      w: info.learnW, lead: info.lead,
      checkIn: info.checkIn || '', checkOut: info.checkOut || '',
      code: info.code || '', label: info.label || '',
      feeModel: info.feeModel || null, bookingDate: info.bookingDate || ''
    };
    (byYearMonth.get(ym) || byYearMonth.set(ym, []).get(ym)).push(entry);
    all.push(entry);
  }
  const growth = growthFor(prop, fs.growthPct, all, todayStr());
  const cnt    = arr => arr.reduce((s, r) => s + r.w, 0);
  const avg    = arr => arr.reduce((s, r) => s + r.base * r.w, 0) / cnt(arr);
  const avgADR = arr => arr.reduce((s, r) => s + r.adrBase * r.w, 0) / cnt(arr);

  // suggest() runs for every open night of a month/feed (365 per feed), but the
  // pools depend only on (year, month), so each is computed once.
  const monthPoolMemo = new Map(); // `${yr}|${mo}` -> chosen pools, newest first
  const monthPools = (yr, mo, moName) => {
    const key = `${yr}|${mo}`;
    let chosen = monthPoolMemo.get(key);
    if (!chosen) {
      const pools = [];
      for (const [ym2, entries] of byYearMonth) {
        if (ym2.slice(5, 7) !== mo) continue;
        const yr2 = ym2.slice(0, 4);
        const yearsAgo = Number(yr) - Number(yr2);
        if (yearsAgo >= 0) pools.push({ yr2, yearsAgo, entries, label: `${moName} ${yr2}` });
      }
      pools.sort((a, b) => a.yearsAgo - b.yearsAgo);
      chosen = selectPools(pools, growth.pct);
      monthPoolMemo.set(key, chosen);
    }
    return chosen;
  };
  const cyContextMemo = new Map(); // ym -> context | null
  const cyContext = (yr, ym) => {
    if (!cyContextMemo.has(ym)) {
      let ctx = null;
      const cyOther = [];
      for (const [ym2, entries] of byYearMonth) {
        if (ym2.slice(0, 4) === yr && ym2 !== ym) cyOther.push(...entries);
      }
      if (cyOther.length) {
        const cyMonths = [...new Set(cyOther.map(e => MONTHS[Number(e.date.slice(5, 7)) - 1]))];
        ctx = { nights: cyOther.length, avgRate: avg(cyOther),
          avgADR: avgADR(cyOther), months: cyMonths.join(', ') };
      }
      cyContextMemo.set(ym, ctx);
    }
    const ctx = cyContextMemo.get(ym);
    return ctx ? { ...ctx } : null;
  };

  return function suggest(date) {
    const ym     = date.slice(0, 7);
    const mo     = date.slice(5, 7);
    const moName = MONTHS[Number(mo) - 1];
    const yr     = ym.slice(0, 4);
    const ymArr  = byYearMonth.get(ym) || [];

    // Current-year context from other months (reference only — not part of blend).
    const currentYearContext = !ymArr.length ? cyContext(yr, ym) : null;

    let pools = monthPools(yr, mo, moName).map(p => ({ ...p }));
    if (!pools.length && all.length)
      pools = [{ label: 'overall history', entries: all, weight: 1, n: cnt(all), rate: avg(all), adr: avgADR(all) }];
    if (!pools.length) return null;

    let totalW = 0, rateSum = 0, adrSum = 0;
    for (const pool of pools) {
      const w = pool.n * pool.weight;
      rateSum += pool.rate * w; adrSum += pool.adr * w; totalW += w;
    }
    const wfDate      = weekendFactor(date, fs);
    const weekdayRate = rateSum / totalW;
    const blendedRate = weekdayRate * wfDate;
    const blendedADR  = (adrSum / totalW) * wfDate;
    const effectiveN  = Math.round(pools.reduce((a, p) => a + p.n, 0));
    const confidence  = effectiveN >= 15 ? 'high' : effectiveN >= 5 ? 'medium' : 'low';

    const basis = pools.map(p => `${p.label} (${p.entries.length} night${p.entries.length !== 1 ? 's' : ''})`).join(' + ');
    const fallbackReason = !ymArr.length ? `No ${moName} ${yr} bookings yet` : null;

    // Plain-language reasoning.
    const priors = pools.filter(p => p.yearsAgo > 0).map(p => `${p.label} (${p.entries.length} nights)`).join(' and ');
    const grown = priors && growth.pct ? `, raised ${growth.pct}% per year` : '';
    const why = ymArr.length
      ? (priors ? `${moName} ${yr} has only ${ymArr.length} night(s) booked, so it is blended with ${priors}${grown}.`
                : `${moName} ${yr} has ${ymArr.length} nights booked — used on their own.`)
      : (priors ? `No ${moName} ${yr} bookings yet: based on ${priors}${grown}.`
                : 'No history for this month — using the overall property average.');

    return {
      rate: blendedRate, adr: blendedADR, weekdayRate,
      weekendUpliftPct: wfDate > 1 ? fs.weekendUpliftPct : 0,
      growthPct: priors ? growth.pct : 0, growth,
      basis, confidence, effectiveN, confidenceNote: buildConfidenceNote(effectiveN, confidence), why,
      pools, sources: pools.flatMap(p => p.entries),
      fallbackReason, currentYearContext
    };
  };
}

// ── Pricing strategy layer ──────────────────────────────────────────────────
// The history-based suggestion, adjusted by the pricing strategy that applies
// (month → property → global; js/core/pricing-strategy.js). Same shape as
// buildSuggester's result, with `rate` adjusted and the unadjusted rate kept
// as `historyRate`, plus `strategy` ({ strategy, source, as, pct, lmPct, note }).
function buildPricedSuggester(propertyId, histMap) {
  const base = buildSuggester(histMap, byId('properties', propertyId));
  const ss = strategySettings(state.db.settings?.airbnb);
  const prop = byId('properties', propertyId);
  const today = todayStr();
  const lm = lastMinuteDrop(histMap);
  const af = state.db.settings?.airbnb || {};
  const gapPct = af.gapNightPct != null && af.gapNightPct !== '' ? Number(af.gapNightPct) : GAP_DEFAULTS.pct;
  const gapMax = af.gapNightMax != null && af.gapNightMax !== '' ? Number(af.gapNightMax) : GAP_DEFAULTS.maxLen;
  const specials = Array.isArray(af.specialDates) ? af.specialDates : [];
  const minRate = Number(prop?.minRate) > 0 ? Number(prop.minRate) : null;
  const maxRate = Number(prop?.maxRate) > 0 ? Number(prop.maxRate) : null;
  let unavailable = null;   // booked or closed nights, for gap nights (built on first use)
  const paceMemo = new Map();
  const paceOf = ym => {
    if (!paceMemo.has(ym)) paceMemo.set(ym, monthPace(propertyId, ym, histMap, today));
    return paceMemo.get(ym);
  };
  return function suggest(date) {
    const s = base(date);
    if (!s) return s;
    const ym = date.slice(0, 7);
    const r = resolveStrategy(ss, prop, ym);
    const eff = strategyEffect({ ss, r, pace: r.strategy === 'auto' ? paceOf(ym) : null,
      daysAway: date >= today ? Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 864e5) : null,
      measuredLmPct: lm?.pct ?? null, monthName: MONTHS[Number(date.slice(5, 7)) - 1] });
    // Then special dates and gap nights, and finally the property's price limits.
    let rate = s.rate * eff.factor;
    const extras = [];
    const sp = specialDateFor(date, specials);
    if (sp) { rate *= 1 + sp.pct / 100; extras.push(`${sp.label} ${sp.pct > 0 ? '+' : '−'}${Math.abs(sp.pct)}%`); }
    if (!ss.fixed && gapPct > 0 && gapMax > 0 && date >= today) {
      if (!unavailable) unavailable = new Set([...histMap.keys(), ...blockedDateSet(propertyId)]);
      const run = gapRunLength(date, unavailable, gapMax);
      if (run) { rate *= 1 - gapPct / 100; extras.push(`Gap night −${gapPct}% (${run}-night gap between bookings)`); }
    }
    const adj = adjustFor(prop, ym).pct;
    if (adj) { rate *= 1 + adj / 100; extras.push(`Your change ${adj > 0 ? '+' : '−'}${Math.abs(adj)}%`); }
    const c = clampRate(rate, minRate, maxRate);
    const listRate = clampRate(s.rate * (1 + eff.pct / 100) * (sp ? 1 + sp.pct / 100 : 1) * (1 + adj / 100), minRate, maxRate).rate;
    if (c.capped) extras.push(c.capped === 'min' ? `Kept at your minimum ${Math.round(minRate)}` : `Kept at your maximum ${Math.round(maxRate)}`);
    return { ...s, historyRate: s.rate, listRate, special: sp?.label || null, rate: c.rate, adr: s.adr * (c.rate / s.rate),
      strategy: { ...eff, strategy: r.strategy, source: r.source }, extras, capped: c.capped };
  };
}

// The rate STR Daily Rates suggests for a night (the Airbnb daily rate, in the
// property's currency) — for STR Performance, so its targets match this page.
// Future nights get the full pricing (strategy, special dates, gap nights,
// limits); past nights the history-based rate, as there's nothing left to price.
export function strSuggestedRateFn(propertyId) {
  const suggest = buildPricedSuggester(propertyId, historicNightMap(propertyId));
  const today = todayStr();
  return date => {
    const s = suggest(date);
    if (!s) return null;
    return date < today ? s.historyRate : s.rate;
  };
}

// Booking pace for one month of a property (for Auto):
//   curOcc  — % of the month's open nights booked on Airbnb now (imported
//             reservations + Airbnb calendar reservations; your closures and
//             direct bookings aren't open nights);
//   lyOcc   — % of the same month last year already booked on Airbnb by the
//             same day last year (by booking date);
//   lyFinal — % of that month last year that ended up booked.
// lyOcc/lyFinal are null without last year's Airbnb booking dates.
function monthPace(propertyId, ym, histMap, today = todayStr()) {
  const [y, m] = ym.split('-').map(Number);
  const dim = daysInMonth(y, m);
  const blocks = classifyBlockedDates(propertyId);
  let booked = 0, closed = 0;
  for (let d = 1; d <= dim; d++) {
    const date = `${ym}-${String(d).padStart(2, '0')}`;
    const b = blocks.get(date);
    const h = histMap.get(date);
    // Airbnb nights only, like last year's side (direct bookings have no
    // booking date there) — a direct booking's night isn't an open one.
    if ((h && h.feeModel) || (!h && b?.type === 'reserved')) booked++;
    else if (h || b) closed++;
  }
  const open = dim - closed;
  const curOcc = open > 0 ? booked / open * 100 : 0;
  // Mostly closed (e.g. beyond Airbnb's booking window): too few open nights to judge pace.
  if (open < dim / 2) return { curOcc, lyOcc: null, lyFinal: null, reason: 'mostly closed this month' };
  const lyYm = `${y - 1}-${String(m).padStart(2, '0')}`;
  const lyToday = `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;
  let lyBooked = 0, lyAll = 0, lyDated = 0;
  for (const [date, info] of histMap) {
    if (date.slice(0, 7) !== lyYm) continue;
    lyAll++;
    if (info.feeModel && info.bookingDate) { lyDated++; if (info.bookingDate.slice(0, 10) <= lyToday) lyBooked++; }
  }
  const lyDim = daysInMonth(y - 1, m);
  if (!lyDated) return { curOcc, lyOcc: null, lyFinal: null };
  return { curOcc, lyOcc: lyBooked / lyDim * 100, lyFinal: lyAll / lyDim * 100 };
}

function buildConfidenceNote(effectiveN, confidence) {
  if (confidence === 'high') return `${effectiveN} weighted nights of history — a solid base`;
  if (confidence === 'medium') return `${effectiveN} weighted nights of history — moderate confidence`;
  return 'Very little data — treat as rough estimate only';
}

// ── Monthly stats (for trend chart + insights) ───────────────────────────────
// Both helpers below read from historicNightMap — the deduplicated per-night
// view (duplicate records of one reservation merged, Airbnb winning shared
// nights) — so a night is counted at most once and occupancy can't exceed
// 100%. Iterating raw payments (as these used to) double-counted duplicates.
function buildMonthlyStats(propertyId, anchor, numMonths = 12, histMap = historicNightMap(propertyId)) {
  const months = [];
  let cur = anchor;
  for (let i = 0; i < numMonths; i++) { months.unshift(cur); cur = shiftMonth(cur, -1); }

  const byMo = new Map();
  for (const [d, info] of histMap) {
    const mo = d.slice(0, 7);
    if (!byMo.has(mo)) byMo.set(mo, { adrSum: 0, netSum: 0, nights: 0 });
    const b = byMo.get(mo);
    b.adrSum += (info.adr || info.rate || 0); b.netSum += (info.rate || info.adr || 0); b.nights++;
  }
  return months.map(mo => {
    const [y, m] = mo.split('-').map(Number);
    const dim = daysInMonth(y, m);
    const b = byMo.get(mo) || { adrSum: 0, netSum: 0, nights: 0 };
    return {
      month: mo,
      adr:     b.nights ? b.adrSum / b.nights : null,
      netRate: b.nights ? b.netSum / b.nights : null,
      nights: b.nights, days: dim,
      occ: Math.min(100, Math.round((b.nights / dim) * 100))
    };
  });
}

// ── Occupancy × ADR by year (for a given calendar month) ─────────────────────
// Returns one row per year that has bookings in that month.
function buildOccupancyByYear(propertyId, month1, histMap = historicNightMap(propertyId), year = null) {
  const mo = String(month1).padStart(2, '0');
  const byYear = new Map();
  for (const [d, info] of histMap) {
    if (d.slice(5, 7) !== mo) continue;
    const yr = d.slice(0, 4);
    if (!byYear.has(yr)) byYear.set(yr, { adrSum: 0, netSum: 0, nights: 0 });
    const b = byYear.get(yr);
    b.nights++; b.adrSum += (info.adr || info.rate || 0); b.netSum += (info.rate || info.adr || 0);
  }
  // The year being looked at is listed even before it has a booking.
  if (year && byYear.size && !byYear.has(String(year))) byYear.set(String(year), { adrSum: 0, netSum: 0, nights: 0 });
  return [...byYear.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([yr, b]) => ({
      year: yr,
      nights: b.nights,
      total: daysInMonth(Number(yr), month1),
      occ: Math.min(1, b.nights / daysInMonth(Number(yr), month1)),
      adr: b.nights ? b.adrSum / b.nights : null,
      net: b.nights ? b.netSum / b.nights : null,
      revenue: b.nights ? b.adrSum : null   // sum of ADR×nights = total ADR revenue
    }));
}

// Year-over-year comparison table — replaces the two separate SVG bar charts with
// a clean HTML/CSS table: one row per year, columns for occupancy (with progress bar),
// ADR, revenue, and nights. Insight strip below shows the ADR→revenue relationship.
function renderYearComparisonTable(data, month1, ccy) {
  const wrap = el('div', { style: 'margin-bottom:16px' });
  if (!data.length) {
    wrap.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted)' }, 'No historical data yet.'));
    return wrap;
  }

  const fmt    = v => formatMoney(v, ccy, { maxFrac: 0 });
  const pct    = v => `${Math.round(v * 100)}%`;
  const today  = todayStr();
  const curYr  = today.slice(0, 4);
  const curMo  = today.slice(5, 7);
  const mo1Str = String(month1).padStart(2, '0');
  const maxRev = Math.max(...data.map(d => d.revenue || 0), 1);

  // Header
  const hdr = el('div', { class: 'str-yr', style: `padding:0 10px 6px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--text-muted)` });
  for (const h of ['Year', 'Booked', 'ADR', 'Revenue', 'Nights']) hdr.appendChild(el('div', {}, h));
  wrap.appendChild(hdr);

  // Data rows
  data.forEach(d => {
    const isPartial = d.year === curYr && mo1Str === curMo;
    const isBestRev = d.revenue === maxRev;
    const occColor  = d.occ >= 0.8 ? '#10b981' : d.occ >= 0.5 ? '#6366f1' : '#f59e0b';
    const rowBg     = d.year === curYr ? 'background:rgba(99,102,241,0.06);' : '';
    const muted     = isPartial ? 'opacity:0.7;' : '';

    const row = el('div', { class: 'str-yr', style: `padding:7px 10px;border-radius:6px;margin-bottom:3px;${rowBg}${muted}` });

    // Year
    row.appendChild(el('div', { style: `font-size:13px;font-weight:${d.year === curYr ? '700' : '500'};color:var(--text)` },
      d.year + (isPartial ? '*' : '')));

    // Occupancy + progress bar
    const occWrap = el('div', { style: 'display:flex;align-items:center;gap:6px' });
    const track = el('div', { style: 'flex:1;height:6px;border-radius:3px;background:var(--border);overflow:hidden' });
    const fill  = el('div', { style: `height:6px;border-radius:3px;background:${occColor};width:${Math.min(100, Math.round(d.occ * 100))}%` });
    track.appendChild(fill);
    occWrap.appendChild(track);
    occWrap.appendChild(el('div', { style: 'font-size:12px;font-weight:600;color:var(--text);min-width:36px;text-align:right' },
      pct(d.occ) + (isPartial ? '*' : '')));
    row.appendChild(occWrap);

    // ADR
    row.appendChild(el('div', { style: 'font-size:13px;font-weight:700;color:#f59e0b' },
      d.adr ? fmt(d.adr) : '—'));

    // Revenue
    row.appendChild(el('div', { style: `font-size:13px;font-weight:700;color:${isBestRev ? '#10b981' : 'var(--text)'}` },
      d.revenue ? fmt(d.revenue) + (isPartial ? '*' : '') : '—'));

    // Nights
    row.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted)' },
      isPartial ? `${d.nights}/${d.total}` : `${d.nights}`));

    wrap.appendChild(row);
  });

  // Insight strip — last two years
  const active = data.filter(d => d.revenue);
  if (active.length >= 2) {
    const prev    = active[active.length - 2];
    const curr    = active[active.length - 1];
    const adrDiff = (curr.adr || 0) - (prev.adr || 0);
    const revDiff = (curr.revenue || 0) - (prev.revenue || 0);
    const occDiff = curr.occ - prev.occ;
    const revPct  = prev.revenue ? Math.round(Math.abs(revDiff) / prev.revenue * 100) : null;
    const isPartialCurr = curr.year === curYr && mo1Str === curMo;
    const tag = isPartialCurr ? ` (${curr.year} partial)` : '';
    const insights = [];

    insights.push(
      `${prev.year}→${curr.year}${tag}: ADR ${adrDiff >= 0 ? '↑' : '↓'} ${fmt(Math.abs(adrDiff))}` +
      ` · Occ ${occDiff >= 0 ? '↑' : '↓'} ${Math.round(Math.abs(occDiff) * 100)}pp` +
      ` · Revenue ${revDiff >= 0 ? '↑' : '↓'} ${fmt(Math.abs(revDiff))}${revPct != null ? ` (${revPct}%)` : ''}`
    );
    if      (adrDiff > 0 && revDiff < 0) insights.push('Higher ADR reduced total revenue — the occupancy drop more than offset the rate increase');
    else if (adrDiff > 0 && revDiff > 0) insights.push('Higher ADR grew total revenue — demand held despite the rate increase');
    else if (adrDiff < 0 && revDiff > 0) insights.push('Lower ADR boosted revenue — more nights booked outweighed the rate cut');
    else if (adrDiff < 0 && revDiff < 0) insights.push('Lower ADR did not recover revenue — occupancy lift was insufficient');

    const strip = el('div', { style: 'font-size:12px;color:var(--text-muted);margin-top:8px;line-height:1.7;border-top:1px solid var(--border);padding-top:8px' });
    for (const ins of insights) strip.appendChild(el('div', {}, `· ${ins}`));
    wrap.appendChild(strip);
  }

  const partialEntry = data.find(d => d.year === curYr && mo1Str === curMo);
  if (partialEntry)
    wrap.appendChild(el('div', { style: 'font-size:10px;color:var(--text-muted);margin-top:4px' },
      `* ${curYr} is partial — ${partialEntry.nights} of ${partialEntry.total} nights booked so far`));

  return wrap;
}

// Recommended target = the model's weekday rate for that month (same history
// and growth as the daily suggestions, before strategy and limits). Weekends
// get the uplift wherever the rate is applied.
function computeRecommendedADR(propertyId, month1, histMap = historicNightMap(propertyId), year = null) {
  const y = year || Number(todayStr().slice(0, 4));
  const s = buildSuggester(histMap, byId('properties', propertyId))(`${y}-${String(month1).padStart(2, '0')}-15`);
  const adj = adjustFor(byId('properties', propertyId), `${y}-${String(month1).padStart(2, '0')}`).pct;
  return s ? Math.round(s.weekdayRate * (1 + adj / 100)) : null;
}

// Says whether a proposed rate includes a yearly growth uplift, and why.
function growthText(pct, growth) {
  if (!pct) return 'no growth uplift';
  const why = growth?.source === 'measured' ? `measured over ${growth.months} months` : growth?.source === 'property' ? 'set for this property' : 'from Settings';
  return `includes ${pct > 0 ? '+' : ''}${pct}% yearly growth on past years (${why})`;
}

// How much lower last-minute Airbnb bookings (booked < LAST_MINUTE_DAYS days
// ahead) went than ones booked earlier for the same month — paired by
// year-month so the season doesn't skew it. pct > 0 = cheaper.
function lastMinuteDrop(histMap) {
  const byYm = new Map();
  for (const [d, info] of histMap) {
    if (!(info.learnW > 0) || info.lead == null) continue;
    const ym = d.slice(0, 7);
    if (!byYm.has(ym)) byYm.set(ym, { lm: 0, lmN: 0, adv: 0, advN: 0 });
    const b = byYm.get(ym);
    if (isLastMinute(info.lead)) { b.lm += info.base; b.lmN++; } else { b.adv += info.base; b.advN++; }
  }
  let ratioSum = 0, nights = 0;
  for (const b of byYm.values()) {
    if (!b.lmN || !b.advN) continue;
    ratioSum += (b.lm / b.lmN) / (b.adv / b.advN) * b.lmN; nights += b.lmN;
  }
  return nights ? { pct: Math.round((1 - ratioSum / nights) * 100), nights } : null;
}

function getConfirmedTarget(propertyId, month) {
  const t = (state.db.strRateTargets || []).find(t =>
    t.propertyId === propertyId && t.month === month && !t.deletedAt
  ) || null;
  // On the Airbnb-rate scale (targets confirmed before the fee change were
  // payouts — targetBase converts them without rewriting them). It's the
  // WEEKDAY rate: weekend nights get the uplift (weekendFactor).
  return t ? { ...t, targetADR: Math.round(targetBase(t, feeSettings(state.db.settings?.airbnb))), basis: 'airbnb_rate' } : null;
}

// ── iCal blocks (external reserved/blocked days) ─────────────────────────────
function calendarFor(propertyId) {
  return (state.db.strCalendars || []).find(c => c.propertyId === propertyId && !c.deletedAt) || null;
}

// Set of date strings covered by any imported block (DTEND is exclusive).
function blockedDateSet(propertyId) {
  const set = new Set();
  for (const a of manualClosures(propertyId)) for (const cur of nightsOf(a.start, a.end)) set.add(cur);
  const cal = calendarFor(propertyId);
  if (!cal) return set;
  for (const b of cal.blocks || []) {
    if (!b.start || !b.end) continue;
    for (const cur of nightsOf(b.start, b.end)) set.add(cur);
  }
  return set;
}

// Airbnb marks every night past the listing's availability window ("dates up
// to N months ahead") as "Not available". Closed nights from that date on are
// Airbnb's, not yours, so they're never asked about. N is set in Settings →
// Airbnb (availabilityWindowMonths, default AVAILABILITY_WINDOW_MONTHS).
const AVAILABILITY_WINDOW_MONTHS = 9;
function availabilityWindowStart(today = todayStr()) {
  const n = Number(state.db.settings?.airbnb?.availabilityWindowMonths);
  return addMonthsYmd(today, n > 0 ? n : AVAILABILITY_WINDOW_MONTHS);
}

// Closures you add yourself for nights Airbnb shows as open (e.g. a past
// renovation from before the calendar was synced). Stored with the block
// reasons in strBlockAnnotations (manual: true, a 'manual:' uid, end
// exclusive like an iCal block).
function manualClosures(propertyId) {
  return listActive('strBlockAnnotations').filter(a => a.manual && a.propertyId === propertyId && a.start && a.end && a.end > a.start);
}

// ── Calendar ↔ Payment reconciliation ─────────────────────────────────────────
// The Airbnb iCal feed and Payments are two independent, asynchronously-updated
// sources: a "Reserved" block can show up on the calendar well before (or,
// occasionally, without ever) a matching paid/pending payment gets recorded.
// This surfaces that gap instead of letting it go unnoticed. Nights the owner
// closed ("Not available") are listed too: a closure can hide a booking taken
// off-platform, so every one needs a reason (or a payment) to be accounted for.

const GAP_REASONS = [
  { value: 'off_platform',    label: 'Off-platform booking' },
  { value: 'maintenance',     label: 'Maintenance / repairs' },
  { value: 'personal_stay',   label: 'Personal stay' },
  { value: 'closed',          label: 'Closed / not available' },
  { value: 'payment_pending', label: 'Guest stay — payment pending' },
  { value: 'other',           label: 'Other' }
];
const GAP_REASON_LABEL = new Map(GAP_REASONS.map(r => [r.value, r.label]));

// Indexed property → uid → FIRST matching annotation (same pick as a linear
// .find), rebuilt whenever the data changes.
const _annCache = derivedCache(['strBlockAnnotations']);
function getBlockAnnotation(propertyId, uid) {
  const idx = memoGet(_annCache(), 'idx', () => {
    const m = new Map();
    for (const a of listActive('strBlockAnnotations')) {
      let byUid = m.get(a.propertyId);
      if (!byUid) { byUid = new Map(); m.set(a.propertyId, byUid); }
      if (!byUid.has(a.uid)) byUid.set(a.uid, a);
    }
    return m;
  });
  return idx.get(propertyId)?.get(uid) || null;
}

// Per-date classification of every iCal block, for calendar rendering: 'owner'
// (closed/unavailable, never expects a payment) or 'reserved' (a guest
// booking — should eventually have a matching payment), plus that block's
// annotation if one has been assigned (either type can carry one), and
// 'manual' for a closure you added on nights the calendar shows as open.
function classifyBlockedDates(propertyId) {
  const map = new Map();
  for (const a of manualClosures(propertyId)) {
    for (const cur of nightsOf(a.start, a.end)) map.set(cur, { type: 'manual', uid: a.uid, annotation: a });
  }
  const cal = calendarFor(propertyId);
  if (!cal) return map;
  const windowStart = availabilityWindowStart();
  for (const b of cal.blocks || []) {
    if (!b.start || !b.end || !b.uid) continue;
    const type = isOwnerBlockSummary(b.summary) ? 'owner' : 'reserved';
    const annotation = getBlockAnnotation(propertyId, b.uid);
    for (const cur of nightsOf(b.start, b.end)) {
      map.set(cur, { type: type === 'owner' && cur >= windowStart ? 'window' : type, uid: b.uid, summary: b.summary, annotation });
    }
  }
  return map;
}

// Blocks — "Reserved" and owner-closed alike — whose nights aren't fully
// covered by a paid/pending payment (historicNightMap already excludes
// payout-adjustment records, so a covered night here always means a real
// booked night). `kind` says which: a closure is resolved by a reason, or by
// recording the off-platform booking it was hiding.
function findCalendarPaymentGaps(propertyId) {
  const cal = calendarFor(propertyId);
  if (!cal) return [];
  const covered = historicNightMap(propertyId);
  const today = todayStr();
  const windowStart = availabilityWindowStart(today);
  const gaps = [];
  for (const b of cal.blocks || []) {
    if (!b.start || !b.end || !b.uid) continue;
    const owner = isOwnerBlockSummary(b.summary);
    let total = 0, missing = 0;
    for (const cur of nightsOf(b.start, b.end)) {
      if (owner && cur >= windowStart) break;   // Airbnb's availability window from here on
      total++;
      if (!covered.has(cur)) missing++;
    }
    if (missing === 0) continue;
    gaps.push({
      uid: b.uid, start: b.start, end: owner && b.end > windowStart ? windowStart : b.end,
      kind: owner ? 'owner' : 'reserved',
      nights: missing, totalNights: total,
      isPast: b.end <= today,
      annotation: getBlockAnnotation(propertyId, b.uid)
    });
  }
  return gaps.sort((a, b) => a.start.localeCompare(b.start));
}

// Total unmatched nights, across every short-term property, that haven't been
// given a reason yet. Drives the sidebar nav badge.
// Called by app.js on every edit to refresh the badge — memoized until the
// data changes (it reads properties, calendars, payments and annotations; the
// count also depends on where the availability window starts — today plus
// the window setting — so that's part of the cache key).
const _gapCountCache = derivedCache(['properties', 'strCalendars', 'payments', 'strBlockAnnotations'], () => availabilityWindowStart());
export function countUnresolvedGapNights() {
  return memoGet(_gapCountCache(), 'count', () => {
    const props = listActive('properties').filter(p => p.type === 'short_term');
    let total = 0;
    for (const p of props) {
      for (const gap of findCalendarPaymentGaps(p.id)) {
        if (!gap.annotation) total += gap.nights;
      }
    }
    return total;
  });
}

// Warning banner listing reserved and closed blocks with no matching payment for the
// selected property, so a real gap in Payments doesn't go unnoticed just
// because the two systems sync independently. Silent when clean.
// Ranges with a reason are done, so they fold away: the card is red only while
// something still needs a reason, and shrinks to one neutral line once all
// have one. "Off-platform booking" without a payment is called out, since that
// income is still missing from the books. Expanded state is kept per property
// for the session.
const _gapShowResolved = new Set();
const gapSummary = (pastRes, closedN, upcomingRes) => [
  pastRes && `${pastRes} past stay(s) with no payment`,
  closedN && `${closedN} closed range(s) without a reason`,
  upcomingRes && `${upcomingRes} upcoming reservation(s) not imported yet`
].filter(Boolean).join(' · ');

function renderGapBanner(container, propertyId, onRerender) {
  container.innerHTML = '';
  const gaps = findCalendarPaymentGaps(propertyId);
  if (!gaps.length) return;

  const unresolved = gaps.filter(g => !g.annotation);
  const resolved = gaps.filter(g => g.annotation);
  const unresolvedCount = unresolved.length;
  const offPlatform = resolved.filter(g => g.annotation.reason === 'off_platform').length;
  const showResolved = _gapShowResolved.has(propertyId);
  const toggleResolved = () => {
    if (showResolved) _gapShowResolved.delete(propertyId); else _gapShowResolved.add(propertyId);
    renderGapBanner(container, propertyId, onRerender);
  };
  const link = (text, onClick) => {
    const a = el('span', { style: 'color:var(--accent,#6366f1);cursor:pointer;text-decoration:underline;font-size:12px;white-space:nowrap' }, text);
    a.onclick = onClick;
    return a;
  };
  const offPlatformNote = offPlatform
    ? el('div', { style: 'font-size:12px;color:#d97706;margin-top:4px' },
      `${offPlatform} marked as off-platform booking but no payment recorded — use "Record Off-Platform Booking" so the income counts.`)
    : null;
  const listOf = arr => {
    const list = el('div', { style: 'display:flex;flex-direction:column;gap:8px;margin-top:10px' });
    for (const gap of arr) list.appendChild(renderGapRow(gap, propertyId, onRerender));
    return list;
  };
  const plural = (n, w) => `${n} ${w} range${n !== 1 ? 's' : ''}`;
  const titleOf = arr => {
    const nRes = arr.filter(g => g.kind === 'reserved').length, nOwn = arr.length - nRes;
    return [nRes && plural(nRes, 'reserved'), nOwn && plural(nOwn, 'closed')].filter(Boolean).join(' and ');
  };

  if (!unresolvedCount) {
    const card = el('div', { class: 'card', style: 'margin-bottom:16px;border-left:3px solid #8b5cf6' });
    const inner = el('div', { style: 'padding:10px 16px' });
    inner.appendChild(el('div', { style: 'font-size:13px;color:var(--text);display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
      el('span', { style: 'color:#8b5cf6' }, '✓'),
      el('span', {}, `${titleOf(resolved)} without a payment — all have a reason`),
      link(showResolved ? 'Hide' : 'Show', toggleResolved)));
    if (offPlatformNote) inner.appendChild(offPlatformNote);
    if (showResolved) inner.appendChild(listOf(resolved));
    card.appendChild(inner);
    container.appendChild(card);
    return;
  }

  // One line, collapsed by default (remembered in this browser): what needs
  // action — past stays with no payment, closures without a reason — apart
  // from upcoming reservations, which normally have no payment until the
  // pending payouts are imported. "Show" opens the list.
  const pastRes = unresolved.filter(g => g.kind === 'reserved' && g.isPast).length;
  const upcomingRes = unresolved.filter(g => g.kind === 'reserved' && !g.isPast).length;
  const closedN = unresolved.filter(g => g.kind === 'owner').length;
  const urgent = pastRes + closedN;
  const expanded = gapBannerExpanded();
  const color = urgent ? '#ef4444' : '#f59e0b';
  if (!expanded) {
    container.appendChild(el('button', { type: 'button', class: 'str-check', title: gapSummary(pastRes, closedN, upcomingRes),
      onClick: () => { setGapBannerExpanded(true); renderGapBanner(container, propertyId, onRerender); } },
      el('span', { style: `color:${color}` }, urgent ? '⚠ ' : '● '),
      `${unresolvedCount} thing${unresolvedCount !== 1 ? 's' : ''} to check`));
    return;
  }
  const card  = el('div', { class: 'card', style: `margin-bottom:16px;border-left:3px solid ${color}` });
  const inner = el('div', { style: 'padding:10px 16px' });
  const parts = [
    pastRes && `${pastRes} past stay${pastRes !== 1 ? 's' : ''} with no payment`,
    closedN && `${closedN} closed range${closedN !== 1 ? 's' : ''} without a reason`,
    upcomingRes && `${upcomingRes} upcoming reservation${upcomingRes !== 1 ? 's' : ''} not imported yet`
  ].filter(Boolean);
  inner.appendChild(el('div', { style: 'font-size:13px;color:var(--text);display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
    el('span', { style: `color:${color}` }, urgent ? '⚠' : '●'),
    el('span', { style: urgent ? 'font-weight:600' : '' }, parts.join(' · ')),
    link(expanded ? 'Hide' : 'Show', () => { setGapBannerExpanded(!expanded); renderGapBanner(container, propertyId, onRerender); })));
  if (offPlatformNote) inner.appendChild(offPlatformNote);
  if (expanded) {
    inner.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted);margin-top:6px' },
      'Give each a reason, or record the payment if it was a booking (off-platform, or not imported yet). Upcoming reservations clear when you import pending payouts from Airbnb.'));
    // Most urgent first: already checked out, then upcoming.
    inner.appendChild(listOf([...unresolved].sort((a, b) => (b.isPast - a.isPast) || a.start.localeCompare(b.start))));
    if (resolved.length) {
      inner.appendChild(el('div', { style: 'margin-top:10px' },
        link(showResolved ? `Hide ${resolved.length} with a reason` : `Show ${resolved.length} with a reason`, toggleResolved)));
      if (showResolved) inner.appendChild(listOf(resolved));
    }
  }
  card.appendChild(inner);
  container.appendChild(card);
}

// A one-line nudge while the old guest service fee is still the 14% default:
// the Airbnb app showed ~19% (16% + VAT) on real bookings, and it decides how
// old-fee bookings convert. Dismissable (remembered in this browser).
const FEE_REMINDER_KEY = 'bt.strGuestFeeReminder.dismissed';
function guestFeeReminder() {
  // The guest fee only matters to the rates when old prices keep what guests paid.
  if (feeSettings(state.db.settings?.airbnb).feeProtect !== 'guest') return el('div', {});
  const fs = feeSettings(state.db.settings?.airbnb);
  let dismissed = false;
  try { dismissed = localStorage.getItem(FEE_REMINDER_KEY) === '1'; } catch { /* storage blocked */ }
  if (fs.guestFeePct !== 14 || dismissed) return el('div', {});
  const box = el('div', { class: 'card', style: 'margin-bottom:16px;border-left:3px solid #f59e0b;padding:10px 16px;font-size:13px;display:flex;align-items:center;gap:10px;flex-wrap:wrap' });
  const go = el('span', { style: 'color:var(--accent,#6366f1);cursor:pointer;text-decoration:underline;font-size:12px' }, 'Open Settings');
  go.onclick = () => import('../core/router.js').then(r => r.navigate?.('settings')).catch(() => { location.hash = '#settings'; });
  const hide = el('span', { style: 'color:var(--text-muted);cursor:pointer;text-decoration:underline;font-size:12px' }, 'Dismiss');
  hide.onclick = () => { try { localStorage.setItem(FEE_REMINDER_KEY, '1'); } catch { /* storage blocked */ } box.remove(); };
  box.append(el('span', { style: 'color:#f59e0b' }, '●'),
    el('span', {}, 'Old guest service fee is set to 14%, but your Airbnb app showed about 19% (e.g. €190.53 paid on €160). Old-fee bookings convert with this — update it in Settings → Airbnb.'),
    go, hide);
  return box;
}

// Whether the no-payment banner's list is open — remembered in this browser
// only (a viewing preference), collapsed when unknown or storage is blocked.
const GAP_BANNER_KEY = 'bt.strGapBanner.expanded';
let _gapExpandedMem = false;
function gapBannerExpanded() {
  try { const v = localStorage.getItem(GAP_BANNER_KEY); if (v != null) return v === '1'; } catch { /* storage blocked */ }
  return _gapExpandedMem;
}
function setGapBannerExpanded(on) {
  _gapExpandedMem = on;
  try { localStorage.setItem(GAP_BANNER_KEY, on ? '1' : '0'); } catch { /* storage blocked */ }
}

function renderGapRow(gap, propertyId, onRerender) {
  const severity = gap.annotation ? 'resolved' : (gap.isPast ? 'urgent' : 'pending');
  const barColor = severity === 'urgent' ? '#ef4444' : severity === 'pending' ? '#f59e0b' : '#8b5cf6';
  const row = el('div', { style: `border-left:3px solid ${barColor};background:rgba(0,0,0,0.03);border-radius:6px;padding:10px 12px` });
  row.dataset.gapUid = gap.uid;

  const nightsLabel = gap.nights === gap.totalNights
    ? `${gap.nights} night${gap.nights !== 1 ? 's' : ''} unmatched`
    : `${gap.nights} of ${gap.totalNights} nights unmatched`;

  const head = el('div', { style: 'display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap' });
  const owner = gap.kind === 'owner';
  head.appendChild(el('div', { style: 'font-size:13px;font-weight:600;color:var(--text);display:flex;align-items:center;gap:6px' },
    `${fmtDate(gap.start)} – ${fmtDate(gap.end)}`,
    el('span', { style: `font-size:10px;font-weight:700;text-transform:uppercase;padding:1px 6px;border-radius:8px;${owner ? 'background:rgba(100,116,139,0.18);color:var(--text-muted)' : 'background:rgba(239,68,68,0.15);color:#ef4444'}` },
      owner ? 'Closed by owner' : 'Reserved')));
  head.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted)' },
    owner ? `${gap.nights === gap.totalNights ? `${gap.nights} night${gap.nights !== 1 ? 's' : ''}` : `${gap.nights} of ${gap.totalNights} nights`} without a payment · ${gap.isPast ? 'past' : 'upcoming'}`
      : `${nightsLabel} · ${gap.isPast ? 'already checked out' : 'upcoming'}`));
  row.appendChild(head);

  // The real fix for a genuine off-platform (non-Airbnb-payout) booking is a
  // real Payment record, not a cosmetic reason tag below — this opens the
  // same Add Payment form pre-filled with this property/date range, and once
  // saved the matching dates make the gap disappear on its own (see
  // historicNightMap/findCalendarPaymentGaps above), no annotation needed.
  // Choosing the "Off-platform booking" reason opens this same form: the
  // booking is a payment, not a tag.
  const recordBooking = (notes = '') => openPaymentForm(null, {
    defaults: { propertyId, checkIn: gap.start, checkOut: gap.end, date: gap.start,
      currency: byId('properties', propertyId)?.currency || 'EUR', ...(notes ? { notes } : {}) },
    onSaved: () => onRerender?.()
  });
  const actionsRow = el('div', { style: 'margin-top:6px' });
  actionsRow.appendChild(button('Record Off-Platform Booking →', { variant: 'sm ghost', onClick: () => recordBooking() }));
  row.appendChild(actionsRow);

  const formHost = el('div', { style: 'margin-top:8px' });
  row.appendChild(formHost);

  const renderForm = (editing) => {
    formHost.innerHTML = '';
    if (gap.annotation && !editing) {
      const summary = el('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px' });
      summary.appendChild(el('span', { style: 'font-weight:600;color:var(--text)' },
        GAP_REASON_LABEL.get(gap.annotation.reason) || gap.annotation.reason));
      if (gap.annotation.note) summary.appendChild(el('span', { style: 'color:var(--text-muted)' }, `— ${gap.annotation.note}`));
      const editLink = el('span', { style: 'color:var(--accent,#6366f1);cursor:pointer;text-decoration:underline;font-size:11px' }, 'Edit');
      editLink.onclick = () => renderForm(true);
      summary.appendChild(editLink);
      if (gap.annotation.reason === 'off_platform') {
        // Saved before choosing it opened the payment form — no income yet.
        const rec = el('span', { style: 'color:#d97706;cursor:pointer;text-decoration:underline;font-size:11px' }, 'Record the payment →');
        rec.onclick = () => recordBooking(gap.annotation.note || '');
        summary.appendChild(rec);
      }
      formHost.appendChild(summary);
      return;
    }

    const options = gap.annotation ? GAP_REASONS : [{ value: '', label: 'Choose a reason…' }, ...GAP_REASONS];
    const reasonSel = select(options, gap.annotation?.reason || '');
    const hint = el('div', { style: 'font-size:11px;color:var(--text-muted);margin-top:4px;display:none' },
      'An off-platform booking is recorded as a payment (amount, currency, guest…) — the range clears once it\'s saved.');
    const syncHint = () => { hint.style.display = reasonSel.value === 'off_platform' ? '' : 'none'; };
    reasonSel.addEventListener('change', () => {
      syncHint();
      if (reasonSel.value === 'off_platform') recordBooking(noteInp.value.trim());
    });
    reasonSel.style.maxWidth = '220px';
    const noteInp = textarea({ placeholder: 'Optional note — what happened here?', rows: 2 });
    noteInp.style.width = '100%';
    noteInp.style.marginTop = '6px';
    noteInp.style.fontSize = '12px';
    noteInp.value = gap.annotation?.note || '';
    syncHint();

    const btnRow = el('div', { style: 'display:flex;gap:8px;margin-top:8px' });
    const saveBtn = button('Save', { variant: 'primary sm', onClick: () => {
      const reason = reasonSel.value;
      if (!reason) { toast('Choose a reason', 'warning'); return; }
      if (reason === 'off_platform') { recordBooking(noteInp.value.trim()); return; }
      const record = gap.annotation ? { ...gap.annotation } : { id: newId('sba'), propertyId, uid: gap.uid };
      delete record.deletedAt;
      Object.assign(record, { start: gap.start, end: gap.end, reason, note: noteInp.value.trim() });
      upsert('strBlockAnnotations', record);
      toast('Reason saved', 'success');
      onRerender?.();
    }});
    btnRow.appendChild(saveBtn);
    if (gap.annotation) {
      btnRow.appendChild(button('Cancel', { variant: 'sm ghost', onClick: () => renderForm(false) }));
      btnRow.appendChild(button('Clear', { variant: 'sm ghost', onClick: async () => {
        const ok = await confirmDialog('Remove this reason? The range will show as unresolved again.', { danger: true, okLabel: 'Clear' });
        if (!ok) return;
        softDelete('strBlockAnnotations', gap.annotation.id);
        toast('Reason cleared', 'success');
        onRerender?.();
      }}));
    }
    formHost.appendChild(reasonSel);
    formHost.appendChild(hint);
    formHost.appendChild(noteInp);
    formHost.appendChild(btnRow);
  };
  renderForm(false);

  return row;
}

// ── Daily-rate feed export (consumed read-only by the Short-Term-Rentals repo) ─
// Publishes one JSON file per short-term property mapping each upcoming date to
// the rate amount to push into a channel/iCal. The external repo only needs the
// `amount` per `date`; `status`/`basis` are extra context it can ignore.
//
// The feeds live on their own branch (FEED_BRANCH), which always holds exactly
// ONE commit: every publish replaces the whole branch with the current files
// (see publishSnapshotBranch). They used to be committed to main, which kept
// every past price in the public git history.
const FEED_DIR = 'exports/daily-rates';
const FEED_BRANCH = 'rates-feed';
const FEED_HORIZON_DAYS = 365;
// repository_dispatch event that tells this repo's notify-str-rebuild workflow
// to ask the Short-Term-Rentals site to rebuild with the new rates.
const FEED_PUBLISHED_EVENT = 'rates-feed-published';

// Whether this property's prices may appear on the public website: the global
// switch (Settings → STR, `hideAllSitePrices`) wins, then the per-property
// toggle (property form / STR Daily Rates, `showPricesOnSite`, default on).
export function sitePricesVisible(prop) {
  return state.db.settings?.airbnb?.hideAllSitePrices !== true && prop?.showPricesOnSite !== false;
}

// Build the per-property rate feed for the next FEED_HORIZON_DAYS days.
//
// This file is PUBLIC (raw GitHub URL, read by the Short-Term-Rentals site),
// so it only carries what the website needs, and nothing about actual
// business results:
//   - open nights: the advertised price (confirmed target or suggestion);
//   - booked AND owner-blocked nights: status 'unavailable' with NO amount —
//     booked nights used to publish the real payout each booking earned
//     ("historic actual"), and 'booked' vs 'blocked' revealed which nights
//     were genuinely sold;
//   - when prices are hidden for the property (sitePricesVisible), every night
//     carries only date + status, and `showPrices: false` tells the website
//     to show "Price on request" instead of any price.
// Each night carries the NIGHTLY price only:
//   amount          — published/direct booking rate (after any promo discount)
//   airbnbCheckout  — what an Airbnb guest pays: the Airbnb daily rate (+ tax;
//                     + guest fee under the old split model)
//   originalAmount  — the Airbnb daily rate (target or suggestion, weekend uplift
//                     included) before the promo discount
//   discountPct     — promo discount applied (only present when > 0)
// The cleaning fee is charged ONCE PER BOOKING — see feed-level `cleaningFee` /
// `cleaningGuestTotal`, which the consumer adds once per stay.
export function buildRatesFeed(propertyId, horizonDays = FEED_HORIZON_DAYS) {
  const prop    = byId('properties', propertyId);
  const ccy     = prop?.currency || 'EUR';
  const histMap = historicNightMap(propertyId);
  const suggest = buildPricedSuggester(propertyId, histMap);
  const blocked = blockedDateSet(propertyId);

  // Rates here are payout targets; the Airbnb checkout price adds Airbnb's
  // fee model on top (host fee taken from the price, + tax; + the guest fee
  // under the old split model) — js/core/airbnb-fees.js.
  const af         = state.db.settings?.airbnb || {};
  const fs         = propertyFeeSettings(af, byId('properties', propertyId));
  const cleanFee   = cleaningFeeFor(af, byId('properties', propertyId), AIRBNB_CLEANING_FEE);
  const globalDisc = af.globalDiscountPct || 0;

  const showPrices = sitePricesVisible(prop);
  const rates = [];
  // One confirmed-target lookup per month, not two per night.
  const targetByMonth = new Map();
  const targetFor = mo => {
    if (!targetByMonth.has(mo)) targetByMonth.set(mo, getConfirmedTarget(propertyId, mo));
    return targetByMonth.get(mo);
  };
  let date = todayStr();
  for (let i = 0; i < horizonDays; i++) {
    const hist = histMap.get(date);
    let amount = null, basis = null;
    const status = (hist || blocked.has(date)) ? 'unavailable' : 'open';
    if (status === 'open' && showPrices) {
      const mo = date.slice(0, 7);
      const target = targetFor(mo);
      if (target) { amount = target.targetADR * weekendFactor(date, fs); basis = 'confirmed target'; }
      else { const s = suggest(date); if (s) { amount = s.rate; basis = 'suggested'; } }
    }
    if (amount == null) {
      // No price published for this night (unavailable, hidden, or no rate
      // could be suggested) — availability only.
      rates.push({ date, currency: ccy, status });
    } else {
      const entry  = { date, currency: ccy, status, basis };
      const rawAmt = Math.round(amount);
      // Effective discount for this night: monthly override (explicit, incl.
      // 0) beats the global default; historic/booked nights are actuals, not
      // a forward-looking offer, so no discount applies to them. Always set
      // on every entry (even 0%) — omitting it when there's no discount left
      // a consumer with no reliable field to read "what's on offer right now"
      // from, since a missing field and an explicit 0% are indistinguishable.
      const target = targetFor(date.slice(0, 7));
      const discPct = target?.discountPct != null ? target.discountPct : globalDisc;
      entry.originalAmount = rawAmt;
      entry.discountPct    = discPct;
      entry.amount         = discPct > 0 ? Math.round(rawAmt * (1 - discPct / 100)) : rawAmt;
      entry.airbnbCheckout = Math.round(airbnbCheckoutFor(rawAmt, fs));
      rates.push(entry);
    }
    date = addDays(date, 1);
  }

  const feed = {
    schema: 'str-daily-rates/v1',
    generatedAt: new Date().toISOString(),
    // airbnbCalUrl deliberately omitted from this public feed — it's a secret
    // access token for the property's live Airbnb calendar, not public data.
    property: { id: prop?.id || propertyId, name: prop?.name || '', currency: ccy, airbnbCalUrl: '' },
    showPrices,
    horizonDays,
    rates
  };
  if (showPrices) {
    // Mark-up from a nightly rate to its Airbnb checkout price (net of tax),
    // so airbnbCheckout = originalAmount × (1 + (guestFeePct + taxPct)/100).
    feed.guestFeePct = feedGuestFeePct(fs);
    feed.taxPct = fs.taxPct;
    feed.cleaningFee = Math.round(cleanFee);        // flat cleaning fee, charged once per booking
    feed.cleaningGuestTotal = Math.round(cleanFee); // flat fee the guest pays for cleaning (no fee/tax added)
  }
  return feed;
}

// Content signature of a feed (ignores generatedAt so unchanged data is a no-op).
function feedSig(feed) { return JSON.stringify({ p: feed.property, s: feed.showPrices, c: feed.cleaningFee, r: feed.rates }); }

// Cache of the last-published signature per property, so auto-publish only
// republishes when some feed's rates actually changed. In-memory only; on the
// first publish of a session it is seeded from what the feed branch currently
// holds (seedPublishedSigs), so a reload alone doesn't republish.
const _lastFeedSig = new Map();
let _lastManifestSig = '';
let _publishedSeeded = false;
let _publishing = false;

const feedBase = () => {
  const { owner, repo } = state.github;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${FEED_BRANCH}/${FEED_DIR}`;
};

function manifestEntry(p, feed) {
  return { id: p.id, name: p.name, currency: p.currency || 'EUR', file: `${p.id}.json`, nights: feed.rates.length, showPrices: feed.showPrices };
}

// Reads the currently published feeds once per session and records their
// signatures. Any failure just leaves the cache empty (→ one republish).
async function seedPublishedSigs() {
  _publishedSeeded = true;
  try {
    const idxText = await fetchBranchFileText(FEED_BRANCH, `${FEED_DIR}/index.json`);
    if (!idxText) return;
    const idx = JSON.parse(idxText);
    const props = Array.isArray(idx.properties) ? idx.properties : [];
    for (const mp of props) {
      const text = await fetchBranchFileText(FEED_BRANCH, `${FEED_DIR}/${mp.file}`);
      if (!text) return; // incomplete branch — let the next publish rewrite it
      _lastFeedSig.set(mp.id, feedSig(JSON.parse(text)));
    }
    _lastManifestSig = JSON.stringify(props);
  } catch (e) {
    console.warn('Could not read published daily-rate feeds:', e.message);
    _lastFeedSig.clear();
    _lastManifestSig = '';
  }
}

// Builds every active STR property's feed + the index and publishes them all
// as the single commit on FEED_BRANCH. Properties that are no longer active
// short-term properties simply drop out, since the branch is replaced whole.
async function publishAllFeeds(feeds, message) {
  const manifest = { schema: 'str-daily-rates-index/v1', generatedAt: new Date().toISOString(), properties: feeds.map(({ p, feed }) => manifestEntry(p, feed)) };
  const files = feeds.map(({ p, feed }) => ({ path: `${FEED_DIR}/${p.id}.json`, content: JSON.stringify(feed, null, 2) }));
  files.push({ path: `${FEED_DIR}/index.json`, content: JSON.stringify(manifest, null, 2) });
  await publishSnapshotBranch(FEED_BRANCH, files, message);
  for (const { p, sig } of feeds) _lastFeedSig.set(p.id, sig);
  _lastManifestSig = JSON.stringify(manifest.properties);
  // Best-effort nudge so the website rebuilds right away; its own poller
  // (Short-Term-Rentals watch-rates) catches the change anyway if this fails.
  dispatchRepoEvent(FEED_PUBLISHED_EVENT);
  return manifest;
}

function buildAllFeeds(stProps) {
  return stProps.map(p => {
    const feed = buildRatesFeed(p.id);
    return { p, feed, sig: feedSig(feed) };
  });
}

// Publish every STR property's feed plus the index manifest, unconditionally
// (used by the manual button). Returns the public base URL + manifest.
async function publishRatesFeeds() {
  const stProps = listActive('properties').filter(p => p.type === 'short_term');
  if (!stProps.length) throw new Error('No short-term properties to export');
  const manifest = await publishAllFeeds(buildAllFeeds(stProps), 'Publish daily-rate feeds');
  return { base: feedBase(), manifest };
}

// Auto-publish hook (called after a successful data sync). Only republishes
// when a feed's content changed or the property set changed. Silent and
// best-effort.
// Everything the feeds are computed from. Called after every push, so an edit
// that touches none of these (an expense, an invoice, a tenant…) skips the
// rebuild — 365 nights × every STR property — entirely. A push that adopted
// other devices' changes bumps every revision, so those always rebuild; the
// date is in the key because the rates depend on today (last-minute, window).
const FEED_INPUTS = ['payments', 'properties', 'settings', 'strCalendars', 'strRateTargets', 'strBlockAnnotations'];
let _lastFeedInputs = null;
const feedInputsKey = () => `${state.github.owner}/${state.github.repo}|${todayYmd()}|${FEED_INPUTS.map(c => dataRev(c)).join(',')}`;

export async function autoPublishRatesFeeds() {
  if (_publishing) return;
  const { owner, repo, token } = state.github;
  if (!owner || !repo || !token) return;
  const stProps = listActive('properties').filter(p => p.type === 'short_term');
  if (!stProps.length) return;
  const inputs = feedInputsKey();
  if (inputs === _lastFeedInputs) return;

  _publishing = true;
  try {
    if (!_publishedSeeded) await seedPublishedSigs();
    const feeds = buildAllFeeds(stProps);
    const manifestSig = JSON.stringify(feeds.map(({ p, feed }) => manifestEntry(p, feed)));
    const changed = feeds.some(({ p, sig }) => _lastFeedSig.get(p.id) !== sig) || manifestSig !== _lastManifestSig;
    if (changed) await publishAllFeeds(feeds, 'Update daily-rate feeds');
    _lastFeedInputs = inputs;   // only once built (and, if needed, published) without error
  } catch (e) {
    console.warn('Auto-publish daily-rate feeds failed:', e);
  } finally {
    _publishing = false;
  }
}

// Show the public URLs after publishing so they can be wired into the other repo.
function showFeedUrls({ base, manifest }) {
  const body = el('div', {});
  body.appendChild(el('div', { style: 'font-size:13px;color:var(--text-muted);margin-bottom:10px' },
    'Daily-rate feeds published. The Short-Term-Rentals repo can read these read-only over HTTPS (the repo must be public for raw URLs to work without a token).'));

  const urlRow = (label, url) => {
    const inp = input({ value: url });
    inp.readOnly = true;
    inp.onclick = () => { inp.select(); };
    return formRow(label, inp);
  };

  body.appendChild(urlRow('Index (start here)', `${base}/index.json`));
  for (const p of manifest.properties) {
    body.appendChild(urlRow(`${p.name} (${p.nights} nights)`, `${base}/${p.file}`));
  }
  openModal({ title: 'Daily-Rate Feed URLs', body, footer: [button('Close', { onClick: closeModal })] });
}

// ── Main view ─────────────────────────────────────────────────────────────────
function build() {
  const wrap = el('div', { class: 'view active str-page' });

  const stProps = listActive('properties').filter(p => p.type === 'short_term');
  if (stProps.length === 0) {
    wrap.appendChild(el('div', { class: 'empty' }, 'No short-term rental properties configured. Add a short-term property first.'));
    return wrap;
  }

  if (!_propId || !stProps.some(p => p.id === _propId)) _propId = stProps[0].id;
  if (!_anchor) _anchor = thisMonth();

  // ── Header ──
  const head = el('div', { class: 'str-head' });
  const bar = el('div', { class: 'card str-drawer', id: 'str-drawer' });   // property settings
  const field = (label, control, title) => el('label', { class: 'str-field', title: title || '' }, label, control);
  const propSel = select(stProps.map(p => ({ value: p.id, label: p.name })), _propId);
  propSel.setAttribute('aria-label', 'Property');
  propSel.onchange = () => { _propId = propSel.value; rerender(); };

  const prevBtn  = button('‹', { variant: 'sm ghost' });
  const nextBtn  = button('›', { variant: 'sm ghost' });
  const monthLbl = el('strong', { style: 'min-width:150px;text-align:center;font-size:15px' });
  prevBtn.onclick = () => { _anchor = shiftMonth(_anchor, -1); rerender(); };
  nextBtn.onclick = () => { _anchor = shiftMonth(_anchor, +1); rerender(); };
  const todayBtn = button('Today', { variant: 'sm ghost', onClick: () => { _anchor = thisMonth(); rerender(); } });

  const monthNav = el('div', { class: 'str-month' });
  const monthInfo = el('span', { class: 'muted' });
  prevBtn.setAttribute('aria-label', 'Previous month');
  nextBtn.setAttribute('aria-label', 'Next month');
  monthNav.append(prevBtn, monthLbl, nextBtn, todayBtn, monthInfo);
  const publishBtn = button('Publish Rates Feed', { onClick: async () => {
    const ok = await confirmDialog(
      `Publish daily-rate feeds for all short-term properties to GitHub (branch "${FEED_BRANCH}", which only ever keeps the current files)? These JSON files are read by the Short-Term-Rentals repo.`,
      { okLabel: 'Publish' }
    );
    if (!ok) return;
    const orig = publishBtn.textContent;
    publishBtn.disabled = true; publishBtn.textContent = 'Publishing…';
    try {
      const res = await publishRatesFeeds();
      toast(`Published ${res.manifest.properties.length} rate feed(s)`, 'success');
      showFeedUrls(res);
    } catch (e) {
      toast(`Publish failed: ${e.message}`, 'danger', 6000);
    } finally {
      publishBtn.disabled = false; publishBtn.textContent = orig;
    }
  }});
  // Quick switch for the selected property's prices on the public website
  // (same `showPricesOnSite` flag as the property form). The global switch in
  // Settings → Short-term rentals overrides it — shown here when active.
  const sitePriceBtn = button('', { variant: 'sm', onClick: async () => {
    const prop = byId('properties', _propId);
    if (!prop) return;
    if (state.db.settings?.airbnb?.hideAllSitePrices === true) {
      toast('All website prices are hidden in Settings → Short-term rentals — turn that off first to show prices for individual properties.', 'info', 7000);
      return;
    }
    const show = prop.showPricesOnSite === false;
    const ok = await confirmDialog(show
      ? `Show prices for "${prop.name}" on the website again?`
      : `Hide prices for "${prop.name}" on the website? Guests will see "Price on request" and ask for a quote on WhatsApp.`,
      { okLabel: show ? 'Show prices' : 'Hide prices' });
    if (!ok) return;
    upsert('properties', { ...prop, showPricesOnSite: show });
    toast(`Website prices ${show ? 'shown' : 'hidden'} for ${prop.name} — the site updates in a few minutes`, 'success');
    syncSitePriceBtn();
  }});
  const syncSitePriceBtn = () => {
    const prop = byId('properties', _propId);
    const allHidden = state.db.settings?.airbnb?.hideAllSitePrices === true;
    const visible = prop ? sitePricesVisible(prop) : true;
    sitePriceBtn.textContent = allHidden ? 'Website prices: hidden (all)' : `Website prices: ${visible ? 'shown' : 'hidden'}`;
    sitePriceBtn.title = allHidden ? 'Hidden for every property in Settings → Short-term rentals' : 'Click to show/hide this property\'s prices on the public website';
  };
  syncSitePriceBtn();
  propSel.addEventListener('change', syncSitePriceBtn);
  // Per-property pricing strategy (empty = the global one; a month can override it).
  const stratSel = select([], '');
  stratSel.title = 'Pricing strategy for this property — a month can override it in the ADR target box below; empty uses Settings → Airbnb';
  const syncStratSel = () => {
    const g = strategySettings(state.db.settings?.airbnb).strategy;
    stratSel.innerHTML = '';
    for (const [v, l] of [['', `Same as all (${STRATEGY_LABEL[g]})`], ...STRATEGIES.map(k => [k, STRATEGY_LABEL[k]])])
      stratSel.appendChild(el('option', { value: v }, l));
    stratSel.value = byId('properties', _propId)?.pricingStrategy || '';
  };
  stratSel.onchange = () => {
    const prop = byId('properties', _propId);
    if (!prop) return;
    upsert('properties', { ...prop, pricingStrategy: stratSel.value || null });
    toast(`Pricing strategy for ${prop.name}: ${stratSel.value ? STRATEGY_LABEL[stratSel.value] : 'global setting'}`, 'success');
    rerender();
  };
  syncStratSel();
  propSel.addEventListener('change', syncStratSel);
  bar.appendChild(strategySettings(state.db.settings?.airbnb).fixed
    ? el('span', { style: 'font-size:12px;color:var(--text-muted)', title: 'Change in Settings → Short-term rentals → Pricing & strategy' }, 'Fixed prices: dynamic pricing is off')
    : field('Strategy', stratSel));
  // Per-property price limits: suggestions never go below / above these.
  const limitI = ph => input({ type: 'number', min: '0', step: '1', placeholder: ph });
  const minI = limitI('min'), maxI = limitI('max');
  const limits = [field('Minimum price', minI, 'Suggestions never go below this. Empty = no limit.'),
    field('Maximum price', maxI, 'Suggestions never go above this. Empty = no limit.')];
  const syncLimits = () => {
    const p = byId('properties', _propId);
    minI.value = p?.minRate > 0 ? String(p.minRate) : '';
    maxI.value = p?.maxRate > 0 ? String(p.maxRate) : '';
  };
  const saveLimits = () => {
    const p = byId('properties', _propId);
    if (!p) return;
    const mn = parseFloat(minI.value), mx = parseFloat(maxI.value);
    const minRate = mn > 0 ? mn : null, maxRate = mx > 0 ? mx : null;
    if (minRate && maxRate && minRate > maxRate) { toast('The minimum is above the maximum', 'warning'); syncLimits(); return; }
    if ((p.minRate || null) === minRate && (p.maxRate || null) === maxRate) return;   // unchanged (e.g. the blur after Enter)
    upsert('properties', { ...p, minRate, maxRate });
    toast(`Price limits for ${p.name}: ${minRate ? `min ${minRate}` : 'no minimum'} · ${maxRate ? `max ${maxRate}` : 'no maximum'}`, 'success');
    // Redraw just after: the change fires on blur, often from a click on a
    // day — redrawing at once would swallow that click.
    setTimeout(rerender, 150);
  };
  minI.onchange = saveLimits; maxI.onchange = saveLimits;
  syncLimits();
  propSel.addEventListener('change', syncLimits);
  bar.append(...limits);
  // Per-property yearly growth; empty = measured from its own history.
  const growI = input({ type: 'number', min: '-50', max: '100', step: '0.5', placeholder: 'auto' });
  const syncGrowth = () => {
    const p = byId('properties', _propId);
    growI.value = p?.growthPct != null ? String(p.growthPct) : '';
  };
  growI.onchange = () => {
    const p = byId('properties', _propId);
    if (!p) return;
    const v = parseFloat(growI.value);
    const growthPct = Number.isFinite(v) ? Math.max(-50, Math.min(100, v)) : null;
    if ((p.growthPct ?? null) === growthPct) return;
    upsert('properties', { ...p, growthPct });
    toast(`Yearly growth for ${p.name}: ${growthPct == null ? 'automatic' : `${growthPct}%`}`, 'success');
    setTimeout(rerender, 150);
  };
  syncGrowth();
  propSel.addEventListener('change', syncGrowth);
  // Per-property Fri/Sat uplift; empty = the one in Settings.
  const wkndI = input({ type: 'number', min: '0', max: '100', step: '1' });
  const syncWeekend = () => {
    const p = byId('properties', _propId);
    wkndI.placeholder = String(feeSettings(state.db.settings?.airbnb).weekendUpliftPct);
    wkndI.value = p?.weekendUpliftPct != null ? String(p.weekendUpliftPct) : '';
  };
  wkndI.onchange = () => {
    const p = byId('properties', _propId);
    if (!p) return;
    const v = parseFloat(wkndI.value);
    const weekendUpliftPct = Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null;
    if ((p.weekendUpliftPct ?? null) === weekendUpliftPct) return;
    upsert('properties', { ...p, weekendUpliftPct });
    toast(`Weekend uplift for ${p.name}: ${weekendUpliftPct == null ? 'as in Settings' : `${weekendUpliftPct}%`}`, 'success');
    setTimeout(rerender, 150);
  };
  syncWeekend();
  propSel.addEventListener('change', syncWeekend);
  bar.appendChild(field('Weekend %', wkndI, 'Added on Friday and Saturday nights for this property. Empty = the figure in Settings.'));
  // Per-property cleaning fee; empty = the one in Settings.
  const cleanI = input({ type: 'number', min: '0', step: '1' });
  const syncCleaning = () => {
    const p = byId('properties', _propId);
    cleanI.placeholder = String(cleaningFeeFor(state.db.settings?.airbnb, null, AIRBNB_CLEANING_FEE));
    cleanI.value = p?.cleaningFee != null ? String(p.cleaningFee) : '';
  };
  cleanI.onchange = () => {
    const p = byId('properties', _propId);
    if (!p) return;
    const v = parseFloat(cleanI.value);
    const cleaningFee = Number.isFinite(v) ? Math.max(0, v) : null;
    if ((p.cleaningFee ?? null) === cleaningFee) return;
    upsert('properties', { ...p, cleaningFee });
    toast(`Cleaning fee for ${p.name}: ${cleaningFee == null ? 'as in Settings' : formatMoney(cleaningFee, p.currency || 'EUR', { maxFrac: 2 })}`, 'success');
    setTimeout(rerender, 150);
  };
  syncCleaning();
  propSel.addEventListener('change', syncCleaning);
  bar.appendChild(field('Cleaning fee', cleanI, 'Charged once per booking for this listing, and shown on the website. Empty = the figure in Settings.'));
  bar.appendChild(field('Yearly growth %', growI, "How much last year's prices are raised per year. Empty = measured from this property's history."));
  bar.appendChild(sitePriceBtn);
  // Drops this property's confirmed targets from this month on, so the app's
  // suggestions apply again. Past months keep theirs: STR Performance compares
  // against them.
  bar.appendChild(button('Reset my prices to suggested', { variant: 'sm ghost', onClick: async () => {
    const prop = byId('properties', _propId);
    if (!prop) return;
    const mine = (state.db.strRateTargets || []).filter(t => t.propertyId === prop.id && !t.deletedAt && t.month >= thisMonth());
    if (!mine.length) { toast(`${prop.name} has no prices of your own from this month on`, 'info'); return; }
    const list = mine.map(t => `${MONTHS[Number(t.month.slice(5, 7)) - 1]} ${t.month.slice(0, 4)}`);
    const ok = await confirmDialog(
      `Remove your own price for ${mine.length} month(s) of "${prop.name}" (${list.join(', ')})? The suggested prices apply again. This can't be undone here.`,
      { danger: true, okLabel: 'Reset' });
    if (!ok) return;
    for (const t of mine) softDelete('strRateTargets', t.id);
    toast(`Reset ${mine.length} month(s) to the suggested price`, 'success');
    rerender();
  }}));
  bar.appendChild(publishBtn);
  bar.hidden = !_drawerOpen;
  const drawerBtn = button('⚙ Property settings', { variant: 'sm ghost', onClick: () => {
    _drawerOpen = !_drawerOpen;
    bar.hidden = !_drawerOpen;
    drawerBtn.setAttribute('aria-expanded', String(_drawerOpen));
  } });
  drawerBtn.setAttribute('aria-controls', 'str-drawer');
  drawerBtn.setAttribute('aria-expanded', String(_drawerOpen));

  const views = el('div', { class: 'str-views', role: 'tablist', 'aria-label': 'View' });
  const viewBtns = {}, panels = {};
  const showView = id => {
    _view = id;
    for (const k of Object.keys(panels)) {
      panels[k].hidden = k !== id;
      viewBtns[k].setAttribute('aria-selected', String(k === id));
    }
    monthNav.hidden = id === 'prices';
  };
  for (const [id, label] of [['prices', 'Prices'], ['calendar', 'Calendar'], ['insights', 'Insights']]) {
    viewBtns[id] = el('button', { type: 'button', role: 'tab', onClick: () => showView(id) }, label);
    views.appendChild(viewBtns[id]);
    panels[id] = el('div', { role: 'tabpanel', 'aria-label': label });
  }
  head.append(propSel, views, el('div', { class: 'flex-1' }), drawerBtn);

  const gapBanner  = el('div', {});
  const listEl     = el('div', {});
  const kpiRow     = el('div', { class: 'str-kpis' });
  const moreKpis   = el('div', { class: 'str-kpis' });
  const calCard    = el('div', { class: 'card' });
  const targetEl   = el('div', {});
  const chartsEl   = el('div', {});
  const syncBanner = el('div', {});
  panels.prices.append(listEl);
  panels.calendar.append(kpiRow, calCard, targetEl);
  panels.insights.append(moreKpis, chartsEl);
  wrap.append(head, bar, syncBanner, guestFeeReminder(), gapBanner, monthNav, panels.prices, panels.calendar, panels.insights);
  showView(_view);

  function rerender() {
    propSel.value = _propId;
    const prop = byId('properties', _propId);
    const ccy  = prop?.currency || 'EUR';
    const [yStr, mStr] = _anchor.split('-');
    const year = Number(yStr), month1 = Number(mStr);
    monthLbl.textContent = `${MONTHS[month1 - 1]} ${year}`;

    const histMap   = historicNightMap(_propId);
    const suggest   = buildPricedSuggester(_propId, histMap);
    const blocked   = blockedDateSet(_propId);
    const blockInfo = classifyBlockedDates(_propId);

    // With an own calendar proxy this browser also re-fetches every property's
    // calendar when stale (>4 h); otherwise the GitHub calendar sync does it.
    if (hasOwnProxy()) for (const p of stProps) autoRefreshICal(p.id, rerender);
    renderSyncBanner(syncBanner, rerender);

    // Plain loop — Math.min(...rates) spreads every historic night onto the
    // call stack. Math.min/max per step keeps the exact same semantics.
    let minR = 0, maxR = 0;
    if (histMap.size) {
      minR = Infinity; maxR = -Infinity;
      for (const v of histMap.values()) { minR = Math.min(minR, v.rate); maxR = Math.max(maxR, v.rate); }
    }

    renderGapBanner(gapBanner, _propId, rerender);
    renderAirbnbList(listEl, { propertyId: _propId, histMap, suggest, ccy, onRerender: rerender, onMonth: ym => {
      _anchor = ym; showView('calendar'); rerender();
    } });
    monthInfo.textContent = renderKpis(kpiRow, moreKpis, { histMap, suggest, blocked, year, month1, ccy, propertyId: _propId });
    renderCalendar(calCard, { histMap, suggest, blocked, blockInfo, year, month1, ccy, minR, maxR, propertyId: _propId, onAutoRefresh: rerender });
    renderAnalysis(chartsEl, targetEl, { propertyId: _propId, year, month1, ccy, onRerender: rerender });
  }

  rerender();
  // Opening the page brings every property's calendar up to date from the
  // GitHub sync (one read covers all), at most every 2 minutes.
  if (Date.now() - _lastSyncTick > 2 * 60e3) {
    _lastSyncTick = Date.now();
    calendarSyncTick().then(() => { if (wrap.isConnected) rerender(); }, () => {});
  }
  // A catch-up sync the app started (calsync-app.js) has landed: redraw.
  const onSynced = () => { if (wrap.isConnected) rerender(); else globalThis.removeEventListener('calsync-updated', onSynced); };
  globalThis.addEventListener('calsync-updated', onSynced);
  return wrap;
}
let _lastSyncTick = 0;

function shiftMonth(anchor, delta) {
  let [y, m] = anchor.split('-').map(Number);
  m += delta;
  while (m < 1)  { m += 12; y--; }
  while (m > 12) { m -= 12; y++; }
  return `${y}-${String(m).padStart(2, '0')}`;
}

// ── Enter into Airbnb ─────────────────────────────────────────────────────────
// The next 12 months as the prices to type into Airbnb. What was typed is
// remembered on the property, so a later change in the suggestion shows up.
let _listAll = false;
let _listEdit = null;   // "propertyId|YYYY-MM" whose target box is open
function renderAirbnbList(host, { propertyId, histMap, suggest, ccy, onRerender, onMonth }) {
  host.innerHTML = '';
  const fs = feesFor(propertyId);
  const targets = new Map();
  const targetOf = ym => {
    if (!targets.has(ym)) targets.set(ym, getConfirmedTarget(propertyId, ym));
    return targets.get(ym);
  };
  // A confirmed target is the price for its whole month, as on the calendar.
  const priceOf = date => {
    const weekend = isWeekendNight(date);
    const t = targetOf(date.slice(0, 7));
    if (t) return { price: t.targetADR * weekendFactor(date, fs), weekend, special: null };
    const s = suggest(date);
    return s ? { price: s.listRate, weekend, special: s.special } : null;
  };
  const rows = buildAirbnbList(priceOf, todayStr());
  const entered = byId('properties', propertyId)?.airbnbEntered || {};
  const left = rows.filter(r => ['todo', 'changed'].includes(rowStatus(r, entered[r.key]))).length;

  const save = (key, value) => {
    const prop = byId('properties', propertyId);
    if (!prop) return;
    const next = { ...(prop.airbnbEntered || {}) };
    if (value) next[key] = value; else delete next[key];
    upsert('properties', { ...prop, airbnbEntered: next });
    onRerender();
  };
  const money = v => (v != null ? formatMoney(v, ccy, { maxFrac: 0 }) : '—');
  const day = d => `${Number(d.slice(8))} ${MONTHS[Number(d.slice(5, 7)) - 1].slice(0, 3)}`;
  const line = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid var(--border);font-size:13px';

  const months = rows.filter(r => r.type === 'month').map(r => r.ym);
  const soon = new Set(months.slice(0, 3));
  const shown = _listAll ? rows : rows.filter(r => soon.has(r.ym));

  // Your own % on top of the suggestion; empty removes it.
  const savePct = (ym, text) => {
    const prop = byId('properties', propertyId);
    if (!prop) return;
    const v = parseFloat(text);
    const pct = Number.isFinite(v) ? Math.max(-50, Math.min(100, v)) : null;
    const months = { ...(prop.monthAdjustPct || {}) };
    if (ym) {
      if ((months[ym] ?? null) === pct) return;
      if (pct == null) delete months[ym]; else months[ym] = pct;
      upsert('properties', { ...prop, monthAdjustPct: months });
    } else {
      if ((prop.priceAdjustPct ?? null) === pct) return;
      upsert('properties', { ...prop, priceAdjustPct: pct });
    }
    toast(`${ym ? `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}` : 'All months'}: ${pct == null ? 'no change of your own' : `${pct > 0 ? '+' : ''}${pct}%`}`, 'success');
    // Redraw just after: the change fires on blur, often from a click.
    setTimeout(onRerender, 150);
  };
  const pctInput = (value, placeholder, label, ym) => {
    const i = input({ type: 'number', min: '-50', max: '100', step: '1', placeholder });
    i.value = value != null ? String(value) : '';
    i.setAttribute('aria-label', label);
    i.addEventListener('change', () => savePct(ym, i.value));
    return i;
  };
  const prop = byId('properties', propertyId);

  // Flex rows, not a grid: on narrow screens the stylesheet stacks every grid.
  const box = el('div', { class: 'card str-list' });
  box.appendChild(el('div', { class: 'str-list-head' },
    el('h3', {}, 'Enter into Airbnb'),
    el('span', { class: left ? 'muted' : 'str-done' }, left ? `${left} to do` : '✓ All entered')));
  box.appendChild(el('div', { class: 'fx-hint' },
    'Type these into Airbnb\'s calendar, then tick each row. Last-minute and gap-night discounts aren\'t included.'));
  box.appendChild(cleaningFeeLine(propertyId, ccy));
  box.appendChild(el('label', { class: 'str-all' }, 'Change all months by',
    pctInput(prop?.priceAdjustPct, '0', 'Percentage change for all months', null), '%',
    el('span', { class: 'muted' }, 'A month\'s own figure replaces this. Your own prices stay as typed.')));
  box.appendChild(el('div', { class: 'str-row str-cols' },
    el('div', { class: 'str-dates' }, 'Dates'), el('div', { class: 'str-price' }, 'Sun–Thu'),
    el('div', { class: 'str-price' }, 'Fri/Sat'), el('div', { class: 'str-pct' }, 'Change %'), el('div', { class: 'str-status' }, 'Status')));
  for (const r of shown) {
    const was = entered[r.key];
    const status = rowStatus(r, was);
    const own = r.type === 'month' && targetOf(r.ym);
    const mon = `${MONTHS[Number(r.ym.slice(5, 7)) - 1]} ${r.ym.slice(0, 4)}`;
    const name = r.type === 'month'
      ? el('button', { type: 'button', title: 'Show this month in the calendar', onClick: () => onMonth(r.ym) }, `${mon}${own ? ' · your price' : ''}`)
      : el('span', {}, `★ ${r.label} · ${r.from === r.to ? day(r.from) : `${day(r.from)} – ${day(r.to)}`}`);
    const mark = () => save(r.key, { wd: r.wd, we: r.we, at: todayStr() });
    const action = status === 'none' ? [el('span', { class: 'muted' }, 'No history yet')]
      : status === 'todo' ? [button('Mark entered', { variant: 'sm', onClick: mark })]
      : status === 'entered' ? [el('span', { class: 'str-done' }, '✓ Entered'), button('Undo', { variant: 'sm ghost', onClick: () => save(r.key, null) })]
      : [el('span', { class: 'str-moved' }, `Was ${money(was.wd)} / ${money(was.we)}`), button('Mark entered', { variant: 'sm primary', onClick: mark })];
    // The month's own target box, the same one as on the Calendar view.
    const editKey = `${propertyId}|${r.ym}`;
    const editing = r.type === 'month' && _listEdit === editKey;
    if (r.type === 'month') {
      const toggle = button(editing ? 'Close' : 'Set price', { variant: 'sm ghost', onClick: () => { _listEdit = editing ? null : editKey; onRerender(); } });
      toggle.setAttribute('aria-expanded', String(editing));
      action.push(toggle);
    }
    // How much yearly growth this row's price carries (none on your own price).
    const g = own ? null : suggest(r.from)?.growthPct;
    const growthNote = own ? 'no growth added' : g == null ? '' : upliftNote(g, adjustFor(prop, r.ym).pct);
    box.appendChild(el('div', { class: `str-row${status === 'entered' ? ' is-done' : ''}` },
      el('div', { class: 'str-dates' }, name, el('div', { class: 'str-growth' }, growthNote)), el('div', { class: 'str-price' }, money(r.wd)),
      el('div', { class: 'str-price' }, money(r.we)),
      el('div', { class: 'str-pct' }, r.type === 'month' && !own
        ? pctInput(prop?.monthAdjustPct?.[r.ym], String(prop?.priceAdjustPct ?? 0), `Percentage change for ${mon}`, r.ym) : null),
      el('div', { class: 'str-status' }, ...action)));
    if (editing) {
      const [year, month1] = r.ym.split('-').map(Number);
      box.appendChild(el('div', { class: 'str-edit' }, renderADRTargetForm({ propertyId, anchor: r.ym,
        recommendedADR: computeRecommendedADR(propertyId, month1, histMap, year), confirmed: targetOf(r.ym), ccy, onRerender })));
    }
  }
  box.appendChild(el('button', { type: 'button', class: 'str-more', onClick: () => { _listAll = !_listAll; onRerender(); } },
    _listAll ? 'Show the next 3 months only' : 'Show all 12 months'));
  host.appendChild(box);
}

// The listing's cleaning fee (its own or the one in Settings; used on the website),
// and what its most recently booked Airbnb stay was actually charged.
function cleaningFeeLine(propertyId, ccy) {
  const af = state.db.settings?.airbnb || {};
  const prop = byId('properties', propertyId);
  const fee = cleaningFeeFor(af, prop, AIRBNB_CLEANING_FEE);
  const source = prop?.cleaningFee != null ? "this listing's own" : 'from Settings';
  const booked = p => String(p.airbnbBookingDate || checkInOf(p));
  const last = combineInstalments(paymentsOfProperty(propertyId).filter(p =>
    p.source === 'airbnb' && p.status !== 'materialized' && isReservationNight(p)))
    .filter(p => Number(p.airbnbCleaningFee) > 0)
    .sort((a, b) => booked(b).localeCompare(booked(a)))[0];
  const money = (v, c) => formatMoney(v, c, { maxFrac: 2 });
  return el('div', { class: 'str-clean', 'data-testid': 'cleaning-fee' },
    el('strong', {}, `Cleaning fee: ${money(fee, ccy)} per booking`),
    el('span', { class: 'muted' }, ` (${source}). `),
    el('span', { class: 'muted' }, last
      ? `Last Airbnb booking of this listing was charged ${money(Number(last.airbnbCleaningFee), last.currency || ccy)}${last.airbnbBookingDate ? ` (booked ${fmtDate(last.airbnbBookingDate)})` : ''}.`
      : 'No Airbnb booking of this listing shows a cleaning fee yet.'));
}

// ── KPI cards ─────────────────────────────────────────────────────────────────
function renderKpis(row, moreRow, { histMap, suggest, blocked, year, month1, ccy, propertyId }) {
  row.innerHTML = '';
  moreRow.innerHTML = '';
  const mo = String(month1).padStart(2, '0');
  const dim = daysInMonth(year, month1);

  // Airbnb daily rate (excl. cleaning, today's fee terms) for this month, all years.
  const monthEntries = [...histMap].filter(([d]) => d.slice(5, 7) === mo);
  const netRates = monthEntries.filter(([, v]) => v.feeModel).map(([, v]) => v.rate);   // Airbnb bookings only
  const avgNet = netRates.length ? netRates.reduce((s, r) => s + r, 0) / netRates.length : null;

  // Confirmed target for this month
  const anchor = `${year}-${mo}`;
  const confirmed = propertyId ? getConfirmedTarget(propertyId, anchor) : null;

  // Booked vs open nights within the displayed month.
  let booked = 0, suggSum = 0, suggN = 0, growthPct = 0, growth = null;
  for (let d = 1; d <= dim; d++) {
    const date = `${year}-${mo}-${String(d).padStart(2, '0')}`;
    const isBooked = histMap.has(date) || blocked.has(date);
    if (isBooked) { booked++; continue; }
    const s = suggest(date);
    if (s) { suggSum += s.rate; suggN++; growthPct = s.growthPct; growth = s.growth; }
  }
  const avgSugg = suggN ? suggSum / suggN : null;
  const occ = Math.round((booked / dim) * 100);

  const card = (label, value, sub, variant) => el('div', { class: `kpi${variant ? ' ' + variant : ''}` },
    el('div', { class: 'kpi-label' }, label),
    el('div', { class: 'kpi-value num' }, value),
    sub ? el('div', { class: 'fx-hint' }, sub) : null
  );
  const money = v => (v != null ? formatMoney(Math.round(v), ccy, { maxFrac: 0 }) : '—');
  const af = state.db.settings?.airbnb || {};
  const fs = feesFor(propertyId);
  // The rate to set: the confirmed target (weekday), else the month's average suggestion.
  const rateBase = confirmed ? confirmed.targetADR : avgSugg;
  const disc = confirmed?.discountPct != null ? confirmed.discountPct : (af.globalDiscountPct || 0);
  const pace = propertyId ? monthPace(propertyId, anchor, histMap) : null;
  const lm = lastMinuteDrop(histMap);

  moreRow.appendChild(card('Average booked rate', money(avgNet), `${MONTHS[month1 - 1]}, all years · ${netRates.length} night(s) · excl. cleaning`));
  row.appendChild(confirmed
    ? card('Confirmed Target', money(confirmed.targetADR), `your own price (weekday), no growth added${fs.weekendUpliftPct ? ` · Fri/Sat +${fs.weekendUpliftPct}%` : ''}`, 'success')
    : card('Suggested Rate', money(avgSugg), avgSugg != null ? `average of open nights · ${growthText(growthPct, growth)}` : 'no open nights to price'));
  row.appendChild(card('You Receive', money(rateBase != null ? payoutForRate(rateBase, fs) : null), `per night after Airbnb's ${fs.hostOnly ? fs.hostFeePct : fs.splitHostFeePct}% fee`));
  moreRow.appendChild(card('Website Price', money(rateBase != null ? rateBase * (1 - disc / 100) : null),
    rateBase == null ? '—' : disc ? `${disc}% cheaper than Airbnb${confirmed?.discountPct == null ? ' (global)' : ''}` : 'no discount set — same as Airbnb', disc ? 'success' : ''));
  moreRow.appendChild(card('Occupancy', `${occ}%`,
    `${booked} of ${dim} nights booked${pace?.lyOcc != null ? ` · last year by now ${Math.round(pace.lyOcc)}%` : ''}`, occ >= 70 ? 'success' : ''));
  moreRow.appendChild(card('Last-Minute Bookings', lm ? `${lm.pct > 0 ? '−' : '+'}${Math.abs(lm.pct)}%` : '—',
    lm ? `vs booked earlier · booked < ${LAST_MINUTE_DAYS} days ahead · ${lm.nights} night(s)` : `none booked < ${LAST_MINUTE_DAYS} days ahead`));
  return `${occ}% booked`;
}

// ── Calendar grid ───────────────────────────────────────────────────────────
function renderCalendar(card, { histMap, suggest, blocked, blockInfo, year, month1, ccy, minR, maxR, propertyId, onAutoRefresh }) {
  const fs = feesFor(propertyId);
  card.innerHTML = '';
  const mo  = String(month1).padStart(2, '0');
  const dim = daysInMonth(year, month1);
  const first = parseYMD(`${year}-${mo}-01`);
  const lead  = (first.getUTCDay() + 6) % 7; // Monday-first offset
  const tStr  = todayStr();
  // Confirmed ADR target for this month overrides suggestions on open/blocked
  // days — this is the rate the feed actually publishes (see buildRatesFeed).
  const target = propertyId ? getConfirmedTarget(propertyId, `${year}-${mo}`) : null;

  const body = el('div', { style: 'padding:16px' });

  // Weekday header
  const head = el('div', { style: 'display:grid;grid-template-columns:repeat(7,1fr);gap:6px;margin-bottom:6px' });
  for (const w of WEEKDAYS) head.appendChild(el('div', { style: 'font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--text-muted);text-align:center' }, w));
  body.appendChild(head);

  const grid = el('div', { style: 'display:grid;grid-template-columns:repeat(7,1fr);gap:6px' });
  for (let i = 0; i < lead; i++) grid.appendChild(el('div', {}));

  for (let d = 1; d <= dim; d++) {
    const date = `${year}-${mo}-${String(d).padStart(2, '0')}`;
    const hist = histMap.get(date);
    const isBlocked = blocked.has(date);
    const info = blockInfo?.get(date);
    const isToday = date === tStr;

    let bg = 'transparent', border = '1px solid var(--border)', rateEl, badge = '';

    if (hist) {
      // Historic actual night — colour graded by price within the property's range.
      const t = maxR > minR ? (hist.rate - minR) / (maxR - minR) : 0.5;
      bg = `rgba(16,185,129,${(0.10 + 0.22 * t).toFixed(3)})`;
      border = '1px solid rgba(16,185,129,0.45)';
      rateEl = el('div', { style: 'font-size:13px;font-weight:700;color:var(--text)' }, formatMoney(hist.rate, hist.currency, { maxFrac: 0 }));
      badge = 'booked';
    } else if (info?.type === 'reserved' && !info.annotation) {
      // Reserved on Airbnb, no matching payment, no reason assigned yet — the
      // gap the banner above is flagging. Same alarm color the old "blocked"
      // state used, now specifically meaning "needs your attention".
      bg = 'rgba(239,68,68,0.15)';
      border = '1px solid rgba(239,68,68,0.55)';
      const rateVal = target ? target.targetADR * weekendFactor(date, fs) : suggest(date)?.rate;
      rateEl = el('div', { style: 'font-size:12px;font-style:italic;color:var(--text-muted)' }, rateVal != null ? formatMoney(rateVal, ccy, { maxFrac: 0 }) : '—');
      badge = 'gap';
    } else if (info?.type === 'reserved' && info.annotation) {
      // Reserved, no payment, but you've already told us why — accounted for.
      bg = 'rgba(139,92,246,0.14)';
      border = '1px solid rgba(139,92,246,0.5)';
      const rateVal = target ? target.targetADR * weekendFactor(date, fs) : suggest(date)?.rate;
      rateEl = el('div', { style: 'font-size:12px;font-style:italic;color:var(--text-muted)' }, rateVal != null ? formatMoney(rateVal, ccy, { maxFrac: 0 }) : '—');
      badge = 'noted';
    } else if (info?.type === 'owner' && !info.annotation) {
      // Closed by the owner, no payment, no reason yet — could hide an
      // off-platform booking, so it's flagged (amber, softer than a reserved gap).
      bg = 'rgba(245,158,11,0.14)';
      border = '1px solid rgba(245,158,11,0.55)';
      const rateVal = target ? target.targetADR * weekendFactor(date, fs) : suggest(date)?.rate;
      rateEl = el('div', { style: 'font-size:12px;font-style:italic;color:var(--text-muted)' }, rateVal != null ? formatMoney(rateVal, ccy, { maxFrac: 0 }) : '—');
      badge = 'why?';
    } else if (info?.type === 'owner' || isBlocked) {
      // Owner block with a reason noted — accounted for, so neutral. The
      // isBlocked fallback covers blocks with no uid, which classifyBlockedDates
      // can't type but blockedDateSet still counts as unavailable.
      bg = 'rgba(100,116,139,0.12)';
      border = '1px solid rgba(100,116,139,0.4)';
      const rateVal = target ? target.targetADR * weekendFactor(date, fs) : suggest(date)?.rate;
      rateEl = el('div', { style: 'font-size:12px;font-style:italic;color:var(--text-muted)' }, rateVal != null ? formatMoney(rateVal, ccy, { maxFrac: 0 }) : '—');
      badge = info?.type === 'window' ? 'window' : 'closed';
    } else if (date < tStr) {
      // A past night nobody booked or closed — just an unsold night, nothing
      // left to price.
      bg = 'rgba(100,116,139,0.04)';
      border = '1px dashed var(--border)';
      rateEl = el('div', { style: 'font-size:12px;color:var(--text-muted);opacity:.6' }, '—');
      badge = 'empty';
    } else if (target) {
      // Confirmed target overrides the suggestion — show it as the published rate.
      rateEl = el('div', { style: 'font-size:13px;font-weight:700;color:var(--text)' }, formatMoney(target.targetADR * weekendFactor(date, fs), ccy, { maxFrac: 0 }));
      badge = 'target';
    } else {
      const s = suggest(date);
      rateEl = el('div', { style: 'font-size:12px;font-style:italic;color:var(--text-muted)' }, s ? formatMoney(s.rate, ccy, { maxFrac: 0 }) : '—');
      badge = s ? (s.confidence || 'sugg') : '';
    }

    const cell = el('div', {
      style: `position:relative;min-height:66px;padding:6px;border-radius:6px;border:${border};background:${bg};cursor:pointer;` +
             (isToday ? 'box-shadow:0 0 0 2px var(--accent,#6366f1) inset;' : '')
    });
    const badgeColor = badge === 'booked' ? '#10b981' : badge === 'gap' ? '#ef4444' : badge === 'noted' ? '#8b5cf6' : (badge === 'closed' || badge === 'window') ? '#64748b' : badge === 'why?' ? '#d97706' : badge === 'empty' ? 'var(--text-muted)' : badge === 'target' ? '#6366f1' : badge === 'low' ? '#f59e0b' : 'var(--text-muted)';
    const badgeText  = badge === 'booked' ? 'booked' : badge === 'gap' ? 'gap' : badge === 'noted' ? 'noted' : badge === 'closed' ? 'closed' : badge === 'window' ? 'not open' : badge === 'why?' ? 'why?' : badge === 'empty' ? 'empty' : badge === 'target' ? 'target' : badge === 'low' ? '?' : badge === 'medium' ? '~' : badge === 'high' ? 'sugg' : badge ? 'sugg' : '';
    cell.appendChild(el('div', { style: 'display:flex;justify-content:space-between;align-items:center' },
      el('span', { style: 'font-size:12px;font-weight:600;color:var(--text-muted)' }, String(d)),
      badgeText ? el('span', { style: `font-size:8px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:${badgeColor}` }, badgeText) : null
    ));
    cell.appendChild(el('div', { style: 'margin-top:8px;text-align:center' }, rateEl));
    cell.onclick = () => openDayDetail(date, { hist, isBlocked, blockInfo: info, suggest, ccy, target, propertyId, onChange: onAutoRefresh });
    grid.appendChild(cell);
  }

  body.appendChild(grid);

  // Legend
  const legend = el('div', { class: 'flex gap-8', style: 'flex-wrap:wrap;margin-top:14px;font-size:11px;color:var(--text-muted)' });
  const chip = (color, label) => el('span', { class: 'flex gap-4', style: 'align-items:center' },
    el('span', { style: `width:11px;height:11px;border-radius:3px;background:${color};display:inline-block` }),
    el('span', {}, label)
  );
  legend.appendChild(chip('rgba(16,185,129,0.30)', 'Booked (actual rate)'));
  legend.appendChild(chip('rgba(239,68,68,0.20)', 'Reserved, no payment — needs a reason'));
  legend.appendChild(chip('rgba(139,92,246,0.25)', 'Reserved, no payment — reason noted'));
  legend.appendChild(chip('rgba(245,158,11,0.25)', 'Closed by owner, no payment — needs a reason'));
  legend.appendChild(chip('rgba(100,116,139,0.20)', 'Closed — reason noted'));
  legend.appendChild(chip('rgba(100,116,139,0.20)', 'not open = beyond your Airbnb availability window'));
  legend.appendChild(chip('rgba(100,116,139,0.06)', 'Past, not booked (empty)'));
  if (target) legend.appendChild(chip('#6366f1', `target = confirmed ${formatMoney(target.targetADR, ccy, { maxFrac: 0 })}${fs.weekendUpliftPct ? ` (Fri/Sat +${fs.weekendUpliftPct}%)` : ''}`));
  legend.appendChild(chip('transparent', 'Open · sugg = high confidence · ~ = medium · ? = low'));
  body.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);margin-top:6px' }, 'Click a night that isn\'t booked to set or change its status.'));
  body.appendChild(legend);

  const calInfo    = calendarFor(_propId);
  const refreshing = _icalRefreshing.has(_propId);
  const calUrl     = byId('properties', _propId)?.airbnbCalUrl || calInfo?.url || '';
  // Refresh: the GitHub calendar sync for every property (and, with an own
  // calendar proxy, this browser fetches too).
  const refreshAll = () => {
    if (hasOwnProxy()) autoRefreshICal(_propId, onAutoRefresh, { force: true });
    if (calSyncSettings().secretKey || !hasOwnProxy()) refreshNow(onAutoRefresh);
  };
  // One line: what's imported, when it last synced, one Refresh.
  const syncedLine = calUrl ? syncLine(_propId, onAutoRefresh, {
    lead: calInfo?.importedAt ? `${(calInfo.blocks || []).length} reserved period(s)` : '',
    onRefresh: refreshAll
  }) : null;
  if (syncedLine) {
    syncedLine.style.marginTop = '8px';
    body.appendChild(syncedLine);
    const lastErr = _icalLastError.get(_propId);
    if (lastErr && !refreshing) {
      body.appendChild(el('div', { style: 'margin-top:4px;font-size:11px;color:var(--danger,#ef4444)' },
        `Last refresh through your calendar proxy failed (${new Date(lastErr.at).toLocaleTimeString()}): ${lastErr.msg}.`));
    }
  } else if (calUrl) {
    const infoWrap = el('div', { style: 'margin-top:8px;font-size:11px;color:var(--text-muted);display:flex;align-items:center;gap:8px;flex-wrap:wrap' });
    infoWrap.appendChild(el('span', {}, calInfo?.importedAt
      ? `Calendar imported ${fmtDate(calInfo.importedAt)} · ${(calInfo.blocks || []).length} reserved period(s).`
      : 'Airbnb calendar not imported yet.'));
    const refreshLnk = el('span', { style: `color:var(--accent,#6366f1);cursor:${refreshing ? 'default' : 'pointer'};text-decoration:underline` },
      refreshing ? 'refreshing…' : 'Refresh');
    if (!refreshing) refreshLnk.onclick = refreshAll;
    infoWrap.appendChild(refreshLnk);
    body.appendChild(infoWrap);
    const lastErr = _icalLastError.get(_propId);
    if (lastErr && !refreshing) {
      body.appendChild(el('div', { style: 'margin-top:4px;font-size:11px;color:var(--danger,#ef4444)' },
        `Last refresh through your calendar proxy failed (${new Date(lastErr.at).toLocaleTimeString()}): ${lastErr.msg}.`));
    }
  } else {
    body.appendChild(el('div', {
      style: 'margin-top:10px;padding:8px 12px;border-radius:6px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.25);font-size:12px;display:flex;align-items:center;gap:8px'
    },
      el('span', { style: 'color:#ef4444;font-size:14px' }, '⚠'),
      el('span', {}, 'No Airbnb iCal URL set for this property — upcoming reservations won\'t show as blocked. Add the iCal URL in ',
        el('strong', {}, 'Properties → Edit Property → Airbnb iCal URL'), '.')
    ));
  }

  card.appendChild(body);
}

// Form for a closure you add (or edit) on nights the calendar shows as open.
// Dates are first and last night, inclusive; stored end is exclusive.
const CLOSURE_REASONS = GAP_REASONS.filter(r => !['off_platform', 'payment_pending'].includes(r.value));
function renderClosureEditor(propertyId, closure, date, done) {
  const box = el('div', { style: 'margin:8px 0;padding:10px 12px;border-radius:6px;border-left:3px solid #64748b;background:rgba(100,116,139,0.08);font-size:12px' });
  box.appendChild(el('div', { style: 'font-weight:700;color:var(--text);margin-bottom:6px' }, closure ? 'Closed period' : 'Mark nights as closed'));
  const fromInp = input({ type: 'date', value: closure?.start || date });
  const toInp = input({ type: 'date', value: closure ? addDaysYmd(closure.end, -1) : date });
  const reasonSel = select(closure ? CLOSURE_REASONS : [{ value: '', label: 'Choose a reason…' }, ...CLOSURE_REASONS], closure?.reason || '');
  const noteInp = textarea({ placeholder: 'Optional note', rows: 2 });
  noteInp.value = closure?.note || '';
  noteInp.style.width = '100%';
  box.appendChild(el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' }, formRow('First night', fromInp), formRow('Last night', toInp)));
  box.appendChild(formRow('Reason', reasonSel));
  box.appendChild(noteInp);
  const btns = el('div', { style: 'display:flex;gap:8px;margin-top:8px' });
  btns.appendChild(button('Save', { variant: 'primary sm', onClick: () => {
    const start = fromInp.value, last = toInp.value;
    if (!start || !last || last < start) { toast('Check the dates — the last night can\'t be before the first', 'warning'); return; }
    if (!reasonSel.value) { toast('Choose a reason', 'warning'); return; }
    const id = closure?.id || newId('sba');
    upsert('strBlockAnnotations', { ...(closure || {}), id, propertyId, uid: closure?.uid || `manual:${id}`, manual: true,
      start, end: addDaysYmd(last, 1), reason: reasonSel.value, note: noteInp.value.trim() });
    toast('Closed period saved', 'success');
    done();
  } }));
  if (closure) {
    btns.appendChild(button('Remove (reopen nights)', { variant: 'sm ghost', onClick: () => {
      softDelete('strBlockAnnotations', closure.id);
      toast('Closed period removed', 'success');
      done();
    } }));
  }
  box.appendChild(btns);
  box.appendChild(el('div', { style: 'color:var(--text-muted);margin-top:6px;font-size:11px' },
    'Only changes how these nights show here (and they\'re published as unavailable in the rates feed) — it does not change Airbnb.'));
  return box;
}

// ── Day detail modal ──────────────────────────────────────────────────────────
function openDayDetail(date, { hist, isBlocked, blockInfo, suggest, ccy, target, propertyId, onChange }) {
  const done = () => { closeModal(); onChange?.(); };
  const isPast = date < todayStr();
  const body = el('div', {});
  const row = (label, value, muted) => {
    const v = el('strong', {}, value);
    if (muted) v.style.color = 'var(--text-muted)';
    return el('div', { class: 'flex justify-between', style: 'padding:6px 0;border-bottom:1px solid var(--border);font-size:13px' },
      el('span', { class: 'muted' }, label), v);
  };
  const section = txt => el('div', { style: 'font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted);margin:12px 0 4px' }, txt);
  const fmt = (v, c) => formatMoney(v, c || ccy, { maxFrac: 2 });

  body.appendChild(el('div', { style: 'font-size:15px;font-weight:600;margin-bottom:10px' }, fmtDate(date)));

  if (hist) {
    body.appendChild(row('Status', 'Booked'));
    if (hist.label) body.appendChild(row('Guest', hist.label));
    if (hist.code)  body.appendChild(row('Confirmation', hist.code));
    if (hist.checkIn) body.appendChild(row('Stay', `${fmtDate(hist.checkIn)} – ${fmtDate(hist.checkOut)} (${hist.nights} night${hist.nights !== 1 ? 's' : ''})`));
    if (hist.bookingDate) body.appendChild(row('Booked on', fmtDate(hist.bookingDate)));
    if (hist.feeModel) body.appendChild(row('Airbnb fee', `${FEE_MODEL_LABEL[hist.feeModel]} · ${(hist.feeRate * 100).toFixed(1)}%`));

    body.appendChild(section('Nightly Rate Breakdown'));
    body.appendChild(row('Airbnb daily rate (excl. cleaning, today\'s fee terms)', fmt(hist.rate, hist.currency)));
    if (hist.payout != null) body.appendChild(row('You received per night (excl. cleaning)', fmt(hist.payout, hist.currency), true));
    body.appendChild(row('ADR (incl. cleaning amortised)', fmt(hist.adr, hist.currency), true));
    if (hist.lead != null) body.appendChild(row('Booked ahead', `${hist.lead} day${hist.lead !== 1 ? 's' : ''}${isLastMinute(hist.lead) ? ` — last-minute, counts ${LAST_MINUTE_WEIGHT}× in recommendations` : ''}`, true));
    if (!hist.feeModel) body.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);padding:4px 0' }, 'Direct booking — shown here, but recommendations learn from Airbnb bookings only.'));

    if (hist.amount != null && hist.nights) {
      body.appendChild(section('Booking Totals'));
      if (hist.feeModel && hist.gross != null) body.appendChild(row('Booking total on Airbnb (before Airbnb\'s fee)', fmt(hist.gross, hist.currency)));
      body.appendChild(row(hist.feeModel ? 'Paid out to you' : 'Total booking amount', fmt(hist.amount, hist.currency)));
      if (hist.cleaningFee != null) body.appendChild(row('of which cleaning fee (as charged)', fmt(hist.cleaningFee, hist.currency), true));
      body.appendChild(section('Formula'));
      const clean = hist.cleaningFee || 0;
      if (hist.feeModel === 'split' && feesFor(propertyId).feeProtect !== 'guest') {
        body.appendChild(row('Airbnb daily rate (pays you the same after today\'s fee)', fmt(hist.rate, hist.currency)));
      } else if (hist.feeModel === 'split') {
        const fs = feesFor(propertyId);
        const g = (1 + fs.guestFeePct / 100).toFixed(2);
        if (fs.cleaningStrategy === 'raise') body.appendChild(row('Airbnb daily rate', `(${fmt(hist.gross, hist.currency)} − ${fmt(clean, hist.currency)} cleaning) ÷ ${hist.nights} × ${g} old guest fee = ${fmt(hist.rate, hist.currency)}`));
        else {
          body.appendChild(row('Guest paid (incl. old guest fee)', `${fmt(hist.gross, hist.currency)} × ${g} = ${fmt(hist.gross * (1 + fs.guestFeePct / 100), hist.currency)}`));
          body.appendChild(row('Airbnb daily rate', `(${fmt(hist.gross * (1 + fs.guestFeePct / 100), hist.currency)} − ${fmt(clean, hist.currency)} cleaning) ÷ ${hist.nights} = ${fmt(hist.rate, hist.currency)}`));
        }
      } else if (hist.feeModel) {
        body.appendChild(row('Airbnb daily rate', `(${fmt(hist.gross, hist.currency)} − ${fmt(clean, hist.currency)} cleaning) ÷ ${hist.nights} = ${fmt(hist.rate, hist.currency)}`));
      } else {
        body.appendChild(row('Nightly price', `(${fmt(hist.amount, hist.currency)} − ${fmt(clean, hist.currency)} cleaning) ÷ ${hist.nights} = ${fmt(hist.rate, hist.currency)}`));
      }
    }
  } else {
    const statusLabel = blockInfo?.type === 'owner' ? 'Closed on Airbnb'
      : blockInfo?.type === 'reserved' ? 'Reserved on Airbnb — no payment recorded'
      : blockInfo?.type === 'manual' ? 'Closed (added by you)'
      : blockInfo?.type === 'window' ? 'Not open for booking yet (beyond your Airbnb availability window)'
      : isBlocked ? 'Reserved / blocked (iCal)' : isPast ? 'Not booked (empty night)' : 'Open';
    body.appendChild(row('Status', statusLabel));
    // Status editing for nights without a booking: an Airbnb block's reason
    // (same row as the banner, so a wrong reason can be changed or cleared),
    // a closure you added, or marking open nights as closed.
    const gap = (blockInfo?.type === 'reserved' || blockInfo?.type === 'owner') && propertyId
      ? findCalendarPaymentGaps(propertyId).find(g => g.uid === blockInfo.uid) : null;
    if (gap) {
      body.appendChild(el('div', { style: 'margin:8px 0' }, renderGapRow(gap, propertyId, done)));
    } else if (blockInfo?.type === 'manual' && propertyId) {
      body.appendChild(renderClosureEditor(propertyId, blockInfo.annotation, date, done));
    } else if (!isBlocked && propertyId) {
      const host = el('div', { style: 'margin:8px 0' });
      host.appendChild(button('Mark as closed…', { variant: 'sm ghost', onClick: () => {
        host.innerHTML = '';
        host.appendChild(renderClosureEditor(propertyId, null, date, done));
      } }));
      body.appendChild(host);
    } else if (blockInfo?.type === 'reserved' || blockInfo?.type === 'owner') {
      const own = blockInfo.type === 'owner';
      const box = el('div', {
        style: `margin:8px 0;padding:8px 10px;border-radius:6px;font-size:12px;border-left:3px solid ${blockInfo.annotation ? '#8b5cf6' : own ? '#f59e0b' : '#ef4444'};` +
               `background:${blockInfo.annotation ? 'rgba(139,92,246,0.10)' : own ? 'rgba(245,158,11,0.10)' : 'rgba(239,68,68,0.10)'}`
      });
      if (blockInfo.annotation) {
        box.appendChild(el('div', { style: 'font-weight:700;color:var(--text);margin-bottom:2px' },
          `Noted: ${GAP_REASON_LABEL.get(blockInfo.annotation.reason) || blockInfo.annotation.reason}`));
        if (blockInfo.annotation.note) box.appendChild(el('div', { style: 'color:var(--text-muted)' }, blockInfo.annotation.note));
      } else {
        box.appendChild(el('div', { style: 'font-weight:700;color:var(--text);margin-bottom:2px' },
          blockInfo.type === 'owner' ? 'Closed with no payment — why?' : 'No matching payment for this reservation'));
        box.appendChild(el('div', { style: 'color:var(--text-muted)' },
          'Assign a reason in the banner above the calendar, or record the payment if it was a booking (off-platform, or not imported yet).'));
      }
      body.appendChild(box);
    }
    if (target && !isPast && !suggest(date)) {
      const mo1 = Number(date.slice(5, 7));
      const box = el('div', { style: 'margin:8px 0;padding:8px 10px;border-radius:6px;background:rgba(99,102,241,0.10);border-left:3px solid #6366f1;font-size:12px' });
      box.appendChild(el('div', { style: 'font-weight:700;color:var(--text);margin-bottom:2px' },
        `Published rate: ${fmt(target.targetADR * weekendFactor(date, feesFor(propertyId)))}${isWeekendNight(date) && feesFor(propertyId).weekendUpliftPct ? ' (weekend uplift included)' : ''}`));
      box.appendChild(el('div', { style: 'color:var(--text-muted)' },
        `Confirmed ADR target for ${MONTHS[mo1 - 1]} ${date.slice(0, 4)} — this overrides the suggestion below and is the rate sent to the daily-rate feed.`));
      body.appendChild(box);
    }
    const s = isPast ? null : suggest(date);
    if (s) {
      // ── At a glance: the rate and why, in a few lines; the full working is
      // folded into "How it's calculated" below.
      const fs = feesFor(propertyId);
      const mon = MONTHS[Number(date.slice(5, 7)) - 1], yr = date.slice(0, 4);
      const cur = s.pools.find(p => p.yearsAgo === 0), priors = s.pools.filter(p => p.yearsAgo > 0);
      const nightsTxt = n => `${n} night${n !== 1 ? 's' : ''}`;
      const from = [cur ? `${mon} ${yr} (${nightsTxt(cur.entries.length)})` : '', ...priors.map(p => `${mon} ${p.yr2} (${nightsTxt(p.entries.length)})`)].filter(Boolean).join(' and ')
        || 'the property\'s overall average';
      const fmt0 = v => formatMoney(Math.round(v), ccy, { maxFrac: 0 });
      const confColor = s.confidence === 'high' ? '#10b981' : s.confidence === 'medium' ? '#f59e0b' : '#ef4444';
      const disc = target?.discountPct != null ? target.discountPct : (state.db.settings?.airbnb?.globalDiscountPct || 0);
      // A confirmed target is what's published — lead with it; the history-based suggestion follows.
      const price = target ? target.targetADR * weekendFactor(date, fs) : s.rate;
      const confLabel = { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence' }[s.confidence] || '';
      const glance = el('div', { style: 'margin:10px 0 6px;padding:10px 12px;border-radius:8px;background:var(--bg-alt,rgba(0,0,0,.04))' });
      glance.appendChild(el('div', { style: 'display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap' },
        el('div', {},
          el('div', { style: 'font-size:11px;color:var(--text-muted)' }, target ? 'Set in Airbnb — your confirmed target' : 'Set in Airbnb'),
          el('div', { style: 'font-size:24px;font-weight:700;line-height:1.2' }, fmt0(price))),
        target ? el('span', { style: 'font-size:12px;color:var(--text-muted)' }, `history suggests ${fmt0(s.rate)}`)
          : el('span', { style: `color:${confColor};font-size:12px;font-weight:600` }, `● ${confLabel}`)));
      const weekendLine = isWeekendNight(date) && fs.weekendUpliftPct ? `Friday/Saturday: +${fs.weekendUpliftPct}%` : '';
      const lines = target
        ? [`Your own price for ${mon}: ${fmt0(target.targetADR)}`, weekendLine, `Without it, the app would suggest ${fmt0(s.rate)}`]
        : [`Starting price: ${fmt0(s.weekdayRate)}, from ${from}`,
          s.growthPct ? `Already includes ${s.growthPct > 0 ? '+' : ''}${s.growthPct}% yearly growth` : 'No growth uplift',
          weekendLine,
          s.strategy && s.strategy.strategy !== 'balanced' ? s.strategy.note : '',
          ...(s.extras || [])];
      glance.appendChild(el('div', { style: 'font-size:13px;margin-top:8px;line-height:1.6' },
        ...lines.filter(Boolean).map(t => el('div', {}, t))));
      glance.appendChild(el('div', { style: 'display:flex;gap:16px;flex-wrap:wrap;font-size:12px;margin-top:8px;padding-top:8px;border-top:1px solid var(--border)' },
        el('span', {}, el('span', { class: 'muted' }, 'You receive '), el('strong', {}, `≈ ${fmt0(payoutForRate(price, fs))}`)),
        el('span', {}, el('span', { class: 'muted' }, 'Website '), el('strong', {}, fmt0(price * (1 - disc / 100))), el('span', { class: 'muted' }, disc ? ` (−${disc}%)` : ' (no discount set)'))));
      // Right under the date: the answer first, status and actions after it.
      body.insertBefore(glance, body.children[1] || null);
      const more = el('details', { style: 'margin-top:4px' });
      more.appendChild(el('summary', { style: 'cursor:pointer;font-size:12px;color:var(--accent,#6366f1);padding:4px 0' }, 'How it\'s calculated'));
      // ── Confidence ──
      more.appendChild(el('div', { style: 'font-size:12px;color:var(--text-muted);margin:6px 0 4px' }, `Confidence: ${s.confidence} (${s.effectiveN} weighted nights)`));
      if (s.confidenceNote) {
        more.appendChild(el('div', { style: `font-size:12px;padding:5px 8px;border-radius:4px;border-left:3px solid ${confColor};background:var(--bg-alt,rgba(0,0,0,.04));margin-bottom:8px` }, s.confidenceNote));
      }

      // ── Why reasoning ──
      if (s.why) {
        more.appendChild(section('Why This Rate?'));
        more.appendChild(el('div', { style: 'font-size:12px;line-height:1.5;padding:3px 0 4px' }, s.why));
      }

      // ── Current-year cross-month context ──
      if (s.currentYearContext) {
        const ctx = s.currentYearContext;
        const yr = date.slice(0, 4);
        const ctxBox = el('div', { style: 'margin:4px 0 8px;font-size:12px;background:var(--bg-alt,rgba(0,0,0,.04));border-radius:4px;padding:7px 10px;border-left:3px solid #6366f1' });
        ctxBox.appendChild(el('div', { style: 'font-weight:600;margin-bottom:3px' }, `${yr} bookings (other months)`));
        ctxBox.appendChild(el('div', {}, `${ctx.nights} nights in ${ctx.months} — avg ADR ${fmt(ctx.avgADR)} · avg Net ${fmt(ctx.avgRate)}`));
        ctxBox.appendChild(el('div', { style: 'color:var(--text-muted);font-size:11px;margin-top:3px' },
          `These are your current-year ${yr} bookings, but from a different month. They are shown here for context — they do not directly feed the formula above. Once ${OWN_YEAR_NIGHTS} or more nights are booked for this month in ${yr}, they are used on their own.`
        ));
        more.appendChild(ctxBox);
      }

      // ── Method explanation ──
      more.appendChild(section('Suggestion Method'));
      more.appendChild(row('Basis', s.basis));
      if (s.fallbackReason) {
        more.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);padding:3px 0 6px' }, `ℹ ${s.fallbackReason}`));
      }

      // ── Pool breakdown ──
      if (s.pools && s.pools.length) {
        more.appendChild(section(`Data Pools (${s.pools.length} source${s.pools.length !== 1 ? 's' : ''})`));
        const poolTable = el('div', { style: 'font-size:12px' });
        for (const pool of s.pools) {
          const poolAvgAdr = pool.adr ?? pool.entries.reduce((a, e) => a + e.adr, 0) / pool.entries.length;
          const poolAvgNet = pool.rate ?? pool.entries.reduce((a, e) => a + e.rate, 0) / pool.entries.length;
          const poolRow = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;padding:4px 0;border-bottom:1px solid var(--border)' });
          const left = el('div', {});
          left.appendChild(el('div', { style: 'font-weight:600' }, pool.label));
          const wLabel = Number.isInteger(pool.weight) ? `${pool.weight}` : pool.weight.toFixed(2);
          const lmNights = pool.entries.filter(e => isLastMinute(e.lead)).length;
          left.appendChild(el('div', { style: 'color:var(--text-muted);font-size:11px' }, `${pool.entries.length} night${pool.entries.length !== 1 ? 's' : ''}${lmNights ? ` (${lmNights} last-minute at ½)` : ''} · weight ${wLabel}×`));
          const right = el('div', { style: 'text-align:right' });
          right.appendChild(el('div', {}, `ADR ${fmt(poolAvgAdr)}`));
          right.appendChild(el('div', { style: 'color:var(--text-muted);font-size:11px' }, `Rate ${fmt(poolAvgNet)} (weekday)`));
          poolRow.appendChild(left); poolRow.appendChild(right);
          poolTable.appendChild(poolRow);
        }
        more.appendChild(poolTable);

        // Blended formula when multiple pools
        if (s.pools.length > 1) {
          const fmlaEl = el('div', { style: 'margin-top:6px;font-size:12px;background:var(--bg-alt,rgba(0,0,0,.04));border-radius:4px;padding:6px 8px' });
          const adrParts = s.pools.map(p => {
            const w = (p.n ?? p.entries.length) * p.weight;   // last-minute nights count ½
            return `${fmt(p.adr)}×${w.toFixed(1)}`;
          }).join(' + ');
          const totalW = s.pools.reduce((a, p) => a + (p.n ?? p.entries.length) * p.weight, 0);
          fmlaEl.appendChild(el('div', {}, `ADR = (${adrParts}) ÷ ${totalW.toFixed(1)} = ${fmt(s.adr / (1 + (s.weekendUpliftPct || 0) / 100))}`));
          const netParts = s.pools.map(p => {
            const w = (p.n ?? p.entries.length) * p.weight;   // last-minute nights count ½
            return `${fmt(p.rate)}×${w.toFixed(1)}`;
          }).join(' + ');
          fmlaEl.appendChild(el('div', { style: 'margin-top:2px' }, `Rate = (${netParts}) ÷ ${totalW.toFixed(1)} = ${fmt(s.weekdayRate ?? s.rate)}${s.weekendUpliftPct ? ` → +${s.weekendUpliftPct}% weekend = ${fmt(s.rate)}` : ''}`));
          more.appendChild(fmlaEl);
        }
      }

      // ── Suggested rates ──
      more.appendChild(section('Suggested Rate — set this in Airbnb'));
      if (s.historyRate != null && Math.abs(s.rate - s.historyRate) > 0.005)
        more.appendChild(row('History-based rate → after strategy, special dates, gap nights, limits', `${fmt(s.historyRate)} → ${fmt(s.rate)}`));
      more.appendChild(row('ADR (incl. cleaning amortised)', fmt(s.adr)));
      more.appendChild(row('Airbnb daily rate (excl. cleaning)', fmt(s.rate)));
      {
        // Suggestions are payouts per night, learnt from old- and new-fee
        // bookings alike; this is the price that pays that out today.
        const fs = feesFor(propertyId);
        if (s.weekendUpliftPct) more.appendChild(row(`Weekend uplift (Fri/Sat)`, `${fmt(s.weekdayRate)} weekday + ${s.weekendUpliftPct}%`, true));
        if (s.growthPct) more.appendChild(row('Yearly growth applied to past years', `+${s.growthPct}%/yr`, true));
        more.appendChild(row(`You'd receive (after Airbnb's ${fs.hostOnly ? fs.hostFeePct : fs.splitHostFeePct}% fee)`, fmt(payoutForRate(s.rate, fs)), true));
      }
      const cleanEst = s.adr - s.rate;
      if (cleanEst > 0.01) more.appendChild(row('Est. cleaning per night', fmt(cleanEst), true));

      if (s.sources && s.sources.length) {
        // De-duplicate nights → unique bookings keyed by checkIn|checkOut
        const bkMap = new Map();
        for (const src of s.sources) {
          const key = src.checkIn && src.checkOut ? `${src.checkIn}|${src.checkOut}` : src.date;
          if (!bkMap.has(key)) bkMap.set(key, {
            checkIn: src.checkIn, checkOut: src.checkOut,
            code: src.code, label: src.label,
            feeModel: src.feeModel, bookingDate: src.bookingDate, lastMinute: isLastMinute(src.lead),
            rateSum: 0, adrSum: 0, n: 0
          });
          const b = bkMap.get(key); b.rateSum += src.rate; b.adrSum += src.adr; b.n++;
        }
        const bks = [...bkMap.values()].sort((a, b) => (a.checkIn || '').localeCompare(b.checkIn || ''));

        more.appendChild(section(`Source bookings (${bks.length} booking${bks.length !== 1 ? 's' : ''} · ${s.sources.length} nights)`));
        for (const b of bks) {
          const avgNet = b.rateSum / b.n, avgAdr = b.adrSum / b.n;
          const dateRange = b.checkIn ? `${fmtDate(b.checkIn)} – ${fmtDate(b.checkOut)}` : '—';
          const guest = b.label || b.code || 'Guest';
          const bkRow = el('div', { style: 'padding:5px 0;border-bottom:1px solid var(--border);font-size:12px' });
          bkRow.appendChild(el('div', { style: 'display:flex;justify-content:space-between' },
            el('span', { style: 'font-weight:600' }, guest),
            el('span', { style: 'color:var(--text-muted)' }, `${b.n} night${b.n !== 1 ? 's' : ''}`)
          ));
          const bookedInfo = [b.bookingDate ? `booked ${fmtDate(b.bookingDate)}` : '', b.feeModel ? FEE_MODEL_LABEL[b.feeModel] : '', b.lastMinute ? `last-minute (½ weight)` : ''].filter(Boolean).join(' · ');
          bkRow.appendChild(el('div', { style: 'color:var(--text-muted);font-size:11px;margin-top:1px' }, bookedInfo ? `${dateRange} · ${bookedInfo}` : dateRange));
          bkRow.appendChild(el('div', { style: 'display:flex;gap:12px;margin-top:3px' },
            el('span', {}, `ADR ${fmt(avgAdr)}`),
            el('span', { style: 'color:var(--text-muted)' }, `Net ${fmt(avgNet)}`),
            Math.abs(avgAdr - avgNet) > 0.5 ? el('span', { style: 'color:var(--text-muted)' }, `Clean ${fmt(avgAdr - avgNet)}/night`) : null
          ));
          more.appendChild(bkRow);
        }

        // Weighted average formula (compact, up to 4 bookings)
        const totalN = s.sources.length;
        const avgNet = s.sources.reduce((s, r) => s + r.rate, 0) / totalN;
        const avgAdr = s.sources.reduce((s, r) => s + r.adr,  0) / totalN;
        const formulaEl = el('div', { style: 'margin-top:8px;font-size:12px;background:var(--bg-alt,rgba(0,0,0,.04));border-radius:4px;padding:6px 8px' });
        if (bks.length <= 4) {
          const adrParts = bks.map(b => `${fmt(b.adrSum / b.n)}×${b.n}`).join(' + ');
          const netParts = bks.map(b => `${fmt(b.rateSum / b.n)}×${b.n}`).join(' + ');
          formulaEl.appendChild(el('div', {}, `ADR = (${adrParts}) ÷ ${totalN} = ${fmt(avgAdr)}`));
          formulaEl.appendChild(el('div', { style: 'margin-top:2px' }, `Net = (${netParts}) ÷ ${totalN} = ${fmt(avgNet)}`));
        } else {
          formulaEl.appendChild(el('div', {}, `Plain average of these bookings (the suggestion above also applies growth, weekday and last-minute weighting): ADR ${fmt(avgAdr)} over ${totalN} nights from ${bks.length} bookings`));
          formulaEl.appendChild(el('div', { style: 'margin-top:2px' }, `Airbnb daily rate ${fmt(avgNet)}`));
        }
        more.appendChild(formulaEl);
      }
      body.appendChild(more);
    } else {
      body.appendChild(el('div', { style: 'padding:8px 0;font-size:13px;color:var(--text-muted)' }, 'No historic data yet to suggest a rate.'));
    }
  }

  openModal({ title: 'Daily Rate Detail', body, footer: [button('Close', { onClick: closeModal })] });
}

// ── Airbnb iCal auto-refresh ──────────────────────────────────────────────────
// Silently re-fetches iCal whenever the URL is known but the strCalendars record
// is missing or older than 4 hours. Called on every rerender so the blocks are
// always current and the record self-heals after any sync overwrite.
const hasOwnProxy = () => !!state.db.settings?.airbnb?.icalProxyUrl;

async function autoRefreshICal(propertyId, onDone, { force = false } = {}) {
  if (_icalRefreshing.has(propertyId)) return;
  const prop     = byId('properties', propertyId);
  const existing = calendarFor(propertyId);
  const url      = prop?.airbnbCalUrl || existing?.url || '';
  if (!url) return;
  const freshMs  = 4 * 60 * 60 * 1000; // 4-hour cache window
  if (!force && existing && (Date.now() - (existing.updatedAt || 0)) < freshMs) return;
  if (!force && Date.now() - (_icalLastAttempt.get(propertyId) || 0) < ICAL_RETRY_MS) return;
  _icalLastAttempt.set(propertyId, Date.now());

  _icalRefreshing.add(propertyId);
  let failed = false;
  try {
    const text   = await fetchICal(url);
    const events = parseICal(text);
    const fresh  = events
      .filter(e => e.start && e.end)
      .map(e => ({ start: e.start, end: e.end, uid: e.uid || '', summary: e.summary || '' }));
    // Defensive: an empty feed while future blocks are stored is far more
    // likely a bad/partial response than every booking vanishing — keep the
    // stored calendar untouched (don't even re-stamp importedAt).
    if (fresh.length === 0 && (existing?.blocks || []).some(b => b.end && b.end > todayStr())) return;
    // mergeBlocksChecked keeps the stored blocks when the fresh feed lost
    // most upcoming blocks (a cut-off response); a refresh the user clicked
    // accepts the drop but says so.
    const { blocks, refused } = mergeBlocksChecked(existing?.blocks, fresh, todayStr(), { allowSharpDrop: force });
    if (refused) {
      console.warn(`[ical] ${refused}`);
      if (force) toast(refused, 'warning');
      return;
    }
    if (force) {
      const isFut = b => b.end && b.end > todayStr();
      const before = (existing?.blocks || []).filter(isFut).length;
      const after = fresh.filter(isFut).length;
      if (before >= 3 && after * 2 < before) toast(`Calendar refreshed: ${after} upcoming block(s), down from ${before}.`, 'warning');
    }
    const rec = existing
      ? { ...existing, url, blocks, importedAt: todayStr() }
      : { id: newId('stc'), propertyId, url, blocks, importedAt: todayStr() };
    upsert('strCalendars', rec);
    _icalLastError.delete(propertyId);
    onDone?.();
  } catch (err) {
    // Leave the stored calendar intact, but don't fail silently: remember why
    // (shown under the calendar) and say so when the refresh was clicked.
    failed = true;
    const msg = err?.message || 'the calendar could not be fetched';
    _icalLastError.set(propertyId, { msg, at: Date.now() });
    console.warn('[ical] refresh failed:', msg);
    if (force) toast(`Airbnb calendar refresh failed: ${msg}`, 'danger', 10000);
  } finally {
    _icalRefreshing.delete(propertyId);
    // Redraw after a click or a failure, so "refreshing…" never stays on
    // screen and the failure shows (a failed automatic retry waits ICAL_RETRY_MS).
    if (force || failed) onDone?.();
  }
}


// ── ADR Analysis section ──────────────────────────────────────────────────────
function renderAnalysis(container, targetHost, { propertyId, year, month1, ccy, onRerender }) {
  container.innerHTML = '';
  const anchor = `${year}-${String(month1).padStart(2, '0')}`;
  const histMap      = historicNightMap(propertyId); // built once, shared by the three helpers below
  const monthStats   = buildMonthlyStats(propertyId, anchor, 12, histMap);
  const recommendedADR = computeRecommendedADR(propertyId, month1, histMap, year);
  const confirmed    = getConfirmedTarget(propertyId, anchor);
  const currentStats = monthStats.find(s => s.month === anchor) || { month: anchor, adr: null, netRate: null, nights: 0, days: daysInMonth(year, month1), occ: 0 };

  const card = el('div', { class: 'card', style: 'margin-top:16px' });
  const inner = el('div', { style: 'padding:16px' });
  card.appendChild(inner);

  inner.appendChild(el('div', { style: 'font-size:14px;font-weight:700;margin-bottom:14px' }, 'ADR Analysis'));

  const occData = buildOccupancyByYear(propertyId, month1, histMap, year);
  inner.appendChild(el('div', { style: 'font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--text-muted);margin-bottom:8px' }, `${MONTHS[month1 - 1]} — Year over Year`));
  inner.appendChild(renderYearComparisonTable(occData, month1, ccy));

  inner.appendChild(renderTrendChart(monthStats, anchor, confirmed, ccy));
  inner.appendChild(renderInsights({ monthStats, anchor, currentStats, recommendedADR, confirmed, ccy, propertyId }));
  targetHost.innerHTML = '';
  targetHost.appendChild(el('div', { class: 'card', style: 'margin-top:16px' },
    renderADRTargetForm({ propertyId, anchor, recommendedADR, confirmed, ccy, onRerender })));

  container.appendChild(card);
}

function renderTrendChart(monthStats, anchor, confirmed, ccy) {
  const wrap = el('div', { style: 'margin-bottom:16px' });
  const data = monthStats.slice(-12);
  const allVals = data.flatMap(s => [s.adr, s.netRate]).filter(Boolean);
  if (confirmed?.targetADR) allVals.push(confirmed.targetADR);
  const maxVal = allVals.length ? Math.max(...allVals) * 1.15 : 200;

  const W = 60, H = 80, cols = data.length;
  const svgW = W * cols;
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${svgW} ${H + 22}`);
  svg.style.cssText = 'width:100%;height:130px;display:block';
  svg.setAttribute('preserveAspectRatio', 'none');

  // Confirmed target dashed line
  if (confirmed?.targetADR) {
    const ty = H - (confirmed.targetADR / maxVal) * H;
    const line = document.createElementNS(svgNS, 'line');
    line.setAttribute('x1', '0'); line.setAttribute('y1', ty);
    line.setAttribute('x2', String(svgW)); line.setAttribute('y2', ty);
    line.setAttribute('stroke', '#ef4444'); line.setAttribute('stroke-width', '1');
    line.setAttribute('stroke-dasharray', '4 3'); line.setAttribute('opacity', '0.8');
    svg.appendChild(line);
    const ltxt = document.createElementNS(svgNS, 'text');
    ltxt.setAttribute('x', '2'); ltxt.setAttribute('y', String(ty - 2));
    ltxt.setAttribute('font-size', '6'); ltxt.setAttribute('fill', '#ef4444');
    ltxt.textContent = `Target ${formatMoney(confirmed.targetADR, ccy, { maxFrac: 0 })}`;
    svg.appendChild(ltxt);
  }

  const netPoints = [];
  data.forEach((s, i) => {
    const cx = i * W + W / 2;
    const isAnchor = s.month === anchor;

    if (s.adr != null) {
      const bh = (s.adr / maxVal) * H;
      const rect = document.createElementNS(svgNS, 'rect');
      rect.setAttribute('x', String(i * W + W * 0.15));
      rect.setAttribute('y', String(H - bh));
      rect.setAttribute('width', String(W * 0.7));
      rect.setAttribute('height', String(bh));
      rect.setAttribute('rx', '2');
      rect.setAttribute('fill', isAnchor ? '#6366f1' : '#10b981');
      rect.setAttribute('opacity', isAnchor ? '1' : '0.65');
      svg.appendChild(rect);

      const vtxt = document.createElementNS(svgNS, 'text');
      vtxt.setAttribute('x', String(cx)); vtxt.setAttribute('y', String(H - bh - 2));
      vtxt.setAttribute('text-anchor', 'middle'); vtxt.setAttribute('font-size', '5.5');
      vtxt.setAttribute('fill', 'currentColor');
      vtxt.textContent = formatMoney(s.adr, ccy, { maxFrac: 0 });
      svg.appendChild(vtxt);
    }

    if (s.netRate != null) {
      const ny = H - (s.netRate / maxVal) * H;
      netPoints.push(`${cx},${ny}`);
      const dot = document.createElementNS(svgNS, 'circle');
      dot.setAttribute('cx', String(cx)); dot.setAttribute('cy', String(ny)); dot.setAttribute('r', '2.5');
      dot.setAttribute('fill', '#f59e0b');
      svg.appendChild(dot);
    }

    const mo = MONTHS[Number(s.month.slice(5, 7)) - 1].slice(0, 3);
    const yr = s.month.slice(2, 4);
    const lbl = document.createElementNS(svgNS, 'text');
    lbl.setAttribute('x', String(cx)); lbl.setAttribute('y', String(H + 14));
    lbl.setAttribute('text-anchor', 'middle'); lbl.setAttribute('font-size', '6');
    lbl.setAttribute('fill', isAnchor ? '#6366f1' : 'currentColor');
    lbl.setAttribute('opacity', isAnchor ? '1' : '0.55');
    lbl.textContent = `${mo} ${yr}`;
    svg.appendChild(lbl);
  });

  if (netPoints.length > 1) {
    const polyline = document.createElementNS(svgNS, 'polyline');
    polyline.setAttribute('points', netPoints.join(' '));
    polyline.setAttribute('fill', 'none'); polyline.setAttribute('stroke', '#f59e0b');
    polyline.setAttribute('stroke-width', '1.5'); polyline.setAttribute('opacity', '0.7');
    svg.insertBefore(polyline, svg.firstChild);
  }

  wrap.appendChild(svg);

  const leg = el('div', { style: 'display:flex;gap:14px;font-size:11px;color:var(--text-muted);margin-top:4px' });
  const chip = (color, label, dashed) => {
    const icon = dashed
      ? el('span', { style: `width:14px;height:0;border-top:2px dashed ${color};display:inline-block;margin-bottom:2px` })
      : el('span', { style: `width:10px;height:10px;border-radius:2px;background:${color};display:inline-block` });
    return el('span', { style: 'display:flex;align-items:center;gap:4px' }, icon, el('span', {}, label));
  };
  leg.appendChild(chip('#10b981', 'ADR'));
  leg.appendChild(chip('#f59e0b', 'Net nightly rate'));
  if (confirmed?.targetADR) leg.appendChild(chip('#ef4444', 'Confirmed target', true));
  wrap.appendChild(leg);
  return wrap;
}

function renderInsights({ monthStats, anchor, currentStats, recommendedADR, confirmed, ccy, propertyId }) {
  const insights = [];
  const fmt = v => formatMoney(v, ccy, { maxFrac: 0 });
  const mo1 = Number(anchor.slice(5, 7));
  const yr  = Number(anchor.slice(0, 4));

  // YoY ADR comparison
  const prevYearMo = `${yr - 1}-${String(mo1).padStart(2, '0')}`;
  const pyStats = monthStats.find(s => s.month === prevYearMo);
  if (currentStats.adr && pyStats?.adr) {
    const pct = Math.round(((currentStats.adr - pyStats.adr) / pyStats.adr) * 100);
    const dir = pct >= 0 ? '↑' : '↓';
    const color = pct >= 0 ? '#10b981' : '#ef4444';
    insights.push({ text: `ADR ${fmt(currentStats.adr)} is ${dir}${Math.abs(pct)}% vs ${MONTHS[mo1 - 1]} ${yr - 1} (${fmt(pyStats.adr)})`, color });
  }

  // Open night revenue opportunity
  if (currentStats.nights > 0 && recommendedADR) {
    const open = currentStats.days - currentStats.nights;
    if (open > 0) {
      const potential = open * recommendedADR;
      insights.push({ text: `${currentStats.nights} nights booked (${currentStats.occ}% occupancy) · ${open} open nights at recommended ${fmt(recommendedADR)} = ${fmt(potential)} potential revenue`, color: null });
    } else {
      insights.push({ text: `Month is fully booked (100% occupancy) — consider raising rates for next year`, color: '#10b981' });
    }
  }

  // 3-month ADR momentum
  const recent = monthStats.filter(s => s.adr != null).slice(-4);
  if (recent.length >= 3) {
    const first = recent[0].adr, last = recent[recent.length - 2].adr;
    const diff = last - first;
    if (Math.abs(diff) > 5) {
      const dir = diff > 0 ? 'upward' : 'downward';
      const color = diff > 0 ? '#10b981' : '#f59e0b';
      insights.push({ text: `ADR has been on a ${dir} trend over the last 3 months (${fmt(first)} → ${fmt(last)})`, color });
    }
  }

  // Upside vs recommendation — both net of cleaning (see computeRecommendedADR)
  if (currentStats.netRate && recommendedADR && currentStats.netRate < recommendedADR * 0.92) {
    const upside = recommendedADR - currentStats.netRate;
    insights.push({ text: `Current net rate ${fmt(currentStats.netRate)} is ${fmt(upside)} below the ${MONTHS[mo1 - 1]} recommendation — pricing may be conservative`, color: '#f59e0b' });
  }

  // Confirmed target note
  if (confirmed) {
    const adj = confirmed.adjustmentPct ? ` (${confirmed.adjustmentPct > 0 ? '+' : ''}${confirmed.adjustmentPct}% adjustment)` : '';
    insights.push({ text: `Confirmed target for ${MONTHS[mo1 - 1]} ${yr}: ${fmt(confirmed.targetADR)}${adj} — will be used when publishing the rate feed`, color: '#6366f1' });
  } else if (recommendedADR) {
    insights.push({ text: `Recommended Airbnb rate: ${fmt(recommendedADR)} per weekday night excl. cleaning (${MONTHS[mo1 - 1]}: last year plus yearly growth, old-fee bookings adjusted)${feesFor(propertyId).weekendUpliftPct ? ` · Fri/Sat +${feesFor(propertyId).weekendUpliftPct}%` : ''} — approve or override it on the Calendar view`, color: '#6366f1' });
  }

  if (!insights.length) return el('div', {});

  const wrap = el('div', { style: 'margin-bottom:16px' });
  wrap.appendChild(el('div', { style: 'font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--text-muted);margin-bottom:8px' }, 'Insights'));
  for (const ins of insights) {
    const row = el('div', { style: 'display:flex;gap:8px;align-items:flex-start;font-size:13px;padding:5px 0;border-bottom:1px solid var(--border)' });
    row.appendChild(el('span', { style: `color:${ins.color || 'var(--accent,#6366f1)'};flex-shrink:0;font-weight:700` }, '•'));
    row.appendChild(el('span', {}, ins.text));
    wrap.appendChild(row);
  }
  return wrap;
}

function renderADRTargetForm({ propertyId, anchor, recommendedADR, confirmed, ccy, onRerender }) {
  const mo1 = Number(anchor.slice(5, 7));
  const yr  = Number(anchor.slice(0, 4));
  const monthName = `${MONTHS[mo1 - 1]} ${yr}`;
  const fmt = v => formatMoney(v, ccy, { maxFrac: 0 });

  const wrap = el('div', {});
  const hdr = el('div', { style: 'display:flex;align-items:center;justify-content:space-between;margin-bottom:10px' });
  hdr.appendChild(el('div', { style: 'font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--text-muted)' }, `ADR Target — ${monthName}`));
  if (confirmed) {
    const badge = el('span', { style: 'font-size:11px;font-weight:600;color:#10b981;background:rgba(16,185,129,.1);padding:2px 8px;border-radius:10px' },
      `✓ Confirmed ${fmt(confirmed.targetADR)}`);
    hdr.appendChild(badge);
  }
  wrap.appendChild(hdr);

  // Recommended row
  if (recommendedADR) {
    const recRow = el('div', { style: 'font-size:13px;margin-bottom:12px' });
    recRow.appendChild(el('span', { style: 'color:var(--text-muted)' }, 'Recommended: '));
    recRow.appendChild(el('strong', {}, fmt(recommendedADR)));
    const [ry, rm] = anchor.split('-');
    const rs = buildSuggester(historicNightMap(propertyId), byId('properties', propertyId))(`${ry}-${rm}-15`);
    if (rs) recRow.appendChild(el('span', { style: 'font-size:11px;font-weight:600;margin-left:6px' }, growthText(rs.growthPct, rs.growth)));
    recRow.appendChild(el('span', { style: 'font-size:11px;color:var(--text-muted);margin-left:6px' }, `(weekday Airbnb daily rate excl. cleaning — ${MONTHS[mo1 - 1]} last year's Airbnb bookings plus yearly growth, old-fee ones adjusted)`));
    wrap.appendChild(recRow);
  } else {
    wrap.appendChild(el('div', { style: 'font-size:13px;color:var(--text-muted);margin-bottom:12px' }, 'No historical data for this month yet. Enter a target ADR manually.'));
  }

  // Form row: % adjustment → calculated value → target input
  const formRow2 = el('div', { style: 'display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap;margin-bottom:12px' });

  const adjWrap = el('div', {});
  adjWrap.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);margin-bottom:4px' }, '% Adjustment'));
  const adjInp = input({ value: confirmed?.adjustmentPct != null ? String(confirmed.adjustmentPct) : '', placeholder: 'e.g. +10', style: 'width:80px' });
  adjWrap.appendChild(adjInp);

  const arrowEl = el('div', { style: 'font-size:18px;color:var(--text-muted);padding-bottom:6px;line-height:1' }, '→');
  const adjResult = el('div', { style: 'font-size:13px;font-weight:600;color:var(--text);padding-bottom:8px;min-width:55px' },
    confirmed?.adjustmentPct != null && recommendedADR ? fmt(Math.round(recommendedADR * (1 + confirmed.adjustmentPct / 100))) : ''
  );

  const targetWrap = el('div', {});
  targetWrap.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);margin-bottom:4px' }, 'Target Airbnb rate (weekday)'));
  const targetInp = input({
    value: confirmed ? String(confirmed.targetADR) : (recommendedADR ? String(recommendedADR) : ''),
    placeholder: 'e.g. 130',
    style: 'width:100px'
  });
  targetWrap.appendChild(targetInp);

  adjInp.oninput = () => {
    const base = recommendedADR || (confirmed?.targetADR) || 0;
    const pct = parseFloat(adjInp.value);
    if (!isNaN(pct) && base) {
      const result = Math.round(base * (1 + pct / 100));
      adjResult.textContent = fmt(result);
      targetInp.value = String(result);
    } else {
      adjResult.textContent = '';
    }
    // Setting targetInp.value programmatically doesn't fire its own oninput,
    // so without this the Published rate / guest-price / saving boxes below
    // kept showing figures computed from the OLD target ADR until the user
    // separately clicked into Target ADR or Discount — the save itself was
    // always correct (it reads targetInp.value directly), just the preview
    // shown beforehand wasn't.
    updateDiscountPreview();
  };

  formRow2.appendChild(adjWrap);
  formRow2.appendChild(arrowEl);
  formRow2.appendChild(adjResult);
  formRow2.appendChild(targetWrap);
  wrap.appendChild(formRow2);

  // ── Discount row ──────────────────────────────────────────────────────────
  const discountSection = el('div', { style: 'margin-bottom:12px;padding:10px 12px;border-radius:6px;background:var(--bg-alt,rgba(0,0,0,.04));border:1px solid var(--border)' });
  discountSection.appendChild(el('div', { style: 'font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--text-muted);margin-bottom:8px' }, 'Promotional Discount'));

  const discRow = el('div', { style: 'display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap' });

  const _globalDisc = state.db.settings?.airbnb?.globalDiscountPct || 0;
  const discWrap = el('div', {});
  discWrap.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);margin-bottom:4px' },
    _globalDisc > 0 ? `Discount % (global: ${_globalDisc}%)` : 'Discount %'));
  const discInp = input({ value: confirmed?.discountPct != null ? String(confirmed.discountPct) : '',
    placeholder: _globalDisc > 0 ? `${_globalDisc} (global)` : '0', style: 'width:70px' });
  discWrap.appendChild(discInp);

  const discArrow = el('div', { style: 'font-size:18px;color:var(--text-muted);padding-bottom:6px;line-height:1' }, '→');

  const discNetWrap = el('div', {});
  discNetWrap.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);margin-bottom:4px' }, 'Published rate'));
  const discNetEl = el('div', { style: 'font-size:13px;font-weight:600;color:var(--text);padding-bottom:8px;min-width:60px' }, '');

  const discArrow2 = el('div', { style: 'font-size:18px;color:var(--text-muted);padding-bottom:6px;line-height:1' }, '→');

  const fs = feesFor(propertyId);

  const guestPriceWrap = el('div', {});
  guestPriceWrap.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);margin-bottom:4px' },
    fs.hostOnly ? `Airbnb checkout price${fs.taxPct ? ` (incl. ${fs.taxPct}% tax)` : ' (no guest fee)'}` : `Airbnb checkout price (incl. ${fs.guestFeePct + fs.taxPct}% fees)`));
  const guestPriceEl = el('div', { style: 'font-size:14px;font-weight:700;color:#6366f1;padding-bottom:6px;min-width:70px' }, '');

  const guestSavingWrap = el('div', {});
  guestSavingWrap.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);margin-bottom:4px' }, 'Guest saving'));
  const guestSavingEl = el('div', { style: 'font-size:13px;font-weight:600;color:#10b981;padding-bottom:8px;min-width:80px' }, '—');

  function updateDiscountPreview() {
    const base = parseFloat(targetInp.value) || confirmed?.targetADR || 0;
    // Empty input = use global discount; explicit value = monthly override
    const isGlobal = discInp.value.trim() === '';
    const disc     = isGlobal ? _globalDisc : (parseFloat(discInp.value) || 0);
    if (base > 0) {
      const net        = Math.round(base * (1 - disc / 100));
      const fullGuest  = Math.round(airbnbCheckoutFor(base, fs));
      const saving     = fullGuest - net;
      const savingPct  = Math.round((saving / fullGuest) * 100);
      discNetEl.textContent    = fmt(net);
      guestPriceEl.textContent = fmt(fullGuest);
      guestSavingEl.textContent = saving > 0
        ? `${fmt(saving)} less (${savingPct}% off Airbnb${isGlobal && _globalDisc > 0 ? ' · global' : ''})`
        : '—';
    } else {
      discNetEl.textContent     = '';
      guestPriceEl.textContent  = '';
      guestSavingEl.textContent = '—';
    }
  }
  discInp.oninput  = updateDiscountPreview;
  targetInp.oninput = () => { adjInp.value = ''; adjResult.textContent = ''; updateDiscountPreview(); };

  discRow.appendChild(discWrap);
  discRow.appendChild(discArrow);
  discRow.appendChild(discNetWrap);
  discRow.appendChild(discArrow2);
  discRow.appendChild(guestPriceWrap);
  discRow.appendChild(el('div', { style: 'font-size:18px;color:var(--border);padding-bottom:6px;line-height:1;align-self:flex-end' }, '|'));
  discRow.appendChild(guestSavingWrap);
  discNetWrap.appendChild(discNetEl);
  guestPriceWrap.appendChild(guestPriceEl);
  guestSavingWrap.appendChild(guestSavingEl);
  discountSection.appendChild(discRow);
  wrap.appendChild(discountSection);

  // ── Pricing strategy for this month (beats the property's, which beats the global one) ──
  {
    const prop = byId('properties', propertyId);
    const ss = strategySettings(state.db.settings?.airbnb);
    const cur = prop?.monthStrategies?.[anchor] || null;
    const inherited = prop?.pricingStrategy ? `property: ${STRATEGY_LABEL[prop.pricingStrategy]}` : `global: ${STRATEGY_LABEL[ss.strategy]}`;
    // Folded away unless this month has its own, so the page shows one picker.
    const box = el('details', { style: 'margin-bottom:12px;font-size:12px' });
    box.open = !!cur;
    box.hidden = ss.fixed;
    box.appendChild(el('summary', { style: 'cursor:pointer;color:var(--accent,#6366f1);padding:4px 0' },
      cur ? `${monthName} has its own strategy` : `Use a different strategy for ${monthName} only`));
    const sel = select([{ value: '', label: `Same as ${inherited}` }, ...STRATEGIES.map(k => ({ value: k, label: STRATEGY_LABEL[k] }))], cur?.strategy || '');
    sel.style.maxWidth = '230px';
    const pctI = input({ value: cur?.pct != null ? String(cur.pct) : '', type: 'number', min: '0', max: '100', step: '1', style: 'width:80px' });
    const pctWrap = el('label', { style: 'display:flex;align-items:center;gap:6px;font-size:12px' }, el('span', { class: 'muted' }, ''), pctI, el('span', { class: 'muted' }, '%'));
    const syncPct = () => {
      const k = sel.value;
      pctWrap.style.display = k === 'fill' || k === 'maximise' ? '' : 'none';
      pctWrap.firstChild.textContent = k === 'fill' ? 'lower by' : 'raise by';
      pctI.placeholder = String(k === 'fill' ? ss.fillPct : ss.maximisePct);
    };
    const save = () => {
      const p = byId('properties', propertyId);
      if (!p) return;
      const ms = { ...(p.monthStrategies || {}) };
      const pv = pctI.value.trim() === '' ? null : Math.max(0, Math.min(100, parseFloat(pctI.value) || 0));
      if (sel.value) ms[anchor] = { strategy: sel.value, pct: (sel.value === 'fill' || sel.value === 'maximise') ? pv : null };
      else delete ms[anchor];
      upsert('properties', { ...p, monthStrategies: ms });
      toast(`${monthName}: ${sel.value ? STRATEGY_LABEL[sel.value] + (pv != null && (sel.value === 'fill' || sel.value === 'maximise') ? ` ${sel.value === 'fill' ? '−' : '+'}${pv}%` : '') : `same as ${inherited}`}`, 'success');
      onRerender?.();
    };
    sel.onchange = () => { syncPct(); save(); };
    pctI.onchange = save;
    syncPct();
    box.appendChild(el('div', { style: 'display:flex;align-items:center;gap:12px;flex-wrap:wrap' }, sel, pctWrap));
    box.appendChild(el('div', { style: 'font-size:11px;color:var(--text-muted);margin-top:6px' },
      confirmed ? 'This month has a confirmed target, which is used as is — the strategy applies to suggested rates only.' : 'Applies to this month\'s suggested rates for this property.'));
    wrap.appendChild(box);
  }

  updateDiscountPreview();

  // Buttons
  const btnRow = el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px' });

  const saveTarget = (targetADR) => {
    const adjPct  = parseFloat(adjInp.value);
    // null = use global discount; explicit number (incl. 0) = monthly override
    const discPct = discInp.value.trim() === '' ? null : (parseFloat(discInp.value) || 0);
    if (discPct != null && (discPct < 0 || discPct > 100)) {
      // Unbounded, this could publish a negative nightly rate to the public
      // feed the external booking site reads (rate × (1 − discPct/100)).
      toast('Discount % must be between 0 and 100', 'warning');
      return;
    }
    const base    = confirmed ? { ...confirmed } : {};
    if (!base.id) base.id = newId('srt');
    Object.assign(base, {
      propertyId, month: anchor,
      recommendedADR: recommendedADR || null,
      adjustmentPct: !isNaN(adjPct) ? adjPct : 0,
      targetADR,
      basis: 'airbnb_rate',          // the Airbnb daily rate (older targets were payouts — targetBase)
      discountPct: discPct,
      confirmedAt: todayStr()
    });
    delete base.deletedAt;
    upsert('strRateTargets', base);
    const effDisc = discPct != null ? discPct : _globalDisc;
    const discMsg = effDisc > 0
      ? ` · ${effDisc}% discount${discPct == null ? ' (global)' : ''}`
      : '';
    toast(`ADR target set to ${fmt(targetADR)} for ${monthName}${discMsg}`, 'success');
    onRerender?.();
  };

  if (recommendedADR) {
    btnRow.appendChild(button('✓ Approve Recommendation', { variant: 'primary sm', onClick: () => saveTarget(recommendedADR) }));
  }
  btnRow.appendChild(button('Save Override', { variant: 'sm', onClick: () => {
    const v = parseFloat(targetInp.value);
    if (!v || v <= 0) { toast('Enter a valid target ADR', 'warning'); return; }
    saveTarget(Math.round(v));
  }}));
  if (recommendedADR) {
    btnRow.appendChild(button('Reset to Recommended', { variant: 'sm ghost', onClick: () => {
      adjInp.value = '';
      adjResult.textContent = '';
      targetInp.value = String(recommendedADR);
      targetInp.focus();
      updateDiscountPreview(); // targetInp.value set programmatically — see adjInp.oninput's comment
    }}));
  }
  if (confirmed) {
    btnRow.appendChild(button('Clear', { variant: 'sm ghost', onClick: async () => {
      // Every other destructive action in this module confirms first — this
      // one didn't. Also route through softDelete() instead of hand-rolling
      // deletedAt as a date *string*: the app's purge-by-cutoff logic
      // compares deletedAt numerically (epoch ms), so a string value can
      // never satisfy `deletedAt < cutoff` and these records would never
      // get cleaned up.
      const ok = await confirmDialog(`Clear the confirmed ${fmt(confirmed.targetADR)} target for ${monthName}?`, { danger: true, okLabel: 'Clear' });
      if (!ok) return;
      softDelete('strRateTargets', confirmed.id);
      toast('ADR target cleared', 'success');
      onRerender?.();
    }}));
  }
  wrap.appendChild(btnRow);

  // Status line
  if (confirmed) {
    const statusEl = el('div', { style: 'font-size:12px;color:var(--text-muted)' });
    statusEl.appendChild(el('span', { style: 'color:#10b981;font-weight:600' }, '✓ Confirmed '));
    statusEl.appendChild(el('strong', {}, fmt(confirmed.targetADR)));
    statusEl.appendChild(el('span', {}, ` · set on ${fmtDate(confirmed.confirmedAt)}`));
    if (confirmed.adjustmentPct) statusEl.appendChild(el('span', {}, ` · ${confirmed.adjustmentPct > 0 ? '+' : ''}${confirmed.adjustmentPct}% adj`));
    {
      const statusGlobal = state.db.settings?.airbnb?.globalDiscountPct || 0;
      const statusEffDisc = confirmed.discountPct != null ? confirmed.discountPct : statusGlobal;
      const published  = Math.round(confirmed.targetADR * (1 - statusEffDisc / 100));
      const fullGuest  = Math.round(airbnbCheckoutFor(confirmed.targetADR, fs));
      const saving     = fullGuest - published;
      const savingPct  = Math.round((saving / fullGuest) * 100);
      if (statusEffDisc > 0) {
        const promoLabel = confirmed.discountPct == null ? `${statusEffDisc}% promo (global)` : `${statusEffDisc}% promo`;
        statusEl.appendChild(el('span', { style: 'color:#f59e0b;font-weight:600' }, ` · ${promoLabel}`));
        statusEl.appendChild(el('span', {}, ` → published rate ${fmt(published)} · `));
      } else {
        statusEl.appendChild(el('span', {}, ' · '));
      }
      statusEl.appendChild(el('span', { style: 'color:#6366f1;font-weight:600' }, `Airbnb checkout ${fmt(fullGuest)}`));
      statusEl.appendChild(el('span', { style: 'color:#10b981;font-weight:600' }, ` · guest saves ${fmt(saving)} (${savingPct}% off Airbnb)`));
    }
    wrap.appendChild(statusEl);
  }

  return wrap;
}
