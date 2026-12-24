// Which stored payment does a line of an Airbnb export stand for? One booking can
// have several real amounts: monthly instalments (stays of 28+ nights), refunds
// (adjustment lines) and extra payouts. Each is its own record, and a line must
// never overwrite another one just because it shares the confirmation code.
// Pure functions.
import { diffDaysYmd } from './dates.js';

const LONG_STAY_NIGHTS = 28;
// A payout date can slip a few days; a new instalment is about a month later.
const SLIP_DAYS = 14;
// A completed adjustment keeps its date; this only allows for timezone slips.
const ADJUSTMENT_SLIP_DAYS = 3;
const INSTALMENT = '|inst:';
const EXTRA = '|x:';

export function isLaterInstalment(row, paidDate) {
  return !!(row?.date && paidDate && row.nights >= LONG_STAY_NIGHTS && diffDaysYmd(paidDate, row.date) > SLIP_DAYS);
}

// Its own key, so it is kept beside the paid record instead of replacing it.
export const asInstalment = row => ({ ...row, airbnbKey: `${row.airbnbKey}${INSTALMENT}${row.date.slice(0, 7)}` });
export const isInstalmentKey = key => !!key?.includes(INSTALMENT);
export const baseKey = key => String(key || '').split(INSTALMENT)[0].split(EXTRA)[0];

// Line type of a CSV row (`type`) or a stored payment (`airbnbType`).
export const rowKind = row => String(row?.type || 'Reservation').toLowerCase();
export const recordKind = p => String(p?.airbnbType || 'Reservation').toLowerCase();

const gapDays = (a, b) => (a && b ? Math.abs(diffDaysYmd(a, b)) : 0);
const overlaps = (p, row) => !!(p.airbnbCheckIn && p.airbnbCheckOut && row.checkIn && row.checkOut
  && p.airbnbCheckIn < row.checkOut && row.checkIn < p.airbnbCheckOut);
const amountGap = (p, row) => Math.abs(Math.abs(Number(p.amount) || 0) - Math.abs(Number(row.amount) || 0));

// Reservation lines of one stay paid about a month apart stay separate.
export function samePayout(a, b) {
  return !(Math.max(a.nights || 0, b.nights || 0) >= LONG_STAY_NIGHTS && gapDays(a.date, b.date) > SLIP_DAYS);
}

function dateFits(p, row) {
  if (rowKind(row) !== 'reservation') return gapDays(p.date, row.date) <= (p.status === 'pending' ? SLIP_DAYS : ADJUSTMENT_SLIP_DAYS);
  const long = (row.nights || 0) >= LONG_STAY_NIGHTS || (p.airbnbNights || 0) >= LONG_STAY_NIGHTS;
  return !long || gapDays(p.date, row.date) <= SLIP_DAYS;
}

function sameBooking(p, row, propertyId) {
  if (recordKind(p) !== rowKind(row)) return false;
  if (row.airbnbKey && baseKey(p.airbnbKey) === row.airbnbKey) return true;
  if (!row.confirmationCode || p.confirmationCode !== row.confirmationCode || p.propertyId !== propertyId) return false;
  // Older records hold an older key format, or stay dates a day off.
  if (rowKind(row) === 'reservation') return overlaps(p, row);
  return overlaps(p, row) || !(row.checkIn && p.airbnbCheckIn);
}

// Pairs completed-export rows with stored Airbnb payments. `items` is
// [{ row, propertyId }]; returns, in the same order, { row, propertyId,
// existing, duplicates } with `row.airbnbKey` set to the key it is stored under.
// Every record is claimed by at most one row.
export function matchCompletedRows(items, records) {
  const pool = records.filter(p => p.source === 'airbnb' && p.status !== 'materialized');
  const claimed = new Set();
  const found = items.map(() => null);
  const candidates = ({ row, propertyId }) => pool
    .filter(p => !claimed.has(p) && sameBooking(p, row, propertyId) && dateFits(p, row))
    .sort((a, b) => (a.status === 'pending') - (b.status === 'pending')
      || gapDays(a.date, row.date) - gapDays(b.date, row.date)
      || amountGap(a, row) - amountGap(b, row));
  // Identical lines first, so a changed or new line can't take their record.
  for (const exactOnly of [true, false]) {
    items.forEach((item, i) => {
      if (found[i]) return;
      const hit = candidates(item).find(p => !exactOnly
        || (p.status !== 'pending' && p.date === item.row.date && amountGap(p, item.row) < 0.005));
      if (hit) { found[i] = hit; claimed.add(hit); }
    });
  }

  const used = new Set(records.map(p => p.airbnbKey).filter(Boolean));
  const freeKey = row => {
    if (!row.airbnbKey || !used.has(row.airbnbKey)) return row.airbnbKey;
    const first = rowKind(row) === 'reservation' && (row.nights || 0) >= LONG_STAY_NIGHTS
      ? asInstalment(row).airbnbKey
      : `${row.airbnbKey}${EXTRA}${row.date}`;
    let key = first;
    for (let n = 2; used.has(key); n++) key = `${first}:${n}`;
    return key;
  };

  return items.map(({ row, propertyId }, i) => {
    const existing = found[i];
    let key;
    let duplicates = [];
    if (existing) {
      // Keep a suffixed key; move an old-format key to the current one if free.
      key = existing.airbnbKey && (baseKey(existing.airbnbKey) === row.airbnbKey || used.has(row.airbnbKey))
        ? existing.airbnbKey : row.airbnbKey;
      // Left-over copies under the very same key are the same payment twice.
      duplicates = pool.filter(p => !claimed.has(p) && existing.airbnbKey
        && p.airbnbKey === existing.airbnbKey && dateFits(p, row));
      duplicates.forEach(p => claimed.add(p));
    } else {
      key = freeKey(row);
    }
    if (key) used.add(key);
    return { row: key === row.airbnbKey ? row : { ...row, airbnbKey: key }, propertyId, existing, duplicates };
  });
}

