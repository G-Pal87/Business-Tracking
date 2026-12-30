// Clients module
import { state } from '../core/state.js';
import { el, openModal, closeModal, confirmDialog, toast, select, input, formRow, textarea, button, fmtDate, buildMultiSelect, searchBox, matchesSearch } from '../core/ui.js';
import { historyButton } from './activity.js';
import { changedFields, mergeById } from '../core/form-merge.js';
import { isCreditNote, creditNotesOf, creditStatusLabel, isFullyCredited } from '../core/credit-notes.js';
import { upsert, softDelete, listActive, newId, formatMoney, formatEUR, toEUR, byId, getPeopleOwners, getPersonName } from '../core/data.js';
import { CURRENCIES, OWNERS, STREAMS, SERVICE_STREAMS } from '../core/config.js';
import { navigate } from '../core/router.js';
import { uploadGithubFileEncrypted, uploadGithubBytesEncrypted, deleteGithubFile, fetchGithubFileEncrypted } from '../core/github.js';
import { todayYmd } from '../core/dates.js';
import { openFileSafely, base64ToBytes, prepareUploadFiles, prepTrackerForButton, storagePathWithExt } from '../core/files.js';

// ── Document helpers (same pattern as properties.js) ─────────────────────────

function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

async function previewDoc(doc) {
  try {
    let b64;
    if (doc.path) {
      const file = await fetchGithubFileEncrypted(doc.path);
      b64 = file.content;
    } else {
      b64 = doc.data;
    }
    // The stored doc.type is never trusted for the preview: see core/files.js.
    const how = openFileSafely(base64ToBytes(b64), doc.name || 'document');
    if (how === 'download') toast('This file type can’t be previewed safely, so it was downloaded instead.', 'info');
  } catch (e) {
    toast('Could not open document: ' + e.message, 'danger');
  }
}

function docIcon(type) {
  if (!type) return '\u{1F4CE}';
  if (type.startsWith('image/')) return '\u{1F5BC}';
  if (type === 'application/pdf') return '\u{1F4C4}';
  if (type.includes('word')) return '\u{1F4DD}';
  if (type.includes('excel') || type.includes('spreadsheet')) return '\u{1F4CA}';
  return '\u{1F4CE}';
}

// ── Background migration: move legacy embedded document blobs → GitHub files ──
// Same rationale as properties.js's scheduleDocumentMigration/invoices.js's
// pdfData migration: old documents carry their bytes inline as doc.data
// instead of a repo path (see previewDoc's doc.path ? fetch : doc.data
// fallback above), which bloats db.json.
let docMigrationScheduled = false;
function scheduleDocumentMigration() {
  if (docMigrationScheduled) return;
  const pending = [];
  for (const c of listActive('clients')) {
    for (const d of (c.documents || [])) {
      if (d.data && !d.path) pending.push({ clientId: c.id, docId: d.id });
    }
  }
  if (pending.length === 0) return;
  docMigrationScheduled = true;
  setTimeout(() => migrateEmbeddedDocuments(pending), 2000);
}

async function migrateEmbeddedDocuments(pending) {
  const { owner, repo, token } = state.github;
  if (!owner || !repo || !token) return;

  let done = 0;
  for (const { clientId, docId } of pending) {
    // Re-read fresh each iteration: an earlier doc in this same loop may
    // already have updated this client's documents array.
    const c = byId('clients', clientId);
    const doc = c?.documents?.find(x => x.id === docId);
    if (!doc || doc.path || !doc.data) continue; // already migrated/removed
    try {
      // Only the ids and a plain extension reach the public path (core/files.js).
      const repoPath = storagePathWithExt(`Clients/${c.id}/${doc.id}`, doc.name, doc.type);
      await uploadGithubFileEncrypted(repoPath, doc.data, 'Update file');
      const newDocs = c.documents.map(x => {
        if (x.id !== docId) return x;
        const { data, ...rest } = x;
        return { ...rest, path: repoPath };
      });
      upsert('clients', { ...c, documents: newDocs });
      done++;
    } catch (err) {
      console.warn(`[Doc migrate] could not upload document ${docId} for client ${clientId}:`, err);
    }
  }
  if (done > 0) toast(`Migrated ${done} document${done > 1 ? 's' : ''} to GitHub repository`, 'success', 5000);
}

