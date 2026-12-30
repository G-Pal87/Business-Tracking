// Invoices module - builder + repository
import { state } from '../core/state.js';
import { el, openModal, closeModal, confirmDialog, confirmDeleteTwice, toast, select, selVals, input, formRow, textarea, button, fmtDate, today, addDays, drillDownModal, attachSortFilter, buildMultiSelect } from '../core/ui.js';
import { historyButton } from './activity.js';
import { upsert, softDelete, listActive, byId, newId, formatMoney, formatEUR, toEUR, getPeopleOwners, getPersonName } from '../core/data.js';
import { CURRENCIES, INVOICE_STATUSES, OWNERS, STREAMS, SERVICE_UNITS } from '../core/config.js';
const _pdfMod = () => import(`../core/pdf.js?v=${window._appV || ''}`);
const downloadInvoicePDF  = (...a) => _pdfMod().then(m => m.downloadInvoicePDF(...a));
const generateInvoicePDF  = (...a) => _pdfMod().then(m => m.generateInvoicePDF(...a));
import { navigate } from '../core/router.js';
import { uploadGithubFile, uploadGithubFileEncrypted, uploadGithubBytesEncrypted, fetchGithubFile, fetchGithubFileEncrypted, deleteGithubFile } from '../core/github.js';
import { encryptFilename, decryptFilename, isUnlocked } from '../core/crypto.js';
import { loadLib } from '../core/libs.js';
import { downloadCsv, findAmountsInText } from '../core/csv.js';
import { invoiceDateFrom, summaryLineKind, importedTax, nextSequence, headerFromLines, splitQuantity } from '../core/invoice-import.js';
import { isCreditNote, CREDIT_NUMBER, creditNotesOf, creditedTotal, isFullyCredited, nextCreditNumber, creditTotals, followOriginal, isSettledByCredit, creditStatusLabel, printable } from '../core/credit-notes.js';
import { issuedClient, issuedBusiness, holdsDetails, clientOf, businessOf } from '../core/issued-details.js';

// Returns the display status for an invoice. Sent invoices past their due date
// are shown as overdue without changing the stored value.
function effectiveStatus(inv) {
  if (inv.status === 'sent' && inv.dueDate && inv.dueDate < today()) return 'overdue';
  return inv.status;
}

// The status badge: credit notes have their own words, and an invoice that was
// credited in full says so.
function statusBadge(inv, eff) {
  if (isCreditNote(inv)) return { label: creditStatusLabel(inv), css: inv.status === 'paid' ? 'success' : 'info' };
  if (inv.status !== 'draft' && isFullyCredited(state.db.invoices, inv)) return { label: 'Credited', css: 'info' };
  return INVOICE_STATUSES[eff] || { label: eff, css: '' };
}

function exportInvoicesCSV(rows) {
  const clientMap = new Map(listActive('clients').map(c => [c.id, c]));
  const header = ['Invoice Name', 'Number', 'Client', 'Issue Date', 'Due Date', 'Owner', 'Status', 'Currency', 'Subtotal', 'Tax', 'Total', 'Total EUR', 'Stream', 'Notes', 'Type'];
  const lines = [header];
  for (const r of rows) {
    const eff = isCreditNote(r) ? creditStatusLabel(r)
      : isSettledByCredit(state.db.invoices, r) ? 'Credited' : effectiveStatus(r);
    lines.push([
      invoicePdfFilename(r),
      r.number || '',
      clientMap.get(r.clientId)?.name || '',
      r.issueDate || '',
      r.dueDate || '',
      getPersonName(r.owner),
      eff,
      r.currency || '',
      r.subtotal ?? '',
      r.tax ?? '',
      r.total ?? '',
      toEUR(r.total, r.currency, r.issueDate).toFixed(2),
      r.stream || '',
      r.notes || '',
      isCreditNote(r) ? 'Credit note' : 'Invoice'
    ]);
  }
  // core/csv.js: RFC 4180 quoting, formula-injection guard, UTF-8 BOM.
  downloadCsv(`invoices_${today().replace(/-/g, '')}.csv`, lines);
}

const INV_COLS = [
  { key: 'number', label: 'Number' },
  { key: 'clientName', label: 'Client' },
  { key: 'issueDate', label: 'Issued', format: v => fmtDate(v) },
  { key: 'dueDate', label: 'Due', format: v => fmtDate(v) },
  { key: 'owner', label: 'Owner', format: v => getPersonName(v) },
  { key: 'status', label: 'Status', format: v => { const st = INVOICE_STATUSES[v] || { label: v, css: '' }; return el('span', { class: `badge ${st.css}` }, st.label); } },
  { key: 'total', label: 'Amount', right: true, format: (v, row) => formatMoney(v, row.currency, { maxFrac: 0 }) },
  { key: 'eur', label: '€ EUR', right: true, format: v => formatEUR(v) }
];

function invDrillRows(invs) {
  return invs.map(i => ({ ...i, clientName: byId('clients', i.clientId)?.name || '-', eur: toEUR(i.total, i.currency, i.issueDate) }));
}

let _sortCol = -1, _sortDir = 1, _invSearch = '';
let _invUpdateFn = null;
// Cancels for timers/work started by the current view — run by destroy().
const _viewCleanup = new Set();
const runViewCleanup = () => { for (const fn of _viewCleanup) { try { fn(); } catch { /* ignore */ } } _viewCleanup.clear(); };

export default {
  id: 'invoices',
  label: 'Invoices',
  icon: '🧾',
  render(container) { const { element, update } = build(); _invUpdateFn = update; container.appendChild(element); scheduleMigration(); schedulePathMigration(); },
  refresh() {
    if (_invUpdateFn) { _invUpdateFn(); return; }
    const c = document.getElementById('content');
    c.innerHTML = '';
    const { element, update } = build();
    _invUpdateFn = update;
    c.appendChild(element);
  },
  destroy() { _invUpdateFn = null; runViewCleanup(); }
};

// Canonical PDF filename: purely numeric numbers get {num}_{CLIENT}_{DDMMYY},
// e.g. 1_CTWO_050126. Non-numeric numbers (descriptive/legacy) are used as-is
// and sanitized by invoicePdfPath — avoids double-suffixing complex numbers.
function invoicePdfFilename(inv) {
  const num = String(inv.number || inv.id);
  if (!/^\d+$/.test(num) && !CREDIT_NUMBER.test(num)) return num;
  const client = byId('clients', inv.clientId);
  const clientPart = client
    ? (client.billingCode || sanitizeClientName(client.name))
    : 'CLIENT';
  const [y, m, d] = (inv.issueDate || '').split('-');
  const dateFmt = `${d || ''}${m || ''}${(y || '').slice(2)}`;
  return `${num}_${clientPart}_${dateFmt}`;
}

