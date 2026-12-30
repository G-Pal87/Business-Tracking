// An issued invoice keeps the client and business details it was issued with
// (issuedTo / issuedBy on the record), so a later change to either never alters
// it. Records without them still show the current details, which is what they
// showed all along until something changes. Pure functions (tested in
// scripts/tests).

const CLIENT_FIELDS = ['name', 'address', 'email', 'vatNumber', 'registrationNumber'];
const BUSINESS_FIELDS = ['name', 'email', 'address', 'registrationNumber', 'vatNumber', 'iban', 'bic', 'swift', 'legalSuffix'];

// Every field, '' when unset, so a value added later can't show through.
const pick = (source, fields) => Object.fromEntries(fields.map(f => [f, source?.[f] || '']));
const differs = (a, b, fields) => fields.some(f => (a?.[f] || '') !== (b?.[f] || ''));

export const issuedClient = client => pick(client, CLIENT_FIELDS);
export const issuedBusiness = business => pick(business, BUSINESS_FIELDS);
export const clientChanged = (a, b) => differs(a, b, CLIENT_FIELDS);
export const businessChanged = (a, b) => differs(a, b, BUSINESS_FIELDS);

// Invoices the app prints itself and has issued. Imported ones keep their file.
export const holdsDetails = inv => inv.status !== 'draft' && inv.source !== 'pdf_import';

// What to print on `inv`, given the current records.
export const clientOf = (inv, client) => inv?.issuedTo || client || {};
export const businessOf = (inv, business) => inv?.issuedBy ? { ...business, ...inv.issuedBy } : (business || {});
