// Credit notes. A credit note is a record in `invoices` with docType
// 'credit_note' and NEGATIVE quantities and totals, so every screen that adds
// up invoices nets it off without special cases. Pure functions (tested in
// scripts/tests).
//
// creditMode is fixed when the note is made:
//  'offset' — the invoice was not yet paid. The note follows the invoice
//             (open while it is open, paid when it is paid), so what is owed,
//             overdue and received are all the net amount.
//  'refund' — the invoice was already paid. The note is 'sent' while the
//             money is still to be returned and 'paid' once refunded.

const round2 = v => Math.round((Number(v) || 0) * 100) / 100;

export const isCreditNote = inv => inv?.docType === 'credit_note';

export const CREDIT_NUMBER = /^CN-(\d+)$/i;

// Live (not deleted) credit notes of an invoice.
export function creditNotesOf(invoices, invoiceId) {
  return (invoices || []).filter(i => isCreditNote(i) && !i.deletedAt && i.creditOfId === invoiceId);
}

// How much of an invoice has been credited, as a positive amount. Drafts count,
// so two drafts can't together credit more than the invoice.
export function creditedTotal(invoices, invoiceId, excludeId = null) {
  return round2(creditNotesOf(invoices, invoiceId)
    .filter(n => n.id !== excludeId)
    .reduce((s, n) => s - (Number(n.total) || 0), 0));
}

export const isFullyCredited = (invoices, inv) =>
  !isCreditNote(inv) && (Number(inv?.total) || 0) > 0 &&
  creditedTotal((invoices || []).filter(i => i.status !== 'draft'), inv.id) >= round2(inv.total) - 0.005;

// CN-1, CN-2 … starting again each year. Deleted notes keep their number
// unless they were drafts, as for invoices.
export function nextCreditNumber(invoices, year, excludeId = null) {
  let max = 0;
  for (const i of invoices || []) {
    if (i.id === excludeId || (i.deletedAt && i.status === 'draft')) continue;
    if (!(i.issueDate || '').startsWith(year)) continue;
    const m = CREDIT_NUMBER.exec(String(i.number || ''));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `CN-${max + 1}`;
}

// Totals (negative) for lines given with positive quantities. Crediting the
// whole subtotal reverses the invoice's own tax figure, so a full credit nets
// to exactly zero even when that figure was rounded differently.
export function creditTotals(lines, original) {
  const lineItems = (lines || []).map(l => {
    const quantity = Math.abs(Number(l.quantity) || 0);
    const rate = round2(Math.abs(Number(l.rate) || 0));
    return { ...l, quantity: -quantity, rate, total: -round2(quantity * rate) };
  }).filter(l => l.total !== 0);
  const subtotal = round2(lineItems.reduce((s, l) => s + l.total, 0));
  const taxRate = Number(original?.taxRate) || 0;
  const full = Math.abs(-subtotal - round2(original?.subtotal)) < 0.005;
  const tax = (full ? -round2(original?.tax) : round2(subtotal * taxRate / 100)) || 0;
  return { lineItems, subtotal, taxRate, tax, total: round2(subtotal + tax) };
}

// The note's status and dates as they follow from the invoice. Drafts and
// refunds are left as entered.
export function followOriginal(note, original) {
  if (!original || note.creditMode !== 'offset' || note.status === 'draft') return note;
  const next = { ...note, dueDate: original.dueDate || '', status: ['paid', 'overdue'].includes(original.status) ? original.status : 'sent' };
  if (next.status === 'paid') next.paidDate = original.paidDate || original.issueDate;
  else delete next.paidDate;
  return next;
}

// Why a deleted credit note must stay deleted, or null when it can come back.
export function restoreBlocker(invoices, note) {
  const original = (invoices || []).find(i => i.id === note.creditOfId && !i.deletedAt);
  if (!original) return `Restore invoice ${note.creditOfNumber || ''} first, then this credit note.`;
  if (-(Number(note.total) || 0) > round2(original.total) - creditedTotal(invoices, original.id, note.id) + 0.005) {
    return `Invoice ${original.number || ''} has since been credited, so restoring this note would credit more than the invoice.`;
  }
  return null;
}

// Whether nothing is owed on this record because its invoice was credited in
// full before being paid: true for that invoice and for its credit notes.
export function isSettledByCredit(invoices, inv) {
  if (inv.status === 'paid' || inv.status === 'draft') return false;
  if (!isCreditNote(inv)) return isFullyCredited(invoices, inv);
  if (inv.creditMode !== 'offset') return false;
  const original = (invoices || []).find(i => i.id === inv.creditOfId && !i.deletedAt);
  return !!original && isFullyCredited(invoices, original);
}

// What the status is called for a credit note.
export function creditStatusLabel(note) {
  if (note.status === 'draft') return 'Draft';
  if (note.creditMode === 'refund') return note.status === 'paid' ? 'Refunded' : 'Refund due';
  return note.status === 'paid' ? 'Applied' : 'Issued';
}

// The note as printed: positive figures under a "Credit Note" title.
export function printable(note) {
  return {
    ...note,
    subtotal: Math.abs(Number(note.subtotal) || 0),
    tax: Math.abs(Number(note.tax) || 0),
    total: Math.abs(Number(note.total) || 0),
    lineItems: (note.lineItems || []).map(l => ({ ...l, quantity: Math.abs(l.quantity), total: Math.abs(l.total) }))
  };
}
