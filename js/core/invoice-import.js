// Reading values out of an imported invoice PDF's text lines, and the next
// automatic invoice number. Pure functions (tested in scripts/tests).
import { parseImportDate } from './csv.js';

// The date written after "Date:" / "Issued:" → 'YYYY-MM-DD' or ''. Invoices here
// write day before month (05/04/2026 is 5 April); the US order is used only when
// the figures allow nothing else (04/25/2026).
export function invoiceDateFrom(text) {
  const s = String(text ?? '').trim();
  const num = /(?<!\d)(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?!\d)/.exec(s);
  if (num) {
    const y = num[3].length === 2 ? `20${num[3]}` : num[3];
    return parseImportDate(`${num[1]}/${num[2]}/${y}`, { dayFirst: !(+num[2] > 12) }) || '';
  }
  const iso = /\d{4}[-/.]\s?\d{1,2}[-/.]\s?\d{1,2}/.exec(s);
  if (iso) return parseImportDate(iso[0].replace(/\s/g, '')) || '';
  return parseImportDate(s.replace(/(\d)(st|nd|rd|th)\b/gi, '$1')) || '';
}

const TOTAL_LABEL = /^(?:(?:grand|net|gross|sub|invoice|final)[ -]?)?total(?: (?:due|amount|net|gross|payable|vat|tax|to pay|(?:ex|excl|excluding|inc|incl|including|before|with) (?:vat|tax)))?$|^(?:balance|balance due|amount due|amount paid|amount payable|amount|net|net amount|gross|gross amount|sum|paid|to pay)$/;
const TAX_LABEL = /^(?:total )?(?:vat|tax|sales tax)(?: amount| total)?$/;

// What a line with an amount is, from the words left once the amounts are taken
// out: 'tax', 'total' (a summary line, not something sold) or 'item'.
export function summaryLineKind(rest) {
  const label = String(rest ?? '').toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\d+(?:[.,]\d+)?\s*%/g, ' ')
    .replace(/\b(?:eur|usd|gbp|huf|ft|at|of)\b/g, ' ')
    .replace(/[^a-z ]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (TAX_LABEL.test(label)) return 'tax';
  return TOTAL_LABEL.test(label) ? 'total' : 'item';
}

// The tax to add on top of the imported lines: none when the amounts already
// include it (the invoice's total equals the lines) or the figure is implausible.
export function importedTax(subtotal, taxAmount, totals = []) {
  if (!(taxAmount > 0) || !(subtotal > 0) || taxAmount >= subtotal * 0.5) return 0;
  const near = v => totals.some(t => Math.abs(t - v) < 0.02);
  if (totals.length && near(subtotal) && !near(subtotal + taxAmount)) return 0;
  return Math.round(taxAmount * 100) / 100;
}

// Next sequence number for a year. Counts plain numbers ("12", "12_CLIENT_…")
// and year-prefixed ones ("2026-005" → 5); other custom numbers are ignored
// ("2026-005" used to be read as 2026).
export function nextSequence(numbers, year) {
  let max = 0;
  for (const number of numbers) {
    const own = String(number).split('_')[0].trim().replace(new RegExp(`^${year}[-/.]`), '');
    if (!/^\d+$/.test(own)) continue;
    max = Math.max(max, Number(own));
  }
  return max + 1;
}