// The plain (unencrypted) canonical name -- used both to compute the actual
// (encrypted) repo path below, and by Settings' "Check Invoice Repository"
// to compare against names it has decrypted back from the repo.
export function invoicePdfCanonicalName(inv) {
  return invoicePdfFilename(inv).replace(/[/\\:*?"<>|#&%]/g, '_').replace(/\s+/g, '_');
}

// Async because the actual filename stored in the repo is the canonical name
// encrypted -- invoice number, client, and date are exactly the kind of
// identifying metadata this feature exists to hide, so only the extension
// stays in the clear (recognizable as a PDF; not sensitive on its own).
export async function invoicePdfPath(inv) {
  const safe = invoicePdfCanonicalName(inv);
  if (!isUnlocked()) return `invoices/${safe}.pdf`; // migration/pre-encryption fallback
  return `invoices/${await encryptFilename(safe)}.pdf`;
}

// Content hash of the generated PDF (base64), stored on the invoice as
// pdfHash so a save that doesn't change the rendered PDF (e.g. editing an
// internal note field the template doesn't print) can skip the upload +
// commit entirely instead of re-uploading byte-identical output every time.
async function sha256Hex(str) {
  const data = new TextEncoder().encode(str);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Only for PERMANENT removal (bin purge). Soft delete must not call this —
// a restored invoice would otherwise point at a file that no longer exists.
async function deleteInvoiceFile(inv) {
  if (inv.pdfPath) {
    try { await deleteGithubFile(inv.pdfPath, null, 'Delete file'); } catch { /* ignore */ }
  }
}

// ── One-time migration: move embedded pdfData → GitHub invoices/ folder ───────

let migrationScheduled = false;
function scheduleMigration() {
  if (migrationScheduled) return;
  const pending = (state.db.invoices || []).filter(i => i.pdfData && !i.pdfPath && !i.deletedAt);
  if (pending.length === 0) return;
  migrationScheduled = true;
  setTimeout(() => migrateEmbeddedPDFs(pending), 2000);
}

async function migrateEmbeddedPDFs(pending) {
  const { owner, repo, token } = state.github;
  if (!owner || !repo || !token) return;

  let done = 0;
  for (const inv of pending) {
    try {
      const pdfPath = await invoicePdfPath(inv);
      await uploadGithubFileEncrypted(pdfPath, inv.pdfData, 'Update file');
      const updated = { ...inv, pdfPath };
      delete updated.pdfData;
      upsert('invoices', updated);
      done++;
    } catch (err) {
      console.warn(`[PDF migrate] could not upload PDF for invoice ${inv.id}:`, err);
    }
  }

  if (done > 0) toast(`Migrated ${done} invoice PDF${done > 1 ? 's' : ''} to GitHub repository`, 'success', 5000);
}

// ── Retrospective migration: rename id-based paths → number-based paths ────────

// True when the invoice's stored pdfPath no longer matches its current
// canonical name -- either because its number/client/date changed after
// upload (the original reason this existed), or it's still on a legacy
// plain (unencrypted) name. Encrypted names are non-deterministic (random
// IV per encryption), so this can't compare paths directly -- it decrypts
// the stored name back to plaintext first, then compares that.
async function invoiceNeedsPathUpdate(inv) {
  if (!inv.pdfPath) return false;
  const storedBase = inv.pdfPath.replace(/^invoices\//, '').replace(/\.pdf$/, '');
  const decrypted = await decryptFilename(storedBase);
  return (decrypted !== null ? decrypted : storedBase) !== invoicePdfCanonicalName(inv);
}

let pathMigrationRunning = false;
async function schedulePathMigration() {
  if (pathMigrationRunning) return;
  const { owner, repo, token } = state.github;
  if (!owner || !repo || !token) return;
  const candidates = (state.db.invoices || []).filter(i => !i.deletedAt && i.pdfPath);
  const pending = [];
  for (const inv of candidates) { if (await invoiceNeedsPathUpdate(inv)) pending.push(inv); }
  if (pending.length === 0) return;
  pathMigrationRunning = true;
  setTimeout(async () => { await migrateInvoicePdfPaths(pending); pathMigrationRunning = false; }, 4000);
}

async function migrateInvoicePdfPaths(pending) {
  let done = 0;
  for (const inv of pending) {
    const correctPath = await invoicePdfPath(inv);
    if (inv.pdfPath === correctPath) continue;
    console.log(`[PDF rename] ${inv.pdfPath} → ${correctPath}`);
    try {
      const fileData = await fetchGithubFile(inv.pdfPath);
      const b64 = fileData.content.replace(/\s/g, '');
      await uploadGithubFile(correctPath, b64, 'Update file');
      await deleteGithubFile(inv.pdfPath, fileData.sha, 'Delete file');
      upsert('invoices', { ...inv, pdfPath: correctPath });
      done++;
    } catch (err) {
      // If source file is already gone (prior migration moved it), update the DB
      // record to point at the correct path so we don't keep retrying indefinitely.
      if (err.status === 404 || String(err.message).includes('404') || String(err.message).includes('Not Found')) {
        upsert('invoices', { ...inv, pdfPath: correctPath });
        console.log(`[PDF rename] Source missing, updated pdfPath to ${correctPath}`);
        done++;
      } else {
        console.warn(`[PDF rename] Could not rename ${inv.pdfPath} → ${correctPath}:`, err.message);
      }
    }
  }
  if (done > 0) {
    toast(`Renamed ${done} invoice PDF${done > 1 ? 's' : ''} to use UI naming convention`, 'success', 5000);
    console.log(`[PDF rename] Complete: ${done} renamed`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────

// ── ZIP helpers ───────────────────────────────────────────────────────────────
function buildZipFilename(yearFilter, monthFilter, clientFilter, ownerFilter, statusFilter) {
  const parts = ['invoices'];
  if (yearFilter.size)   parts.push([...yearFilter].sort().join('-'));
  if (monthFilter.size)  parts.push('m' + [...monthFilter].sort().join('-'));
  if (statusFilter.size) parts.push([...statusFilter].sort().join('-'));
  if (ownerFilter.size)  parts.push([...ownerFilter].sort().join('-'));
  if (clientFilter.size) {
    const names = [...clientFilter]
      .map(id => byId('clients', id)?.name || id)
      .map(n => n.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12));
    parts.push(names.join('-'));
  }
  const now = new Date();
  const ts = now.getFullYear().toString()
    + String(now.getMonth() + 1).padStart(2, '0')
    + String(now.getDate()).padStart(2, '0')
    + 'T'
    + String(now.getHours()).padStart(2, '0')
    + String(now.getMinutes()).padStart(2, '0')
    + String(now.getSeconds()).padStart(2, '0');
  parts.push(ts);
  return parts.join('_') + '.zip';
}

async function downloadInvoicesAsZip(invoices, zipFilename) {
  const JSZip = await loadLib('jszip').catch(() => null);
  if (!JSZip) { toast('ZIP library could not be loaded — check your connection and try again', 'danger'); return; }

  const zip = new JSZip();
  let ok = 0, failed = 0;

  for (const inv of invoices) {
    // Use the same canonical name as single-invoice download/PDF filenames
    // (number_CLIENT_DDMMYY) rather than the bare invoice number — invoice
    // numbers reset each year, so "1.pdf" from 2025 and "1.pdf" from 2026
    // would otherwise collide inside the same archive.
    const filename = `${invoicePdfCanonicalName(inv)}.pdf`;
    try {
      const blob = await resolveInvoiceBlob(inv);
      zip.file(filename, blob);
      ok++;
    } catch (err) {
      console.warn(`[ZIP] Could not resolve PDF for ${inv.number || inv.id}:`, err.message);
      failed++;
    }
  }

  if (ok === 0) { toast('Could not generate any PDFs for the selected invoices', 'danger'); return; }
  if (failed > 0) toast(`${failed} invoice(s) could not be included — check the console for details`, 'warning', 5000);

  const content = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const url = URL.createObjectURL(content);
  const a   = document.createElement('a');
  a.href     = url;
  a.download = zipFilename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(`Downloaded ${ok} invoice PDF(s) as ${zipFilename}`, 'success', 4000);
}

function makeKpiCard(label, variant, onClick) {
  const valEl = el('div', { class: 'kpi-value', style: 'font-size:1.4rem' }, '—');
  const subEl = el('div', { class: 'kpi-trend' }, '');
  const node  = el('div', { class: 'kpi' + (variant ? ' ' + variant : ''), style: 'cursor:pointer' },
    el('div', { class: 'kpi-label' }, label),
    valEl, subEl,
    el('div', { class: 'kpi-accent-bar' })
  );
  node.onclick = onClick;
  return { node, valEl, subEl };
}

function build() {
  const wrap = el('div', { class: 'view active' });

  // Numbers are assigned locally (highest + 1), so two devices issuing while
  // offline can pick the same one — flag any collision once they've synced.
  const dupNums = findDuplicateInvoiceNumbers();
  if (dupNums.length) {
    wrap.appendChild(el('div', { class: 'card mb-16', style: 'padding:10px 14px;border-left:3px solid var(--danger,#ef4444);font-size:13px' },
      `⚠ Duplicate invoice number${dupNums.length > 1 ? 's' : ''}: ` +
      dupNums.map(g => `${g[0].number} (${g.length}× in ${(g[0].issueDate || '').slice(0, 4) || 'no year'})`).join(', ') +
      ' — renumber all but one before sending.'));
  }

  let filteredRows = [];
  let _invStatCache = new Map(); // effectiveStatus cache — rebuilt each renderTable cycle
  const totalKpi   = makeKpiCard('Total Issued', null,      () => drillDownModal('Issued Invoices',       invDrillRows(filteredRows.filter(i => _invStatCache.get(i.id) !== 'draft')), INV_COLS));
  const paidKpi    = makeKpiCard('Paid',          'success', () => drillDownModal('Paid Invoices',          invDrillRows(filteredRows.filter(i => _invStatCache.get(i.id) === 'paid')), INV_COLS));
  const openKpi    = makeKpiCard('Outstanding',   'warning', () => drillDownModal('Outstanding Invoices',   invDrillRows(filteredRows.filter(i => _invStatCache.get(i.id) === 'sent')), INV_COLS));
  const overdueKpi = makeKpiCard('Overdue',       'danger',  () => drillDownModal('Overdue Invoices',       invDrillRows(filteredRows.filter(i => _invStatCache.get(i.id) === 'overdue')), INV_COLS));
  wrap.appendChild(el('div', { class: 'grid grid-4 mb-16' }, totalKpi.node, paidKpi.node, openKpi.node, overdueKpi.node));

  const bar = el('div', { class: 'flex gap-8 mb-16', style: 'flex-wrap:wrap' });
  const yearFilter   = new Set();
  const monthFilter  = new Set();
  const clientFilter = new Set();
  const ownerFilter  = new Set();
  const statusFilter = new Set();

  const matchesExcept = (inv, skip) => {
    if (skip !== 'year'   && yearFilter.size   > 0 && !yearFilter.has(inv.issueDate?.slice(0, 4)))    return false;
    if (skip !== 'month'  && monthFilter.size  > 0 && !monthFilter.has(inv.issueDate?.slice(5, 7)))   return false;
    if (skip !== 'client' && clientFilter.size > 0 && !clientFilter.has(inv.clientId))                 return false;
    if (skip !== 'owner'  && ownerFilter.size  > 0 && !ownerFilter.has(inv.owner))                     return false;
    if (skip !== 'status' && statusFilter.size > 0 && !statusFilter.has(_invStatCache.get(inv.id) || effectiveStatus(inv))) return false;
    return true;
  };

  let _rtTimer, _invRenderToken = 0;
  const debouncedRT = () => { clearTimeout(_rtTimer); _rtTimer = setTimeout(() => { rebuildFilters(); renderTable(); }, 250); };
  // Leaving the page cancels a pending filter re-render and any in-progress
  // chunked table build (the token check in renderChunk stops it).
  _viewCleanup.add(() => { clearTimeout(_rtTimer); _invRenderToken++; });
  const yearMS   = buildMultiSelect([], yearFilter,   'All Years',    debouncedRT, 'inv_years');
  const monthMS  = buildMultiSelect([], monthFilter,  'All Months',   debouncedRT, 'inv_months');
  const clientMS = buildMultiSelect([], clientFilter, 'All Clients',  debouncedRT, 'inv_clients');
  const ownerMS  = buildMultiSelect([], ownerFilter,  'All Owners',   debouncedRT, 'inv_owners');
  const statusMS = buildMultiSelect([], statusFilter, 'All Statuses', debouncedRT, 'inv_statuses');

  const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const rebuildFilters = () => {
    const allInvs    = listActive('invoices');
    const allClients = listActive('clients');
    const allOwners  = getPeopleOwners();
    // Rebuild status cache so matchesExcept and renderTable share the same computed values
    _invStatCache = new Map(allInvs.map(i => [i.id, effectiveStatus(i)]));
    const ys = new Set(), ms = new Set(), cs = new Set(), ows = new Set(), ss = new Set();
    for (const i of allInvs) {
      if (matchesExcept(i, 'year'))   { if (i.issueDate?.slice(0, 4)) ys.add(i.issueDate.slice(0, 4)); }
      if (matchesExcept(i, 'month'))  { if (i.issueDate?.slice(5, 7)) ms.add(i.issueDate.slice(5, 7)); }
      if (matchesExcept(i, 'client')) { if (i.clientId) cs.add(i.clientId); }
      if (matchesExcept(i, 'owner'))  { if (i.owner) ows.add(i.owner); }
      if (matchesExcept(i, 'status')) { const s = _invStatCache.get(i.id); if (s) ss.add(s); }
    }
    yearMS.setItems([...ys].sort().reverse().map(y => ({ value: y, label: y })));
    monthMS.setItems([...ms].sort().map(m => ({ value: m, label: MONTH_NAMES[parseInt(m, 10) - 1] })));
    clientMS.setItems([...cs].map(id => allClients.find(c => c.id === id)).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name)).map(c => ({ value: c.id, label: c.name })));
    ownerMS.setItems(allOwners.filter(o => ows.has(o.value)));
    statusMS.setItems([...ss].sort().map(s => { const m = INVOICE_STATUSES[s] || { label: s, css: '' }; return { value: s, label: m.label, css: m.css }; }));
  };

  const resetFiltersBtn = button('Reset Filters', { variant: 'sm ghost', onClick: () => { yearMS.reset(); monthMS.reset(); clientMS.reset(); ownerMS.reset(); statusMS.reset(); rebuildFilters(); renderTable(); } });
  bar.appendChild(yearMS);
  bar.appendChild(monthMS);
  bar.appendChild(clientMS);
  bar.appendChild(ownerMS);
  bar.appendChild(statusMS);
  bar.appendChild(resetFiltersBtn);
  let selected = new Set();

  const deleteSelBtn = button('', { variant: 'danger', onClick: async () => {
    const count = selected.size;
    if (!count) return;
    const kept = [...selected].filter(id => creditNotesOf(state.db.invoices, id).some(n => !selected.has(n.id)));
    if (kept.length) { toast('Some of these have credit notes. Delete the credit notes first, or select them too.', 'warning', 6000); return; }
    const ok = await confirmDeleteTwice(`${count} invoice(s)`);
    if (!ok) return;
    for (const id of [...selected]) {
      // Soft delete only — the PDF stays in the repo so the invoice can be
      // restored from the bin with its file intact (removal belongs to purge).
      softDelete('invoices', id);
    }
    selected.clear();
    toast(`Deleted ${count} invoice(s)`, 'success');
    renderTable();
  }});
  deleteSelBtn.style.display = 'none';

  const downloadZipBtn = button('', { variant: 'ghost', onClick: async () => {
    const ids = [...selected];
    if (!ids.length) return;
    const invoicesToZip = ids.map(id => byId('invoices', id)).filter(Boolean);
    const zipName = buildZipFilename(yearFilter, monthFilter, clientFilter, ownerFilter, statusFilter);
    downloadZipBtn.disabled = true;
    downloadZipBtn.textContent = 'Preparing…';
    try {
      await downloadInvoicesAsZip(invoicesToZip, zipName);
    } finally {
      downloadZipBtn.disabled = false;
      syncBulkActions();
    }
  }});
  downloadZipBtn.style.display = 'none';

  const exportCsvBtn = button('Export CSV', { variant: 'ghost', onClick: () => {
    const rows = [...listActive('invoices')];
    const fil = rows.filter(r => {
      if (yearFilter.size   > 0 && !yearFilter.has(r.issueDate?.slice(0, 4)))  return false;
      if (monthFilter.size  > 0 && !monthFilter.has(r.issueDate?.slice(5, 7))) return false;
      if (clientFilter.size > 0 && !clientFilter.has(r.clientId))               return false;
      if (ownerFilter.size  > 0 && !ownerFilter.has(r.owner))                   return false;
      // Same computed status as the table (sent + past due → 'overdue').
      if (statusFilter.size > 0 && !statusFilter.has(effectiveStatus(r)))       return false;
      return true;
    });
    exportInvoicesCSV(fil);
    toast(`Exported ${fil.length} invoice(s) to CSV`, 'success', 3000);
  }});

  bar.appendChild(el('div', { class: 'flex-1' }));
  bar.appendChild(downloadZipBtn);
  bar.appendChild(deleteSelBtn);
  bar.appendChild(exportCsvBtn);
  bar.appendChild(button('Import PDF', { onClick: () => openPDFImport() }));
  bar.appendChild(button('+ New Invoice', { variant: 'primary', onClick: () => openBuilder() }));
  wrap.appendChild(bar);

  const tableWrap = el('div', { class: 'table-wrap' });
  wrap.appendChild(tableWrap);
  // 200 rows at a time ("Show more" for the rest) — sort + search still
  // cover every row; the footer count/totals below include paged-out rows.
  const sortFilter = attachSortFilter(tableWrap, { initialCol: _sortCol, initialDir: _sortDir, initialSearch: _invSearch, onSortChange: (c, d) => { _sortCol = c; _sortDir = d; }, onSearchChange: v => { _invSearch = v; }, pageSize: 200 });
  // Set by each renderTable: keeps the selection in step with the search box.
  let followSearch = () => {};
  tableWrap.addEventListener('sf:filter', () => {
    followSearch();
    const countEl = tableWrap.querySelector('.table-footer-count');
    const paidEl  = tableWrap.querySelector('.table-footer-paid');
    const totalEl = tableWrap.querySelector('.table-footer-total');
    if (!countEl || !totalEl) return;
    const vis = [...tableWrap.querySelectorAll('tbody tr')].filter(tr => tr.style.display !== 'none');
    const total = vis.reduce((s, tr) => s + parseFloat(tr.dataset.eur || 0), 0);
    const paid  = vis.filter(tr => tr.dataset.paid === '1').reduce((s, tr) => s + parseFloat(tr.dataset.eur || 0), 0);
    countEl.textContent = `${vis.length} invoice(s)`;
    if (paidEl) paidEl.textContent = formatEUR(paid);
    totalEl.textContent = formatEUR(total);
  });

  const syncBulkActions = () => {
    if (selected.size > 0) {
      deleteSelBtn.textContent = `Delete ${selected.size} Selected`;
      deleteSelBtn.style.display = '';
      downloadZipBtn.textContent = `Download ${selected.size} as ZIP`;
      downloadZipBtn.style.display = '';
    } else {
      deleteSelBtn.style.display = 'none';
      downloadZipBtn.style.display = 'none';
    }
  };

  const renderTable = () => {
    const token = ++_invRenderToken;
    selected.clear();
    syncBulkActions();
    followSearch = () => {};
    tableWrap.innerHTML = '';

    const allInvs = listActive('invoices');
    // Ensure status cache is warm (may be empty when called after delete/edit)
    if (_invStatCache.size === 0) {
      _invStatCache = new Map(allInvs.map(i => [i.id, effectiveStatus(i)]));
    }

    let rows = [...allInvs];
    if (yearFilter.size > 0)   rows = rows.filter(r => yearFilter.has(r.issueDate?.slice(0, 4)));
    if (monthFilter.size > 0)  rows = rows.filter(r => monthFilter.has(r.issueDate?.slice(5, 7)));
    if (clientFilter.size > 0) rows = rows.filter(r => clientFilter.has(r.clientId));
    if (ownerFilter.size > 0)  rows = rows.filter(r => ownerFilter.has(r.owner));
    if (statusFilter.size > 0) rows = rows.filter(r => statusFilter.has(_invStatCache.get(r.id)));
    rows.sort((a, b) => {
      const d = (b.issueDate || '').localeCompare(a.issueDate);
      if (d !== 0) return d;
      return (parseInt(b.number || '0', 10) || 0) - (parseInt(a.number || '0', 10) || 0);
    });

    // Update KPI cards — single pass using cached statuses
    filteredRows = rows;
    let totalV = 0, totalN = 0, paidV = 0, sentV = 0, overdueV = 0, paidN = 0, sentN = 0, overdueN = 0;
    const paidRows = [], sentRows = [], overdueRows = [];
    for (const r of rows) {
      const eur = toEUR(r.total, r.currency, r.issueDate);
      const st = _invStatCache.get(r.id);
      // Drafts haven't been issued yet — keep them out of "Total Issued".
      // Credit notes lower the amounts but are not counted as invoices, and an
      // invoice credited in full is no longer waiting for payment.
      const n = isCreditNote(r) ? 0 : 1;
      if (st !== 'draft') { totalV += eur; totalN += n; }
      if (st === 'paid')    { paidV += eur; paidN += n;    paidRows.push(r); }
      else if (isSettledByCredit(state.db.invoices, r)) continue;
      else if (st === 'sent')    { sentV += eur; sentN += n;    sentRows.push(r); }
      else if (st === 'overdue') { overdueV += eur; overdueN += n; overdueRows.push(r); }
    }
    totalKpi.valEl.textContent   = formatEUR(totalV);
    totalKpi.subEl.textContent   = `${totalN} invoices`;
    paidKpi.valEl.textContent    = formatEUR(paidV);
    paidKpi.subEl.textContent    = String(paidN);
    openKpi.valEl.textContent    = formatEUR(sentV);
    openKpi.subEl.textContent    = String(sentN);
    overdueKpi.valEl.textContent = formatEUR(overdueV);
    overdueKpi.subEl.textContent = String(overdueN);

    if (rows.length === 0) {
      tableWrap.appendChild(el('div', { class: 'empty' }, 'No invoices'));
      return;
    }

    const t = el('table', { class: 'table' });
    const selectAllChk = el('input', { type: 'checkbox', style: 'cursor:pointer' });
    const htr = el('tr', {});
    const chkTh = el('th', { style: 'width:36px' }); chkTh.appendChild(selectAllChk);
    htr.appendChild(chkTh);
    ['Invoice Name', 'Client', 'Issued', 'Due', 'Owner', 'Status'].forEach(h => htr.appendChild(el('th', {}, h)));
    htr.appendChild(el('th', { class: 'right' }, 'Total'));
    htr.appendChild(el('th', {}));
    const thead = el('thead', {}); thead.appendChild(htr); t.appendChild(thead);
    const tb = el('tbody');
    t.appendChild(tb);
    tableWrap.appendChild(t);

    // Footer computed upfront from already-calculated totals
    const paidSpan = el('span', { style: 'cursor:pointer', title: 'Drill down' });
    paidSpan.appendChild(document.createTextNode('Paid: '));
    paidSpan.appendChild(el('strong', { class: 'num table-footer-paid' }, formatEUR(paidV)));
    paidSpan.onclick = () => drillDownModal('Paid Invoices (filtered)', invDrillRows(paidRows), INV_COLS);
    const totalSpanEl = el('span', { style: 'cursor:pointer', title: 'Drill down' });
    totalSpanEl.appendChild(document.createTextNode('Total: '));
    totalSpanEl.appendChild(el('strong', { class: 'num table-footer-total' }, formatEUR(totalV)));
    totalSpanEl.onclick = () => drillDownModal('All Invoices (filtered)', invDrillRows(rows), INV_COLS);
    tableWrap.appendChild(el('div', { class: 'flex justify-between table-footer', style: 'padding:14px 16px;border-top:1px solid var(--border);font-size:13px;flex-wrap:wrap;gap:8px' },
      el('span', { class: 'muted table-footer-count' }, `${rows.length} invoice(s)`),
      el('div', { class: 'flex gap-16' }, paidSpan, totalSpanEl)
    ));

    const rowChks = [];
    const chkById = new Map(); // invoice id → { chk, tr }
    // The rows the search box lets through (including ones behind "Show more").
    const matching = () => [...chkById].filter(([, x]) => x.tr.style.display !== 'none');
    const syncSelectAll = () => {
      const shownRows = matching();
      const n = shownRows.filter(([id]) => selected.has(id)).length;
      selectAllChk.indeterminate = n > 0 && n < shownRows.length;
      selectAllChk.checked = shownRows.length > 0 && n === shownRows.length;
    };
    const clientMap = new Map(listActive('clients').map(c => [c.id, c]));
    let idx = 0;

    const buildRow = (r) => {
      const client = clientMap.get(r.clientId);
      const eff = _invStatCache.get(r.id);
      const st = statusBadge(r, eff);

      const chk = el('input', { type: 'checkbox', style: 'cursor:pointer' });
      rowChks.push(chk);
      chk.onclick = e => e.stopPropagation();
      chk.onchange = () => {
        if (chk.checked) selected.add(r.id); else selected.delete(r.id);
        syncSelectAll();
        syncBulkActions();
      };

      const tr = el('tr');
      chkById.set(r.id, { chk, tr });
      tr.dataset.eur = String(toEUR(r.total, r.currency, r.issueDate));
      tr.dataset.paid = eff === 'paid' ? '1' : '0';
      const chkTd = el('td', { style: 'width:36px' }); chkTd.appendChild(chk);
      chkTd.onclick = e => e.stopPropagation();
      tr.appendChild(chkTd);
      const nameTd = el('td', { style: 'font-weight:600;white-space:nowrap' }, invoicePdfFilename(r));
      nameTd.dataset.sort = String(parseInt(r.number || '0', 10) || r.number || '');
      if (isCreditNote(r)) nameTd.appendChild(el('span', { class: 'badge accent', style: 'margin-left:8px' }, 'Credit note'));
      tr.appendChild(nameTd);
      tr.appendChild(el('td', {}, client?.name || '-'));
      tr.appendChild(el('td', {}, fmtDate(r.issueDate)));
      tr.appendChild(el('td', {}, fmtDate(r.dueDate)));
      tr.appendChild(el('td', {}, getPersonName(r.owner)));
      tr.appendChild(el('td', {}, el('span', { class: `badge ${st.css}` }, st.label)));
      tr.appendChild(el('td', { class: 'right num' }, formatMoney(r.total, r.currency)));
      const actions = el('td', { class: 'right flex gap-4', style: 'justify-content:flex-end' });
      actions.appendChild(button('View', { variant: 'sm ghost', onClick: (e) => { e.stopPropagation(); openPDFViewer(r); }}));
      actions.appendChild(button('PDF', { variant: 'sm ghost', onClick: (e) => {
        e.stopPropagation();
        if (r.source === 'pdf_import' && (r.pdfPath || r.pdfData)) downloadOriginalPDF(r); else downloadInvoicePDF(r, `${invoicePdfCanonicalName(r)}.pdf`);
      }}));
      actions.appendChild(button('Edit', { variant: 'sm ghost', onClick: (e) => { e.stopPropagation(); openBuilder(r); }}));
      if (!isCreditNote(r) && ['sent', 'overdue', 'paid'].includes(r.status) && !isFullyCredited(state.db.invoices, r)) {
        actions.appendChild(button('Credit note', { variant: 'sm ghost', onClick: (e) => { e.stopPropagation(); openCreditNote(null, r); }}));
      }
      actions.appendChild(button('Del', { variant: 'sm ghost', onClick: async (e) => {
        e.stopPropagation();
        if (creditNotesOf(state.db.invoices, r.id).length) {
          toast('This invoice has a credit note. Delete the credit note first.', 'warning', 6000);
          return;
        }
        const ok = await confirmDeleteTwice(r.number || 'this invoice');
        if (ok) {
          _invStatCache = new Map();
          // Soft delete keeps the PDF file (restorable from the bin).
          softDelete('invoices', r.id);
          toast('Deleted', 'success');
          renderTable();
        }
      }}));
      actions.dataset.nosearch = '1';
      tr.appendChild(actions);
      tr.onclick = () => openPreview(r.id);
      return tr;
    };

    // Build rows into a detached fragment across frames, then attach in a single
    // append. Appending to a live <tbody> chunk-by-chunk forces the browser to
    // re-layout the whole table (table-layout:auto) on every chunk — O(n²) reflow
    // that froze the view with large datasets. One final append = one reflow.
    const frag = document.createDocumentFragment();
    const renderChunk = () => {
      if (token !== _invRenderToken) return;
      const end = Math.min(idx + 120, rows.length);
      for (; idx < end; idx++) frag.appendChild(buildRow(rows[idx]));
      if (idx < rows.length) {
        requestAnimationFrame(renderChunk);
      } else {
        tb.appendChild(frag);
        // A row the search hides is never left selected, so bulk delete and
        // ZIP act only on what is on screen.
        followSearch = () => {
          for (const [id, { chk, tr }] of chkById) {
            if (tr.style.display === 'none' && selected.delete(id)) chk.checked = false;
          }
          syncSelectAll();
          syncBulkActions();
        };
        // Rows landing in a later frame go into the already-attached <tbody>,
        // which attachSortFilter's observer doesn't watch — re-apply the
        // saved sort, search and paging to them.
        if (rows.length > 120) sortFilter.refresh();
        selectAllChk.onchange = () => {
          const on = selectAllChk.checked;
          selected.clear();
          rowChks.forEach(c => { c.checked = false; });
          if (on) for (const [id, { chk }] of matching()) { chk.checked = true; selected.add(id); }
          syncSelectAll();
          syncBulkActions();
        };
      }
    };
    renderChunk();
  };
  rebuildFilters();
  requestAnimationFrame(() => renderTable());
  return { element: wrap, update: () => { _invStatCache = new Map(); rebuildFilters(); renderTable(); } };
}




// Maps an owner key to their default stream.
// 'you' / Giorgos = Customer Success; 'rita' / Rita = Marketing Services.
function ownerStream(ownerKey) {
  const map = { you: 'customer_success', rita: 'marketing_services' };
  if (map[ownerKey]) return map[ownerKey];
  // Also handle people-record IDs by checking their legacyKey
  const person = (state.db.people || []).find(p => (p.legacyKey || p.id) === ownerKey && !p.deletedAt);
  if (person?.legacyKey) return map[person.legacyKey] || null;
  return null;
}

function sanitizeClientName(name) {
  return String(name).replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 20) || 'CLIENT';
}

function nextInvoiceSequence(year, excludeId) {
  // Scans ALL invoices for the year, including soft-deleted ones — otherwise
  // deleting the highest-numbered invoice of a year would let its number be
  // reissued (a duplicate legal invoice number).
  return nextSequence((state.db.invoices || [])
    .filter(inv => inv.id !== excludeId && (inv.issueDate || '').startsWith(year) && inv.number)
    .map(inv => inv.number), year);
}

// Whether an invoice number is already used. Purely numeric numbers are
// per-year sequences (scoped to `year`); others must be globally unique.
// Soft-deleted invoices still hold their number (it may already have gone out
// on a PDF), matching nextInvoiceSequence above — only deleted DRAFTS free it.
export function invoiceNumberTaken(number, year, excludeId = null) {
  if (!number) return false;
  const numeric = /^\d+$/.test(number) || CREDIT_NUMBER.test(number);
  return (state.db.invoices || []).some(i =>
    i.id !== excludeId && i.number === number &&
    !(i.deletedAt && i.status === 'draft') &&
    (!numeric || (i.issueDate || '').startsWith(year))
  );
}

// Numbers used by more than one live invoice (same year for numeric ones).
// The next number is only "highest local + 1", so two devices issuing
// offline can both pick the same one — this surfaces that after they sync.
export function findDuplicateInvoiceNumbers() {
  const seen = new Map();
  for (const i of listActive('invoices')) {
    if (!i.number || i.status === 'draft') continue;
    const key = /^\d+$/.test(i.number) || CREDIT_NUMBER.test(i.number) ? `${(i.issueDate || '').slice(0, 4)}|${i.number}` : `*|${i.number}`;
    const arr = seen.get(key) || [];
    arr.push(i);
    seen.set(key, arr);
  }
  return [...seen.values()].filter(a => a.length > 1);
}

// ============ BUILDER ============
// `existing` is an invoice to edit (or a pre-built draft that already carries
// its own id, e.g. from time-off). To start a NEW invoice with some fields
// pre-filled, pass `null` and `{ defaults: { clientId, ... } }`.
export function openBuilder(existing, { onSaved, defaults = null } = {}) {
  if (isCreditNote(existing)) { openCreditNote(existing, byId('invoices', existing.creditOfId), { onSaved }); return; }
  const clients = listActive('clients');
  if (clients.length === 0) { toast('Add a client first', 'warning'); return; }

  // Defensive: an "existing" object without an id is really a set of defaults
  // for a new invoice. Treating it as existing used to save an invoice with no
  // id, and every later such save overwrote the previous one via upsert.
  if (existing && !existing.id) {
    defaults = { ...existing, ...(defaults || {}) };
    existing = null;
  }

  const round2 = v => Math.round((Number(v) || 0) * 100) / 100;
  const baseClient = (defaults?.clientId && clients.find(c => c.id === defaults.clientId)) || clients[0];
  const inv = existing ? { ...existing, lineItems: existing.lineItems?.map(l => ({ ...l, total: round2(l.total), rate: round2(l.rate) })) || [] } : {
    number: '',
    owner: baseClient.owner,
    issueDate: today(),
    dueDate: addDays(today(), 30),
    stream: baseClient.stream,
    currency: baseClient.currency,
    status: 'draft',
    subtotal: 0, taxRate: 0, tax: 0, total: 0, notes: '',
    ...(defaults || {}),
    lineItems: (defaults?.lineItems || []).map(l => ({ ...l })),
    // Always a fresh id and a client that exists in the dropdown.
    id: newId('inv'),
    clientId: baseClient.id,
  };

  const body = el('div', {});
  const clientS = select(clients.map(c => ({ value: c.id, label: c.name })), inv.clientId);
  const numberI = input({ value: inv.number, placeholder: '' });
  const issueI = input({ type: 'date', value: inv.issueDate });
  const dueI = input({ type: 'date', value: inv.dueDate });
  const statusS = select(Object.keys(INVOICE_STATUSES), inv.status);
  const ownerS = select(getPeopleOwners(), inv.owner);
  const currencyS = select(CURRENCIES, inv.currency);
  const taxI = input({ type: 'number', value: inv.taxRate, min: 0, max: 100, step: 0.1 });
  const notesT = textarea({ placeholder: 'Notes / payment terms' });
  notesT.value = inv.notes || '';

  const namePreviewEl = el('div', { style: 'font-size:11px;color:var(--text-muted);padding:2px 0 10px' });

  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Client', clientS), formRow('Owner', ownerS)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Invoice No', numberI), formRow('Status', statusS)));
  body.appendChild(namePreviewEl);
  // An issued invoice keeps its details; correcting them is a deliberate tick.
  const refreshI = el('input', { type: 'checkbox' });
  if (existing?.issuedTo || existing?.issuedBy) {
    body.appendChild(el('label', { style: 'display:flex;gap:8px;align-items:center;font-size:13px;margin-bottom:10px' },
      refreshI, 'Replace the client and business details on this issued invoice with the current ones'));
  }
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Issue Date', issueI), formRow('Due Date', dueI)));
  // Paid date — when the money came in (cash-flow views use it; tax/P&L stay
  // on the issue date). Shown only while the status is Paid; switching to
  // Paid pre-fills today. A legacy paid invoice without one keeps using its
  // issue date until a date is entered here.
  const paidI = input({ type: 'date', value: inv.status === 'paid' ? (inv.paidDate || '') : '' });
  const paidRow = el('div', { class: 'form-row horizontal' }, formRow('Paid Date', paidI));
  const syncPaidRow = () => { paidRow.style.display = statusS.value === 'paid' ? '' : 'none'; };
  statusS.addEventListener('change', () => { if (statusS.value === 'paid' && !paidI.value) paidI.value = today(); syncPaidRow(); });
  syncPaidRow();
  body.appendChild(paidRow);
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Currency', currencyS), formRow('Tax %', taxI)));

  // Line items editor
  const linesWrap = el('div', { class: 'card', style: 'background:var(--bg);padding:14px;margin-bottom:14px' });
  linesWrap.appendChild(el('div', { class: 'card-title mb-8' }, 'Line Items'));
  const linesList = el('div', { class: 'line-items' });
  linesWrap.appendChild(linesList);

  const addServiceSel = select([{ value: '', label: 'Add service...' }, ...listActive('services').map(s => ({ value: s.id, label: `${s.name} (${formatMoney(s.defaultRate, s.currency, { maxFrac: 0 })}/${s.unit})` }))], '');
  const addCustomBtn = button('+ Custom line', { onClick: () => addLine({ description: '', quantity: 1, unit: 'project', rate: 0, total: 0 }) });
  const addBar = el('div', { class: 'flex gap-8' });
  addBar.appendChild(addServiceSel);
  addBar.appendChild(addCustomBtn);
  linesWrap.appendChild(addBar);
  addServiceSel.onchange = () => {
    const svc = byId('services', addServiceSel.value);
    if (svc) {
      addLine({ serviceId: svc.id, description: svc.name, quantity: 1, unit: svc.unit, rate: svc.defaultRate, total: svc.defaultRate });
    }
    addServiceSel.value = '';
  };

  const totalsDiv = el('div', { class: 'flex-col gap-4', style: 'margin-top:12px;padding-top:12px;border-top:1px solid var(--border);font-size:13px' });
  linesWrap.appendChild(totalsDiv);

  body.appendChild(linesWrap);
  body.appendChild(formRow('Notes', notesT));

  function recalcLine(li) {
    li.total = Math.round((Number(li.quantity) || 0) * (Number(li.rate) || 0) * 100) / 100;
  }
  function recalcInvoice() {
    const subtotal = Math.round(inv.lineItems.reduce((s, l) => s + (Number(l.total) || 0), 0) * 100) / 100;
    const taxRate  = Number(taxI.value) || 0;
    const tax      = Math.round(subtotal * (taxRate / 100) * 100) / 100;
    const total    = Math.round((subtotal + tax) * 100) / 100;
    inv.subtotal = subtotal;
    inv.tax = tax;
    inv.total = total;
    inv.taxRate = taxRate;
    totalsDiv.innerHTML = '';
    const cur = currencyS.value;
    totalsDiv.append(
      rowKV('Subtotal', formatMoney(subtotal, cur)),
      rowKV(`Tax (${taxRate}%)`, formatMoney(tax, cur)),
      rowKV('Total', formatMoney(total, cur), true)
    );
  }
  function rowKV(k, v, bold) {
    return el('div', { class: 'flex justify-between', style: bold ? 'font-weight:700;font-size:15px;margin-top:6px' : '' },
      el('span', { class: 'muted' }, k),
      el('span', { class: 'num' }, v)
    );
  }

  function addLine(data) {
    const line = { id: newId('li'), ...data };
    inv.lineItems.push(line);
    drawLines();
  }
  function removeLine(idx) {
    inv.lineItems.splice(idx, 1);
    drawLines();
  }
  function drawLines() {
    linesList.innerHTML = '';
    linesList.appendChild(el('div', { class: 'line-item-row header' },
      el('div', {}, 'Description'), el('div', {}, 'Qty'), el('div', {}, 'Unit'), el('div', { class: 'right' }, 'Rate / Total'), el('div', {})
    ));
    inv.lineItems.forEach((li, idx) => {
      const descI = input({ value: li.description, placeholder: 'Description' });
      const qtyI = input({ type: 'number', value: li.quantity, min: 0, step: 0.25 });
      const unitS = select(Object.entries(SERVICE_UNITS).map(([v, l]) => ({ value: v, label: l })), li.unit || 'project');
      const rateI = input({ type: 'number', value: li.rate, min: 0, step: 0.01 });
      const totalSpan = el('div', { class: 'num right' }, formatMoney(li.total, currencyS.value));
      const delBtn = button('\u00d7', { variant: 'sm ghost', onClick: () => removeLine(idx) });

      [descI, qtyI, rateI, unitS].forEach(inp => {
        inp.oninput = inp.onchange = () => {
          li.description = descI.value;
          li.quantity = Number(qtyI.value) || 0;
          li.unit = unitS.value;
          // Round to 2 decimals at input time so the stored rate always matches
          // what's displayed (formatMoney rounds to 2dp) — otherwise a hand-typed
          // rate like 33.333 could total correctly (33.333*3=100.00) while the
          // printed rate (33.33) looks like it doesn't multiply out to the total.
          li.rate = Math.round((Number(rateI.value) || 0) * 100) / 100;
          recalcLine(li);
          totalSpan.textContent = formatMoney(li.total, currencyS.value);
          recalcInvoice();
        };
      });

      const row = el('div', { class: 'line-item-row' },
        descI, qtyI, unitS,
        el('div', { class: 'right', style: 'display:flex;flex-direction:column;gap:2px' },
          rateI,
          totalSpan
        ),
        delBtn
      );
      linesList.appendChild(row);
    });
    recalcInvoice();
  }

  function refreshNumberHint() {
    if (existing || numberI.value.trim()) return;
    const year = (issueI.value || today()).slice(0, 4);
    const date = issueI.value || today();
    const dateFmt = date.split('-').reverse().join('');
    const client = byId('clients', clientS.value);
    const clientPart = client ? sanitizeClientName(client.name) : 'Client';
    const seq = nextInvoiceSequence(year);
    numberI.placeholder = `Auto: ${seq}`;
  }

  clientS.onchange = () => {
    const c = byId('clients', clientS.value);
    if (c) { ownerS.value = c.owner; currencyS.value = c.currency; drawLines(); }
    refreshNumberHint();
    updateNamePreview();
  };
  ownerS.onchange = () => { refreshNumberHint(); updateNamePreview(); };
  issueI.onchange = refreshNumberHint;
  numberI.oninput = () => { if (!numberI.value.trim()) refreshNumberHint(); else numberI.placeholder = ''; };
  currencyS.onchange = () => drawLines();
  taxI.oninput = recalcInvoice;

  refreshNumberHint();
  drawLines();

  function updateNamePreview() {
    const numVal = numberI.value.trim();
    const num = numVal || String(nextInvoiceSequence((issueI.value || today()).slice(0, 4)));
    if (!/^\d+$/.test(num)) {
      namePreviewEl.textContent = `Invoice Name: ${num}`;
    } else {
      const client = byId('clients', clientS.value);
      const clientPart = client ? (client.billingCode || sanitizeClientName(client.name)) : 'CLIENT';
      const [y2, m2, d2] = (issueI.value || today()).split('-');
      const dateFmt = `${d2 || ''}${m2 || ''}${(y2 || '').slice(2)}`;
      namePreviewEl.textContent = `Invoice Name: ${num}_${clientPart}_${dateFmt}`;
    }
  }
  [numberI, clientS, issueI].forEach(f => {
    f.addEventListener('input', updateNamePreview);
    f.addEventListener('change', updateNamePreview);
  });
  updateNamePreview();

  const preview = button('Preview', { onClick: () => {
    // Snapshot current form state so preview matches what would be saved
    recalcInvoice();
    const snap = {
      ...inv,
      clientId:  clientS.value,
      owner:     ownerS.value,
      currency:  currencyS.value,
      issueDate: issueI.value,
      dueDate:   dueI.value,
      status:    statusS.value,
      notes:     notesT.value,
      number:    numberI.value.trim() || String(nextInvoiceSequence((issueI.value || today()).slice(0, 4), inv.id))
    };
    if (refreshI.checked || (existing && clientS.value !== existing.clientId)) delete snap.issuedTo;
    if (refreshI.checked) delete snap.issuedBy;
    previewInvoice(snap, clientS.value);
  }});
  const save = button('Save Invoice', { variant: 'primary', onClick: async () => {
    if (inv.lineItems.length === 0) { toast('Add at least one line item', 'danger'); return; }
    if (inv.lineItems.some(l => (Number(l.quantity) || 0) < 0 || (Number(l.rate) || 0) < 0)) {
      toast('Line item quantity and rate cannot be negative', 'danger'); return;
    }
    // Numbering is per issue year — with no issue date the "year" was empty
    // and the next number was taken across every year.
    if (!issueI.value) { toast('Issue date is required', 'danger'); return; }
    if (issueI.value && dueI.value && dueI.value < issueI.value) { toast('Due date cannot be before the issue date', 'danger'); return; }
    inv.clientId = clientS.value;
    inv.owner = ownerS.value;
    inv.currency = currencyS.value;
    inv.issueDate = issueI.value;
    inv.dueDate = dueI.value;
    inv.status = statusS.value;
    if (inv.status === 'paid' && paidI.value) inv.paidDate = paidI.value;
    else if (inv.status !== 'paid') delete inv.paidDate;
    inv.stream = ownerStream(inv.owner) || byId('clients', inv.clientId)?.stream || inv.stream;
    inv.notes = notesT.value;
    if (!numberI.value.trim()) {
      const year = inv.issueDate.slice(0, 4);
      const seq = nextInvoiceSequence(year, inv.id);
      const candidate = `${seq}`;
      // Uniqueness check scoped to the same year (sequence is already per-year)
      if (invoiceNumberTaken(candidate, year, inv.id)) {
        toast(`Auto-generated number ${candidate} conflicts with an existing invoice in ${year}`, 'danger');
        return;
      }
      inv.number = candidate;
    } else {
      inv.number = numberI.value.trim();
      const year = inv.issueDate.slice(0, 4);
      // For purely numeric numbers, uniqueness is scoped to the same year
      if (invoiceNumberTaken(inv.number, year, inv.id)) {
        toast(`Invoice number ${inv.number} is already in use in ${year}`, 'danger');
        return;
      }
    }
    recalcInvoice();

    // Credit notes already issued against this invoice must still fit it.
    const notes = existing ? creditNotesOf(state.db.invoices, inv.id) : [];
    if (notes.length) {
      if (inv.clientId !== existing.clientId || inv.currency !== existing.currency) {
        toast('This invoice has a credit note, so its client and currency cannot change', 'danger'); return;
      }
      if (inv.status === 'draft') { toast('An invoice with a credit note cannot go back to draft', 'danger'); return; }
      if (inv.total < creditedTotal(state.db.invoices, inv.id) - 0.005) {
        toast('The total cannot be less than what has been credited', 'danger'); return;
      }
    }

    // Set before the PDF is built, so it prints what the record keeps.
    if (!holdsDetails(inv)) { delete inv.issuedTo; delete inv.issuedBy; }
    else {
      if (refreshI.checked || !inv.issuedTo || inv.clientId !== existing?.clientId) {
        inv.issuedTo = issuedClient(byId('clients', inv.clientId));
      }
      if (refreshI.checked || !inv.issuedBy) inv.issuedBy = issuedBusiness(state.db.settings?.business);
    }

    // Generate and upload PDF BEFORE upsert so the doSave debounce doesn't
    // race with the GitHub upload commit (two concurrent commits to the same
    // branch cause GitHub to cancel one of them).
    const pdfUploadStatus = inv.source !== 'pdf_import' ? await uploadInvoicePdf(inv, existing, save) : null;

    // Single upsert — pdfPath/pdfHash are already set if upload succeeded or was skipped
    upsert('invoices', inv);

    if (pdfUploadStatus === 'success') toast(`Invoice ${inv.number || inv.id} was successfully uploaded to the repo.`, 'success', 4000);
    else if (pdfUploadStatus && pdfUploadStatus !== 'unchanged') toast(`Invoice ${inv.number || inv.id} could not be uploaded to the repo.`, 'danger', 6000);
    toast(existing ? 'Invoice updated' : 'Invoice saved', 'success');
    closeModal();
    if (onSaved) setTimeout(onSaved, 220);
    else setTimeout(() => navigate('invoices'), 200);
  }});
  const cancel = button('Cancel', { onClick: closeModal });

  openModal({ title: existing ? 'Edit Invoice' : 'New Invoice', body, footer: [historyButton('invoices', existing), cancel, preview, save].filter(Boolean), large: true });
}

