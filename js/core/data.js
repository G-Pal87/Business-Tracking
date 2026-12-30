// Data layer: CRUD + aggregations + currency conversion
import { state, markDirty, runBatch, subscribe, dataRev } from './state.js';
import { MASTER_CURRENCY, EXPENSE_CATEGORIES } from './config.js';
import { today, toast } from './ui.js';
import { daysInMonth, diffDaysYmd, addMonthsYmd, addDaysYmd } from './dates.js';
import { combineInstalments, isInstalmentKey, baseKey } from './airbnb-instalments.js';
import { isCreditNote, creditNotesOf, followOriginal, restoreBlocker } from './credit-notes.js';
import { holdsDetails, issuedClient, issuedBusiness, clientChanged, businessChanged } from './issued-details.js';

const _fmtCache    = new Map();
const _numFmtCache = new Map();

// ============== Derived-data memo ==============
// A Map of memoized results that empties itself whenever the data it was
// derived from may have changed: a whole-db swap (setDb/sync load → new
// state.db identity), a settings object swap or any unscoped edit (settings
// revision — FX rates and other settings live there, and every settings
// write is followed by an unscoped markDirty()/patchSettings()), an edit to
// any of `collections` (their per-collection revision — state.js dataRev:
// markDirty(collection) bumps just that one, markDirty() /
// invalidateActiveCache() with no argument bump them all), a change of
// `extraKey()` (e.g. today(), for anything that depends on the current date),
// or a new memoized listActive() array for any of `collections`.
// An edit to a collection NOT listed leaves the cache intact, so pass EVERY
// collection the derived value reads, directly or through helpers
// (generatePaymentSchedule → tenants/payments/properties, owner helpers →
// properties/clients/people, …). toEUR() reads only settings, which every
// cache already depends on.
//
// Usage: const cache = derivedCache(['payments']);  …  cache().get(key)
// (call cache() each time — it returns a fresh Map after invalidation).
//
// Every instance is registered so a whole-db load can drop them all at once
// (clearDerivedCaches): the stamp/map of a cache nobody reads again would
// otherwise pin the previous db (and everything derived from it) in memory.
const _derivedCaches = new Set();
export function clearDerivedCaches() {
  for (const reset of _derivedCaches) reset();
}
// setDb() announces a new db with 'data-loaded'. Correctness never depends on
// this (the stamp already notices the new state.db identity) — it only frees
// the old generation's memory right away instead of on each cache's next call.
subscribe(evt => { if (evt === 'data-loaded') clearDerivedCaches(); });

// The version stamp of `collections` (plus the db, settings and their
// revisions) as an array — compare two with sameDataStamp(). For caches that
// can't be module-level derivedCache instances (e.g. per-view closures).
export function dataStamp(collections = []) {
  const out = [state.db, state.db?.settings, dataRev('settings')];
  for (const c of collections) out.push(dataRev(c), listActive(c));
  return out;
}
export function sameDataStamp(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function derivedCache(collections = [], extraKey = null) {
  let stamp = null;
  let map = new Map();
  _derivedCaches.add(() => { stamp = null; map = new Map(); });
  return function current() {
    const next = dataStamp(collections);
    next.push(extraKey ? extraKey() : null);
    if (!sameDataStamp(stamp, next)) {
      stamp = next;
      map = new Map();
    }
    return map;
  };
}

// memoGet(cache(), key, () => compute()) — get-or-compute on a derivedCache map.
export function memoGet(map, key, compute) {
  if (map.has(key)) return map.get(key);
  const v = compute();
  map.set(key, v);
  return v;
}

// ============== Currency ==============
// FX conversions that had to guess — a HUF amount in a year with no rate
// configured (nearest year's rate used instead) or a currency with no rate
// table at all (counted 1:1 as EUR). Each distinct case is warned about once
// per session instead of being absorbed silently into the totals.
const _fxWarned = new Set();
const _fxWarnings = [];
function _fxWarn(key, message) {
  if (_fxWarned.has(key)) return;
  _fxWarned.add(key);
  _fxWarnings.push(message);
  console.warn('[BT] ' + message);
  try { toast(message, 'warning', 8000); } catch { /* no DOM (tests) */ }
}
export function getFxWarnings() { return [..._fxWarnings]; }

// Sorted configured HUF years, for the nearest-year fallback — rebuilt only
// when the rate table can have changed (its identity, any unscoped edit —
// every FX-rate write is followed by markDirty() — a db swap, a settings
// swap). Keyed by the yearRates object itself (a shared frozen stand-in when
// none is configured, so the key set can't grow per call).
const _NO_RATES = Object.freeze({});
const _hufYearsCache = derivedCache();
function _sortedHufYears(yearRates) {
  return memoGet(_hufYearsCache(), yearRates, () => Object.keys(yearRates).map(Number).sort((a, b) => a - b));
}

export function toEUR(amount, currency, dateOrYear) {
  if (!amount) return 0;
  if (currency === 'EUR' || !currency) return Number(amount);
  if (currency === 'HUF') {
    const yearRates = state.db.settings?.fxRates?.yearRates || _NO_RATES;
    const exactYear = String(dateOrYear || '').slice(0, 4);
    // Fast path: the record's own year has a rate (the table is then
    // necessarily non-empty) — no key listing/sorting per call.
    if (exactYear && Object.prototype.hasOwnProperty.call(yearRates, exactYear) && yearRates[exactYear] !== undefined) {
      return Number(amount) * yearRates[exactYear];
    }
    const sorted = _sortedHufYears(yearRates);
    if (sorted.length === 0) {
      // No FX table configured at all — returning the raw HUF number as if
      // it were EUR would silently inflate totals ~300-400x. 0 undercounts,
      // but it's the safer failure mode for a financial aggregate.
      _fxWarn('HUF:none', 'No HUF→EUR exchange rate is set, so HUF amounts are counted as 0 in EUR totals. Add a rate in Settings (HUF/EUR Annual Rates).');
      return 0;
    }
    let rate = exactYear ? yearRates[exactYear] : undefined;
    if (rate === undefined) {
      // Fall back to the nearest configured year by absolute distance (not
      // always the most recent), so a record older than the earliest
      // configured year doesn't get converted with a much-later rate.
      const target = exactYear ? Number(exactYear) : sorted[sorted.length - 1];
      const nearest = sorted.reduce((best, yr) => Math.abs(yr - target) < Math.abs(best - target) ? yr : best);
      rate = yearRates[String(nearest)];
      if (exactYear) _fxWarn(`HUF:${exactYear}`, `No HUF→EUR rate set for ${exactYear} — using the ${nearest} rate instead. Add it in Settings (annual FX rates).`);
    }
    return Number(amount) * rate;
  }
  // No rate table exists for any other currency — still counted 1:1 (as
  // before), but flagged so a stray USD/GBP record doesn't pass unnoticed.
  _fxWarn(`CUR:${currency}`, `No FX rate for ${currency} — ${currency} amounts are being counted 1:1 as EUR.`);
  return Number(amount);
}

export function formatMoney(amount, currency = 'EUR', options = {}) {
  // Currency comes from synced records; only a well-formed ISO 4217 code is
  // ever passed through, so the output never carries arbitrary text (callers
  // insert it into HTML). Anything else formats as a plain number.
  if (typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency)) currency = currency.toUpperCase();
  else currency = null;
  if (!currency) {
    const frac = options.maxFrac ?? 2;
    return formatPlainNumber(amount, frac, Math.min(options.minFrac ?? 2, frac));
  }
  const maxFrac = options.maxFrac ?? (currency === 'HUF' ? 0 : 2);
  const minFrac = Math.min(options.minFrac ?? (currency === 'HUF' ? 0 : 2), maxFrac);
  const key = `${currency}:${maxFrac}:${minFrac}`;
  let fmt = _fmtCache.get(key);
  if (!fmt) {
    try {
      fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: maxFrac, minimumFractionDigits: minFrac });
    } catch (e) {
      return `${formatPlainNumber(amount, maxFrac, minFrac)} ${currency}`;
    }
    _fmtCache.set(key, fmt);
  }
  return fmt.format(amount || 0);
}

function formatPlainNumber(amount, maxFrac, minFrac) {
  const n = Number(amount);
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: maxFrac, minimumFractionDigits: minFrac })
    .format(Number.isFinite(n) ? n : 0);
}

export function formatEUR(amount, options = {}) {
  return formatMoney(amount, 'EUR', options);
}

export function formatNumber(n, frac = 0) {
  let fmt = _numFmtCache.get(frac);
  if (!fmt) {
    fmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: frac, maximumFractionDigits: frac });
    _numFmtCache.set(frac, fmt);
  }
  return fmt.format(n || 0);
}

// ============== IDs ==============
export function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

// ============== Activity log (per-record change history) ==============
// Every local user edit made through upsert / softDelete / restoreRecord(s)
// appends one compact entry to state.db.activityLog — an ordinary synced
// collection of immutable { id } records, so it travels encrypted with the
// rest of the db and merges like any other collection (entries never change:
// createdAt lets mergeLocalPending keep an offline entry, updatedAt lets
// mergeDb propagate a local cap/prune). Sync merges and setDb() loads never
// go through these functions, so they are never logged.
//
// Appending deliberately does NOT call markDirty('activityLog'): the edit
// being logged already marked its own collection dirty (so the entry rides
// along in the same push), and bumping another revision would only drop
// caches for nothing. Read the log with activityEntries() — never with
// listActive('activityLog'), whose memo this never invalidates.
export const ACTIVITY_COLLECTION = 'activityLog';
export const ACTIVITY_MAX_ENTRIES = 2000;   // the log rides in the encrypted db pushed on every save — keep it small
export const ACTIVITY_MAX_AGE_DAYS = 365; // 12 months
const ACTIVITY_UNLOGGED = new Set([ACTIVITY_COLLECTION, 'syncConflicts']);
// Bookkeeping fields that change on every save — never a "change".
const ACTIVITY_NOISE = new Set(['updatedAt', 'updatedBy', 'createdAt', 'createdBy', 'deletedAt', 'deletedBy', 'restoredAt']);
// Credentials: the change is recorded, the values are not.
const ACTIVITY_SECRET = /pass(word)?|hash|salt|token|secret|apikey|privatekey/i;
const ACTIVITY_VALUE_MAX = 80;
const ACTIVITY_MAX_CHANGES = 25;
const _MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
let _activitySuspended = 0;
let _activityLastAgePrune = 0;

// Runs fn() with activity logging off (machine-generated bulk rewrites,
// migrations). Supports nesting; returns fn's result.
export function withoutActivityLog(fn) {
  _activitySuspended++;
  try { return fn(); } finally { _activitySuspended--; }
}

function _actDay(ymd) {
  const m = typeof ymd === 'string' && /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
  return m ? `${Number(m[3])} ${_MON[Number(m[2]) - 1] || ''} ${m[1]}` : '';
}
function _actMoney(amount, currency) {
  const n = Number(amount);
  if (amount === '' || amount == null || !Number.isFinite(n)) return '';
  try { return formatMoney(n, currency || 'EUR', { maxFrac: 2, minFrac: 0 }); } catch { return String(n); }
}
function _actName(collection, id) {
  if (!id) return '';
  const r = byId(collection, id);
  return r ? String(r.name || r.title || '') : '';
}

// A human name for a record, frozen into the entry at log time (the record
// may later be renamed or purged).
export function activityRecordLabel(collection, r) {
  if (!r) return '';
  const join = (...parts) => parts.filter(Boolean).join(' · ');
  let label;
  switch (collection) {
    case 'payments':
      label = join(`Payment ${_actDay(r.date)}`.trim(), _actMoney(r.amount, r.currency), r.guestName || _actName('tenants', r.tenantId) || _actName('properties', r.propertyId));
      break;
    case 'expenses':
      label = join(`Expense ${_actDay(r.date)}`.trim(), _actMoney(r.amount, r.currency), r.description || _actName('vendors', r.vendorId) || r.vendor || r.category);
      break;
    case 'invoices':
      label = join(`Invoice ${r.number || ''}`.trim(), _actMoney(r.total, r.currency), _actName('clients', r.clientId));
      break;
    case 'electricityCycles':
      label = join('Electricity', _actName('properties', r.propertyId), _actDay(r.endDate || r.startDate));
      break;
    case 'notes':
      // Private notes stay private in the shared change history too.
      label = r.shared ? join(r.kind === 'expense' ? 'Expense to record' : 'Note', String(r.title || '').trim() || String(r.body || '').trim().split('\n')[0]) : 'Private note';
      break;
    case 'timeOff':
      label = join('Time off', r.personName || _actName('people', r.personId), _actDay(r.startDate));
      break;
    case 'dividends':
      label = join('Dividend', _actDay(r.date), _actMoney(r.amount, r.currency));
      break;
    case 'forecasts':
      label = join('Forecast', r.year, _actName(r.type === 'client' ? 'clients' : 'properties', r.entityId) || r.type);
      break;
    default:
      label = r.name || r.title || r.label || r.description || r.username || '';
  }
  label = String(label || r.id || '');
  return label.length > 120 ? label.slice(0, 119) + '…' : label;
}

function _actValue(v) {
  if (v === undefined) return null;
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  let s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s === undefined) return null;
  return s.length > ACTIVITY_VALUE_MAX ? s.slice(0, ACTIVITY_VALUE_MAX - 1) + '…' : s;
}
function _actSame(a, b) {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') {
    // '' and a missing field read the same in every form.
    return (a == null || a === '') && (b == null || b === '');
  }
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

// Field-level diff of two versions of a record: [{ field, from, to }].
// Notes: which fields changed is recorded, never their text (a note can be
// private, and the change history is shared).
const ACTIVITY_NO_VALUES = new Set(['notes']);
export function activityDiff(prev, next, collection = '') {
  const out = [];
  if (!prev || !next || prev === next) return out;
  const hideAll = ACTIVITY_NO_VALUES.has(collection);
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const k of keys) {
    if (ACTIVITY_NOISE.has(k) || k.startsWith('_') || k === 'id') continue;
    const a = prev[k], b = next[k];
    if (_actSame(a, b)) continue;
    if (hideAll || ACTIVITY_SECRET.test(k)) out.push({ field: k, from: null, to: null, hidden: true });
    else out.push({ field: k, from: _actValue(a), to: _actValue(b) });
    if (out.length >= ACTIVITY_MAX_CHANGES) break;
  }
  return out;
}

// Change history can be switched off in Settings → Data & sync (it rides in
// the encrypted db uploaded on every save).
export const activityLogEnabled = () => state.db?.settings?.activityLog?.enabled !== false;
function _logActivity(collection, action, record, changes) {
  if (_activitySuspended > 0 || ACTIVITY_UNLOGGED.has(collection) || !record?.id || !activityLogEnabled()) return null;
  if (action === 'update' && changes && changes.length === 0) return null; // saved without changes
  const now = Date.now();
  const s = state.session;
  const entry = {
    id: newId('act'),
    at: new Date(now).toISOString(),
    by: (s && (s.name || s.username)) || 'system',
    collection,
    recordId: record.id,
    action,
    label: activityRecordLabel(collection, record)
  };
  if (changes && changes.length) entry.changes = changes;
  if (record.currency && typeof record.currency === 'string') entry.cur = record.currency;
  entry.createdAt = now;
  entry.updatedAt = now;
  let arr = state.db[ACTIVITY_COLLECTION];
  if (!Array.isArray(arr)) arr = state.db[ACTIVITY_COLLECTION] = [];
  arr.push(entry);
  let ix = state._ix?.get(ACTIVITY_COLLECTION);
  if (state._ix && !ix) { ix = new Map(arr.map(x => [x.id, x])); state._ix.set(ACTIVITY_COLLECTION, ix); }
  else ix?.set(entry.id, entry);
  // Amortised: trim only once the cap is overshot by a margin, and age-prune
  // at most hourly — a bulk import never pays a sort per record.
  if (arr.length > ACTIVITY_MAX_ENTRIES + 250 || now - _activityLastAgePrune > 3600e3) pruneActivityLog({ now });
  return entry;
}