const isLongStayRow = row => rowKind(row) === 'reservation' && (row.nights || 0) >= LONG_STAY_NIGHTS;

// Could this stored payment be the same payout as the line? Always yes outside
// long stays, where payouts about a month apart are different instalments.
export function samePayoutSlot(p, row) {
  const long = isLongStayRow(row) || (rowKind(row) === 'reservation' && (p.airbnbNights || 0) >= LONG_STAY_NIGHTS);
  return !long || !p.date || !row.date || gapDays(p.date, row.date) <= SLIP_DAYS;
}

// The keys the lines of an upcoming-payouts export are stored under. `items` is
// [{ row, paidDate }] (paidDate: when the stay already has a paid record);
// returns the rows in the same order. A long stay can list several unpaid
// instalments at once, and each needs a key of its own.
export function keyPendingRows(items, records) {
  const pending = records.filter(p => p.source === 'airbnb' && p.status === 'pending' && p.airbnbKey);
  const claimed = new Set();
  const usedKeys = new Set();
  const out = items.map(x => x.row);
  const order = items.map((_, i) => i).sort((a, b) => String(out[a].date).localeCompare(String(out[b].date)));
  for (const i of order) {
    const { row, paidDate } = items[i];
    if (!row.airbnbKey) continue;
    if (paidDate) {
      if (isLaterInstalment(row, paidDate)) out[i] = asInstalment(row);
    } else if (isLongStayRow(row)) {
      const mine = pending.filter(p => baseKey(p.airbnbKey) === row.airbnbKey);
      const hit = mine.filter(p => !claimed.has(p) && p.date && samePayoutSlot(p, row))
        .sort((a, b) => gapDays(a.date, row.date) - gapDays(b.date, row.date))[0];
      if (hit) {
        claimed.add(hit);
        out[i] = { ...row, airbnbKey: hit.airbnbKey };
      } else if (usedKeys.has(row.airbnbKey) || mine.some(p => p.airbnbKey === row.airbnbKey && p.date)) {
        out[i] = asInstalment(row);
      }
    }
    usedKeys.add(out[i].airbnbKey);
  }
  return out;
}

// One entry per stay: the instalments of a long stay added together, so its
// nights are counted once. Other records pass through unchanged.
const SUMMED = ['amount', 'airbnbGrossEarnings', 'airbnbServiceFee', 'airbnbCleaningFee',
  'avgGross', 'avgNightlyRate', 'avgNightExclCleaning', 'avgNightInclCleaning'];

export function combineInstalments(records) {
  const stayOf = p => (p.airbnbKey && recordKind(p) === 'reservation' ? baseKey(p.airbnbKey) : null);
  const split = new Set(records.filter(p => isInstalmentKey(p.airbnbKey)).map(stayOf));
  split.delete(null);
  if (!split.size) return records;

  const stays = new Map(); // base key -> one record per distinct key
  for (const p of records) {
    const stay = stayOf(p);
    if (!split.has(stay)) continue;
    const parts = stays.get(stay) || stays.set(stay, new Map()).get(stay);
    const same = parts.get(p.airbnbKey);
    if (!same || (p.amount ?? 0) > (same.amount ?? 0)) parts.set(p.airbnbKey, p);
  }

  const done = new Set();
  return records.flatMap(p => {
    const stay = stayOf(p);
    if (!split.has(stay)) return [p];
    if (done.has(stay)) return [];
    done.add(stay);
    const parts = [...stays.get(stay).values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const whole = { ...parts[0] };
    for (const field of SUMMED) {
      if (parts.some(x => x[field] != null)) whole[field] = parts.reduce((s, x) => s + (Number(x[field]) || 0), 0);
    }
    return [whole];
  });
}