// Builds the PDF and puts it in the repository, setting pdfPath/pdfHash on
// `inv`. Returns 'success', 'unchanged' or what went wrong.
async function uploadInvoicePdf(inv, existing, save) {
  // Encrypted filenames use a random IV, so invoicePdfPath() returns a
  // different path on every call. Reuse the stored path when it still
  // decrypts to this invoice's canonical name — otherwise the unchanged-PDF
  // check below never matches and every save re-uploads (and renames).
  let pdfPath = null;
  if (existing?.pdfPath) {
    try { if (!(await invoiceNeedsPathUpdate({ ...inv, pdfPath: existing.pdfPath }))) pdfPath = existing.pdfPath; }
    catch { /* can't decrypt the stored name here — fall back to a fresh path */ }
  }
  if (!pdfPath) pdfPath = await invoicePdfPath(inv);
  const origText = save.textContent;
  save.disabled = true;
  save.textContent = 'Checking PDF…';
  try {
    const pdfDoc = await generateInvoicePDF(inv);
    const dataUri = pdfDoc.output('datauristring');
    const b64 = dataUri.split(',')[1];
    if (!b64) throw new Error('PDF generation produced empty content');
    const newHash = await sha256Hex(b64);

    if (existing?.pdfPath === pdfPath && existing?.pdfHash === newHash) {
      // Rendered PDF is byte-identical to what's already uploaded — skip
      // the upload + commit, the edit only touched fields the PDF doesn't print.
      inv.pdfPath = pdfPath;
      inv.pdfHash = newHash;
      return 'unchanged';
    }
    save.textContent = 'Uploading PDF…';
    await uploadGithubFileEncrypted(pdfPath, b64, 'Update file');
    // Delete the old file if the path changed (e.g. number, client, or date was edited)
    if (existing?.pdfPath && existing.pdfPath !== pdfPath) {
      try { await deleteGithubFile(existing.pdfPath, null, 'Delete file'); } catch { /* old file already gone */ }
    }
    inv.pdfPath = pdfPath;
    inv.pdfHash = newHash;
    return 'success';
  } catch (err) {
    console.error('Invoice PDF upload failed:', err);
    return err.message || 'unknown error';
  } finally {
    save.disabled = false;
    save.textContent = origText;
  }
}