// Keeps the newest ACTIVITY_MAX_ENTRIES entries no older than
// ACTIVITY_MAX_AGE_DAYS. Returns how many were dropped. Doesn't mark the db
// dirty: the drop rides along with the next edit's push.
export function pruneActivityLog({ now = Date.now(), maxEntries = ACTIVITY_MAX_ENTRIES, maxAgeDays = ACTIVITY_MAX_AGE_DAYS } = {}) {
  _activityLastAgePrune = now;
  const arr = state.db[ACTIVITY_COLLECTION];
  if (!Array.isArray(arr) || arr.length === 0) return 0;
  const cutoff = now - maxAgeDays * 864e5;
  const oldest = arr.reduce((m, e) => Math.min(m, e?.createdAt || 0), Infinity);
  if (arr.length <= maxEntries && oldest >= cutoff) return 0;
  let kept = arr.filter(e => e && (e.createdAt || 0) >= cutoff);
  if (kept.length > maxEntries) {
    kept.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    kept = kept.slice(kept.length - maxEntries);
  }
  const dropped = arr.length - kept.length;
  state.db[ACTIVITY_COLLECTION] = kept;
  if (state._ix) state._ix.set(ACTIVITY_COLLECTION, new Map(kept.map(e => [e.id, e])));
  return dropped;
}

// Turn change history on/off (synced setting); off also stops new entries
// immediately. clearActivityLog() empties it on every device after sync.
export function setActivityLogEnabled(on) {
  state.db.settings = { ...(state.db.settings || {}), activityLog: { ...(state.db.settings?.activityLog || {}), enabled: !!on } };
  markDirty('settings');
}
export function clearActivityLog() {
  const n = (state.db[ACTIVITY_COLLECTION] || []).length;
  if (!n) return 0;
  pruneActivityLog({ maxEntries: 0 });
  markDirty(ACTIVITY_COLLECTION);
  return n;
}

// Log entries, newest first. Optional filter by collection / recordId.
export function activityEntries({ collection = null, recordId = null } = {}) {
  const arr = state.db[ACTIVITY_COLLECTION];
  if (!Array.isArray(arr)) return [];
  const out = arr.filter(e => e && !e.deletedAt && (!collection || e.collection === collection) && (!recordId || e.recordId === recordId));
  // Reversed first: the array is append-ordered, and the stable sort then
  // keeps same-millisecond entries newest-first too.
  out.reverse().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return out;
}

// ============== Generic CRUD ==============
// Derived caches invalidate per collection (state.js dataRev): upsert/remove
// bump only `collection`. So never edit a record of ANOTHER collection (or
// state.db.settings) in place and then rely on this call — call markDirty()
// with no argument (or upsert that collection too) instead.
export function upsert(collection, item) {
  if (collection === 'users' && item.role === 'admin') {
    // Defense-in-depth against the trivial self-escalation path (calling
    // upsert('users', {role:'admin'}) from the console): block granting NEW
    // admin status unless the acting session is already an admin, or this
    // is the very first account ever created (no users exist yet). This is
    // NOT a real security boundary — there's no backend, so a determined
    // attacker could still bypass it — but it closes the trivial case.
    const existingUsers = state.db.users || [];
    const priorRecord = existingUsers.find(u => u.id === item.id);
    const grantingAdmin = !priorRecord || priorRecord.role !== 'admin';
    const isBootstrap = existingUsers.length === 0;
    if (grantingAdmin && !isBootstrap && state.session?.role !== 'admin') {
      throw new Error('Only an existing admin can grant admin access');
    }
  }
  const now = Date.now();
  const actor = state.session?.username || 'system';
  const arr = state.db[collection] || (state.db[collection] = []);
  const ix  = state._ix?.get(collection);
  // Use the id index (when available) to decide insert vs. replace in O(1).
  // Only fall back to the O(n) findIndex for the rarer in-place replace, and
  // skip the scan entirely for brand-new records — this is what makes bulk
  // imports O(n) instead of O(n²).
  const isNew = ix ? !ix.has(item.id) : arr.findIndex(x => x.id === item.id) < 0;
  if (isNew) {
    item.createdAt = now;
    item.createdBy = actor;
  }
  // Monotonic: always later than the version being replaced, even when this
  // device's clock runs behind the one that wrote it — otherwise the merge
  // (last-writer-wins where it can't tell) could treat this edit as older.
  const prev = isNew ? null : (ix?.get(item.id) || arr.find(x => x.id === item.id));
  item.updatedAt = nextStamp(prev?.updatedAt, now);
  item.updatedBy = actor;
  if (!_activitySuspended && !ACTIVITY_UNLOGGED.has(collection)) {
    // prev === item: the caller edited the stored object in place — the
    // old values are gone, so the entry records the edit without a diff.
    if (isNew) _logActivity(collection, 'create', item);
    else _logActivity(collection, 'update', item, prev && prev !== item ? activityDiff(prev, item, collection) : undefined);
  }
  if (isNew) {
    arr.push(item);
  } else {
    // state._ix maps id → record, not id → array slot, so the slot still
    // needs a scan. It stays findIndex (first match) on purpose: identical
    // behaviour even for legacy arrays holding a duplicated id.
    const idx = arr.findIndex(x => x.id === item.id);
    if (idx >= 0) arr[idx] = item; else arr.push(item);
  }
  ix?.set(item.id, item);
  markDirty(collection);
  if (collection === 'invoices' && !isCreditNote(item)) _updateCreditNotes(item);
  if (collection === 'clients' && prev && prev !== item && clientChanged(prev, item)) {
    _keepIssued('issuedTo', issuedClient(prev), i => i.clientId === item.id);
  }
  return item;
}

// Before client or business details change, issued invoices that don't hold
// their own copy yet are given the old ones.
function _keepIssued(field, details, applies) {
  for (const inv of [...(state.db.invoices || [])]) {
    if (holdsDetails(inv) && !inv[field] && applies(inv)) upsert('invoices', { ...inv, [field]: details });
  }
}

export function keepBusinessDetails(previous, next) {
  if (businessChanged(previous, next)) runBatch(() => _keepIssued('issuedBy', issuedBusiness(previous), () => true));
}

// A credit note against an unpaid invoice follows it (paid when it is paid).
function _updateCreditNotes(invoice) {
  for (const note of creditNotesOf(state.db.invoices, invoice.id)) {
    const next = followOriginal(note, invoice);
    if (['status', 'dueDate', 'paidDate'].some(k => next[k] !== note[k])) upsert('invoices', { ...next });
  }
}

// WARNING: internal / machine-generated records only.
// Do NOT call remove() for user-facing business entities — use softDelete() instead.
export function remove(collection, id) {
  const arr = state.db[collection] || [];
  const idx = arr.findIndex(x => x.id === id);
  if (idx >= 0) {
    arr.splice(idx, 1);
    state._ix?.get(collection)?.delete(id);
    markDirty(collection);
    return true;
  }
  return false;
}

export function softDelete(collection, id) {
  // Locate via the id index (O(1)) instead of scanning the array.
  const item = state._ix?.get(collection)?.get(id) || (state.db[collection] || []).find(x => x.id === id);
  if (!item) return false;
  const now = Date.now();
  const actor = state.session?.username || 'system';
  const wasDeleted = !!item.deletedAt;
  item.deletedAt = now;
  item.deletedBy = actor;
  item.updatedAt = nextStamp(item.updatedAt, now);
  item.updatedBy = actor;
  if (!wasDeleted) _logActivity(collection, 'delete', item);
  markDirty(collection);
  // Rent collected by a vendor: the payment and its expense go together.
  if (collection === 'payments' && item.linkedExpenseId) {
    const e = byId('expenses', item.linkedExpenseId);
    if (e && !e.deletedAt) softDelete('expenses', e.id);
  } else if (collection === 'expenses' && item.linkedPaymentId) {
    const p = byId('payments', item.linkedPaymentId);
    if (p && !p.deletedAt && p.linkedExpenseId === item.id) {
      const { collectedByVendorId, linkedExpenseId, collectionMethod, ...rest } = p;
      upsert('payments', rest);
    }
  }
  // An electricity invoice marked paid booked this expense: without it the
  // invoice is unpaid again in the Electricity tracker.
  if (collection === 'expenses' && item.electricityCycleId) {
    const c = byId('electricityCycles', item.electricityCycleId);
    if (c && !c.deletedAt && c.expenseId === item.id) {
      const { paidAt, invoiceAmount, invoiceCurrency, invoiceNo, expenseId, ...rest } = c;
      // Kept on the deleted expense so restoring it can mark the bill paid again.
      item.unpaidBill = { paidAt, invoiceAmount, invoiceCurrency, invoiceNo };
      upsert('electricityCycles', rest);
    }
  }
  return true;
}

// What else deleting this expense changes, for the delete confirmation:
// a paid electricity invoice goes back to unpaid; rent a vendor collected
// loses its vendor link. '' when the expense stands alone.
export function expenseDeleteWarning(e) {
  if (!e) return '';
  const notes = [];
  const c = e.electricityCycleId ? byId('electricityCycles', e.electricityCycleId) : null;
  if (c && !c.deletedAt && c.expenseId === e.id && c.paidAt) {
    const p = byId('properties', c.propertyId);
    notes.push(`This expense is the payment of the electricity invoice for ${p?.name || 'a property'} (${c.period}), marked paid on ${c.paidAt}. Deleting it marks that invoice as unpaid again in Electricity.`);
  }
  const pay = e.linkedPaymentId ? byId('payments', e.linkedPaymentId) : null;
  if (pay && !pay.deletedAt && pay.linkedExpenseId === e.id) {
    notes.push('This expense records rent a vendor collected in cash. The rent payment stays; it just loses the "collected by" link.');
  }
  return notes.join('\n\n');
}

// ── Rent collected by a vendor ───────────────────────────────────────────────
// A vendor sometimes collects rent in cash and keeps it against their own
// costs. The payment stays revenue (paid) and a linked expense records the
// vendor's cost, so profit is right and nothing is counted twice. The payment
// carries collectedByVendorId / linkedExpenseId / collectionMethod; the
// expense carries linkedPaymentId. softDelete keeps the pair consistent.

// The category a vendor's past expenses mostly use ('maintenance' if none).
export function vendorUsualCategory(vendorId) {
  const counts = new Map();
  for (const e of listActive('expenses')) {
    if (e.vendorId !== vendorId || !e.category) continue;
    counts.set(e.category, (counts.get(e.category) || 0) + 1);
  }
  let best = 'maintenance', n = 0;
  for (const [c, k] of counts) if (k > n) { best = c; n = k; }
  return best;
}

// Link (or update) the vendor collection on a payment: `opts` =
// { vendorId, category, amount, propertyId }; null removes it (and its
// expense). `propertyId` is the property the vendor's cost belongs to — not
// necessarily the one whose rent was collected ('' = company, no property);
// omitted, it stays as linked before, else the rent's property.
// A vendor's website / customer portal as entered: '' when blank, the full
// https URL ("www.eon.hu" → "https://www.eon.hu/"), or null when it isn't a
// web address (only http/https links are ever kept).
export function normalizeWebsite(value) {
  const v = String(value || '').trim();
  if (!v) return '';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.includes('.') ? u.href : null;
  } catch { return null; }
}

export function setVendorCollection(paymentId, opts) {
  const p = byId('payments', paymentId);
  if (!p) return null;
  const linked = p.linkedExpenseId ? byId('expenses', p.linkedExpenseId) : null;
  if (!opts || !opts.vendorId) {
    if (linked && !linked.deletedAt) softDelete('expenses', linked.id); // also clears the payment's link
    else if (p.collectedByVendorId || p.linkedExpenseId) {
      const { collectedByVendorId, linkedExpenseId, collectionMethod, ...rest } = p;
      upsert('payments', rest);
    }
    return null;
  }
  const vendor = byId('vendors', opts.vendorId);
  const live = linked && !linked.deletedAt ? linked : null;
  const costPropId = opts.propertyId !== undefined ? (opts.propertyId || '') : (live ? (live.propertyId || '') : (p.propertyId || ''));
  const prop = costPropId ? byId('properties', costPropId) : null;
  const amount = Number(opts.amount) > 0 ? Number(opts.amount) : Number(p.amount) || 0;
  const month = p.rentMonth || (p.date || '').slice(0, 7);
  let expense;
  runBatch(() => {
    expense = {
      ...(linked && !linked.deletedAt ? linked : {}),
      id: linked && !linked.deletedAt ? linked.id : newId('exp'),
      propertyId: costPropId,
      vendorId: opts.vendorId,
      vendor: vendor?.name || '',
      category: opts.category || vendorUsualCategory(opts.vendorId),
      amount,
      currency: p.currency || 'EUR',
      date: p.date,
      stream: prop?.type === 'short_term' ? 'short_term_rental' : prop?.type === 'long_term' ? 'long_term_rental' : (costPropId ? (p.stream || null) : null),
      description: `Covered by rent ${month}${costPropId !== p.propertyId ? ` of ${byId('properties', p.propertyId)?.name || 'another property'}` : ''} collected in cash by ${vendor?.name || 'vendor'}`,
      linkedPaymentId: p.id,
      paidVia: 'rent_collected_by_vendor'
    };
    // A personal booking's cost on the same property stays personal; a cost
    // on another property follows that property's own channel.
    if (p.personal && costPropId === p.propertyId) expense.personal = true; else delete expense.personal;
    upsert('expenses', expense);
    upsert('payments', { ...p, collectedByVendorId: opts.vendorId, linkedExpenseId: expense.id, collectionMethod: 'vendor_cash' });
  });
  return expense;
}

// updatedAt for an edit of a record last stamped `prev`: now, or just after
// `prev` when this device's clock is behind it.
export function nextStamp(prev, now = Date.now()) {
  return Math.max(now, (Number(prev) || 0) + 1);
}

export function listActive(collection) {
  // Memoized: the filtered array is cached per collection and reused until the
  // collection mutates (state.markDirty/setDb clear state._activeCache). This
  // collapses the many listActive() calls per render into one scan per data
  // version — critical as soft-deleted records accumulate. Returning the shared
  // reference is safe: no caller mutates a listActive() return in place.
  const cache = state._activeCache;
  if (cache) {
    const hit = cache.get(collection);
    if (hit) return hit;
    const arr = (state.db[collection] || []).filter(x => !x.deletedAt);
    cache.set(collection, arr);
    return arr;
  }
  return (state.db[collection] || []).filter(x => !x.deletedAt);
}

export function listActivePayments()   { return listActive('payments'); }
export function listActiveExpenses()   { return listActive('expenses'); }
export function listActiveInvoices()   { return listActive('invoices'); }
export function listActiveProperties() { return listActive('properties'); }
export function listActiveTenants()    { return listActive('tenants'); }
export function listActiveVendors()    { return listActive('vendors'); }
export function listActiveClients()    { return listActive('clients'); }
export function listActiveServices()   { return listActive('services'); }
export function listActiveInventory()  { return listActive('inventory'); }

// ============== STR (short-term rental) helpers ==============
// Airbnb payout adjustments (Resolution Adjustment, Resolution Payout,
// Cancellation Fee, Adjustment) share the same check-in/check-out dates as the
// "Reservation" record they adjust. Treating them as separate booked nights
// double-counts occupancy/nights-sold and skews ADR-per-night wherever nights
// are summed or iterated directly from payment records.
export function isReservationNight(p) {
  return !(p.source === 'airbnb' && p.airbnbType && p.airbnbType !== 'Reservation');
}

function deepMerge(target, source) {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    const sv = source[key];
    const tv = result[key];
    if (sv !== null && typeof sv === 'object' && !Array.isArray(sv) &&
        tv !== null && typeof tv === 'object' && !Array.isArray(tv)) {
      result[key] = deepMerge(tv, sv);
    } else {
      result[key] = sv;
    }
  }
  return result;
}

export function patchSettings(patch) {
  if (!state.db.settings) state.db.settings = {};
  state.db.settings = deepMerge(state.db.settings, patch);
  markDirty();
}

export function createRecord(collection, data) {
  const item = { id: newId(collection.slice(0, 3)), ...data };
  return upsert(collection, item);
}

export function updateRecord(collection, id, patch) {
  const item = byId(collection, id);
  if (!item) return null;
  return upsert(collection, { ...item, ...patch });
}

export function byId(collection, id) {
  const ix = state._ix?.get(collection);
  if (ix) return ix.get(id);
  return (state.db[collection] || []).find(x => x.id === id);
}