export default {
  id: 'clients',
  label: 'Clients',
  icon: '🤝',
  render(container) { container.appendChild(build()); scheduleDocumentMigration(); },
  refresh() { const c = document.getElementById('content'); c.innerHTML = ''; c.appendChild(build()); },
  destroy() {}
};

let _cliSearch = ''; // free-text search over the cards, kept across visits

function build() {
  const wrap = el('div', { class: 'view active' });

  const filterBar = el('div', { class: 'flex gap-8 mb-16', style: 'flex-wrap:wrap' });
  const streamFilter = new Set();
  const ownerFilter  = new Set();
  const streamMS = buildMultiSelect(SERVICE_STREAMS.map(s => ({ value: s, label: STREAMS[s].label, css: STREAMS[s].css })), streamFilter, 'All Streams', renderCards, 'cli_streams');
  const ownerMS  = buildMultiSelect(getPeopleOwners(), ownerFilter, 'All Owners', renderCards, 'cli_owners');
  const search = searchBox({ value: _cliSearch, placeholder: 'Search clients…', onInput: v => { _cliSearch = v; renderCards(); } });
  const resetFiltersBtn = button('Reset Filters', { variant: 'sm ghost', onClick: () => { streamMS.reset(); ownerMS.reset(); _cliSearch = ''; search.value = ''; renderCards(); } });
  filterBar.appendChild(streamMS);
  filterBar.appendChild(ownerMS);
  filterBar.appendChild(search);
  filterBar.appendChild(resetFiltersBtn);
  filterBar.appendChild(el('div', { class: 'flex-1' }));
  filterBar.appendChild(button('+ Add Client', { variant: 'primary', onClick: () => openForm() }));
  wrap.appendChild(filterBar);

  const grid = el('div', { class: 'prop-grid' });
  wrap.appendChild(grid);

  function renderCards() {
    grid.innerHTML = '';
    let rows = [...listActive('clients')];
    if (streamFilter.size > 0) rows = rows.filter(r => streamFilter.has(r.stream));
    if (ownerFilter.size > 0)  rows = rows.filter(r => ownerFilter.has(r.owner));
    if (_cliSearch) rows = rows.filter(r => matchesSearch(_cliSearch, r.name, r.company, r.email, r.phone, r.contactName, r.vatNumber, r.notes, STREAMS[r.stream]?.label));
    if (rows.length === 0) {
      grid.appendChild(el('div', { class: 'empty' }, listActive('clients').length ? 'No clients match the filters' : 'No clients'));
      return;
    }
    const invsByClient = new Map();
    for (const inv of listActive('invoices')) {
      if (!invsByClient.has(inv.clientId)) invsByClient.set(inv.clientId, []);
      invsByClient.get(inv.clientId).push(inv);
    }
    for (const c of rows) grid.appendChild(card(c, invsByClient.get(c.id) || []));
  }
  renderCards();
  return wrap;
}

function card(c, invs = []) {
  const paid = invs.filter(i => i.status === 'paid');
  const totalPaidEUR = paid.reduce((s, i) => s + toEUR(i.total, i.currency, i.issueDate), 0);
  const totalOutEUR = invs.filter(i => i.status !== 'paid' && i.status !== 'draft').reduce((s, i) => s + toEUR(i.total, i.currency, i.issueDate), 0);
  const streamMeta = STREAMS[c.stream] || { short: c.stream, css: '' };

  const node = el('div', { class: 'prop-card' });
  node.onclick = () => openDetail(c.id);
  node.appendChild(el('div', { class: 'prop-card-header' },
    el('div', {},
      el('div', { class: 'prop-card-name' }, c.name),
      el('div', { class: 'prop-card-loc' }, c.email || '')
    ),
    el('span', { class: `badge ${streamMeta.css}` }, streamMeta.short)
  ));
  node.appendChild(el('div', { class: 'flex gap-8 mt-8' },
    el('span', { class: 'badge' }, getPersonName(c.owner)),
    el('span', { class: 'badge' }, c.currency)
  ));
  node.appendChild(el('div', { class: 'prop-card-stats' },
    stat('Paid', formatEUR(totalPaidEUR)),
    stat('Open', formatEUR(totalOutEUR)),
    stat('Invoices', String(invs.length))
  ));
  return node;
}