// ============ CREDIT NOTE ============
// A new note against `original`, or an existing one being edited. Client,
// owner, currency and tax rate come from the invoice; the lines start as its
// lines and can be reduced or removed for a partial credit.
export function openCreditNote(existing, original, { onSaved } = {}) {
  if (!original || original.deletedAt) { toast('The invoice this credit note belongs to was deleted. Restore it first.', 'warning', 6000); return; }
  const mode = existing?.creditMode || (original.status === 'paid' ? 'refund' : 'offset');
  const issueI = input({ type: 'date', value: existing?.issueDate || today() });
  const numberI = input({ value: existing?.number || '', placeholder: '' });
  const statuses = mode === 'refund'
    ? [['draft', 'Draft'], ['sent', 'Refund due'], ['paid', 'Refunded']]
    : [['draft', 'Draft'], ['sent', 'Issued']];
  const startStatus = existing ? (mode === 'offset' && existing.status !== 'draft' ? 'sent' : existing.status) : 'sent';
  const statusS = select(statuses.map(([value, label]) => ({ value, label })), startStatus);
  const paidI = input({ type: 'date', value: existing?.paidDate || today() });
  const paidRow = formRow('Refund Date', paidI);
  const syncPaidRow = () => { paidRow.style.display = mode === 'refund' && statusS.value === 'paid' ? '' : 'none'; };
  statusS.addEventListener('change', syncPaidRow);
  syncPaidRow();
  const reasonT = textarea({ placeholder: 'Why is this credit note issued?' });
  reasonT.value = existing?.notes || '';

  const source = existing ? existing.lineItems : original.lineItems;
  const lines = (source || []).map(l => ({ ...l, quantity: Math.abs(l.quantity), rate: Math.abs(l.rate) }));

  const hint = () => { numberI.placeholder = `Auto: ${nextCreditNumber(state.db.invoices, (issueI.value || today()).slice(0, 4), existing?.id)}`; };
  issueI.addEventListener('change', hint);
  hint();

  const linesList = el('div', {});
  const totalsDiv = el('div', { style: 'margin-top:12px;font-weight:700' });
  const recalc = () => {
    const t = creditTotals(lines, original);
    totalsDiv.textContent = `Credit: ${formatMoney(t.total, original.currency)} (including ${t.taxRate}% tax)`;
  };
  const draw = () => {
    linesList.innerHTML = '';
    lines.forEach((li, idx) => {
      const qtyI = input({ type: 'number', value: li.quantity, min: 0, step: 0.25 });
      const rateI = input({ type: 'number', value: li.rate, min: 0, step: 0.01 });
      qtyI.oninput = () => { li.quantity = Number(qtyI.value) || 0; recalc(); };
      rateI.oninput = () => { li.rate = Number(rateI.value) || 0; recalc(); };
      linesList.appendChild(el('div', { class: 'form-row horizontal', style: 'align-items:flex-end' },
        formRow(li.description || 'Line', qtyI),
        formRow(`Rate (${SERVICE_UNITS[li.unit] || li.unit || 'item'})`, rateI),
        button('\u00d7', { variant: 'sm ghost', onClick: () => { lines.splice(idx, 1); draw(); } })
      ));
    });
    recalc();
  };
  draw();

  const body = el('div', {});
  body.appendChild(el('div', { style: 'margin-bottom:10px;font-size:13px;color:var(--text-muted)' },
    `Credits invoice ${original.number || ''} of ${fmtDate(original.issueDate)}, ${byId('clients', original.clientId)?.name || ''}, ${formatMoney(original.total, original.currency)}. ` +
    (mode === 'refund' ? 'The invoice is paid, so this records money to return.' : 'The invoice is not paid yet, so this lowers what is owed.')));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Credit Note No', numberI), formRow('Status', statusS)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Issue Date', issueI), paidRow));
  body.appendChild(el('div', { class: 'card-title mb-8' }, 'Quantities and rates to credit'));
  body.appendChild(linesList);
  body.appendChild(totalsDiv);
  body.appendChild(formRow('Reason', reasonT));

  // The record as the form stands.
  const snapshot = () => {
    const year = (issueI.value || today()).slice(0, 4);
    const note = {
      ...(existing || { id: newId('inv'), docType: 'credit_note', creditOfId: original.id, creditMode: mode }),
      // The same details as the invoice it corrects.
      issuedTo: existing?.issuedTo || original.issuedTo || issuedClient(byId('clients', original.clientId)),
      issuedBy: existing?.issuedBy || original.issuedBy || issuedBusiness(state.db.settings?.business),
      creditOfNumber: original.number || '',
      creditOfDate: original.issueDate || '',
      number: numberI.value.trim() || nextCreditNumber(state.db.invoices, year, existing?.id),
      clientId: original.clientId,
      owner: original.owner,
      stream: original.stream,
      currency: original.currency,
      issueDate: issueI.value,
      dueDate: '',
      status: statusS.value,
      notes: reasonT.value.trim(),
      ...creditTotals(lines, original)
    };
    if (mode === 'refund' && note.status === 'paid') note.paidDate = paidI.value || today();
    else delete note.paidDate;
    return followOriginal(note, original);
  };

  const preview = button('Preview', { onClick: () => previewInvoice(snapshot(), original.clientId) });
  const save = button('Save Credit Note', { variant: 'primary', onClick: async () => {
    if (!issueI.value) { toast('Issue date is required', 'danger'); return; }
    if (issueI.value < (original.issueDate || '')) { toast('A credit note cannot be dated before its invoice', 'danger'); return; }
    const note = snapshot();
    if (!note.lineItems.length) { toast('Nothing to credit: give at least one line a quantity and rate', 'danger'); return; }
    const already = creditedTotal(state.db.invoices, original.id, note.id);
    const left = Math.round(((Number(original.total) || 0) - already) * 100) / 100;
    if (-note.total > left + 0.005) {
      toast(`You can credit at most ${formatMoney(left, original.currency)} on this invoice`, 'danger'); return;
    }
    if (invoiceNumberTaken(note.number, note.issueDate.slice(0, 4), note.id)) {
      toast(`Number ${note.number} is already in use`, 'danger'); return;
    }
    const status = await uploadInvoicePdf(note, existing, save);
    upsert('invoices', note);
    if (status !== 'success' && status !== 'unchanged') toast(`Credit note ${note.number} could not be uploaded to the repo.`, 'danger', 6000);
    toast(existing ? 'Credit note updated' : 'Credit note saved', 'success');
    closeModal();
    if (onSaved) setTimeout(onSaved, 220);
    else setTimeout(() => navigate('invoices'), 200);
  }});

  openModal({ title: existing ? 'Edit Credit Note' : 'New Credit Note', body, footer: [historyButton('invoices', existing), button('Cancel', { onClick: closeModal }), preview, save].filter(Boolean), large: true });
}