// ============== Filtering ==============
export function applyFilters(rows, { year, years, stream, owner, propertyId, clientId } = {}) {
  const f = state.ui.filters;
  const y = year ?? f.year;
  const s = stream ?? f.stream;
  const o = owner ?? f.owner;
  // Year prefixes stringified once, not re-spread per row.
  const yearStrs = years instanceof Set && years.size > 0 ? [...years].map(String) : null;

  return rows.filter(r => {
    // Invoices carry issueDate, not date — without the fallback they skipped
    // the year test entirely and every year's invoices were counted.
    const d = r.date || r.issueDate;
    if (yearStrs && d) {
      if (!yearStrs.some(yr => d.startsWith(yr))) return false;
    } else if (y && y !== 'all' && d) {
      if (!d.startsWith(String(y))) return false;
    }
    if (s && s !== 'all' && r.stream && r.stream !== s) return false;
    if (o && o !== 'all' && o !== 'both') {
      // A record with no owner assigned defaults to 'both' (shared) — same
      // convention used by mOwner() in analytics-filters.js — so it's an
      // explicit rule here too, not an accidental pass-through of falsy
      // `r.owner`.
      const ro = r.owner || 'both';
      if (ro !== 'both' && ro !== o) return false;
    }
    if (propertyId && r.propertyId !== propertyId) return false;
    if (clientId && r.clientId !== clientId) return false;
    return true;
  });
}

// ============== Cost classification helpers ==============

// Backwards-compatible CapEx detection:
// New records carry accountingType; legacy records fall back to category === 'renovation'.
export function isCapEx(e) {
  if (e.accountingType) return e.accountingType === 'capex';
  return e.category === 'renovation';
}

// Legacy category → costCategory mapping (mirrors COST_CATEGORIES in config.js)
const LEGACY_CAT_MAP = {
  mortgage:             'financing',           maintenance:          'maintenance',
  renovation:           'renovation',          tax:                  'tax',
  utilities:            'utilities',           management:           'property_management',
  cleaning:             'cleaning',            electricity:          'utilities',
  water:                'utilities',           inventory:            'inventory',
  vat:                  'tax',                 reimbursement:        'other',
  str_fee:              'property_management', salary:               'payroll',
  social_contributions: 'payroll',             gesy:                 'payroll',
  eurolife:             'insurance',           other:                'other'
};

// Derives accountingType / costCategory / recurrence for any expense record
// without mutating stored data — safe, non-destructive migration layer.
export function resolveExpenseFields(e) {
  return {
    accountingType: e.accountingType || (e.category === 'renovation' ? 'capex' : 'opex'),
    costCategory:   e.costCategory   || LEGACY_CAT_MAP[e.category] || 'other',
    recurrence:     e.recurrence     || (e.recurringGroupId ? 'recurring' : (e.category === 'renovation' || e.category === 'reimbursement') ? 'one_off' : 'recurring')
  };
}

// Whether an expense is a deductible business cost for corporation tax and
// operating profit. A per-record `deductible` boolean wins; otherwise the
// category default applies (settings.expenseDeductibility[category] can
// override config.js EXPENSE_CATEGORIES[category].deductible). Tax payments,
// VAT remittances and mortgage repayments default to non-deductible.
export function isDeductibleExpense(e) {
  if (typeof e?.deductible === 'boolean') return e.deductible;
  const cat = e?.category || 'other';
  const override = state.db.settings?.expenseDeductibility?.[cat];
  if (typeof override === 'boolean') return override;
  return EXPENSE_CATEGORIES[cat]?.deductible !== false;
}

// Invoice statuses that never represent earned revenue.
const NON_ACCRUED_INVOICE_STATUSES = new Set(['draft', 'cancelled', 'void']);
// Accrual basis (tax / P&L): an invoice counts once issued, paid or not,
// on its issue date. Drafts and cancelled/void invoices never count.
export function isAccruedInvoice(i) {
  return !!i && !NON_ACCRUED_INVOICE_STATUSES.has(i.status);
}
// Cash basis: the date a paid invoice's money came in — `paidDate` when it
// was recorded (invoices.js stamps it on "mark paid"), else the issue date
// (legacy records). Null for an invoice that isn't paid.
export function invoiceCashDate(i) {
  if (!i || i.status !== 'paid') return null;
  return i.paidDate || i.issueDate || i.date || null;
}

// ============== Aggregations ==============
export function totalRevenueEUR(filters) {
  const payments = applyFilters(listActivePayments(), filters).filter(p => p.status === 'paid');
  const invoices = applyFilters(listActive('invoices'), filters).filter(i => i.status === 'paid');

  let total = 0;
  for (const p of payments) total += toEUR(p.amount, p.currency, p.date);
  // Revenue excludes VAT/tax collected on behalf of the tax authority — use
  // subtotal (pre-tax), not total. Falls back to total only for legacy
  // records that predate the subtotal field.
  for (const i of invoices) total += toEUR(i.subtotal ?? i.total, i.currency, i.issueDate);
  return total;
}

export function totalExpensesEUR(filters, { includeRenovation = true } = {}) {
  let rows = applyFilters(listActive('expenses'), filters);
  if (!includeRenovation) rows = rows.filter(e => !isCapEx(e));
  let total = 0;
  for (const e of rows) total += toEUR(e.amount, e.currency, e.date);
  return total;
}

export function renovationCapexEUR(filters) {
  const rows = applyFilters(listActive('expenses'), filters).filter(e => isCapEx(e));
  let total = 0;
  for (const e of rows) total += toEUR(e.amount, e.currency, e.date);
  return total;
}

// ── Sum helpers — operate on already-filtered arrays ─────────────────────────
export function sumPaymentsEUR(payments) {
  return payments.reduce((s, p) => s + toEUR(p.amount, p.currency, p.date), 0);
}
// Revenue excludes VAT/tax collected on the tax authority's behalf — sums
// subtotal (pre-tax), not total. Falls back to total only for legacy
// records that predate the subtotal field.
export function sumInvoicesEUR(invoices) {
  return invoices.reduce((s, i) => s + toEUR(i.subtotal ?? i.total, i.currency, i.issueDate), 0);
}
export function sumExpensesEUR(expenses) {
  return expenses.reduce((s, e) => s + toEUR(e.amount, e.currency, e.date), 0);
}

export function ytdRange() {
  // Local date — toISOString() is the UTC date, a day behind after local midnight.
  const t = today();
  return { start: `${t.slice(0, 4)}-01-01`, end: t };
}

function inDateRange(date, start, end) {
  return date >= start && date <= end;
}

export function expensesInRangeEUR(start, end, filters = {}, { includeRenovation = true } = {}) {
  let rows = listActive('expenses').filter(e => inDateRange(e.date, start, end));
  if (!includeRenovation) rows = rows.filter(e => !isCapEx(e));
  rows = applyFilters(rows, filters);
  let total = 0;
  for (const e of rows) total += toEUR(e.amount, e.currency, e.date);
  return total;
}

export function propertyRevenueEUR(propertyId, filters) {
  const rows = listActivePayments().filter(p => p.propertyId === propertyId && p.status === 'paid');
  const filtered = applyFilters(rows, filters);
  return filtered.reduce((s, p) => s + toEUR(p.amount, p.currency, p.date), 0);
}

export function propertyExpensesEUR(propertyId, filters, { includeRenovation = true } = {}) {
  let rows = listActive('expenses').filter(e => e.propertyId === propertyId);
  if (!includeRenovation) rows = rows.filter(e => !isCapEx(e));
  const filtered = applyFilters(rows, filters);
  return filtered.reduce((s, e) => s + toEUR(e.amount, e.currency, e.date), 0);
}

export function propertyROI(propertyId) {
  const prop = byId('properties', propertyId);
  if (!prop) return 0;
  const purchaseEUR = toEUR(prop.purchasePrice, prop.currency, prop.purchaseDate);
  // "Total invested" is a lifetime figure — pin year:'all' explicitly so it
  // doesn't inherit whatever year happens to be selected in the ambient
  // dashboard filter (state.ui.filters.year).
  const renoEUR = renovationCapexEUR({ propertyId, year: 'all' });
  const totalInvested = purchaseEUR + renoEUR;
  if (!totalInvested) return 0;
  const now = new Date().getFullYear();
  const rev = propertyRevenueEUR(propertyId, { year: now });
  const exp = propertyExpensesEUR(propertyId, { year: now }, { includeRenovation: false });
  const net = rev - exp;
  return (net / totalInvested) * 100;
}

// net profit / total invested capital × 100
// Accepts pre-computed { netIncome, totalInvested } to avoid double work in callers
// that already have filtered data; falls back to current-year calculation.
export function simplePropertyROI(propertyId, { netIncome, totalInvested } = {}) {
  const prop = byId('properties', propertyId);
  if (!prop) return null;

  const invested = totalInvested !== undefined ? totalInvested : (() => {
    const purchaseEUR = prop.purchasePrice
      ? toEUR(prop.purchasePrice, prop.currency, prop.purchaseDate) : 0;
    // Lifetime figure — see propertyROI() above for why year is pinned to 'all'.
    return purchaseEUR + renovationCapexEUR({ propertyId, year: 'all' });
  })();
  if (invested <= 0) return null;

  const net = netIncome !== undefined ? netIncome : (() => {
    const yr  = new Date().getFullYear();
    const rev = propertyRevenueEUR(propertyId, { year: yr });
    const exp = propertyExpensesEUR(propertyId, { year: yr }, { includeRenovation: false });
    return rev - exp;
  })();

  return (net / invested) * 100;
}

// Simple ROI normalized by years of ownership since purchaseDate.
// Represents the average annual return per year the asset has been held.
// Accepts same overrides as simplePropertyROI.
export function annualizedPropertyROI(propertyId, { netIncome, totalInvested } = {}) {
  const prop = byId('properties', propertyId);
  if (!prop || !prop.purchaseDate) return null;

  // Holding period ends at the sale date for a sold property — counting the
  // years after it was sold kept shrinking its annualized ROI forever.
  const endMs = (prop.status === 'sold' && prop.soldDate) ? new Date(prop.soldDate).getTime() : Date.now();
  const years = (endMs - new Date(prop.purchaseDate).getTime()) / (365.25 * 24 * 3600 * 1000);
  if (years < 0.083) return null; // less than ~1 month owned — too early to be meaningful

  const simple = simplePropertyROI(propertyId, { netIncome, totalInvested });
  if (simple === null) return null;

  return simple / years;
}

// Annual cash flow / actual cash invested × 100
// Cash invested = purchase price − mortgage balance (i.e., the equity/down-payment).
// Returns null when no mortgage data is present (cash purchase) or when the
// mortgage covers the full price, since the denominator would be zero.
export function cashOnCashPropertyROI(propertyId, { annualCashFlow } = {}) {
  const prop = byId('properties', propertyId);
  if (!prop || !(prop.mortgageAmount > 0) || !prop.purchasePrice) return null;

  const purchaseEUR  = toEUR(prop.purchasePrice,   prop.currency, prop.purchaseDate);
  const mortgageEUR  = toEUR(prop.mortgageAmount,  prop.currency, prop.purchaseDate);
  const cashInvested = purchaseEUR - mortgageEUR;
  if (cashInvested <= 0) return null;

  const cashFlow = annualCashFlow !== undefined ? annualCashFlow : (() => {
    const yr  = new Date().getFullYear();
    const rev = propertyRevenueEUR(propertyId, { year: yr });
    const exp = propertyExpensesEUR(propertyId, { year: yr }, { includeRenovation: false });
    return rev - exp;
  })();

  return (cashFlow / cashInvested) * 100;
}

// ── Market value history ─────────────────────────────────────────────────────
// prop.valuations = [{ id, date, value, source, notes }], in the property's
// own currency. The purchase (purchasePrice on purchaseDate) is the implicit
// first point, so a property with no recorded valuations is still worth its
// purchase price. Between valuations the last known value carries forward —
// nothing is interpolated.

// Valid recorded valuations, oldest first (same-day entries keep entry order).
export function propertyValuations(prop) {
  return (prop?.valuations || [])
    .filter(v => v && v.date && Number(v.value) > 0)
    .map((v, i) => ({ v, i }))
    .sort((a, b) => a.v.date.localeCompare(b.v.date) || a.i - b.i)
    .map(x => x.v);
}

// The property's market value on `ymd` (own currency): the latest valuation
// dated on/before it, else the purchase price. null when it wasn't owned
// then (before purchase, or after a recorded sale).
export function propertyValueAt(prop, ymd) {
  if (!prop) return null;
  if (prop.purchaseDate && ymd < prop.purchaseDate) return null;
  if (prop.status === 'sold' && prop.soldDate && ymd > prop.soldDate) return null;
  let found = null;
  for (const v of propertyValuations(prop)) { if (v.date <= ymd) found = v; else break; }
  if (found) return { value: Number(found.value), date: found.date, source: found.source || '', isPurchase: false };
  if (!(prop.purchasePrice > 0)) return null;
  return { value: Number(prop.purchasePrice), date: prop.purchaseDate || '', source: 'purchase', isPurchase: true };
}

// Per-property inputs of propertyValueMetrics, built once per data version:
// each property's dated expenses and paid payments, IN listActive ORDER, with
// the EUR amount already converted (same toEUR(amount, currency, date) call
// the scan used). Rebuilt when expenses, payments or properties change (and,
// like every derivedCache, on settings/FX-rate changes).
//
// The sums stay in listActive order on purpose: floating-point addition isn't
// associative, so date-ordered prefix sums would drift from the original
// totals in the last bits. Walking only one property's own records (no
// toEUR, no other properties) keeps the result bit-identical while removing
// the full scan per call; whole results are memoised per (property, asOf,
// scope) on top.
const _pvIdxCache = derivedCache(['expenses', 'payments', 'properties']);
function propertyValueIndex() {
  return memoGet(_pvIdxCache(), 'idx', () => {
    const byProp = new Map();
    const slot = id => {
      let s = byProp.get(id);
      if (!s) { s = { exp: [], pay: [] }; byProp.set(id, s); }
      return s;
    };
    for (const e of listActive('expenses')) {
      if (!e.propertyId || !e.date) continue;
      slot(e.propertyId).exp.push({ date: e.date, personal: !!e.personal, capex: isCapEx(e), amt: toEUR(e.amount, e.currency, e.date) });
    }
    for (const p of listActivePayments()) {
      if (!p.propertyId || p.status !== 'paid' || !p.date) continue;
      slot(p.propertyId).pay.push({ date: p.date, personal: !!p.personal, amt: toEUR(p.amount, p.currency, p.date) });
    }
    return byProp;
  });
}
const _NO_PV_RECORDS = Object.freeze({ exp: Object.freeze([]), pay: Object.freeze([]) });

// Value-based metrics for one property as of `asOf` (EUR). Gain is measured
// against total invested (purchase + CapEx up to asOf), so renovation spend
// isn't counted as appreciation. Total return adds the lifetime operating net
// (paid rental revenue − non-CapEx expenses) up to asOf. `excludePersonal`
// mirrors the dashboards' Company-only scope.
export function propertyValueMetrics(prop, asOf = today(), { excludePersonal = false } = {}) {
  if (!prop) return null;
  // Memoised per property object (an edit replaces/bumps it and the
  // properties revision, which drops the whole cache) and (asOf, scope).
  const memo = _pvIdxCache();
  let perProp = memo.get(prop);
  if (!perProp) { perProp = new Map(); memo.set(prop, perProp); }
  const key = `${asOf}|${excludePersonal ? 1 : 0}`;
  if (perProp.has(key)) {
    const hit = perProp.get(key);
    return hit ? { ...hit } : null; // a copy: callers may annotate the result
  }
  const m = computePropertyValueMetrics(prop, asOf, excludePersonal);
  perProp.set(key, m);
  return m ? { ...m } : null;
}

