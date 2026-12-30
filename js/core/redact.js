// Strips credentials and personal data from a copy of the database, for the
// debug snapshot (Settings → Debug Data Export). Pragmatic, not exhaustive:
// it keeps the structure, ids, amounts, dates and flags a developer needs,
// and removes what identifies people or unlocks anything.

// Removed outright, whatever the value.
const DROP_KEY = /pass(word|wd)?$|password|salt|token|secret|api.?key|private.?key|wrapped|credential/i;

// String values under these keys (and everything nested inside them) are
// replaced with a placeholder.
const PII_KEY = new RegExp([
  'e-?mail', 'phone', 'mobile', 'whatsapp', 'viber', '^tel$', '^fax$', 'iban', 'swift', '^bic$', 'account.?(number|no)$',
  'address', 'street', '^city$', 'zip', 'post.?code', 'postal', '^vat(number|no|id)?$', 'tax.?(id|number|no)$',
  'registration', 'passport', 'id.?(number|card|no)$', 'birth', '^dob$', 'nationality',
  'vendor.?name', '^vendor$', 'supplier', '^label$', '^title$', '^body$', '^text$', '^tags$', '^(termination)?reason$',
  '^message$', '^templates?$', 'billing.?code', '^by$', '(created|updated|deleted|exported)By$',
  'guest', 'tenant.?name', 'client.?name', 'customer', 'contact', 'payer', 'payee', 'owner.?name',
  'person.?name', 'signature', 'ical', 'url$', '^link$', 'notes?$', 'memo', 'comment', 'summary', 'description'
].join('|'), 'i');

// Name-like keys are personal only inside these parts of the database
// (a property or service name is kept; a tenant's or a file's name isn't).
const NAME_KEY = /^(name|full.?name|first.?name|last.?name|display.?name|user.?name|file.?name|original.?name)$/i;
const NAME_CONTEXTS = new Set([
  'users', 'tenants', 'clients', 'issuedTo', 'issuedBy', 'people', 'vendors', 'team', 'business', 'engagements',
  'documents', 'receipt', 'receipts', 'attachments', 'files', 'guests', 'contacts', 'owners',
  'reservationExpenseRules'
]);

// Embedded file contents (legacy documents/receipts/PDFs kept inline).
const BLOB_KEY = /^(data|pdfData|content|b64|base64|blob|bytes)$/i;
const BLOB_MIN_LENGTH = 256;

const REDACTED = '[redacted]';

function redactLeaves(value) {
  if (typeof value === 'string') return value ? REDACTED : value;
  if (Array.isArray(value)) return value.map(redactLeaves);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (!DROP_KEY.test(k)) out[k] = redactLeaves(v);
    return out;
  }
  return value;
}

// Change history stores old and new field values: keep only the ones that
// can't identify anyone (numbers, dates, ids, fixed choices).
const PLAIN_VALUE = /^[\d\s.,:+\-TZ]*$/;
const PLAIN_FIELD = /^(status|currency|type|category|stream|source)$|Id$/;
function redactChange(change) {
  const personal = PII_KEY.test(change.field) || NAME_KEY.test(change.field);
  const clean = v => (typeof v !== 'string' || (!personal && (PLAIN_FIELD.test(change.field) || PLAIN_VALUE.test(v)))
    ? v : redactLeaves(v));
  return { ...change, from: clean(change.from), to: clean(change.to) };
}

function walk(value, ancestors) {
  if (Array.isArray(value)) return value.map(v => walk(v, ancestors));
  if (!value || typeof value !== 'object') return value;
  const inNameContext = ancestors.some(a => NAME_CONTEXTS.has(a));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (DROP_KEY.test(k)) continue;
    if (k === 'changes' && ancestors.includes('activityLog') && Array.isArray(v)) { out[k] = v.map(redactChange); continue; }
    // A sync conflict's copy of a record: redact it as part of its collection.
    if (k === 'lostVersion' && typeof value.collection === 'string') { out[k] = walk(v, [...ancestors, value.collection]); continue; }
    if (PII_KEY.test(k) || (inNameContext && NAME_KEY.test(k))) { out[k] = redactLeaves(v); continue; }
    if (BLOB_KEY.test(k) && typeof v === 'string' && v.length >= BLOB_MIN_LENGTH) {
      out[k] = `[removed: ${v.length} chars]`;
      continue;
    }
    out[k] = walk(v, [...ancestors, k]);
  }
  return out;
}

export function redactForDebug(db) {
  return walk(db, []);
}