function stat(label, value) {
  return el('div', {},
    el('div', { class: 'prop-card-stat-label' }, label),
    el('div', { class: 'prop-card-stat-value num' }, value)
  );
}

export function openDetail(id) {
  const c = byId('clients', id);
  if (!c) return;
  const invs = listActive('invoices').filter(i => i.clientId === id).sort((a, b) => (b.issueDate || '').localeCompare(a.issueDate || ''));
  const body = el('div', {});
  body.appendChild(el('div', { class: 'mb-16' },
    el('h2', {}, c.name),
    el('div', { class: 'muted' }, c.email || ''),
    el('div', { class: 'flex gap-8 mt-8' },
      el('span', { class: `badge ${STREAMS[c.stream]?.css || ''}` }, STREAMS[c.stream]?.label || c.stream),
      el('span', { class: 'badge' }, getPersonName(c.owner)),
      el('span', { class: 'badge' }, c.currency)
    ),
    c.address ? el('div', { class: 'mt-8 muted', style: 'font-size:12px' }, c.address) : null,
    c.vatNumber ? el('div', { class: 'muted', style: 'font-size:12px' }, 'VAT: ' + c.vatNumber) : null,
    c.registrationNumber ? el('div', { class: 'muted', style: 'font-size:12px' }, 'Reg: ' + c.registrationNumber) : null,
    c.notes ? el('div', { class: 'mt-8', style: 'font-size:13px' }, c.notes) : null
  ));

  const invSection = el('div', { class: 'card mb-16' });
  const invHeader  = el('div', { class: 'card-header' },
    el('div', { class: 'card-title' }, `Invoices (${invs.length})`),
    button('+ New Invoice', { variant: 'primary sm', onClick: async () => {
      closeModal();
      const { openBuilder } = await import('./invoices.js');
      // `null` = new invoice; passing `{ clientId }` as the first arg used to be
      // treated as an existing invoice and saved without an id.
      setTimeout(() => openBuilder(null, { defaults: { clientId: id }, onSaved: () => openDetail(id) }), 220);
    }})
  );
  invSection.appendChild(invHeader);

  const renderInvoiceTable = () => {
    const existing = invSection.querySelector('.inv-table-wrap');
    if (existing) existing.remove();
    const fresh = listActive('invoices').filter(i => i.clientId === id).sort((a, b) => {
      const d = (b.issueDate || '').localeCompare(a.issueDate || '');
      return d !== 0 ? d : parseInt(b.number || '0', 10) - parseInt(a.number || '0', 10);
    });
    if (fresh.length === 0) {
      const empty = el('div', { class: 'empty inv-table-wrap' }, 'No invoices yet');
      invSection.appendChild(empty);
      return;
    }
    const t  = el('table', { class: 'table' });
    t.innerHTML = `<thead><tr><th>Number</th><th>Issued</th><th>Due</th><th>Status</th><th class="right">Amount</th><th></th></tr></thead>`;
    const tb = el('tbody');
    for (const i of fresh) {
      const statusCss = i.status === 'paid' ? 'success' : i.status === 'sent' ? 'warning' : i.status === 'overdue' ? 'danger' : '';
      const tr = el('tr', { style: 'cursor:pointer' });
      tr.appendChild(el('td', {}, i.number || '—'));
      tr.appendChild(el('td', {}, fmtDate(i.issueDate)));
      tr.appendChild(el('td', {}, fmtDate(i.dueDate)));
      tr.appendChild(el('td', {}, el('span', { class: `badge ${statusCss}` }, isCreditNote(i) ? `Credit note · ${creditStatusLabel(i)}`
        : i.status !== 'draft' && isFullyCredited(state.db.invoices, i) ? 'Credited' : i.status)));
      tr.appendChild(el('td', { class: 'right num' }, formatMoney(i.total, i.currency, { maxFrac: 0 })));
      const actions = el('td', { class: 'right', style: 'white-space:nowrap' });
      const editBtn = button('Edit', { variant: 'sm ghost', onClick: async (e) => {
        e.stopPropagation();
        closeModal();
        const { openBuilder } = await import('./invoices.js');
        setTimeout(() => openBuilder(i, { onSaved: () => openDetail(id) }), 220);
      }});
      const previewBtn = button('Preview', { variant: 'sm ghost', onClick: async (e) => {
        e.stopPropagation();
        closeModal();
        const { openPreview } = await import('./invoices.js');
        setTimeout(() => openPreview(i.id), 220);
      }});
      const deleteBtn = button('Delete', { variant: 'sm danger', onClick: async (e) => {
        e.stopPropagation();
        if (creditNotesOf(state.db.invoices, i.id).length) {
          toast('This invoice has a credit note. Delete the credit note first.', 'warning', 6000);
          return;
        }
        const ok = await confirmDialog(`Delete invoice ${i.number || i.id}?`, { danger: true, okLabel: 'Delete' });
        if (!ok) return;
        softDelete('invoices', i.id);
        toast('Invoice deleted', 'success');
        renderInvoiceTable();
      }});
      actions.appendChild(editBtn);
      actions.appendChild(previewBtn);
      actions.appendChild(deleteBtn);
      tr.appendChild(actions);
      tr.addEventListener('click', async () => {
        closeModal();
        const { openBuilder } = await import('./invoices.js');
        setTimeout(() => openBuilder(i, { onSaved: () => openDetail(id) }), 220);
      });
      tr.addEventListener('mouseenter', () => { tr.style.background = 'rgba(255,255,255,0.04)'; });
      tr.addEventListener('mouseleave', () => { tr.style.background = ''; });
      tb.appendChild(tr);
    }
    t.appendChild(tb);
    const wrap = el('div', { class: 'table-wrap inv-table-wrap' });
    wrap.appendChild(t);
    invSection.appendChild(wrap);
  };
  renderInvoiceTable();
  body.appendChild(invSection);

  // Documents
  const docsViewCard = el('div', { class: 'card mb-16' });
  const docsTitleEl = el('div', { class: 'card-title' }, `Documents (${(c.documents || []).length})`);
  docsViewCard.appendChild(el('div', { class: 'card-header' },
    docsTitleEl,
    button('Manage', { onClick: () => { closeModal(); setTimeout(() => openForm(c), 220); } })
  ));
  const dl = el('div', { class: 'doc-list' });
  const renderDetailDocList = () => {
    dl.innerHTML = '';
    const currentDocs = c.documents || [];
    docsTitleEl.textContent = `Documents (${currentDocs.length})`;
    if (currentDocs.length === 0) {
      dl.appendChild(el('div', { class: 'doc-empty' }, 'No documents attached. Use Manage to upload.'));
      return;
    }
    for (const d of currentDocs) {
      const row = el('div', { class: 'doc-row' });
      row.appendChild(el('span', { class: 'doc-icon' }, docIcon(d.type)));
      row.appendChild(el('span', { class: 'doc-name', title: d.name }, d.name));
      row.appendChild(el('span', { class: 'doc-size' }, fmtSize(d.size)));
      if (d.uploadedAt) row.appendChild(el('span', { class: 'doc-date' }, fmtDate(d.uploadedAt.slice(0, 10))));
      row.appendChild(button('Preview', { variant: 'ghost', onClick: () => previewDoc(d) }));
      if (d.path) {
        row.appendChild(button('Delete', { variant: 'ghost', onClick: async () => {
          const ok = await confirmDialog(`Delete document "${d.name}"?`, { danger: true, okLabel: 'Delete' });
          if (!ok) return;
          // Drop the reference first, then delete the file (a failed delete
          // leaves at worst an orphan file, never a dangling reference).
          // Onto the latest record: a sync may have changed it since this opened.
          const latest = byId('clients', c.id) || c;
          c.documents = (latest.documents || []).filter(x => x.id !== d.id);
          upsert('clients', { ...latest, documents: c.documents });
          renderDetailDocList();
          try { await deleteGithubFile(d.path, null, 'Delete file'); }
          catch (e) { toast(`Repo cleanup failed: ${e.message}`, 'warning', 5000); }
        }}));
      }
      dl.appendChild(row);
    }
  };
  renderDetailDocList();
  docsViewCard.appendChild(dl);
  body.appendChild(docsViewCard);

  const edit = button('Edit', { onClick: () => { closeModal(); setTimeout(() => openForm(c), 220); } });
  const del = button('Delete', { variant: 'danger', onClick: async () => {
    const invCount = listActive('invoices').filter(i => i.clientId === c.id).length;
    if (invCount) { toast(`Cannot delete — ${invCount} invoice(s) are linked to this client.`, 'danger', 5000); return; }
    const ok = await confirmDialog(`Delete client "${c.name}"?`, { danger: true, okLabel: 'Delete' });
    if (!ok) return;
    // Soft delete only: the client can be restored from the bin, so its
    // GitHub-hosted documents are kept (deleting them here left a restored
    // client pointing at missing files). File removal belongs to the purge.
    softDelete('clients', c.id);
    toast('Deleted', 'success');
    closeModal(); setTimeout(() => navigate('clients'), 200);
  }});
  openModal({ title: 'Client', body, footer: [del, edit], large: true });
}