function computePropertyValueMetrics(prop, asOf, excludePersonal) {
  const at = propertyValueAt(prop, asOf);
  if (!at) return null;
  const cur = prop.currency || 'EUR';
  const valueEUR    = toEUR(at.value, cur, asOf);
  const purchaseEUR = prop.purchasePrice ? toEUR(prop.purchasePrice, cur, prop.purchaseDate) : 0;
  const recs = propertyValueIndex().get(prop.id) || _NO_PV_RECORDS;
  // netIncomeEUR keeps its running total (exactly as before); revenue and
  // operating expenses are tracked alongside for the Total Return breakdown.
  let capexEUR = 0, netIncomeEUR = 0, opexEUR = 0, revenueEUR = 0;
  for (const e of recs.exp) {
    if (e.date > asOf || (excludePersonal && e.personal)) continue;
    if (e.capex) capexEUR += e.amt; else { netIncomeEUR -= e.amt; opexEUR += e.amt; }
  }
  for (const p of recs.pay) {
    if (p.date > asOf || (excludePersonal && p.personal)) continue;
    netIncomeEUR += p.amt; revenueEUR += p.amt;
  }
  const investedEUR = purchaseEUR + capexEUR;
  const gainEUR = valueEUR - investedEUR;
  const totalReturnEUR = gainEUR + netIncomeEUR;
  const years = prop.purchaseDate
    ? (new Date(asOf).getTime() - new Date(prop.purchaseDate).getTime()) / (365.25 * 24 * 3600 * 1000) : 0;
  // Average yearly growth of the market value vs the purchase price. Under a
  // year owned it would just be an extrapolated guess, so it's left out.
  const cagrPct = years >= 1 && purchaseEUR > 0 && valueEUR > 0
    ? (Math.pow(valueEUR / purchaseEUR, 1 / years) - 1) * 100 : null;
  return {
    valueEUR, valueDate: at.date, valueSource: at.source, isPurchaseValue: at.isPurchase,
    purchaseEUR, capexEUR, investedEUR, gainEUR,
    gainPct: investedEUR > 0 ? (gainEUR / investedEUR) * 100 : null,
    revenueEUR, opexEUR, netIncomeEUR, totalReturnEUR,
    totalReturnPct: investedEUR > 0 ? (totalReturnEUR / investedEUR) * 100 : null,
    cagrPct, years
  };
}

export function groupByStream(rows, amountField = 'amount', currencyField = 'currency') {
  const map = new Map();
  for (const r of rows) {
    const k = r.stream || 'other';
    map.set(k, (map.get(k) || 0) + toEUR(r[amountField], r[currencyField], r.date || r.issueDate));
  }
  return map;
}

export function groupByCategory(rows) {
  const map = new Map();
  for (const r of rows) {
    const k = r.category || 'other';
    map.set(k, (map.get(k) || 0) + toEUR(r.amount, r.currency, r.date));
  }
  return map;
}

export function availableYears() {
  const years = new Set();
  for (const p of listActivePayments()) if (p.date) years.add(p.date.slice(0, 4));
  for (const e of listActive('expenses')) if (e.date) years.add(e.date.slice(0, 4));
  for (const i of listActive('invoices')) if (i.issueDate) years.add(i.issueDate.slice(0, 4));
  // Include years that have forecast records (e.g. from pending Airbnb import)
  for (const f of (state.db.forecasts || [])) if (f.year) years.add(String(f.year));
  return [...years].sort().reverse();
}

// ============== Vendors ==============
export function getVendors() { return listActive('vendors'); }
export function getVendorsByProperty(propertyId) {
  return listActive('vendors').filter(v => !v.propertyIds?.length || v.propertyIds.includes(propertyId));
}

// ============== Forecasts ==============
export function getOrCreateForecast(type, entityId, year) {
  const existing = (state.db.forecasts || []).find(f => f.type === type && f.entityId === entityId && f.year === Number(year));
  if (existing) {
    if (!existing.yearTarget) {
      existing.yearTarget = { revenue: 0, expenses: 0 };
      upsert('forecasts', existing);
    }
    return existing;
  }
  // Deterministic id: two devices creating the same year's forecast (e.g.
  // both importing bookings) create the SAME record, which merges, instead
  // of two records whose totals then both count.
  const fc = { id: `fcs_${type}_${entityId}_${Number(year)}`, type, entityId, year: Number(year), taxRate: 0, yearTarget: { revenue: 0, expenses: 0 }, months: {} };
  upsert('forecasts', fc);
  return fc;
}

export function saveForecastMonth(forecastId, month, data) {
  const fc = (state.db.forecasts || []).find(f => f.id === forecastId);
  if (!fc) return;
  fc.months[month] = { ...(fc.months[month] || {}), ...data };
  upsert('forecasts', fc);
}

// Multi-entry forecast helpers (used by service forecast).
// When entries[] exists, the month's revenue is auto-derived from their sum.
// Months with only the legacy `revenue` field continue to work unchanged.
export function getForecastEntries(forecastId, month) {
  const fc = (state.db.forecasts || []).find(f => f.id === forecastId);
  return fc?.months?.[month]?.entries || [];
}

// A booking-linked entry (entry.bookingStatus set) that's been cancelled or
// manually removed is kept in entries[] as a tombstone — so a later re-import
// never resurrects it — but must not count toward revenue. Plain manual
// entries (no bookingStatus) are unaffected and always count, same as before.
// Exported so every place that independently re-sums entries[] (analytics
// dashboards mirroring this same data) excludes tombstones consistently
// instead of each re-implementing the same filter inline.
export function sumForecastEntries(entries) {
  return entries.reduce((s, e) => {
    if (e.bookingStatus === 'cancelled' || e.bookingStatus === 'removed') return s;
    return s + (Number(e.amount) || 0);
  }, 0);
}

export function upsertForecastEntry(forecastId, month, entry) {
  const fc = (state.db.forecasts || []).find(f => f.id === forecastId);
  if (!fc) return null;
  if (!fc.months[month]) fc.months[month] = {};
  const m = fc.months[month];
  if (!Array.isArray(m.entries)) m.entries = [];
  if (!entry.id) entry.id = newId('fce');
  const idx = m.entries.findIndex(e => e.id === entry.id);
  if (idx >= 0) m.entries[idx] = entry; else m.entries.push(entry);
  m.revenue = sumForecastEntries(m.entries);
  upsert('forecasts', fc);
  return entry;
}

export function removeForecastEntry(forecastId, month, entryId) {
  const fc = (state.db.forecasts || []).find(f => f.id === forecastId);
  const m = fc?.months?.[month];
  if (!m?.entries) return;
  m.entries = m.entries.filter(e => e.id !== entryId);
  m.revenue = sumForecastEntries(m.entries);
  upsert('forecasts', fc);
}

export function setForecastTaxRate(forecastId, rate) {
  const fc = (state.db.forecasts || []).find(f => f.id === forecastId);
  if (!fc) return;
  fc.taxRate = Number(rate) || 0;
  upsert('forecasts', fc);
}

export function saveForecastYear(forecastId, data) {
  const fc = (state.db.forecasts || []).find(f => f.id === forecastId);
  if (!fc) return;
  fc.yearTarget = { ...(fc.yearTarget || {}), ...data };
  upsert('forecasts', fc);
}

// Month a payment's actual lands in for forecast-vs-actual. An Airbnb payout
// counts in its stay (check-in) month — the month its forecast line is keyed
// by (payments.js syncAirbnbForecastEntry) — so a 31 Jul check-in paid out
// 1 Aug doesn't read as −100% in July and +100% in August. Everything else
// counts on its payment date, as before.
export function forecastActualMonthKey(p) {
  const d = (p?.source === 'airbnb' && p.airbnbCheckIn) ? p.airbnbCheckIn : p?.date;
  return (d || '').slice(0, 7);
}

// Actuals for forecast-vs-actual, bucketed once per data version instead of
// re-filtering every payment/expense/invoice for each (entity, year) the
// forecast views ask for. Buckets are entity → 'YYYY' → rows; each keeps
// listActive() order, so the per-month sums below add in the same order as
// the full-collection filters they replace.
const _fvaIdxCache = derivedCache(['payments', 'expenses', 'invoices']);
function _fvaIndex() {
  return memoGet(_fvaIdxCache(), 'idx', () => {
    // Nested Map (entity → year → rows): Map keys compare like ===, same as
    // the p.propertyId === entityId filters this replaces.
    const push = (m, id, y, r) => {
      let byYear = m.get(id);
      if (!byYear) { byYear = new Map(); m.set(id, byYear); }
      const a = byYear.get(y);
      if (a) a.push(r); else byYear.set(y, [r]);
    };
    const propPays = new Map(), propExps = new Map(), streamExps = new Map(), streamInvs = new Map();
    for (const p of listActivePayments()) {
      if (p.status !== 'paid') continue;
      push(propPays, p.propertyId, forecastActualMonthKey(p).slice(0, 4), p);
    }
    for (const e of listActive('expenses')) {
      if (isCapEx(e)) continue;
      const y = (e.date || '').slice(0, 4);
      push(propExps, e.propertyId, y, e);
      push(streamExps, e.stream, y, e);
    }
    for (const i of listActive('invoices')) {
      if (i.status !== 'paid') continue;
      push(streamInvs, i.stream, (i.issueDate || '').slice(0, 4), i);
    }
    return { propPays, propExps, streamExps, streamInvs };
  });
}

// Memoized per (type, entity, year) until an edit to a collection it reads
// (or settings), sync, db swap or date change (the long-term rent fallback reads the rent schedule, which depends
// on today()). The Forecast views call this (2 × years + 1) × entities times
// per render. The months array and its rows are frozen (shared between
// callers, which only read them); each call gets its own outer object.
const _fvaCache = derivedCache(['payments', 'expenses', 'invoices', 'tenants', 'properties', 'forecasts'], () => today());
export function getForecastVsActual(type, entityId, year) {
  const r = memoGet(_fvaCache(), `${type}|${entityId}|${year}`, () => {
    const res = _computeForecastVsActual(type, entityId, year);
    for (const m of res.months) Object.freeze(m);
    Object.freeze(res.months);
    return res;
  });
  return { forecast: r.forecast, months: r.months, yearTarget: r.yearTarget };
}

function _computeForecastVsActual(type, entityId, year) {
  const fc = (state.db.forecasts || []).find(f => f.type === type && f.entityId === entityId && f.year === Number(year));

  // For LT rental properties: build a monthKey→amountEUR map from the rent schedule
  // so months with no manual forecast entry still show projected rent.
  let ltRentByMonth = null;
  if (type === 'property') {
    const prop = byId('properties', entityId);
    if (prop?.type === 'long_term') {
      ltRentByMonth = {};
      for (const entry of generatePaymentSchedule(prop)) {
        // += : a hand-over month can carry two tenants' part-month rent.
        if (entry.monthKey?.startsWith(String(year))) {
          ltRentByMonth[entry.monthKey] = (ltRentByMonth[entry.monthKey] || 0) + toEUR(entry.amount, entry.currency, year);
        }
      }
    }
  }

  // Pre-filter collections to entity + year — avoids 24 full-collection scans
  const yearStr = String(year);
  let entityPayments = null, entityExpenses = null, entityInvoices = null;
  if (/^\d{4}$/.test(yearStr)) {
    // Index lookup — same rows, same order, as the filters below (a 4-digit
    // year prefix-matches exactly the rows whose first 4 chars equal it).
    const ix = _fvaIndex();
    const rows = m => m.get(entityId)?.get(yearStr) || [];
    if (type === 'property') {
      entityPayments = rows(ix.propPays);
      entityExpenses = rows(ix.propExps);
    } else {
      entityInvoices = rows(ix.streamInvs);
      entityExpenses = rows(ix.streamExps);
    }
  } else if (type === 'property') {
    entityPayments = listActivePayments().filter(p => p.propertyId === entityId && p.status === 'paid' && forecastActualMonthKey(p).startsWith(yearStr));
    entityExpenses = listActive('expenses').filter(e => e.propertyId === entityId && !isCapEx(e) && (e.date || '').startsWith(yearStr));
  } else {
    entityInvoices = listActive('invoices').filter(i => i.stream === entityId && i.status === 'paid' && (i.issueDate || '').startsWith(yearStr));
    // Service-stream expenses match by e.stream (same convention as
    // getActualExpRows in forecast.js) — this used to be left unset, so
    // actualExp was hardcoded to 0 for every service-forecast month below.
    entityExpenses = listActive('expenses').filter(e => e.stream === entityId && !isCapEx(e) && (e.date || '').startsWith(yearStr));
  }

  const months = [];
  for (let m = 1; m <= 12; m++) {
    const key = `${year}-${String(m).padStart(2, '0')}`;
    const start = `${key}-01`;
    const end = `${key}-${new Date(year, m, 0).getDate().toString().padStart(2, '0')}`;
    let actualRev = 0, actualExp = 0;
    if (type === 'property') {
      actualRev = entityPayments.filter(p => forecastActualMonthKey(p) === key).reduce((s, p) => s + toEUR(p.amount, p.currency, year), 0);
    } else {
      // Revenue excludes VAT/tax — subtotal, not total (falls back to total
      // for legacy records that predate the subtotal field).
      actualRev = entityInvoices.filter(i => i.issueDate >= start && i.issueDate <= end).reduce((s, i) => s + toEUR(i.subtotal ?? i.total, i.currency, year), 0);
    }
    actualExp = entityExpenses.filter(e => e.date >= start && e.date <= end).reduce((s, e) => s + toEUR(e.amount, e.currency, year), 0);
    const fd = fc?.months?.[key] || {};
    // Fall back to scheduled LT rent only when no forecast entry exists at all
    // for this month — `!= null` (not `||`) so an explicit revenue of 0 (e.g.
    // "tenant moving out, no rent expected") is respected instead of being
    // silently replaced by the scheduled rent.
    const forecastRev = fd.revenue != null ? fd.revenue : (ltRentByMonth?.[key] ?? 0);
    const forecastExp = fd.expenses || 0;
    months.push({ key, forecastRev, forecastExp, actualRev, actualExp, revVariance: actualRev - forecastRev, expVariance: actualExp - forecastExp });
  }
  return { forecast: fc, months, yearTarget: fc?.yearTarget || { revenue: 0, expenses: 0 } };
}

export function forecastedRevenueEUR(year) {
  const forecasts = (state.db.forecasts || []).filter(f => f.year === Number(year));
  return forecasts.reduce((sum, fc) => {
    return sum + Object.values(fc.months || {}).reduce((ms, md) => {
      const entries = Array.isArray(md.entries) ? md.entries : [];
      return ms + (entries.length > 0
        ? sumForecastEntries(entries)
        : Number(md.revenue) || 0);
    }, 0);
  }, 0);
}

// Returns a Map of YYYY-MM → forecasted EUR for monthly trend overlay
export function forecastMonthlyEUR(year) {
  const forecasts = (state.db.forecasts || []).filter(f => f.year === Number(year));
  const map = new Map();
  for (const fc of forecasts) {
    for (const [mk, md] of Object.entries(fc.months || {})) {
      const entries = Array.isArray(md.entries) ? md.entries : [];
      const val = entries.length > 0 ? sumForecastEntries(entries) : Number(md.revenue) || 0;
      if (val > 0) map.set(mk, (map.get(mk) || 0) + val);
    }
  }
  return map;
}

// (estimateTaxForYear used to live here — unused, and it mixed year-to-date
// actual expenses with a full-year revenue forecast. The tax estimate lives
// in cyprus-tax.js getActualsForYear / forecastRemainingForYear.)

// ============== LT Schedule ==============

// Payments on a long-term property that are NOT a month's rent — a withheld
// deposit or termination fee (tenants.js) used to be stored as type
// 'rental', which marked the final month's unpaid rent as paid.
// rent_refund: unused days given back at a lease termination (negative amount).
export const NON_RENT_PAYMENT_TYPES = new Set(['deposit_withheld', 'termination_fee', 'rent_refund']);
export function isRentPayment(p) {
  return (p.stream === 'long_term_rental' || p.type === 'rental') && !NON_RENT_PAYMENT_TYPES.has(p.type);
}

// Money that counts towards a month's rent: rent received, and (negative) rent
// given back when a lease is terminated.
export function isRentFlow(p) {
  return isRentPayment(p) || p.type === 'rent_refund';
}

// Every rent period of a lease as if it had not been cut short — what a
// move-out settlement splits.
export function leaseRentPeriods(t) {
  return _scheduleSegment({ ...t, leaseEndDate: '' }, t.id);
}