export function openPreview(id) {
  const inv = byId('invoices', id);
  if (!inv) return;
  previewInvoice(inv, inv.clientId);
}

// Cormorant Garamond + DM Sans for the luxury preview — self-hosted
// (@font-face in css/invoice-fonts.css, files in assets/fonts), loaded the
// first time a luxury preview opens. Nothing is fetched from a third party.
function ensureLuxuryFonts() {
  if (document.querySelector('link[data-luxury-fonts]')) return;
  const lnk = document.createElement('link');
  lnk.rel = 'stylesheet';
  lnk.href = `css/invoice-fonts.css${window._appV ? `?v=${window._appV}` : ''}`;
  lnk.dataset.luxuryFonts = '1';
  document.head.appendChild(lnk);
}

function renderLuxuryPreview(inv, client, biz) {
  const credit = isCreditNote(inv);
  const subLine = [
    biz.legalSuffix || '',
    biz.registrationNumber ? `Reg ${biz.registrationNumber}` : '',
  ].filter(Boolean).join(' · ');

  const bizDetails = [
    biz.vatNumber ? `VAT: ${biz.vatNumber}` : '',
    biz.address || '',
  ].filter(Boolean);

  const billLines = [
    client.name || '',
    ...(client.address || '').split(/\n|,/).map(s => s.trim()).filter(Boolean),
    client.email || '',
    client.vatNumber ? `VAT: ${client.vatNumber}` : '',
    client.registrationNumber ? `Reg: ${client.registrationNumber}` : '',
  ].filter(Boolean);

  const items = (inv.lineItems || []).map((li, i, arr) => {
    const isLast = i === arr.length - 1;
    const parts  = (li.description || '').split('\n');
    const main   = escape(parts[0] || '');
    const sub    = parts.slice(1).join(' ').trim();
    const subHtml = sub ? `<span class="lux-sub">${escape(sub)}</span>` : '';
    return `<tr class="${isLast ? 'lux-last' : ''}">
      <td>${main}${subHtml}</td>
      <td>${escape(`${li.quantity} ${li.unit || ''}`.trim())}</td>
      <td>${escape(formatMoney(li.rate, inv.currency))}</td>
      <td class="lux-right">${escape(formatMoney(li.total, inv.currency))}</td>
    </tr>`;
  }).join('');

  const footerFields = [
    biz.iban  && { label: 'IBAN',  value: biz.iban },
    biz.bic   && { label: 'BIC',   value: biz.bic },
    biz.swift && biz.swift !== biz.bic && { label: 'SWIFT', value: biz.swift },
  ].filter(Boolean);

  const footerHtml = footerFields.map(f => `
    <div class="lux-item">
      <div class="lux-label">${escape(f.label)}</div>
      <div class="lux-value">${escape(f.value)}</div>
    </div>`).join('');

  return `
    <style>
      .lux-page{background:#faf7f2;max-width:800px;margin:0 auto;padding:60px 56px;position:relative;min-height:1123px;font-size:16px;color:#2a2118;box-sizing:border-box}
      .lux-page *,.lux-page *::before,.lux-page *::after{box-sizing:border-box}
      .lux-page::before{content:"";position:absolute;inset:0 0 auto 0;height:4px;background:#b8935a}
      .lux-header{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:32px}
      .lux-company{font:600 21px/1 "Cormorant Garamond",serif;letter-spacing:.04em;white-space:nowrap}
      .lux-company-sub{margin-top:3px;font:400 11px/1 "DM Sans",sans-serif;letter-spacing:.2em;text-transform:uppercase;color:#b8935a}
      .lux-invoice-block{text-align:right}
      .lux-invoice-word{font:italic 300 36px/1 "Cormorant Garamond",serif;color:#b8935a}
      .lux-invoice-num{font:600 72px/1 "Cormorant Garamond",serif;letter-spacing:-.02em;color:#e8d9b8;margin-top:-8px}
      .lux-biz-details{margin-top:4px;font:400 10px/1.6 "DM Sans",sans-serif;color:#999}
      .lux-rule{border:0;border-top:.5px solid #d6c9b0;margin:0 0 44px 0}
      .lux-meta{display:grid;grid-template-columns:1fr 1fr 1fr;gap:24px;margin-bottom:36px}
      .lux-meta .lux-label{margin-bottom:6px;font:400 10px/1 "DM Sans",sans-serif;letter-spacing:.18em;text-transform:uppercase;color:#b8935a}
      .lux-meta .lux-value{font:400 14px/1.5 "Cormorant Garamond",serif;color:#2a2118;overflow-wrap:break-word;word-break:break-word}
      table.lux-items{width:100%;border-collapse:collapse}
      table.lux-items th{text-align:left;padding:9px 0;border-bottom:.5px solid #d6c9b0;font:400 10px/1 "DM Sans",sans-serif;letter-spacing:.16em;text-transform:uppercase;color:#b8935a}
      table.lux-items th.lux-right,table.lux-items td.lux-right{text-align:right}
      table.lux-items td{padding:16px 0;border-bottom:.5px solid #ede6d6;font:400 15px/1.2 "Cormorant Garamond",serif;vertical-align:middle}
      table.lux-items tr.lux-last td{border-bottom:0}
      table.lux-items .lux-sub{display:block;margin-top:2px;font:italic 400 12px/1 "Cormorant Garamond",serif;color:#b8935a}
      .lux-totals-wrap{display:flex;justify-content:flex-end;margin-top:18px}
      .lux-totals{width:230px;border-top:.5px solid #d6c9b0;padding-top:14px}
      .lux-totals .lux-row{display:flex;justify-content:space-between;align-items:baseline;padding:4px 0;font:400 12px/1 "DM Sans",sans-serif;color:#999}
      .lux-totals .lux-row.lux-total{font:400 21px/1 "Cormorant Garamond",serif;color:#b8935a;border-top:.5px solid #d6c9b0;margin-top:6px;padding-top:12px}
      .lux-footer{display:flex;gap:32px;margin-top:40px;padding-top:18px;border-top:.5px solid #d6c9b0}
      .lux-footer .lux-label{margin-bottom:4px;font:400 10px/1 "DM Sans",sans-serif;letter-spacing:.16em;text-transform:uppercase;color:#b8935a}
      .lux-footer .lux-value{font:400 12px/1.2 "DM Sans",sans-serif;color:#888}
    </style>
    <div class="lux-page">
      <div class="lux-header">
        <div>
          <div class="lux-company">${escape(biz.name || 'Your Company')}</div>
          ${subLine ? `<div class="lux-company-sub">${escape(subLine)}</div>` : ''}
          ${bizDetails.length ? `<div class="lux-biz-details">${bizDetails.map(escape).join('<br>')}</div>` : ''}
        </div>
        <div class="lux-invoice-block">
          <div class="lux-invoice-word">${credit ? 'Credit Note' : 'Invoice'}</div>
          <div class="lux-invoice-num">#${escape(inv.number || 'DRAFT')}</div>
        </div>
      </div>
      <hr class="lux-rule">
      <div class="lux-meta">
        <div>
          <div class="lux-label">Billed to</div>
          <div class="lux-value">${billLines.map(escape).join('<br>')}</div>
        </div>
        <div>
          <div class="lux-label">Issued</div>
          <div class="lux-value">${escape(fmtDate(inv.issueDate))}</div>
        </div>
        <div>
          <div class="lux-label">${credit ? 'Credits invoice' : 'Due'}</div>
          <div class="lux-value">${escape(credit ? `${inv.creditOfNumber} · ${fmtDate(inv.creditOfDate)}` : fmtDate(inv.dueDate))}</div>
        </div>
      </div>
      <table class="lux-items">
        <thead>
          <tr>
            <th>Description</th><th>Qty</th><th>Rate</th><th class="lux-right">Amount</th>
          </tr>
        </thead>
        <tbody>${items}</tbody>
      </table>
      <div class="lux-totals-wrap">
        <div class="lux-totals">
          <div class="lux-row"><span>Subtotal</span><span>${escape(formatMoney(inv.subtotal, inv.currency))}</span></div>
          <div class="lux-row"><span>Tax (${escape(inv.taxRate || 0)}%)</span><span>${escape(formatMoney(inv.tax || 0, inv.currency))}</span></div>
          <div class="lux-row lux-total"><span>Total</span><span>${escape(formatMoney(inv.total, inv.currency))}</span></div>
        </div>
      </div>
      ${credit && inv.notes ? `<div style="margin-top:24px;font-size:13px">Reason: ${escape(inv.notes)}</div>` : ''}
      ${footerFields.length && !credit ? `<footer class="lux-footer">${footerHtml}</footer>` : ''}
    </div>`;
}

