// Airbnb pays stays of 28+ nights in monthly instalments. The pending export
// then lists a later instalment with the same code and dates as the part already
// paid, and it must not be mistaken for the settled one. Pure functions.
import { diffDaysYmd } from './dates.js';

const LONG_STAY_NIGHTS = 28;
// A payout date can slip a few days; a new instalment is about a month later.
const SLIP_DAYS = 14;
const MARK = '|inst:';

export function isLaterInstalment(row, paidDate) {
  return !!(row?.date && paidDate && row.nights >= LONG_STAY_NIGHTS && diffDaysYmd(paidDate, row.date) > SLIP_DAYS);
}

// Its own key, so it is kept beside the paid record instead of replacing it.
export const asInstalment = row => ({ ...row, airbnbKey: `${row.airbnbKey}${MARK}${row.date.slice(0, 7)}` });
export const isInstalmentKey = key => !!key?.includes(MARK);
export const baseKey = key => String(key || '').split(MARK)[0];