// Tenants whose rent is expected: never prospective ones; a past tenant only
// up to their termination/lease-end date (or this month if neither is set —
// switching a tenant to "Past" without an end date used to keep generating
// overdue rent 13 months into the future).
function _expectedRentLease(t) {
  if (!t.monthlyRent || t.status === 'prospective') return null;
  if (t.status !== 'past') return t;
  // No end date at all: rent stops after the current month (a whole month,
  // not prorated to today — the end is a guess, not a move-out date).
  const t0 = today();
  const end = t.terminationDate || pastLeaseEndByNext(t) || t.leaseEndDate ||
    `${t0.slice(0, 7)}-${String(daysInMonth(+t0.slice(0, 4), +t0.slice(5, 7))).padStart(2, '0')}`;
  return { ...t, leaseEndDate: t.leaseEndDate && t.leaseEndDate < end ? t.leaseEndDate : end };
}

// A lease marked past without a termination date whose end date runs past
// the start of the property's next lease ended when the next one began —
// the day before it starts. null when that doesn't apply.
function pastLeaseEndByNext(t) {
  if (t.status !== 'past' || t.terminationDate) return null;
  let next = '';
  for (const o of listActive('tenants')) {
    if (o.id === t.id || o.propertyId !== t.propertyId || o.status === 'prospective') continue;
    const s = o.leaseStartDate || '';
    if (s > (t.leaseStartDate || '') && (!next || s < next)) next = s;
  }
  if (!next || (t.leaseEndDate && t.leaseEndDate < next)) return null;
  return addDaysYmd(next, -1);
}

// Month a rent payment covers. Rent recorded from the schedule carries an
// explicit `rentMonth` ('YYYY-MM'), so September rent paid on 2 October still
// settles September; older records (and payments without one) fall back to
// the month of the payment date.
export function rentMonthOf(p) {
  const rm = p?.rentMonth;
  if (typeof rm === 'string' && /^\d{4}-\d{2}$/.test(rm)) return rm;
  return (p?.date || '').slice(0, 7);
}

// A tenant's rent for one month. `rentHistory` ([{ from: 'YYYY-MM', amount,
// currency? }], written by tenants.js when the rent changes) is looked up
// per month so a rent increase doesn't rewrite the months before it; a
// month before the first entry uses the first entry. Tenants without a
// history keep using the flat monthlyRent for every month, as before.
export function tenantRentForMonth(t, monthKey) {
  return _rentFromSorted(t, _sortedRentHistory(t), monthKey);
}
// The valid rentHistory entries sorted by `from`, or null when there are none
// — computed once per lease by _scheduleSegment instead of once per month.
function _sortedRentHistory(t) {
  const hist = Array.isArray(t?.rentHistory)
    ? t.rentHistory.filter(h => h && typeof h.from === 'string' && Number(h.amount) > 0)
    : [];
  if (!hist.length) return null;
  return [...hist].sort((a, b) => a.from.localeCompare(b.from));
}
function _rentFromSorted(t, sorted, monthKey) {
  if (!sorted) return { amount: Number(t?.monthlyRent) || 0, currency: t?.currency || 'EUR' };
  let pick = sorted[0];
  for (const h of sorted) if (h.from.slice(0, 7) <= monthKey) pick = h;
  return { amount: Number(pick.amount), currency: pick.currency || t.currency || 'EUR' };
}

const _pad2 = n => String(n).padStart(2, '0');
const _addMonthsMk = (mk, n) => addMonthsYmd(`${mk}-01`, n).slice(0, 7);

// Internal helper: raw (unlinked) schedule entries for one lease segment.
// leaseData: monthlyRent, currency, rentHistory?, leaseStartDate?,
// leaseEndDate?, paymentDayOfMonth?, prorateRent?, rentFromMoveIn?
// A month the lease only partly covers (starts on the 20th, ends on the 15th)
// is prorated by days unless the tenant has prorateRent === false. The due
// day is capped at the month's real length (31 → 30 Apr / 28 Feb), and a
// part month is never due before the lease starts.
function _scheduleSegment(leaseData, tenantId) {
  const curMk = today().slice(0, 7);
  const startMk = leaseData.leaseStartDate ? leaseData.leaseStartDate.slice(0, 7) : _addMonthsMk(curMk, -11);
  const endMk   = leaseData.leaseEndDate   ? leaseData.leaseEndDate.slice(0, 7)   : _addMonthsMk(curMk, 12);
  const payDay  = Math.min(Math.max(Math.floor(Number(leaseData.paymentDayOfMonth)) || 1, 1), 31);
  const prorate = leaseData.prorateRent !== false;
  const ls = leaseData.leaseStartDate ? leaseData.leaseStartDate.slice(0, 10) : '';
  const le = leaseData.leaseEndDate   ? leaseData.leaseEndDate.slice(0, 10)   : '';
  const rentHist = _sortedRentHistory(leaseData);

  const results = [];
  // Rent runs from move-in day (13th–12th): one full month per period, each
  // filed under the month it starts in, so the first payment covers the
  // first whole month and the last part calendar month owes nothing. Only a
  // period cut short by the lease end (early exit) is prorated.
  if (leaseData.rentFromMoveIn && ls) {
    const anchor = Number(ls.slice(8, 10));
    for (let k = 0; k < 1200; k++) {
      const pStart = addMonthsYmd(ls, k, anchor);
      const mk = pStart.slice(0, 7);
      if ((le && pStart > le) || mk > endMk) break;
      const pEnd = addDaysYmd(addMonthsYmd(ls, k + 1, anchor), -1);
      const covTo = le && le < pEnd ? le : pEnd;
      const rent = _rentFromSorted(leaseData, rentHist, mk);
      const periodDays = diffDaysYmd(pStart, pEnd) + 1;
      const days = diffDaysYmd(pStart, covTo) + 1;
      const amount = prorate && days < periodDays ? Math.round(rent.amount * days / periodDays * 100) / 100 : rent.amount;
      const y = Number(mk.slice(0, 4)), m = Number(mk.slice(5, 7));
      const date = `${mk}-${_pad2(Math.min(payDay, daysInMonth(y, m)))}`;
      results.push({
        date, monthKey: mk, covFrom: pStart, covTo,
        amount, currency: rent.currency,
        amountEUR: toEUR(amount, rent.currency, y),
        tenantId: tenantId || null
      });
    }
    return results;
  }
  for (let mk = startMk, guard = 0; mk <= endMk && guard < 1200; mk = _addMonthsMk(mk, 1), guard++) {
    const y = Number(mk.slice(0, 4)), m = Number(mk.slice(5, 7));
    const dim = daysInMonth(y, m);
    const monthStart = `${mk}-01`, monthEnd = `${mk}-${_pad2(dim)}`;
    const covFrom = ls && ls > monthStart ? ls : monthStart;
    const covTo   = le && le < monthEnd   ? le : monthEnd;
    if (covTo < covFrom) continue;
    const rent = _rentFromSorted(leaseData, rentHist, mk);
    const days = diffDaysYmd(covFrom, covTo) + 1;
    const amount = prorate && days < dim ? Math.round(rent.amount * days / dim * 100) / 100 : rent.amount;
    let date = `${mk}-${_pad2(Math.min(payDay, dim))}`;
    if (date < covFrom) date = covFrom;
    results.push({
      date, monthKey: mk, covFrom, covTo,
      amount, currency: rent.currency,
      amountEUR: toEUR(amount, rent.currency, y),
      tenantId: tenantId || null
    });
  }
  return results;
}

export const CONTRACT_EXPIRY_WARNING_DAYS = 60;

// Flags an active tenant's lease as already ended or ending soon (within
// CONTRACT_EXPIRY_WARNING_DAYS). Returns null when there's nothing to flag
// (no end date, lease not active, or the end date is far in the future).
export function getContractExpiryFlag(tenant) {
  if (!tenant || !tenant.leaseEndDate || tenant.status !== 'active') return null;
  // Whole calendar days between local today and the end date — comparing a
  // UTC-midnight Date with the local "now" flagged leases a few hours off.
  const diffDays = diffDaysYmd(today(), tenant.leaseEndDate.slice(0, 10));
  if (diffDays < 0) return { status: 'expired', days: diffDays };
  if (diffDays <= CONTRACT_EXPIRY_WARNING_DAYS) return { status: 'expiring-soon', days: diffDays };
  return null;
}

// A tenant's stored `status` flips to 'past' the instant a lease is
// terminated, even when the termination date entered is still in the
// future — so terminating "as of tomorrow" would otherwise already read
// as a past tenant today, everywhere status is displayed. This computes
// the effective display status, holding at 'terminating' until that date
// actually arrives.
// ── Property status vs leases ────────────────────────────────────────────────
// Leases running on `day` (default today): not prospective, started, not yet
// ended or terminated. A lease marked past has ended — it only still runs
// while terminating (a termination date not yet reached).
// Active tenants by property id — one pass, shared until tenants change.
// Read-only: callers filter/slice before changing anything.
const _tenantsByPropCache = derivedCache(['tenants']);
const _NO_TENANTS = Object.freeze([]);
export function tenantsOfProperty(propertyId) {
  const idx = memoGet(_tenantsByPropCache(), 'idx', () => {
    const m = new Map();
    for (const t of listActive('tenants')) {
      const arr = m.get(t.propertyId);
      if (arr) arr.push(t); else m.set(t.propertyId, [t]);
    }
    return m;
  });
  return idx.get(propertyId) || _NO_TENANTS;
}

// Always a new array (callers may sort it).
export function currentLeases(propertyId, day = today()) {
  return tenantsOfProperty(propertyId).filter(t =>
    t.propertyId === propertyId && t.status !== 'prospective' &&
    !(t.status === 'past' && !(t.terminationDate && t.terminationDate >= day)) &&
    (t.leaseStartDate || '') <= day &&
    (!t.leaseEndDate || t.leaseEndDate >= day) &&
    !(t.terminationDate && t.terminationDate < day)
  );
}

// The status a property's leases imply, or null when its current status
// already agrees: a running lease means Active (whatever was set — a tenant
// wins over Renovation / Vacant); a long-term property with no running lease
// marked Active means Vacant. Sold is never changed, and Renovation / Vacant
// without a tenant stay as set (only the owner knows when work starts).
export function expectedPropertyStatus(prop, day = today()) {
  if (!prop || prop.status === 'sold') return null;
  const status = prop.status || 'active';
  const leased = currentLeases(prop.id, day).length > 0;
  if (leased) return status === 'active' ? null : 'active';
  if (prop.type === 'long_term' && status === 'active') return 'vacant';
  return null;
}

// Bring a property's status in line with its leases. Returns { from, to }
// when it changed, else null.
export function syncPropertyStatus(propertyId, day = today()) {
  const prop = byId('properties', propertyId);
  const to = expectedPropertyStatus(prop, day);
  if (!to) return null;
  const from = prop.status || 'active';
  upsert('properties', { ...prop, status: to });
  return { from, to };
}

export function getTenantDisplayStatus(tenant) {
  if (tenant?.status === 'past' && tenant.terminationDate && tenant.terminationDate > today()) {
    return 'terminating';
  }
  return tenant?.status;
}

// Active payments grouped by propertyId (every payment, keyed by its
// propertyId value as-is — Map keys compare like ===), each array in
// listActivePayments() order. So `paymentsByProperty().get(id) || []` holds
// exactly what `listActivePayments().filter(p => p.propertyId === id)` would,
// in the same order, without a full scan per property. Shared, read-only:
// callers must not mutate the Map or its arrays (filter/slice first).
const _payByPropCache = derivedCache(['payments']);
export function paymentsByProperty() {
  return memoGet(_payByPropCache(), 'idx', () => {
    const byProp = new Map();
    for (const p of listActivePayments()) {
      const arr = byProp.get(p.propertyId);
      if (arr) arr.push(p); else byProp.set(p.propertyId, [p]);
    }
    return byProp;
  });
}
const _NO_PAYMENTS = Object.freeze([]);
// Active payments of one property (see paymentsByProperty) — read-only.
export function paymentsOfProperty(propertyId) {
  return paymentsByProperty().get(propertyId) || _NO_PAYMENTS;
}

// Rent payments (isRentPayment) of every property, by property id then by
// the month they cover (rentMonthOf) — built in one pass over payments and
// shared by every property's schedule until the data changes. Each month's
// array keeps listActivePayments() order, same as the per-property scan did.
const _rentIdxCache = derivedCache(['payments']);
function _rentPaymentsByProperty() {
  return memoGet(_rentIdxCache(), 'idx', () => {
    const byProp = new Map();
    for (const p of listActivePayments()) {
      if (!isRentFlow(p)) continue;
      const mk = rentMonthOf(p);
      if (!mk) continue;
      let byMonth = byProp.get(p.propertyId);
      if (!byMonth) { byMonth = new Map(); byProp.set(p.propertyId, byMonth); }
      const arr = byMonth.get(mk);
      if (arr) arr.push(p); else byMonth.set(mk, [p]);
    }
    return byProp;
  });
}

// generatePaymentSchedule() is called from many views per render (reconciliation,
// forecasts, tax, payments, analytics) — memoized per property until a
// tenants/payments/properties/settings edit, sync, db swap or date change (overdue status and open-ended leases depend
// on today()). Keyed on the property object's identity too, so a caller
// passing an edited copy of a property never gets another object's schedule.
// Entries are frozen and each call gets its own array, so no caller can
// corrupt the shared copy (none mutate them — they spread into new objects).
const _schedCache = derivedCache(['tenants', 'payments', 'properties'], () => today());
export function generatePaymentSchedule(property) {
  if (property.type !== 'long_term') return [];
  const cache = _schedCache();
  const hit = cache.get(property.id);
  if (hit && hit.prop === property) return hit.out.slice();
  const out = _buildPaymentSchedule(property);
  for (const e of out) Object.freeze(e);
  cache.set(property.id, { prop: property, out });
  return out.slice();
}