function previewInvoice(record, clientId) {
  const credit = isCreditNote(record);
  const inv    = credit ? printable(record) : record;
  const client = clientOf(record, byId('clients', clientId));
  const issuedBy = businessOf(record, state.db.settings?.business);
  const biz    = credit ? { ...issuedBy, iban: '', bic: '', swift: '' } : issuedBy;
  const tpl    = state.db.settings?.business?.invoiceTemplate || 'standard';
  const body   = el('div', {});
  const preview = el('div', { class: 'invoice-preview' });

  if (tpl === 'luxury') {
    ensureLuxuryFonts();
    preview.innerHTML = renderLuxuryPreview(inv, client, biz);
  } else {
    preview.innerHTML = `
    <div class="inv-hdr">
      <div>
        <h1>${credit ? 'CREDIT NOTE' : 'INVOICE'}</h1>
        <div class="inv-party">
          <strong>${escape(biz.name || 'Your Business')}</strong><br>
          ${escape(biz.address || '')}<br>
          ${biz.registrationNumber ? 'Reg: ' + escape(biz.registrationNumber) + '<br>' : ''}
          ${biz.vatNumber ? 'VAT: ' + escape(biz.vatNumber) + '<br>' : ''}
          ${biz.iban  ? 'IBAN: '  + escape(biz.iban)  + '<br>' : ''}
          ${biz.bic   ? 'BIC: '   + escape(biz.bic)   + '<br>' : ''}
          ${biz.swift && biz.swift !== biz.bic ? 'SWIFT: ' + escape(biz.swift) + '<br>' : ''}
        </div>
      </div>
      <div class="inv-meta">
        <div style="font-size:16px;font-weight:700;margin-bottom:12px">${escape(inv.number || 'DRAFT')}</div>
        Issued: ${escape(fmtDate(inv.issueDate))}<br>
        ${credit ? `Credits invoice ${escape(inv.creditOfNumber)} of ${escape(fmtDate(inv.creditOfDate))}` : `Due: ${escape(fmtDate(inv.dueDate))}`}<br>
        <br>
        <strong>BILL TO:</strong><br>
        ${escape(client.name || '')}<br>
        ${client.address ? escape(client.address) + '<br>' : ''}
        ${client.email ? escape(client.email) + '<br>' : ''}
        ${client.vatNumber ? 'VAT: ' + escape(client.vatNumber) + '<br>' : ''}
        ${client.registrationNumber ? 'Reg: ' + escape(client.registrationNumber) : ''}
      </div>
    </div>
    <table>
      <thead><tr><th>Description</th><th style="width:60px">Qty</th><th style="width:60px">Unit</th><th style="width:100px;text-align:right">Rate</th><th style="width:100px;text-align:right">Total</th></tr></thead>
      <tbody>
        ${(inv.lineItems || []).map(li => `
          <tr>
            <td>${escape(li.description)}</td>
            <td>${escape(li.quantity)}</td>
            <td>${escape(li.unit || '')}</td>
            <td style="text-align:right">${escape(formatMoney(li.rate, inv.currency))}</td>
            <td style="text-align:right">${escape(formatMoney(li.total, inv.currency))}</td>
          </tr>`).join('')}
      </tbody>
    </table>
    <div class="totals">
      <div class="totals-row"><span>Subtotal</span><span>${escape(formatMoney(inv.subtotal, inv.currency))}</span></div>
      <div class="totals-row"><span>Tax (${escape(inv.taxRate || 0)}%)</span><span>${escape(formatMoney(inv.tax || 0, inv.currency))}</span></div>
      <div class="totals-row total"><span>Total</span><span>${escape(formatMoney(inv.total, inv.currency))}</span></div>
    </div>
    ${inv.notes ? `<div style="margin-top:32px;padding-top:16px;border-top:1px solid #eee;font-size:12px;color:#666">${escape(inv.notes)}</div>` : ''}
  `;
  }
  body.appendChild(preview);

  // PDF attachment section (only for imported invoices)
  if (inv.source === 'pdf_import') {
    const hasFile = inv.pdfPath || inv.pdfData;
    const attachWrap = el('div', { style: 'margin-top:16px;padding:12px;background:var(--bg-elev-2);border-radius:var(--radius-sm);display:flex;gap:8px;align-items:center;flex-wrap:wrap' });
    const attachLabel = el('span', { style: 'font-size:13px;color:var(--text-muted);flex:1' },
      hasFile
        ? (inv.pdfPath ? `Attached: ${inv.pdfPath}` : 'Attached: embedded PDF (legacy)')
        : 'No PDF attached'
    );
    attachWrap.appendChild(attachLabel);

    if (hasFile) {
      attachWrap.appendChild(button('View PDF', { variant: 'sm', onClick: () => { closeModal(); setTimeout(() => openPDFViewer(inv), 200); } }));
      attachWrap.appendChild(button('Download', { variant: 'sm', onClick: () => downloadOriginalPDF(inv) }));
    }

    // Replace / upload button
    const replaceInput = el('input', { type: 'file', accept: '.pdf', style: 'display:none' });
    replaceInput.onchange = async () => {
      const file = replaceInput.files?.[0];
      if (!file) return;
      const replBtn = attachWrap.querySelector('.btn-replace');
      if (replBtn) { replBtn.disabled = true; replBtn.textContent = 'Uploading…'; }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        // Upload the new file FIRST — deleting the old one up front meant a
        // failed upload left the invoice with no PDF at all.
        const newPath = await invoicePdfPath(inv);
        await uploadGithubBytesEncrypted(newPath, bytes, 'Update file');
        const oldPath = inv.pdfPath;
        const updated = { ...inv, pdfPath: newPath };
        delete updated.pdfData;
        upsert('invoices', updated);
        // Only now remove the old file, and never when the upload just
        // overwrote it in place (same path).
        if (oldPath && oldPath !== newPath) {
          try { await deleteGithubFile(oldPath, null, 'Delete file'); } catch { /* ignore */ }
        }
        toast('PDF replaced', 'success');
        closeModal();
      } catch (err) {
        toast(`Upload failed: ${err.message}`, 'danger');
      }
      if (replBtn) { replBtn.disabled = false; replBtn.textContent = hasFile ? 'Replace PDF' : 'Attach PDF'; }
    };
    const replBtn = button(hasFile ? 'Replace PDF' : 'Attach PDF', { variant: 'sm ghost' });
    replBtn.className += ' btn-replace';
    replBtn.onclick = () => replaceInput.click();
    attachWrap.appendChild(replaceInput);
    attachWrap.appendChild(replBtn);

    // Delete PDF button (only when a file is attached)
    if (hasFile) {
      const delPdfBtn = button('Remove PDF', { variant: 'sm ghost' });
      delPdfBtn.onclick = async () => {
        const ok = await confirmDialog('Remove the attached PDF from this invoice?', { danger: true, okLabel: 'Remove' });
        if (!ok) return;
        if (inv.pdfPath) {
          try { await deleteGithubFile(inv.pdfPath, null, 'Delete file'); } catch { /* ignore */ }
        }
        const updated = { ...inv };
        delete updated.pdfPath;
        delete updated.pdfData;
        upsert('invoices', updated);
        toast('PDF removed', 'success');
        closeModal();
      };
      attachWrap.appendChild(delPdfBtn);
    }
    body.appendChild(attachWrap);
  }

  const pdfBtn = button('Download PDF', { variant: 'primary', onClick: () => {
    if (inv.source === 'pdf_import' && (inv.pdfPath || inv.pdfData)) downloadOriginalPDF(inv); else downloadInvoicePDF(record, `${invoicePdfCanonicalName(record)}.pdf`);
  }});
  // Stacked: previewing from the invoice builder must not throw the invoice away.
  const closeBtn = button('Close', { onClick: () => previewModal.close() });
  const previewModal = openModal({ title: `${credit ? 'Credit note' : 'Invoice'} ${inv.number || 'Preview'}`, body, footer: [closeBtn, pdfBtn], large: true, stacked: true });
}