function openForm(existing) {
  const c = existing ? { ...existing } : {
    id: newId('cli'),
    name: '', billingCode: '', email: '', address: '', vatNumber: '', registrationNumber: '',
    currency: 'EUR',
    stream: SERVICE_STREAMS[0] || '',
    owner: getPeopleOwners()[0]?.value || 'you',
    contractStart: todayYmd(), // local date (toISOString gave yesterday's UTC date after local midnight)
    notes: ''
  };
  const body = el('div', {});
  const nameI        = input({ value: c.name });
  const billingCodeI = input({ value: c.billingCode || '', placeholder: 'e.g. CTWO, VITAS, NEXIAL' });
  const emailI       = input({ value: c.email, type: 'email' });
  const streamS = select(SERVICE_STREAMS.map(s => ({ value: s, label: STREAMS[s].label })), c.stream || SERVICE_STREAMS[0]);
  const ownerS  = select(getPeopleOwners(), c.owner || '');

  // When owner changes, auto-update stream (you/Giorgos → CS, rita/Rita → Marketing)
  ownerS.addEventListener('change', () => {
    const OWNER_STREAM = { you: 'customer_success', rita: 'marketing_services' };
    const mapped = OWNER_STREAM[ownerS.value];
    if (mapped) { streamS.value = mapped; return; }
    // Fallback: majority stream of that owner's other clients
    const ownerClients = listActive('clients').filter(cl => cl.owner === ownerS.value && cl.id !== c.id && cl.stream);
    if (ownerClients.length > 0) {
      const freq = {};
      ownerClients.forEach(cl => { freq[cl.stream] = (freq[cl.stream] || 0) + 1; });
      streamS.value = Object.entries(freq).sort((a, b) => b[1] - a[1])[0][0];
    }
  });

  const addressI = input({ value: c.address });
  const vatI = input({ value: c.vatNumber, placeholder: 'e.g. HU12345678' });
  const regI = input({ value: c.registrationNumber, placeholder: 'e.g. 01-09-123456' });
  const currencyS = select(CURRENCIES, c.currency);
  const dateI = input({ type: 'date', value: c.contractStart });
  const notesT = textarea(); notesT.value = c.notes || '';

  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Name', nameI), formRow('Billing Code', billingCodeI)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Stream', streamS), formRow('Owner', ownerS)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Email', emailI), formRow('VAT Number', vatI)));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Company Registration No.', regI)));
  body.appendChild(formRow('Address', addressI));
  body.appendChild(el('div', { class: 'form-row horizontal' }, formRow('Currency', currencyS), formRow('Contract Start', dateI)));
  body.appendChild(formRow('Notes', notesT));

  // Documents upload
  let pendingDocs = [...(c.documents || [])];
  // Files removed from the list in this session, but not yet deleted from
  // the repo — the actual deleteGithubFile() call is deferred to Save, so
  // clicking the ✕ by mistake and then Cancel doesn't leave a 404'd
  // reference behind (the record's documents array is untouched until Save).
  let pendingRemovals = [];
  const fileInput = el('input', {
    type: 'file',
    accept: '.pdf,.jpg,.jpeg,.png,.gif,.doc,.docx,.xls,.xlsx',
    multiple: true,
    style: 'display:none'
  });
  const docListEl = el('div', { class: 'doc-list', style: 'margin-top:8px' });
  const renderDocList = () => {
    docListEl.innerHTML = '';
    if (pendingDocs.length === 0) {
      docListEl.appendChild(el('div', { class: 'doc-empty' }, 'No documents yet.'));
      return;
    }
    for (const d of pendingDocs) {
      const row = el('div', { class: 'doc-row' });
      row.appendChild(el('span', { class: 'doc-icon' }, docIcon(d.type)));
      row.appendChild(el('span', { class: 'doc-name', title: d.name }, d.name));
      row.appendChild(el('span', { class: 'doc-size' }, fmtSize(d.size)));
      row.appendChild(el('button', {
        class: 'btn ghost sm', type: 'button', title: 'Remove',
        onClick: () => {
          // Defer the actual repo delete to Save (see pendingRemovals above)
          // instead of deleting immediately — Cancel now truly cancels.
          if (d.path) pendingRemovals.push({ path: d.path, name: d.name });
          pendingDocs = pendingDocs.filter(x => x.id !== d.id);
          renderDocList();
        }
      }, '✕'));
      docListEl.appendChild(row);
    }
  };
  renderDocList();
  // Over-limit files are refused here and photos shrunk (core/files.js),
  // before anything is listed for upload.
  // Preparation is async (photos are resized) — the tracker lets Save wait
  // for files still being prepared instead of saving without them. It is
  // bound to the Save button below, once that exists.
  let prep = null;
  const addPendingFiles = files => prep.track((async () => {
    for (const file of await prepareUploadFiles(files, (msg, kind) => toast(msg, kind, 6000))) {
      pendingDocs.push({ id: newId('doc'), name: file.name, type: file.type, size: file.size, uploadedAt: new Date().toISOString(), _file: file });
    }
    renderDocList();
  })());
  const dropZone = el('div', { class: 'doc-drop-zone' }, 'Drop files here or click to browse');
  dropZone.onclick = () => fileInput.click();
  dropZone.ondragover = e => { e.preventDefault(); dropZone.classList.add('dragover'); };
  dropZone.ondragleave = () => dropZone.classList.remove('dragover');
  dropZone.ondrop = e => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    addPendingFiles([...e.dataTransfer.files]);
  };
  fileInput.onchange = () => {
    addPendingFiles([...fileInput.files]);
    fileInput.value = '';
  };
  const docsCard = el('div', { class: 'card mb-16' });
  docsCard.appendChild(fileInput);
  docsCard.appendChild(el('div', { class: 'card-header' },
    el('div', { class: 'card-title' }, 'Documents'),
    button('+ Upload', { variant: 'primary', onClick: () => fileInput.click() })
  ));
  docsCard.appendChild(dropZone);
  docsCard.appendChild(docListEl);
  body.appendChild(docsCard);

  const readFields = () => ({
    name: nameI.value.trim(),
    billingCode: billingCodeI.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10),
    email: emailI.value.trim(),
    address: addressI.value.trim(),
    vatNumber: vatI.value.trim(),
    registrationNumber: regI.value.trim(),
    currency: currencyS.value,
    stream: streamS.value,
    owner: ownerS.value,
    contractStart: dateI.value,
    notes: notesT.value.trim()
  });
  const initialFields = readFields();
  const openedDocs = [...(c.documents || [])];

  const save = button('Save', { variant: 'primary', onClick: async () => {
    // dataset.saving (not just disabled): the file-preparation tracker
    // re-enables the button when a file finishes preparing, and must not do
    // that while a save is running.
    if (save.disabled || save.dataset.saving) return;
    save.dataset.saving = '1';
    save.disabled = true;
    try {
      await doSave();
    } finally {
      delete save.dataset.saving;
      save.disabled = !!save.dataset.preparing;
    }
  }});
  prep = prepTrackerForButton(save);

  async function doSave() {
    // Files picked just before Save are still being prepared — wait for them.
    await prep.idle();
    if (!nameI.value.trim()) { toast('Name required', 'danger'); return; }
    if (emailI.value.trim() && !emailI.checkValidity()) { toast('Enter a valid email address', 'danger'); return; }

    // Upload any pending new files to the repo; keep only metadata in db.json.
    // Path uses the client's and document's own stable, already-opaque IDs
    // (never the client/file name) -- see the matching comment in
    // properties.js for why this differs from the invoice-name approach.
    const docsToSave = [];
    for (const d of pendingDocs) {
      if (d._file) {
        // Only the ids and a plain extension reach the public path
        // (core/files.js). Encrypted uploads refuse to run while locked.
        const repoPath = storagePathWithExt(`Clients/${c.id}/${d.id}`, d.name, d.type);
        try {
          await uploadGithubBytesEncrypted(repoPath, new Uint8Array(await d._file.arrayBuffer()), 'Update file');
          const meta = { id: d.id, name: d.name, type: d.type, size: d.size, uploadedAt: d.uploadedAt, path: repoPath, clientId: c.id };
          docsToSave.push(meta);
          // Remember the upload succeeded so a retry after a later failure
          // doesn't re-upload it (and the file isn't orphaned).
          const idx = pendingDocs.indexOf(d);
          if (idx !== -1) pendingDocs[idx] = meta;
        } catch (e) {
          // Nothing has been deleted yet (removals run only after a
          // successful save), so the stored record is still consistent.
          toast(`Failed to upload ${d.name}: ${e.message}`, 'danger', 6000);
          return;
        }
      } else {
        const { _file, ...rest } = d;
        docsToSave.push(rest);
      }
    }

    const latest = existing ? byId('clients', c.id) : null;
    if (latest?.deletedAt) { toast('This client was deleted meanwhile — nothing was saved', 'danger', 6000); return; }
    upsert('clients', latest
      ? { ...latest, ...changedFields(initialFields, readFields()), documents: mergeById(latest.documents, openedDocs, docsToSave) }
      : { ...c, ...readFields(), documents: docsToSave });

    // Only now — every upload succeeded and the record no longer references
    // them — delete the files the user removed in this session (see
    // pendingRemovals above). Running this first used to leave the saved
    // record pointing at deleted files whenever an upload then failed.
    const removals = pendingRemovals;
    pendingRemovals = [];
    for (const rem of removals) {
      try { await deleteGithubFile(rem.path, null, 'Delete file'); }
      catch (e) { toast(`Repo cleanup failed for ${rem.name}: ${e.message}`, 'warning', 5000); }
    }

    toast(existing ? 'Client updated' : 'Client added', 'success');
    closeModal();
    setTimeout(() => navigate('clients'), 200);
  }
  const cancel = button('Cancel', { onClick: closeModal });
  openModal({ title: existing ? 'Edit Client' : 'New Client', body, footer: [historyButton('clients', existing), cancel, save].filter(Boolean) });
}