function _buildPaymentSchedule(property) {
  const tenants = listActive('tenants')
    .filter(t => t.propertyId === property.id)
    .map(_expectedRentLease)
    .filter(Boolean)
    .sort((a, b) => (a.leaseStartDate || '').localeCompare(b.leaseStartDate || ''));

  if (!tenants.length) return [];

  // This property's rent payments by the month they cover (rentMonthOf).
  const paysByMonth = _rentPaymentsByProperty().get(property.id) || new Map();

  const vacantPeriods = property.vacantPeriods || [];
  const soldDate = (property.status === 'sold' && property.soldDate) ? property.soldDate : null;

  // Merge segments from all tenants (already sorted earlier-lease-first
  // above) in tenant-priority order, so "earlier lease wins" is decided by
  // lease start date rather than day-of-month. Only days two leases BOTH
  // cover are contested: a hand-over month where one lease ends on the 15th
  // and the next starts on the 16th keeps both part-month entries.
  const byMonth = new Map();
  for (const t of tenants) {
    for (const e of _scheduleSegment(t, t.id)) {
      const acc = byMonth.get(e.monthKey) || [];
      if (acc.some(a => e.covFrom <= a.covTo && a.covFrom <= e.covTo)) continue;
      acc.push(e);
      byMonth.set(e.monthKey, acc);
    }
  }

  // Figures confirmed at a lease termination, by tenant → month. Ignored once
  // the termination date is moved (they were worked out for the old one).
  const confirmed = new Map();
  for (const t of tenants) {
    const s = t.terminationSettlement;
    if (s?.rentDue && s.termDate === t.terminationDate) confirmed.set(t.id, new Map(s.rentDue.map(r => [r.monthKey, r.amount])));
  }

  const todayStr = today();
  const out = [];
  for (const [mk, entries] of byMonth) {
    const monthPays = paysByMonth.get(mk) || [];
    const used = new Set();
    for (let e of entries) {
      // One tenant that month: any rent payment for the property counts, as
      // before. A hand-over month matches each part to a payment tagged with
      // that tenant (or an untagged one), and one payment settles one part.
      const cands = entries.length === 1 ? monthPays
        : monthPays.filter(p => !used.has(p.id) && (!p.tenantId || p.tenantId === e.tenantId))
          .sort((a, b) => (b.tenantId === e.tenantId) - (a.tenantId === e.tenantId));
      const rentCands = cands.filter(isRentPayment);
      const paidPayment = rentCands.find(p => p.status === 'paid') || null;
      const linkedPayment = paidPayment || rentCands[0] || null;
      if (entries.length > 1 && paidPayment) used.add(paidPayment.id);
      let paid = !!paidPayment;
      // A month confirmed at termination is paid only when the whole confirmed
      // amount has arrived (net of refunds).
      const due = confirmed.get(e.tenantId)?.get(mk);
      if (due !== undefined) {
        const year = Number(mk.slice(0, 4));
        const net = cands.filter(p => p.status === 'paid').reduce((s, p) => s + ((p.currency || e.currency) === e.currency
          ? Number(p.amount) || 0
          : (Number(p.amount) || 0) * toEUR(1, p.currency, year) / toEUR(1, e.currency, year)), 0);
        const outstanding = Math.max(0, Math.round((due - net) * 100) / 100);
        paid = outstanding < 1;
        e = { ...e, amount: due, amountEUR: toEUR(due, e.currency, year), settled: true,
          outstanding: paid ? 0 : outstanding, outstandingEUR: paid ? 0 : toEUR(outstanding, e.currency, year) };
      }
      // Skip unpaid entries in a vacant period or on/after the sold date
      if (!paid) {
        const inVacant = vacantPeriods.some(vp =>
          vp.startDate && e.date >= vp.startDate && e.date <= (vp.endDate || '9999-12-31')
        );
        const afterSold = soldDate ? e.date > soldDate : false;
        if (inVacant || afterSold) continue;
      }
      // Overdue only AFTER the due day — comparing a local-midnight due date
      // with "now" flagged rent overdue on the due day itself.
      const overdue = !paid && e.date < todayStr;
      out.push({
        ...e, paid, overdue,
        paidPaymentId: paidPayment?.id || null,
        linkedPaymentId: linkedPayment?.id || null
      });
    }
  }
  out.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

// ============== Reconciliation ==============
// ownerFilter: '' (all) | 'you' | 'rita' — a property/invoice tagged 'both'
// always matches, mirroring the owner-filter convention used across every
// analytics-*.js dashboard's mOwner()/ownerMatches() matcher, and counts at
// 50% under an owner filter (the dashboards' owner-share rule), so the two
// partners' figures add up to the whole instead of counting it twice.
// scope: 'all' (default — every property/invoice, personal included, matching
// this function's original behaviour) | 'company' — excludes personal-channel
// properties and personal-flagged invoices, same as every analytics
// dashboard's Company-only/All scope toggle.
// Year totals plus "to date" totals (months up to and including the current
// one) — headline Expected / Outstanding / collection rate use the to-date
// pair so rent that isn't due yet doesn't read as outstanding.
function _recTotals(months, curMk) {
  let totExp = 0, totAct = 0, expToDate = 0, actToDate = 0;
  for (const m of months) {
    totExp += m.expected; totAct += m.actual;
    if (m.mk <= curMk) { expToDate += m.expected; actToDate += m.actual; }
  }
  return { totExp, totAct, totVariance: totAct - totExp, expToDate, actToDate };
}

export function buildReconciliationData(year, ownerFilter, scope) {
  const yr = Number(year);
  const yearStr = String(yr);
  // A month is "past" once it has fully ended in local time — comparing the
  // month-end's local midnight with "now" counted the current month as past
  // on its own last day.
  const curMk = today().slice(0, 7);

  const matchPropOwner = prop => {
    if (!ownerFilter) return true;
    const ow = prop.owner || 'both';
    return ow === 'both' || ow === ownerFilter;
  };
  const matchInvOwner = inv => {
    if (!ownerFilter) return true;
    let ow = inv.owner;
    if (!ow && inv.clientId) ow = byId('clients', inv.clientId)?.owner;
    ow = ow || 'both';
    return ow === 'both' || ow === ownerFilter;
  };
  const shareOf = ow => (ownerFilter && (ow || 'both') === 'both' ? 0.5 : 1);
  const invOwnerOf = inv => inv.owner || (inv.clientId ? byId('clients', inv.clientId)?.owner : null) || 'both';
  const matchPropScope = prop => scope !== 'company' || (prop.channel || 'company') === 'company';
  const coPropIds = companyPropIds();
  const matchInvScope = inv => scope !== 'company' || isCompanyRecord(inv, coPropIds);

  // Pre-build lookup maps — avoids O(n) listActive() scans inside nested loops
  const paysByProp = new Map();
  // Long-term rent is matched by the month it covers (rentMonthOf), which
  // can sit in a different year from the payment date (December rent paid
  // on 2 January), so it gets its own map keyed by property.
  const rentByProp = new Map();
  for (const p of listActivePayments()) {
    if (p.status === 'paid' && isRentFlow(p) && rentMonthOf(p).startsWith(yearStr)) {
      const arr = rentByProp.get(p.propertyId) || [];
      arr.push(p);
      rentByProp.set(p.propertyId, arr);
    }
    if (!(p.date || '').startsWith(yearStr)) continue;
    const arr = paysByProp.get(p.propertyId) || [];
    arr.push(p);
    paysByProp.set(p.propertyId, arr);
  }
  const invsByStream = new Map();
  for (const i of listActive('invoices')) {
    if (!isAccruedInvoice(i) || !(i.issueDate || '').startsWith(yearStr) || !matchInvOwner(i) || !matchInvScope(i)) continue;
    const arr = invsByStream.get(i.stream) || [];
    arr.push(i);
    invsByStream.set(i.stream, arr);
  }

  const entities = [];

  for (const prop of listActive('properties')) {
    if (!matchPropOwner(prop) || !matchPropScope(prop)) continue;
    const propPayments = paysByProp.get(prop.id) || [];
    const propRent = rentByProp.get(prop.id) || [];
    const w = shareOf(prop.owner);
    // Long-term Expected comes from the rent schedule itself, so vacancies,
    // the sale date, rent changes and part months all apply here too.
    const schedByMonth = new Map();
    if (prop.type === 'long_term') {
      for (const e of generatePaymentSchedule(prop)) {
        if (!e.monthKey.startsWith(yearStr)) continue;
        schedByMonth.set(e.monthKey, (schedByMonth.get(e.monthKey) || 0) + toEUR(e.amount, e.currency, yr));
      }
    }
    const months = [];
    for (let m = 1; m <= 12; m++) {
      const mk = `${yr}-${String(m).padStart(2, '0')}`;
      const start = `${mk}-01`;
      const end = `${mk}-${new Date(yr, m, 0).getDate().toString().padStart(2, '0')}`;
      const isPast = mk < curMk;
      let expected = 0, actual = 0;

      if (prop.type === 'long_term') {
        expected = schedByMonth.get(mk) || 0;
        // Rent only (no withheld deposit / termination fee), by rent month.
        actual = propRent
          .filter(p => rentMonthOf(p) === mk)
          .reduce((s, p) => s + toEUR(p.amount, p.currency, yr), 0);
      } else if (prop.type === 'short_term') {
        // A materialized row is a frozen copy of a forecast booking that has
        // since paid out — its paid record is already here, so counting both
        // doubled Expected.
        const monthPays = propPayments.filter(p => p.date >= start && p.date <= end && p.status !== 'materialized');
        expected = monthPays.reduce((s, p) => s + toEUR(p.amount, p.currency, yr), 0);
        actual   = monthPays.filter(p => p.status === 'paid').reduce((s, p) => s + toEUR(p.amount, p.currency, yr), 0);
      }

      expected *= w; actual *= w;
      months.push({ mk, m, expected, actual, variance: actual - expected, isPast });
    }
    entities.push({
      id: prop.id, label: prop.name,
      kind: prop.type === 'long_term' ? 'lt' : 'st',
      months, ..._recTotals(months, curMk)
    });
  }

  // Services: issued invoices = expected; paid = actual
  for (const { stream, label } of [
    { stream: 'customer_success',  label: 'Customer Success' },
    { stream: 'marketing_services', label: 'Marketing Services' }
  ]) {
    const streamInvs = invsByStream.get(stream) || [];
    const months = [];
    for (let m = 1; m <= 12; m++) {
      const mk = `${yr}-${String(m).padStart(2, '0')}`;
      const start = `${mk}-01`;
      const end = `${mk}-${new Date(yr, m, 0).getDate().toString().padStart(2, '0')}`;
      const isPast = mk < curMk;
      const invs = streamInvs.filter(i => i.issueDate >= start && i.issueDate <= end);
      const expected = invs.reduce((s, i) => s + toEUR(i.total, i.currency, yr) * shareOf(invOwnerOf(i)), 0);
      const actual   = invs.filter(i => i.status === 'paid').reduce((s, i) => s + toEUR(i.total, i.currency, yr) * shareOf(invOwnerOf(i)), 0);
      months.push({ mk, m, expected, actual, variance: actual - expected, isPast });
    }
    entities.push({ id: stream, label, kind: 'service', months, ..._recTotals(months, curMk) });
  }

  return entities;
}

// Returns true if a record counts as "company" scope: payments explicitly
// flagged `personal` (e.g. off-platform bookings that don't go through the
// company) are always excluded, regardless of their property's channel;
// otherwise scope follows the property's channel as before.
export function isCompanyRecord(r, coPropIds) {
  if (r.personal) return false;
  return !r.propertyId || coPropIds.has(r.propertyId);
}

// Returns a Set of property IDs whose channel is 'company' (or unset, which defaults to company).
// Records without a propertyId (e.g. salary expenses, service invoices) are always company-scope.
export function companyPropIds() {
  return new Set(
    listActive('properties')
      .filter(p => (p.channel || 'company') === 'company')
      .map(p => p.id)
  );
}

// ============== Drill-down row normalisers (used by all reporting modules) ==============
export function drillRevRows(payments, invoices) {
  return [
    ...(payments || []).map(p => ({ date: p.date, type: 'Payment', source: byId('properties', p.propertyId)?.name || p.source || '', ref: p.type || '', eur: toEUR(p.amount, p.currency, p.date) })),
    ...(invoices || []).map(i => ({ date: i.issueDate || i.date, type: 'Invoice', source: byId('clients', i.clientId)?.name || '', ref: i.number || '', eur: toEUR(i.total || i.amount, i.currency, i.issueDate || i.date) }))
  ].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

export function drillExpRows(expenses) {
  return (expenses || []).map(e => ({ date: e.date, source: byId('properties', e.propertyId)?.name || '', category: e.category, description: e.description || '', eur: toEUR(e.amount, e.currency, e.date) }))
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

export function drillNetRows(payments, invoices, expenses) {
  return [
    ...drillRevRows(payments, invoices).map(r => ({ date: r.date, kind: 'Revenue', source: r.source + (r.ref ? ' · ' + r.ref : ''), eur: r.eur })),
    ...drillExpRows(expenses).map(r => ({ date: r.date, kind: 'Expense', source: (r.source ? r.source + ' · ' : '') + r.category, eur: r.eur }))
  ].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

// VAT-exclusive variants for P&L-purpose drill-downs (Revenue, Net Operating Profit, etc.) —
// invoices carry VAT in `total`; P&L figures must use pre-tax `subtotal`. Cash-purpose call
// sites (Net Cash Flow, Outstanding/Overdue/Paid Invoices, Actual Collected) keep using
// drillRevRows/drillNetRows directly since VAT collected is real cash.
function pnlInvoices(invoices) {
  return (invoices || []).map(i => ({ ...i, total: i.subtotal ?? i.total }));
}

export function drillRevRowsPnL(payments, invoices) {
  return drillRevRows(payments, pnlInvoices(invoices));
}

export function drillNetRowsPnL(payments, invoices, expenses) {
  return drillNetRows(payments, pnlInvoices(invoices), expenses);
}

// ============== Trash / Soft-delete management ==============

export function listDeletedRecords() {
  const records = [];
  Object.keys(state.db).forEach(collection => {
    if (!Array.isArray(state.db[collection])) return;
    if (collection === 'syncConflicts') return; // dismissed conflict notes, not user records
    if (collection === ACTIVITY_COLLECTION) return; // change history, not user records
    const me = state.session?.userId;
    state.db[collection]
      .filter(item => item && item.deletedAt)
      // Someone else's private note stays hidden in Trash too.
      .filter(item => collection !== 'notes' || item.shared === true || !item.ownerId || item.ownerId === me)
      .forEach(item => records.push({ key: `${collection}:${item.id}`, collection, item }));
  });
  return records;
}

function _undelete(collection, id) {
  const arr = state.db[collection];
  if (!Array.isArray(arr)) return null;
  const item = arr.find(x => x.id === id);
  if (!item || !item.deletedAt) return null;
  delete item.deletedAt;
  delete item.deletedBy;
  item.updatedAt = nextStamp(item.updatedAt);
  item.updatedBy = state.session?.username || 'system';
  _logActivity(collection, 'restore', item);
  markDirty(collection);
  return item;
}

// A credit note that no longer fits its invoice stays in Trash, with a reason.
function _noteBlocked(collection, id) {
  const note = collection === 'invoices' && (state.db.invoices || []).find(i => i.id === id && i.deletedAt);
  const reason = note && isCreditNote(note) && restoreBlocker(state.db.invoices, note);
  if (reason) _restoreWarn(reason);
  return !!reason;
}

export function restoreRecord(collection, id) {
  if (_noteBlocked(collection, id)) return false;
  const item = _undelete(collection, id);
  if (!item) return false;
  runBatch(() => _relink(collection, item));
  return true;
}

// ── Restoring links ──────────────────────────────────────────────────────────
// Deleting a record also undoes what hung off it (softDelete, deletePayment,
// restoreInventoryStock). Restoring it puts those back, so nothing is left
// half-linked and then paid or counted a second time.
function _restoreWarn(message) {
  try { toast(message, 'warning', 10000); } catch { /* no DOM (tests) */ }
}

function _relink(collection, item) {
  if (collection === 'payments') _relinkPayment(item);
  else if (collection === 'expenses') _relinkExpense(item);
  // The invoice may have been paid while its credit note was in Trash, or the
  // other way round.
  else if (collection === 'invoices') {
    const original = isCreditNote(item) ? byId('invoices', item.creditOfId) : item;
    for (const note of creditNotesOf(state.db.invoices, original?.id)) {
      const next = followOriginal(note, original);
      if (['status', 'dueDate', 'paidDate'].some(k => next[k] !== note[k])) upsert('invoices', { ...next });
    }
  }
  // A restored lease makes its property rented again, as deleting it freed it.
  else if (collection === 'tenants') syncPropertyStatus(item.propertyId);
}

function _relinkPayment(p) {
  // Rent a vendor collected: the vendor's expense went with the payment.
  const linked = p.linkedExpenseId ? byId('expenses', p.linkedExpenseId) : null;
  if (linked?.deletedAt && linked.linkedPaymentId === p.id) _undelete('expenses', linked.id);
  // Expenses the reservation rules had generated for it.
  for (const e of (state.db.expenses || []).filter(x => x.deletedAt && x.deletedWithPayment === p.id)) {
    const regenerated = (state.db.expenses || []).some(x => !x.deletedAt && x.isGenerated &&
      x.reservationRuleId === e.reservationRuleId && x.reservationRef === e.reservationRef);
    if (!regenerated && _undelete('expenses', e.id)) _relinkExpense(e);
  }
  // An upcoming Airbnb booking's forecast line was struck out with it.
  if (p.source !== 'airbnb' || p.status !== 'pending' || !p.airbnbKey) return;
  const month = (p.airbnbCheckIn || p.date || '').slice(0, 7);
  const fc = (state.db.forecasts || []).find(f => !f.deletedAt && f.type === 'property' &&
    f.entityId === p.propertyId && f.year === Number(month.slice(0, 4)));
  const entry = fc && getForecastEntries(fc.id, month).find(e => e.bookingKey === p.airbnbKey);
  if (entry && (entry.bookingStatus === 'removed' || entry.bookingStatus === 'cancelled')) {
    upsertForecastEntry(fc.id, month, { ...entry, bookingStatus: 'pending',
      overridden: entry.bookingStatus === 'removed' ? false : entry.overridden });
  }
}

function _relinkExpense(e) {
  delete e.deletedWithPayment;
  if (e.inventoryItemId && e.inventoryQty) _takeInventoryStock(e);

  if (e.linkedPaymentId && e.paidVia === 'rent_collected_by_vendor') {
    const p = byId('payments', e.linkedPaymentId);
    if (p?.deletedAt && p.linkedExpenseId === e.id) {
      if (_undelete('payments', p.id)) _relinkPayment(p);
    } else if (p && !p.deletedAt && !p.linkedExpenseId) {
      upsert('payments', { ...p, collectedByVendorId: e.vendorId, linkedExpenseId: e.id, collectionMethod: 'vendor_cash' });
    } else if (p && !p.deletedAt && p.linkedExpenseId !== e.id) {
      _restoreWarn('This rent already has a newer "collected by vendor" expense, so the restored one may count the same cost twice. Check Expenses.');
    }
  }

  if (e.electricityCycleId) {
    const c = byId('electricityCycles', e.electricityCycleId);
    const bill = e.unpaidBill || {};
    delete e.unpaidBill;
    if (!c || c.deletedAt) return;
    if (!c.expenseId) {
      const next = {
        ...c, expenseId: e.id,
        paidAt: bill.paidAt || e.date,
        invoiceAmount: bill.invoiceAmount ?? e.amount,
        invoiceCurrency: bill.invoiceCurrency || e.currency
      };
      if (bill.invoiceNo) next.invoiceNo = bill.invoiceNo;
      upsert('electricityCycles', next);
    } else if (c.expenseId !== e.id && byId('expenses', c.expenseId) && !byId('expenses', c.expenseId).deletedAt) {
      _restoreWarn('This electricity bill has since been paid again, so the restored expense may count the same cost twice. Check Expenses.');
    }
  }
}

// The reverse of restoreInventoryStock: a restored expense uses its stock again.
function _takeInventoryStock(expense) {
  const item = byId('inventory', expense.inventoryItemId);
  if (!item) return;
  if (!item.batches) {
    upsert('inventory', { ...item, stock: Math.max(0, (item.stock || 0) - expense.inventoryQty) });
    return;
  }
  let batches, short = 0;
  if (expense.inventoryBatches?.length) {
    const taken = new Map(expense.inventoryBatches.map(c => [c.batchId, c.qty]));
    batches = item.batches.map(b => {
      if (!taken.has(b.id)) return b;
      const left = (b.remaining ?? b.qty ?? 0) - taken.get(b.id);
      if (left < 0) short -= left;
      return { ...b, remaining: Math.max(0, left) };
    });
  } else {
    const r = fifoDeduct(item, expense.inventoryQty, expense.date);
    batches = r.updatedBatches;
    short = r.deficit;
  }
  upsert('inventory', { ...item, batches });
  if (short > 0) _restoreWarn(`Stock of ${item.name || 'an item'} ran short by ${short} while restoring an expense. Check Inventory.`);
}

// Permanent-delete tombstones: every id ever hard-deleted is recorded here
// (synced as part of db.json, same as any other field) so mergeDb/
// mergeLocalPending/resyncDb can refuse to resurrect it no matter what a
// stale/lagging GitHub read claims. Without this, a hard delete that already
// pushed successfully could still come back: any LATER push (for something
// completely unrelated) that happens to fetch a lagging copy of GitHub —
// one still showing the old, deleted record — had no way to know the record
// was gone for a *reason* rather than just "not yet in this snapshot", so it
// flowed straight through into the merge and got written back to remote,
// resurrecting it both there and locally. A permanent, explicit tombstone
// closes that off entirely instead of relying on timestamp heuristics, which
// this exact bug shape has broken more than once tonight.
export function recordTombstone(collection, id) {
  if (!state.db._tombstones) state.db._tombstones = {};
  state.db._tombstones[`${collection}:${id}`] = Date.now();
}

// Bounds tombstone growth — kept for maxAgeDays. Must comfortably exceed
// autoPurgeOldDeleted's own maxAgeDays (5, see app.js): a tombstone is only
// created once a soft-deleted record is hard-purged at that point, so its
// total protection window is 5 days + this value. A device offline for
// longer than that total — plausible for weeks-long trips, not just a lagging
// GitHub read — that made a genuine edit to a record before it was deleted
// elsewhere could resurrect it once reconnected, if the tombstone has
// already expired by then. 30 days keeps that combined window realistic
// while tombstones themselves stay tiny (a timestamp per deleted id).
export function pruneTombstones(maxAgeDays = 30) {
  const tombstones = state.db._tombstones;
  if (!tombstones) return 0;
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  let count = 0;
  for (const key of Object.keys(tombstones)) {
    if (tombstones[key] < cutoff) { delete tombstones[key]; count++; }
  }
  return count;
}

export function permanentlyDeleteRecord(collection, id) {
  const arr = state.db[collection];
  if (!Array.isArray(arr)) return false;
  const index = arr.findIndex(x => x && x.id === id);
  if (index === -1) return false;
  arr.splice(index, 1);
  state._ix?.get(collection)?.delete(id);
  recordTombstone(collection, id);
  markDirty(collection);
  return true;
}

export function restoreRecords(records) {
  let count = 0;
  runBatch(() => {
    // All of them first, so records selected together don't look missing to
    // each other while their links are put back.
    const restored = [];
    // Invoices before their credit notes, so both can be restored together.
    const isNote = r => r.collection === 'invoices' && isCreditNote((state.db.invoices || []).find(i => i.id === r.id));
    for (const { collection, id } of [...records].sort((a, b) => isNote(a) - isNote(b))) {
      if (_noteBlocked(collection, id)) continue;
      const item = _undelete(collection, id);
      if (item) restored.push([collection, item]);
    }
    for (const [collection, item] of restored) _relink(collection, item);
    count = restored.length;
  });
  if (count > 0) markDirty();
  return count;
}

export function permanentlyDeleteRecords(records) {
  let count = 0;
  records.forEach(({ collection, id }) => {
    const arr = state.db[collection];
    if (!Array.isArray(arr)) return;
    const index = arr.findIndex(x => x && x.id === id);
    if (index === -1) return;
    arr.splice(index, 1);
    state._ix?.get(collection)?.delete(id);
    recordTombstone(collection, id);
    count++;
  });
  if (count > 0) markDirty();
  return count;
}

export function purgeDeletedRecords() {
  let count = 0;
  Object.keys(state.db).forEach(collection => {
    if (!Array.isArray(state.db[collection])) return;
    const before = state.db[collection].length;
    for (const item of state.db[collection]) {
      if (item.deletedAt) recordTombstone(collection, item.id);
    }
    state.db[collection] = state.db[collection].filter(item => !item.deletedAt);
    count += before - state.db[collection].length;
    // Rebuild the id index so byId() can't return purged records.
    if (state._ix) state._ix.set(collection, new Map(state.db[collection].map(item => [item.id, item])));
  });
  if (count > 0) markDirty();
  return count;
}

// Collect every string value held by a record (depth-limited) into `set`.
// Any of these may be a foreign key pointing at another record's id, so a
// deleted record whose id appears here must not be purged (would orphan a ref).
function _collectStringValues(value, set, depth = 0) {
  if (value == null || depth > 5) return;
  const t = typeof value;
  if (t === 'string') { set.add(value); return; }
  if (t !== 'object') return;
  if (Array.isArray(value)) {
    for (const v of value) _collectStringValues(v, set, depth + 1);
    return;
  }
  for (const k in value) _collectStringValues(value[k], set, depth + 1);
}

/**
 * Permanently remove records that were soft-deleted longer than `maxAgeDays`
 * ago, EXCEPT any whose id is still referenced by an active (non-deleted)
 * record — keeping referential integrity intact. Runs at load after the
 * authoritative data is in place. Returns the number of records purged.
 */
export function autoPurgeOldDeleted({ maxAgeDays = 90 } = {}) {
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;

  // 1) Build the set of ids referenced by any active record.
  const referenced = new Set();
  for (const col of Object.keys(state.db)) {
    const arr = state.db[col];
    if (!Array.isArray(arr)) continue;
    // History entries name records by id but are not references: a deleted
    // record must still be purgeable while the log mentions it.
    if (col === ACTIVITY_COLLECTION) continue;
    for (const rec of arr) {
      if (rec && rec.deletedAt) continue; // only active records can hold live refs
      _collectStringValues(rec, referenced);
    }
  }

  // 2) Purge old soft-deleted records that nothing active points at.
  let count = 0;
  for (const col of Object.keys(state.db)) {
    const arr = state.db[col];
    if (!Array.isArray(arr)) continue;
    let changed = false;
    const kept = [];
    for (const rec of arr) {
      const purgeable = rec && rec.deletedAt && rec.deletedAt < cutoff && !referenced.has(rec.id);
      if (purgeable) { changed = true; count++; recordTombstone(col, rec.id); continue; }
      kept.push(rec);
    }
    if (changed) {
      state.db[col] = kept;
      if (state._ix) state._ix.set(col, new Map(kept.map(r => [r.id, r])));
    }
  }
  pruneTombstones();
  if (count > 0) markDirty();
  return count;
}

// ============== Inventory FIFO helpers ==============

export function totalRemaining(item) {
  if (!item) return 0;
  if (item.batches) return item.batches.reduce((s, b) => s + (b.remaining ?? b.qty ?? 0), 0);
  return item.stock || 0; // legacy flat format
}

/**
 * Compute FIFO deduction from oldest batches first (does NOT mutate item).
 * Returns { updatedBatches, consumed: [{batchId, qty, unitPrice, currency}], totalCost, deficit }.
 * deficit > 0 means available stock was less than requested qty.
 */
/**
 * dateForFx (optional): date/year used to convert each consumed batch's cost
 * to EUR. Batches can carry different currencies, so `totalCost` (raw sum,
 * kept for callers that already know all batches share one currency) is
 * unsafe to use whenever `mixedCurrency` is true — use `totalCostEUR` instead.
 */
export function fifoDeduct(item, qty, dateForFx = null) {
  if (!item?.batches?.length) return { updatedBatches: item?.batches || [], consumed: [], totalCost: 0, totalCostEUR: 0, mixedCurrency: false, deficit: qty };
  const sorted = [...item.batches].sort((a, b) => (a.dateBought || '').localeCompare(b.dateBought || ''));
  let need = qty;
  const consumed = [];
  let totalCost = 0;
  let totalCostEUR = 0;
  const patchMap = new Map();

  for (const b of sorted) {
    if (need <= 0) break;
    const avail = b.remaining ?? b.qty ?? 0;
    const take  = Math.min(avail, need);
    if (take <= 0) continue;
    const currency = b.currency || 'EUR';
    const lineCost = take * (b.unitPrice || 0);
    consumed.push({ batchId: b.id, qty: take, unitPrice: b.unitPrice || 0, currency });
    totalCost += lineCost;
    totalCostEUR += toEUR(lineCost, currency, dateForFx);
    patchMap.set(b.id, avail - take);
    need -= take;
  }

  const updatedBatches = item.batches.map(b =>
    patchMap.has(b.id) ? { ...b, remaining: patchMap.get(b.id) } : b
  );
  const mixedCurrency = new Set(consumed.map(c => c.currency)).size > 1;
  return { updatedBatches, consumed, totalCost, totalCostEUR, mixedCurrency, deficit: need };
}

// ============== Reservation Expense Rules ==============

export function restoreInventoryStock(expense) {
  if (!expense.inventoryItemId || !expense.inventoryQty) return;
  const item = byId('inventory', expense.inventoryItemId);
  if (!item) return;
  if (expense.inventoryBatches && item.batches) {
    const restoreMap = new Map(expense.inventoryBatches.map(c => [c.batchId, c.qty]));
    const updatedBatches = item.batches.map(b =>
      restoreMap.has(b.id) ? { ...b, remaining: (b.remaining ?? b.qty ?? 0) + restoreMap.get(b.id) } : b
    );
    upsert('inventory', { ...item, batches: updatedBatches });
  } else if (item.batches) {
    // Legacy expense (predates per-batch consumption tracking, so it has no
    // inventoryBatches of its own) on an item that has since migrated to
    // batches — totalRemaining() ignores item.stock entirely once an item
    // has batches, so crediting back into stock here silently lost the
    // restored quantity forever. Add it as a new batch instead so it's
    // actually counted; unitPrice 0 since the original per-unit cost isn't
    // recoverable here — this only restores the QUANTITY, not cost history.
    const restoredBatch = {
      id: newId('batch'), dateBought: expense.date || today(),
      qty: expense.inventoryQty, remaining: expense.inventoryQty, unitPrice: 0, currency: 'EUR',
      note: 'Restored from deleted expense (pre-batch-tracking record)'
    };
    upsert('inventory', { ...item, batches: [...item.batches, restoredBatch] });
  } else {
    upsert('inventory', { ...item, stock: (item.stock || 0) + expense.inventoryQty });
  }
}

// Match vendor cleaningPeriods by property + date. vendorId='' means any vendor.
export function findVendorRateByPeriod(propertyId, date, vendorId = '') {
  const out = [];
  for (const v of listActive('vendors')) {
    if (vendorId && v.id !== vendorId) continue;
    for (const period of (v.cleaningPeriods || [])) {
      if (period.propertyId === propertyId &&
          period.startDate && period.startDate <= date &&
          (!period.endDate || period.endDate >= date)) {
        out.push({ vendor: v, period });
      }
    }
  }
  return out;
}

// Build a lookup of generated expenses keyed by `ruleId|reservationRef`, used to
// find an already-generated expense in O(1). Pass this into
// applyReservationExpenseRules during bulk imports to avoid a full expense scan
// per rule per row (otherwise O(rows × rules × expenses)).
export function buildGeneratedExpenseIndex() {
  const m = new Map();
  for (const e of (state.db.expenses || [])) {
    if (e.isGenerated && !e.deletedAt && e.reservationRuleId && e.reservationRef) {
      m.set(e.reservationRuleId + '|' + e.reservationRef, e);
    }
  }
  return m;
}

// Build a lookup of generated expenses keyed by `reservationRef|category`,
// used by applyReservationExpenseRules to detect a same-category cross-rule
// conflict in O(1). Pass this into applyReservationExpenseRules during bulk
// imports/reapplies to avoid a full expense scan per rule per row (otherwise
// O(rows × rules × expenses)) — mirrors buildGeneratedExpenseIndex above.
export function buildGeneratedExpenseCategoryIndex() {
  const m = new Map();
  for (const e of (state.db.expenses || [])) {
    if (e.isGenerated && !e.deletedAt && e.reservationRuleId && e.reservationRef) {
      m.set(e.reservationRef + '|' + e.category, e.reservationRuleId);
    }
  }
  return m;
}

// Shared claim-tracking for the "one auto-generated expense per category per
// reservation" guard: `categoryIndex`, when supplied by a bulk caller, is a
// map shared across the whole run (built once via
// buildGeneratedExpenseCategoryIndex) — O(1) per rule instead of rescanning
// every expense per payment. Falls back to a fresh scan of just this
// reservation's own expenses when called standalone (e.g. a single manual
// payment save or a single "Run" click).
function _makeClaimTracker(reservationRef, categoryIndex) {
  const keyOf = category => reservationRef + '|' + category;
  const localClaims = categoryIndex ? null : new Map();
  if (localClaims) {
    for (const e of (state.db.expenses || [])) {
      if (e.isGenerated && !e.deletedAt && e.reservationRef === reservationRef && e.reservationRuleId) {
        localClaims.set(e.category, e.reservationRuleId);
      }
    }
  }
  return {
    getOwner: category => categoryIndex ? categoryIndex.get(keyOf(category)) : localClaims.get(category),
    setOwner: (category, ruleId) => categoryIndex ? categoryIndex.set(keyOf(category), ruleId) : localClaims.set(category, ruleId)
  };
}

// Applies a single rule to a single payment, guarded by the same "don't
// duplicate a category another rule already owns" check used everywhere
// else. Returns a conflict descriptor (or null) instead of applying when
// another rule already claimed this reservation's category.
function _applyRuleGuarded(rule, payment, reservationRef, genIndex, tracker, tally = null) {
  const category = rule.category || 'cleaning';
  const owner = tracker.getOwner(category);
  if (owner && owner !== rule.id) {
    const ownerRule = byId('reservationExpenseRules', owner);
    return { category, reservationRef, ruleId: rule.id, ruleName: rule.name, ownerRuleId: owner, ownerRuleName: ownerRule?.name || owner };
  }
  _applyOneRule(rule, payment, reservationRef, genIndex, tally);
  tracker.setOwner(category, rule.id);
  return null;
}

// Applies every enabled rule matching this payment's property, returning any
// same-category conflicts that were skipped so callers can warn the user
// instead of silently duplicating an expense. Two enabled rules mapping to
// the same category (e.g. an old "Airbnb cleaning fee" rule left on
// alongside a new "Vendor rate" rule, both categorized "cleaning") only let
// the first one through; different categories (e.g. cleaning + maintenance)
// are unaffected — each owns its own category independently.
// A stay paid in instalments has one set of expenses, worked out from the whole
// stay whichever of its payments is being applied.
function _wholeStay(payment) {
  if (!payment.airbnbKey || !payment.confirmationCode) return payment;
  const parts = listActivePayments().filter(p => p.id !== payment.id && p.status !== 'materialized' &&
    p.propertyId === payment.propertyId && p.confirmationCode === payment.confirmationCode &&
    baseKey(p.airbnbKey) === baseKey(payment.airbnbKey));
  const all = [payment, ...parts.filter(isReservationNight)];
  return all.some(p => isInstalmentKey(p.airbnbKey)) ? combineInstalments(all)[0] : payment;
}

export function applyReservationExpenseRules(payment, genIndex = null, categoryIndex = null, { allowInventory = true } = {}) {
  const reservationRef = payment.confirmationCode || payment.id;
  if (!reservationRef || !payment.propertyId) return [];
  // Airbnb adjustment/resolution rows share the reservation's confirmation
  // code — they must not (re)generate its expenses, or they overwrite the
  // reservation's generated expense with their own (usually zero) fees.
  if (!isReservationNight(payment)) return [];
  payment = _wholeStay(payment);
  const rules = listActive('reservationExpenseRules').filter(r =>
    r.enabled && (!r.propertyId || r.propertyId === payment.propertyId) &&
    (allowInventory || r.amountSource !== 'inventory')
  );
  const tracker = _makeClaimTracker(reservationRef, categoryIndex);
  const conflicts = [];
  for (const rule of rules) {
    const conflict = _applyRuleGuarded(rule, payment, reservationRef, genIndex, tracker);
    if (conflict) conflicts.push(conflict);
  }
  return conflicts;
}

// Applies ONLY the given rule to a single payment — unlike
// applyReservationExpenseRules, this never touches any OTHER rule even if
// other enabled rules also match the payment's property. Used by the
// explicit per-rule "Run" action and reapplyRuleToAllPayments, so clicking
// "Run" on one rule can't silently re-trigger a different one.
export function applyRuleToPayment(rule, payment, genIndex = null, categoryIndex = null) {
  const reservationRef = payment.confirmationCode || payment.id;
  if (!reservationRef || !payment.propertyId) return [];
  if (!isReservationNight(payment)) return []; // see applyReservationExpenseRules
  payment = _wholeStay(payment);
  const tracker = _makeClaimTracker(reservationRef, categoryIndex);
  const conflict = _applyRuleGuarded(rule, payment, reservationRef, genIndex, tracker);
  return conflict ? [conflict] : [];
}

// Formats a de-duplicated, human-readable warning for conflicts returned by
// applyReservationExpenseRules / reapplyRuleToAllPayments, or null if none.
export function formatRuleConflictWarning(conflicts) {
  if (!conflicts || conflicts.length === 0) return null;
  const seen = new Set();
  const lines = [];
  for (const c of conflicts) {
    const key = [c.category, c.ruleId, c.ownerRuleId].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`"${c.ruleName}" (${c.category}) — already generated by "${c.ownerRuleName}"`);
  }
  return `${conflicts.length} duplicate expense${conflicts.length === 1 ? '' : 's'} skipped: ${lines.join('; ')}. Disable or recategorize one of the conflicting rules.`;
}

// With `tally` ({ added, changed } sets) nothing is written: it only records
// what would be. Not for inventory rules, which deduct stock along the way.
function _applyOneRule(rule, payment, reservationRef, genIndex = null, tally = null) {
  const existing = genIndex
    ? (genIndex.get(rule.id + '|' + reservationRef) || null)
    : (state.db.expenses || []).find(e =>
        e.isGenerated && e.reservationRuleId === rule.id && e.reservationRef === reservationRef && !e.deletedAt
      );
  if (existing?.manualOverride) return;

  let amount = 0, currency = rule.fixedCurrency || payment.currency || 'EUR';
  let inventoryItemId, inventoryQty, inventoryBatches;
  let overrideVendorId, overrideVendorName;
  let reviewNeeded, reviewReason;

  if (rule.amountSource === 'fixed') {
    amount = rule.fixedAmount || 0;
    currency = rule.fixedCurrency || payment.currency || 'EUR';
  } else if (rule.amountSource === 'airbnb_cleaning_fee') {
    amount = payment.airbnbCleaningFee || 0;
    currency = payment.currency || 'EUR';
  } else if (rule.amountSource === 'inventory' && rule.inventoryItemId) {
    if (existing) {
      // Don't re-deduct; only refresh metadata fields to stay in sync. Skip the
      // write entirely when nothing would actually change — upsert() always
      // stamps a fresh updatedAt, and re-running an import over reservations it
      // already generated expenses for otherwise bumps every one of them on
      // every run, manufacturing a "this was edited" signal (feeding spurious
      // 3-way sync conflicts) out of a genuine no-op.
      const refreshedDate        = payment.checkIn || payment.airbnbCheckIn || payment.date || existing.date;
      const refreshedVendorId    = rule.vendorId || existing.vendorId || '';
      const refreshedDescription = rule.description || existing.description || '';
      if (
        refreshedDate        !== existing.date ||
        refreshedVendorId    !== existing.vendorId ||
        refreshedDescription !== existing.description
      ) {
        const refreshed = upsert('expenses', {
          ...existing,
          date: refreshedDate,
          vendorId: refreshedVendorId,
          description: refreshedDescription
        });
        if (genIndex) genIndex.set(rule.id + '|' + reservationRef, refreshed);
      }
      return;
    }
    const item = byId('inventory', rule.inventoryItemId);
    if (!item) return;
    const qty = rule.inventoryQty || 1;
    const invDate = payment.checkIn || payment.airbnbCheckIn || payment.date || '';
    const { updatedBatches, consumed, totalCostEUR, deficit } = fifoDeduct(item, qty, invDate);
    upsert('inventory', { ...item, batches: updatedBatches });
    // Always normalized to EUR — consumed batches can span multiple
    // currencies, and there's no human review on this auto-generated path.
    amount = totalCostEUR;
    currency = 'EUR';
    inventoryItemId = rule.inventoryItemId;
    inventoryQty = qty;
    inventoryBatches = consumed;
    if (deficit > 0) {
      reviewNeeded = true;
      reviewReason = `Insufficient stock — short by ${deficit} unit${deficit === 1 ? '' : 's'}; cost may be understated`;
    }
  } else if (rule.amountSource === 'vendor_rate') {
    const refDate = payment.checkIn || payment.airbnbCheckIn || payment.date || '';
    const matches = refDate ? findVendorRateByPeriod(payment.propertyId, refDate, rule.vendorId || '') : [];
    if (matches.length === 0) {
      reviewNeeded = true;
      reviewReason = 'No vendor rate found for this property and date';
    } else if (matches.length > 1 && !rule.vendorId) {
      reviewNeeded = true;
      reviewReason = 'Multiple vendor rates match — set a specific vendor on the rule';
    } else {
      const { vendor, period } = matches[0];
      amount = period.fee;
      // The fee is in its own currency (the rate's, else the property's —
      // which is what vendors.js has always displayed it in), not the
      // payout's: a HUF 15,000 fee on a EUR payout isn't €15,000.
      currency = period.currency || byId('properties', payment.propertyId)?.currency || payment.currency || 'EUR';
      overrideVendorId = vendor.id;
      overrideVendorName = vendor.name;
    }
  }

  const candidate = {
    id: existing?.id || newId('exp'),
    propertyId: payment.propertyId,
    category: rule.category || 'cleaning',
    amount,
    currency,
    date: payment.checkIn || payment.airbnbCheckIn || payment.date || '',
    vendorId: overrideVendorId ?? (rule.vendorId || ''),
    vendor: overrideVendorName ?? '',
    description: rule.description || '',
    stream: payment.stream || 'short_term_rental',
    reservationRuleId: rule.id,
    reservationRef,
    isGenerated: true,
    manualOverride: existing?.manualOverride || false,
    ...(inventoryItemId ? { inventoryItemId, inventoryQty, inventoryBatches } : {}),
    ...(reviewNeeded ? { reviewNeeded, reviewReason } : {})
  };

  // Skip the write when re-running over a reservation produces an identical
  // result to what's already stored — upsert() always stamps a fresh
  // updatedAt, and bumping unchanged records on every re-import manufactures
  // a spurious "this was edited" signal that feeds false 3-way sync conflicts.
  if (existing && _sameExpenseFields(existing, candidate)) return;

  if (tally) (existing ? tally.changed : tally.added).add(reservationRef);
  else upsert('expenses', candidate);
  // Keep the caller's bulk index current — without this, two payments sharing
  // a reservationRef in one bulk run (runAllReservationExpenseRules /
  // reapplyRuleToAllPayments) both missed the index and each generated its
  // own expense (and, for inventory rules, deducted stock twice).
  if (genIndex) genIndex.set(rule.id + '|' + reservationRef, candidate);
}

function _sameExpenseFields(existing, candidate) {
  const keys = [
    'propertyId', 'category', 'amount', 'currency', 'date', 'vendorId', 'vendor',
    'description', 'stream', 'reservationRuleId', 'reservationRef', 'isGenerated',
    'manualOverride', 'inventoryItemId', 'inventoryQty', 'reviewNeeded', 'reviewReason'
  ];
  return keys.every(k => (existing[k] ?? null) === (candidate[k] ?? null))
    && JSON.stringify(existing.inventoryBatches ?? null) === JSON.stringify(candidate.inventoryBatches ?? null);
}

// ============== People / Owner helpers ==============

export function getPeopleOwners({ includeBoth = false } = {}) {
  const people = (state.db.people || []).filter(p =>
    !p.deletedAt && p.active !== false && ['partner', 'director'].includes(p.role)
  );
  if (people.length === 0) {
    // Fallback to hardcoded OWNERS when no people are configured
    const opts = [{ value: 'you', label: 'Giorgos' }, { value: 'rita', label: 'Rita' }];
    if (includeBoth) opts.push({ value: 'both', label: 'Both' });
    return opts;
  }
  const opts = people.map(p => ({ value: p.legacyKey || p.id, label: p.name }));
  if (includeBoth && opts.length > 1) opts.push({ value: 'both', label: 'Both' });
  return opts;
}

export function getPersonName(ownerKey) {
  if (!ownerKey) return '—';
  const people = state.db.people || [];
  const person = people.find(p => (p.legacyKey || p.id) === ownerKey && !p.deletedAt);
  if (person) return person.name;
  // Fallback: check OWNERS constant
  const OWNERS_FALLBACK = { you: 'Giorgos', rita: 'Rita', both: 'Both' };
  return OWNERS_FALLBACK[ownerKey] || ownerKey;
}

// Build a lookup of generated expenses grouped by reservationRef, so delete/
// import loops can find a payment's generated expenses in O(1) instead of
// scanning all expenses per payment (otherwise O(payments × expenses)).
export function buildReservationExpenseRefMap() {
  const m = new Map();
  for (const e of (state.db.expenses || [])) {
    if (e.isGenerated && !e.deletedAt && e.reservationRef) {
      let list = m.get(e.reservationRef);
      if (!list) { list = []; m.set(e.reservationRef, list); }
      list.push(e);
    }
  }
  return m;
}

export function removeReservationExpenses(payment, refMap = null) {
  const reservationRef = payment.confirmationCode || payment.id;
  if (!reservationRef) return;
  const matches = refMap
    ? (refMap.get(reservationRef) || [])
    : (state.db.expenses || []).filter(e => e.isGenerated && e.reservationRef === reservationRef && !e.deletedAt);
  for (const e of matches) {
    if (e.deletedAt) continue;
    restoreInventoryStock(e);
    e.deletedWithPayment = payment.id; // restoring the payment brings it back
    softDelete('expenses', e.id);
  }
}

export function deletePayment(id) {
  const p = byId('payments', id);
  if (p) removeReservationExpenses(p);
  return softDelete('payments', id);
}

// Apply ONLY the given rule to all its matching short-term payments — fills
// in any missing generated expense for a matching reservation without
// duplicating ones that already exist (existing-expense dedup lives in
// _applyOneRule; cross-rule same-category dedup lives in
// applyRuleToPayment/applyReservationExpenseRules above). Never touches any
// OTHER rule, even one matching the same property.
//
// Inventory-sourced rules are skipped by default (retroactively deducting
// stock for every historical reservation is a real, irreversible side effect
// that shouldn't happen implicitly just from saving a rule) — pass
// `allowInventory: true` for an explicit, user-initiated "run this rule now"
// action where that's the whole point.
export function reapplyRuleToAllPayments(rule, { allowInventory = false } = {}) {
  if (!rule.enabled) return { processed: 0, created: 0, conflicts: [] };
  if (rule.amountSource === 'inventory' && !allowInventory) return { processed: 0, created: 0, conflicts: [] };
  const payments = listActive('payments').filter(p =>
    p.stream === 'short_term_rental' &&
    (!rule.propertyId || rule.propertyId === p.propertyId) &&
    (p.confirmationCode || p.id)
  );
  // Index generated expenses once and batch the mutations — avoids an
  // O(payments × expenses) scan and a per-payment save/refresh cycle.
  const genIndex = buildGeneratedExpenseIndex();
  const categoryIndex = buildGeneratedExpenseCategoryIndex();
  const before = (state.db.expenses || []).filter(e => e.isGenerated && !e.deletedAt && e.reservationRuleId === rule.id).length;
  const conflicts = [];
  runBatch(() => {
    for (const pay of payments) conflicts.push(...applyRuleToPayment(rule, pay, genIndex, categoryIndex));
  });
  const after = (state.db.expenses || []).filter(e => e.isGenerated && !e.deletedAt && e.reservationRuleId === rule.id).length;
  return { processed: payments.length, created: Math.max(0, after - before), conflicts };
}

// What reapplyRuleToAllPayments(rule) would do, without doing it: how many
// past bookings would get a new expense, and how many existing ones change.
export function previewRuleApplication(rule) {
  const tally = { added: new Set(), changed: new Set() };
  if (rule.enabled && rule.amountSource !== 'inventory') {
    const genIndex = buildGeneratedExpenseIndex();
    const categoryIndex = buildGeneratedExpenseCategoryIndex();
    for (let pay of listActive('payments')) {
      if (pay.stream !== 'short_term_rental' || !pay.propertyId || !isReservationNight(pay)) continue;
      if (rule.propertyId && rule.propertyId !== pay.propertyId) continue;
      const ref = pay.confirmationCode || pay.id;
      pay = _wholeStay(pay);
      _applyRuleGuarded(rule, pay, ref, genIndex, _makeClaimTracker(ref, categoryIndex), tally);
    }
  }
  for (const ref of tally.added) tally.changed.delete(ref);
  return { added: tally.added.size, changed: tally.changed.size };
}

// Apply every enabled rule to every matching short-term payment in one pass
// — the "Run All Rules" bulk action. Reuses applyReservationExpenseRules's
// per-payment "every matching rule, cross-rule same-category guard" logic,
// so the result is exactly what re-importing every reservation from scratch
// would produce, just without touching payments themselves.
//
// Inventory-sourced rules are skipped by default, same rationale as
// reapplyRuleToAllPayments — pass `allowInventory: true` for an explicit,
// user-initiated run.
export function runAllReservationExpenseRules({ allowInventory = false } = {}) {
  const rules = listActive('reservationExpenseRules').filter(r => r.enabled);
  if (rules.length === 0) return { rulesRun: 0, processed: 0, created: 0, conflicts: [] };
  const payments = listActive('payments').filter(p =>
    p.stream === 'short_term_rental' && (p.confirmationCode || p.id)
  );
  const genIndex = buildGeneratedExpenseIndex();
  const categoryIndex = buildGeneratedExpenseCategoryIndex();
  const before = (state.db.expenses || []).filter(e => e.isGenerated && !e.deletedAt).length;
  const conflicts = [];
  runBatch(() => {
    for (const pay of payments) conflicts.push(...applyReservationExpenseRules(pay, genIndex, categoryIndex, { allowInventory }));
  });
  const after = (state.db.expenses || []).filter(e => e.isGenerated && !e.deletedAt).length;
  return { rulesRun: rules.length, processed: payments.length, created: Math.max(0, after - before), conflicts };
}