function escape(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ===== PDF Import =====
function openPDFImport() {
  const clients = listActive('clients');
  const body = el('div', {});
  const streamS = select([
    { value: 'customer_success',   label: 'Customer Success' },
    { value: 'marketing_services', label: 'Marketing Services' }
  ], 'customer_success');
  const clientS = select([{ value: '', label: '— No client —' }, ...clients.map(c => ({ value: c.id, label: c.name }))], clients[0]?.id || '');
  const fileI = el('input', { type: 'file', accept: '.pdf', class: 'input' });

  // Meta row — hidden until a file is chosen
  const metaWrap = el('div', { style: 'display:none;gap:12px;flex-wrap:wrap;margin-bottom:4px' });
  const dateI    = el('input', { type: 'date', class: 'input', value: today() });
  const dueDateI = el('input', { type: 'date', class: 'input', value: addDays(today(), 30) });
  const numI     = el('input', { type: 'text', class: 'input', placeholder: 'e.g. INV-001', style: 'width:180px' });
  // Status defaults to 'paid' to preserve prior hardcoded behavior for anyone
  // who doesn't change it. Options/labels match the regular invoice builder.
  const statusS  = select([
    { value: 'paid',  label: INVOICE_STATUSES.paid.label },
    { value: 'sent',  label: INVOICE_STATUSES.sent.label },
    { value: 'draft', label: INVOICE_STATUSES.draft.label }
  ], 'paid');
  // Currency of the imported invoice — defaults to the client's (it used to be
  // hard-coded to EUR, so a HUF 400,000 invoice was stored as €400,000).
  const clientCur = () => byId('clients', clientS.value)?.currency || 'EUR';
  const currencyS = select(CURRENCIES, clientCur());
  clientS.addEventListener('change', () => { currencyS.value = clientCur(); });
  metaWrap.appendChild(formRow('Invoice Date', dateI));
  metaWrap.appendChild(formRow('Due Date', dueDateI));
  metaWrap.appendChild(formRow('Invoice #', numI));
  metaWrap.appendChild(formRow('Currency', currencyS));
  metaWrap.appendChild(formRow('Status', statusS));

  const preview = el('div', { style: 'margin-top:12px;font-size:13px;min-height:20px' });

  body.appendChild(formRow('Stream', streamS));
  body.appendChild(formRow('Client', clientS));
  body.appendChild(formRow('PDF File', fileI));
  body.appendChild(el('div', { style: 'margin-top:12px' }, metaWrap));
  body.appendChild(preview);

  let parsed = null;
  let manualItems = [];

  const manualList = el('div', {});
  const renderManualList = () => {
    manualList.innerHTML = '';
    if (manualItems.length === 0) return;
    const tw = el('div', { class: 'table-wrap' });
    const t = el('table', { class: 'table' });
    t.innerHTML = '<thead><tr><th>Description</th><th class="right">Qty</th><th class="right">Rate</th><th class="right">Total</th><th></th></tr></thead>';
    const tb = el('tbody');
    manualItems.forEach((item, idx) => {
      const tr = el('tr');
      tr.appendChild(el('td', {}, item.description));
      tr.appendChild(el('td', { class: 'right num' }, String(item.quantity)));
      tr.appendChild(el('td', { class: 'right num' }, `€ ${item.rate.toFixed(2)}`));
      tr.appendChild(el('td', { class: 'right num' }, `€ ${item.total.toFixed(2)}`));
      const rm = el('button', { class: 'btn', style: 'padding:2px 8px;font-size:11px' }, '×');
      rm.onclick = () => { manualItems.splice(idx, 1); renderManualList(); };
      tr.appendChild(el('td', { style: 'width:32px;text-align:center' }, rm));
      tb.appendChild(tr);
    });
    t.appendChild(tb); tw.appendChild(t);
    manualList.appendChild(tw);
  };

  const showManualEntry = (rawLines, statusMsg) => {
    preview.innerHTML = '';
    const msg = statusMsg ||
      (rawLines.length > 0
        ? 'Auto-parse found no items — enter them manually using the extracted text as reference:'
        : 'Could not extract text from this PDF. Fill in the line items below and click Import:');
    preview.appendChild(el('div', { style: 'color:var(--warning,#f59e0b);font-size:12px;margin-bottom:6px' }, msg));

    if (rawLines.length > 0) {
      const pre = el('pre', { style: 'font-size:11px;color:var(--text-muted);white-space:pre-wrap;max-height:120px;overflow:auto;background:var(--bg-elev-2);padding:8px;border-radius:4px;margin-bottom:12px' });
      pre.textContent = rawLines.slice(0, 60).join('\n');
      preview.appendChild(pre);
    }

    const descI = el('input', { type: 'text', class: 'input', placeholder: 'Service description', style: 'min-width:200px' });
    const qtyI = el('input', { type: 'number', class: 'input', value: '1', style: 'width:64px' });
    const rateI = el('input', { type: 'number', class: 'input', placeholder: '0.00', style: 'width:90px' });
    const totalI = el('input', { type: 'number', class: 'input', placeholder: '0.00', style: 'width:90px' });

    const calcTotal = () => {
      const q = parseFloat(qtyI.value) || 0, r = parseFloat(rateI.value) || 0;
      if (q > 0 && r > 0) totalI.value = (q * r).toFixed(2);
    };
    qtyI.oninput = calcTotal;
    rateI.oninput = calcTotal;

    const addBtn = button('+ Add Item', { onClick: () => {
      const desc = descI.value.trim();
      const qty = parseFloat(qtyI.value) || 1;
      const rate = parseFloat(rateI.value) || 0;
      const total = parseFloat(totalI.value) || (rate * qty);
      if (!desc || total <= 0) { toast('Enter a description and total amount', 'warning'); return; }
      manualItems.push({ description: desc, quantity: qty, rate, total });
      descI.value = ''; qtyI.value = '1'; rateI.value = ''; totalI.value = '';
      renderManualList();
    }});

    const row = el('div', { style: 'display:flex;gap:6px;align-items:flex-end;flex-wrap:wrap;margin-bottom:8px' });
    row.appendChild(formRow('Description', descI));
    row.appendChild(formRow('Qty', qtyI));
    row.appendChild(formRow('Rate (€)', rateI));
    row.appendChild(formRow('Total (€)', totalI));
    row.appendChild(el('div', { style: 'display:flex;align-items:flex-end;padding-bottom:1px' }, addBtn));

    preview.appendChild(row);
    preview.appendChild(manualList);
    renderManualList();
  };

  const refresh = async () => {
    const file = fileI.files?.[0];
    if (!file) return;

    // Immediately: show meta fields and set invoice number from filename
    metaWrap.style.display = 'flex';
    const filenameBase = file.name.replace(/\.pdf$/i, '').trim();
    if (!numI.value || numI.value === numI.getAttribute('data-auto')) {
      numI.value = filenameBase;
      numI.setAttribute('data-auto', filenameBase);
    }

    parsed = null;
    manualItems = [];
    preview.textContent = 'Extracting text…';

    let lines = [];
    try {
      lines = await extractPDFLines(await file.arrayBuffer(), msg => { preview.textContent = msg; });
    } catch (e) {
      // Extraction failed entirely — go straight to manual entry
      showManualEntry([], 'Could not read this PDF. Fill in the invoice details below:');
      return;
    }

    try {
      parsed = parsePDFInvoice(lines, streamS.value);
    } catch (e) {
      parsed = { invoiceDate: '', invoiceNumber: '', clientName: '', lineItems: [] };
    }

    // Pre-fill meta from parsed data (but don't overwrite a user-edited field)
    if (parsed.invoiceDate) {
      dateI.value = parsed.invoiceDate;
      // Keep due date relative if user hasn't manually changed it
      if (!dueDateI.dataset.manual) dueDateI.value = addDays(parsed.invoiceDate, 30);
    }
    if (parsed.invoiceNumber) {
      numI.value = parsed.invoiceNumber;
      numI.setAttribute('data-auto', parsed.invoiceNumber);
    }

    preview.innerHTML = '';

    if (!parsed.lineItems.length) {
      showManualEntry(lines);
      return;
    }

    // Auto-parse succeeded — show preview table
    const info = el('div', { style: 'font-size:12px;color:var(--text-muted);margin-bottom:8px' },
      `Date: ${parsed.invoiceDate || '—'}  ·  #: ${parsed.invoiceNumber || '—'}  ·  Client: ${parsed.clientName || '—'}  ·  ${parsed.lineItems.length} item(s)${parsed.tax ? `  ·  VAT: ${parsed.tax.toFixed(2)} (added to the total)` : ''}`
    );
    const tw = el('div', { class: 'table-wrap' });
    const t = el('table', { class: 'table' });
    t.innerHTML = '<thead><tr><th>Description</th><th class="right">Qty</th><th class="right">Rate</th><th class="right">Total</th></tr></thead>';
    const tb = el('tbody');
    for (const li of parsed.lineItems) {
      const tr = el('tr');
      tr.appendChild(el('td', {}, li.description));
      tr.appendChild(el('td', { class: 'right num' }, String(li.quantity)));
      tr.appendChild(el('td', { class: 'right num' }, `€ ${li.rate.toFixed(2)}`));
      tr.appendChild(el('td', { class: 'right num' }, `€ ${li.total.toFixed(2)}`));
      tb.appendChild(tr);
    }
    t.appendChild(tb); tw.appendChild(t);
    preview.appendChild(info);
    preview.appendChild(tw);
  };

  dueDateI.addEventListener('input', () => { dueDateI.dataset.manual = '1'; });
  fileI.onchange = refresh;
  streamS.onchange = () => { if (fileI.files?.[0]) refresh(); };

  const importBtn = button('Import', { variant: 'primary', onClick: async () => {
    const items = (parsed?.lineItems?.length > 0) ? parsed.lineItems : manualItems;
    if (parsed?.creditNote) { toast('This is a credit note. Make it with the Credit note button on its invoice.', 'warning', 6000); return; }
    if (items.length === 0) { toast('Add at least one line item before importing', 'warning'); return; }
    const issueDate  = dateI.value || today();
    const dueDate    = dueDateI.value || addDays(issueDate, 30);
    const invoiceNum = numI.value.trim();
    // Rounded to cents — summing float line totals can leave e.g. 1234.5000000001.
    const subtotal = Math.round(items.reduce((s, l) => s + (Number(l.total) || 0), 0) * 100) / 100;
    const tax = parsed?.lineItems?.length > 0 ? parsed.tax || 0 : 0; // manual entry: none
    const total = Math.round((subtotal + tax) * 100) / 100;
    const year = issueDate.slice(0, 4);
    // Duplicate = same client + date + total among live (non-deleted) imports;
    // previously any client's (or a binned) invoice with the same date/total blocked it.
    const dupClientId = clientS.value || '';
    const dup = listActive('invoices').some(i =>
      i.source === 'pdf_import' && i.issueDate === issueDate && (i.clientId || '') === dupClientId &&
      Math.abs((Math.round((Number(i.total) || 0) * 100) / 100) - total) < 0.005
    );
    if (dup) { toast('Invoice already imported (same client, date & total)', 'warning'); return; }

    const finalNumber = invoiceNum || String(nextInvoiceSequence(year, null));
    // Same duplicate-number check the builder's Save flow uses: purely numeric
    // numbers are scoped to the same year, others must be globally unique.
    if (invoiceNumberTaken(finalNumber, year)) {
      toast(`Invoice number ${finalNumber} is already in use in ${year}`, 'danger');
      return;
    }

    const invId = newId('inv');
    const inv = {
      id: invId,
      number: finalNumber,
      clientId: clientS.value || '',
      owner: byId('clients', clientS.value)?.owner || 'you',
      issueDate,
      dueDate,
      stream: streamS.value,
      currency: currencyS.value || 'EUR',
      status: statusS.value,
      lineItems: items.map(li => ({ id: newId('li'), description: li.description, quantity: li.quantity, unit: li.unit || 'day', rate: li.rate, total: li.total })),
      subtotal, taxRate: tax ? Math.round(tax / subtotal * 10000) / 100 : 0, tax, total,
      notes: 'Imported from PDF',
      source: 'pdf_import'
    };

    // Upload PDF to GitHub (preferred) — avoids storing large base64 in the DB / localStorage.
    const file = fileI.files?.[0];
    if (file) {
      importBtn.disabled = true;
      importBtn.textContent = 'Uploading…';
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const pdfPath = await invoicePdfPath(inv);
        await uploadGithubBytesEncrypted(pdfPath, bytes, 'Update file');
        inv.pdfPath = pdfPath;
      } catch (err) {
        // GitHub not configured or upload failed — warn but still save the record.
        console.warn('PDF upload to GitHub failed:', err);
        toast(`PDF not saved to GitHub: ${err.message}. Invoice saved without attachment.`, 'warning', 6000);
      }
      importBtn.disabled = false;
      importBtn.textContent = 'Import';
    }

    upsert('invoices', inv);
    toast('Invoice imported', 'success');
    closeModal();
    setTimeout(() => navigate('invoices'), 200);
  }});

  openModal({ title: 'Import Invoice PDF', body, footer: [button('Cancel', { onClick: closeModal }), importBtn], large: true });
}

async function extractPDFLines(arrayBuffer, onStatus) {
  const lib = await loadLib('pdfjs');
  lib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
  const pdf = await lib.getDocument({ data: arrayBuffer, isEvalSupported: false }).promise;
  const allLines = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const byY = new Map();
    for (const item of content.items) {
      if (!item.str?.trim()) continue;
      const y = Math.round(item.transform[5]);
      if (!byY.has(y)) byY.set(y, []);
      byY.get(y).push({ x: item.transform[4], str: item.str });
    }
    [...byY.entries()].sort((a, b) => b[0] - a[0]).forEach(([, items]) => {
      const line = items.sort((a, b) => a.x - b.x).map(i => i.str).join(' ').trim();
      if (line) allLines.push(line);
    });
  }
  if (allLines.length > 0) return allLines;

  // No text operators found — PDF uses vector-path glyphs; fall back to OCR
  if (onStatus) onStatus('No selectable text found — running OCR (may take ~30s)…');
  return extractPDFLinesOCR(pdf, onStatus);
}

async function extractPDFLinesOCR(pdf, onStatus) {
  const Tesseract = await loadLib('tesseract');
  const worker = await Tesseract.createWorker('eng', 1, {
    // Worker, core and language data are pinned and integrity-checked by
    // core/libs.js (setupTesseract), whatever paths are passed here.
    logger: m => {
      if (onStatus && m.status === 'recognizing text') {
        onStatus(`OCR: ${Math.round((m.progress || 0) * 100)}%`);
      }
    }
  });
  const allLines = [];
  try {
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const viewport = page.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      const { data: { text } } = await worker.recognize(canvas);
      text.split('\n').forEach(line => { if (line.trim()) allLines.push(line.trim()); });
    }
  } finally {
    await worker.terminate();
  }
  return allLines;
}

// For checks in the browser console and tests.
export const _invoiceInternals = { parse: lines => parsePDFInvoice(lines), extract: buf => extractPDFLines(buf), downloadOriginal: inv => downloadOriginalPDF(inv), view: inv => openPDFViewer(inv) };

function parsePDFInvoice(lines, fallbackStream = 'customer_success') {
  const SKIP = /^(description|days|rate|amount|subtotal|vat|total|reg\s*no|vat\s*no|address|make\s*all|beneficiary|iban|bic|swift|bank|account|sort\s*code)/i;
  let invoiceDate = '', invoiceNumber = '', clientName = '';
  let inTo = false;
  let taxAmount = 0;
  const totals = [];
  const lineItems = [];

  for (const line of lines) {
    // Invoice date
    if (!invoiceDate && !/\bdue\b/i.test(line)) {
      const dm = line.match(/(?:date|issued?)\s*[:\s]+(.+)/i);
      if (dm) invoiceDate = invoiceDateFrom(dm[1]);
    }
    // Invoice number
    if (!invoiceNumber) {
      const nm = line.match(/invoice\s*[#:]\s*(\S+)/i);
      if (nm) invoiceNumber = nm[1];
    }
    // Client name (first non-empty line after "TO:" or "BILL TO:")
    if (/^(?:bill\s+)?to:\s*$/i.test(line.trim())) { inTo = true; continue; }
    if (inTo && !clientName && line.trim()) { clientName = line.trim(); inTo = false; }

    // Amounts tied to a currency (€ £ $ Ft HUF EUR…, before or after the
    // number, US "1,234.56" or EU "1.234,56" / "150.000 Ft") first, then bare
    // two-decimal numbers for OCR output — see core/csv.js findAmountsInText.
    const amts = findAmountsInText(line);
    if (amts.length === 0) continue;

    const total = amts[amts.length - 1].value;
    if (!Number.isFinite(total) || total <= 0) continue;
    const rate = amts.length >= 2 ? amts[amts.length - 2].value : total;

    // Remove amount spans right-to-left to preserve earlier indices
    let desc = line;
    for (const m of [...amts].sort((a, b) => b.index - a.index)) {
      desc = desc.slice(0, m.index) + desc.slice(m.index + m.length);
    }
    const withUnit = splitQuantity(desc.replace(/\s+/g, ' '));
    let quantity = withUnit?.quantity, unit = withUnit?.unit;
    if (withUnit) {
      desc = withUnit.description;
    } else {
      const qtyMatch = desc.match(/\b(\d{1,3}[.,]\d{2})\b/);
      quantity = qtyMatch ? parseFloat(qtyMatch[1].replace(',', '.')) : 1;
      desc = desc.replace(/\b\d{1,3}[.,]\d{2}\b/g, '').replace(/\s+/g, ' ').trim();
    }
    // Summary lines are not things sold; the tax and totals are kept apart.
    const kind = summaryLineKind(desc);
    if (kind === 'tax') { taxAmount = total; continue; }
    if (kind === 'total') { totals.push(total); continue; }
    if (SKIP.test(line.trim())) continue;
    if (!desc || desc.length < 3) continue;

    lineItems.push({ description: desc, quantity, unit, rate: isNaN(rate) ? total : rate, total });
  }

  const subtotal = lineItems.reduce((s, l) => s + l.total, 0);
  const header = headerFromLines(lines);
  invoiceDate ||= header.date;
  invoiceNumber ||= header.number;
  const creditNote = lines.some(l => /\bCN-\d+\b|^\s*credit note\b/i.test(l));
  return { creditNote, invoiceDate, invoiceNumber, clientName, lineItems, tax: importedTax(subtotal, taxAmount, totals) };
}

// ===== PDF viewer / download helpers =====

function b64toBlob(b64, mimeType = 'application/pdf') {
  const bytes = atob(b64);
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
  return new Blob([arr], { type: mimeType });
}

async function resolveInvoiceBlob(inv) {
  if (inv.pdfPath) {
    const data = await fetchGithubFileEncrypted(inv.pdfPath);
    const b64  = (data.content || '').replace(/\s/g, '');
    return b64toBlob(b64);
  }
  if (inv.pdfData) return b64toBlob(inv.pdfData);
  return (await generateInvoicePDF(inv)).output('blob');
}

async function downloadOriginalPDF(inv) {
  try {
    const blob = await resolveInvoiceBlob(inv);
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `${invoicePdfCanonicalName(inv)}.pdf`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    toast(`Download failed: ${err.message}`, 'danger');
  }
}

async function openPDFViewer(inv) {
  const hasAttached = inv.pdfPath || inv.pdfData;
  const titleLabel  = `Invoice ${inv.number || 'Preview'}`;

  // The browser viewer's own download button would name the file after its
  // random blob: address, so it is hidden: Download below names it properly.
  const viewerUrl = url => `${url}#toolbar=0`;

  // Loading placeholder while we fetch
  const frame = el('iframe', { style: 'width:100%;height:70vh;border:none;display:block' });
  const loadMsg = el('div', { style: 'padding:24px;text-align:center;color:var(--text-muted)' }, 'Loading PDF…');
  const bodyWrap = el('div', {}, hasAttached ? loadMsg : frame);

  const dlBtn = button('Download', { variant: 'primary', onClick: () => {
    if (inv.source === 'pdf_import' && hasAttached) downloadOriginalPDF(inv);
    else downloadInvoicePDF(inv, `${invoicePdfCanonicalName(inv)}.pdf`);
  }});
  let objectUrl = null;
  let closed = false;
  const cleanup = () => { if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; } };
  // Revoke the object URL however the modal is dismissed (button, overlay,
  // Escape, or being replaced by another modal) via openModal's onClose —
  // the old per-open keydown listener was only removed on Escape and leaked.
  const { close } = openModal({ title: titleLabel, body: bodyWrap, footer: [button('Close', { onClick: () => close() }), dlBtn], large: true,
    onClose: () => { closed = true; cleanup(); } });

  if (inv.source === 'pdf_import' && hasAttached) {
    // Imported invoices: show the original uploaded file as-is
    try {
      const blob  = await resolveInvoiceBlob(inv);
      if (closed) return; // dismissed while loading
      objectUrl   = URL.createObjectURL(blob);
      frame.src   = viewerUrl(objectUrl);
      bodyWrap.replaceChildren(frame);
    } catch (err) {
      bodyWrap.replaceChildren(el('div', { style: 'padding:24px;color:var(--danger,#ef4444)' }, `Could not load PDF: ${err.message}`));
    }
  } else {
    // Builder invoices: always regenerate from current settings so changes
    // (business info, template, SWIFT etc.) are reflected immediately
    try {
      const blob = (await generateInvoicePDF(inv)).output('blob');
      if (closed) return; // dismissed while rendering
      objectUrl  = URL.createObjectURL(blob);
      frame.src  = viewerUrl(objectUrl);
      bodyWrap.replaceChildren(frame);
    } catch (err) {
      bodyWrap.replaceChildren(el('div', { style: 'padding:24px;color:var(--danger,#ef4444)' }, `Could not render invoice: ${err.message}`));
    }
  }
}
