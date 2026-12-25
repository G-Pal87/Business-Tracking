// Users module - admin only
import { state } from '../core/state.js';
import { el, openModal, closeModal, confirmDialog, toast, input, select, formRow, button, attachSortFilter } from '../core/ui.js';
import { upsert, softDelete, listActive, newId } from '../core/data.js';
import { hashPassword, MIN_PASSWORD_LENGTH, refreshSessionIssued } from '../core/auth.js';
import { rewrapKeysForNewPassword } from '../core/crypto.js';

let _sortCol = -1, _sortDir = 1, _usrSearch = '';

export default {
  id: 'users',
  label: 'Users',
  icon: '👤',
  render(container) { container.appendChild(build()); },
  refresh() { const c = document.getElementById('content'); c.innerHTML = ''; c.appendChild(build()); },
  destroy() {}
};

function build() {
  if (state.session?.role !== 'admin') {
    return el('div', { class: 'empty' },
      el('div', { class: 'empty-icon' }, 'U'),
      'Access denied. Admin role required.'
    );
  }

  const wrap = el('div', { class: 'view active' });
  const filterBar = el('div', { class: 'flex gap-8 mb-16' });
  filterBar.appendChild(el('div', { class: 'flex-1' }));
  filterBar.appendChild(button('+ Add User', { variant: 'primary', onClick: () => openForm(null, wrap) }));
  wrap.appendChild(filterBar);

  const tableCard = el('div', { class: 'card' });
  wrap.appendChild(tableCard);
  renderTable(tableCard, wrap);
  return wrap;
}

// Everyone shares one GitHub token and one encryption key, so removing a user
// only removes their sign-in.
export function removalWarning(username) {
  return `Delete user "${username}"?\n\n` +
    'WARNING: this does NOT remove their access to your data. Everyone shares the same GitHub token and the same encryption key, ' +
    'so someone who kept them can still read and change everything.\n\n' +
    'To really lock them out, after deleting:\n' +
    '1. Create a new GitHub token and delete the old one on GitHub (Settings → GitHub Storage).\n' +
    '2. Generate a new encryption key (Settings → Encryption).\n' +
    '3. Give the new token and key to the people who should still have access.\n\n' +
    'Anything they already copied stays with them.';
}

function renderTable(container, wrap) {
  container.innerHTML = '';
  const users = listActive('users');

  if (users.length === 0) {
    container.appendChild(el('div', { class: 'empty' }, 'No users yet.'));
    return;
  }

  const tw = el('div', { class: 'table-wrap' });
  const t = el('table', { class: 'table' });
  t.innerHTML = '<thead><tr><th>Name</th><th>Username</th><th>Role</th><th></th></tr></thead>';
  const tb = el('tbody');

  for (const u of users) {
    const tr = el('tr');
    tr.appendChild(el('td', {}, u.name));
    tr.appendChild(el('td', {}, u.username));
    tr.appendChild(el('td', {}, el('span', { class: 'badge' }, u.role)));
    const actions = el('td', { class: 'right' });
    actions.appendChild(button('Edit', { variant: 'sm ghost', onClick: () => openForm(u, wrap) }));
    actions.appendChild(button('Del', {
      variant: 'sm ghost',
      onClick: async () => {
        if (u.id === state.session?.userId) { toast('Cannot delete your own account', 'warning'); return; }
        if (u.role === 'admin' && listActive('users').filter(x => x.role === 'admin' && x.id !== u.id).length === 0) {
          toast('Cannot delete the last admin account — promote another user first', 'danger');
          return;
        }
        const ok = await confirmDialog(removalWarning(u.username), { title: 'Delete user', danger: true, okLabel: 'Delete' });
        if (!ok) return;
        softDelete('users', u.id);
        toast('User deleted. They keep access until you replace the GitHub token and the encryption key.', 'warning', 10000);
        const c = document.getElementById('content');
        c.innerHTML = '';
        c.appendChild(build());
      }
    }));
    tr.appendChild(actions);
    tb.appendChild(tr);
  }

  t.appendChild(tb);
  tw.appendChild(t);
  container.appendChild(tw);
  attachSortFilter(tw, { initialCol: _sortCol, initialDir: _sortDir, initialSearch: _usrSearch, onSortChange: (c, d) => { _sortCol = c; _sortDir = d; }, onSearchChange: v => { _usrSearch = v; } });
}

function openForm(existing, wrap) {
  const isNew = !existing;
  const u = existing ? { ...existing } : { id: newId('usr'), username: '', name: '', role: 'user', passwordHash: '' };

  const body = el('div', {});
  const nameI = input({ value: u.name, placeholder: 'Full name' });
  const usernameI = input({ value: u.username, placeholder: 'Username', autocomplete: 'off' });
  const roleS = select([{ value: 'admin', label: 'Admin' }, { value: 'user', label: 'User' }], u.role);
  const passwordI = input({ type: 'password', placeholder: isNew ? 'Password' : 'New password (leave blank to keep)', autocomplete: 'new-password' });

  body.appendChild(formRow('Name', nameI));
  body.appendChild(formRow('Username', usernameI));
  body.appendChild(formRow('Role', roleS));
  body.appendChild(formRow(isNew ? 'Password' : 'Change Password', passwordI));

  const saveBtn = button('Save', {
    variant: 'primary',
    onClick: async () => {
      if (saveBtn.disabled) return;
      saveBtn.disabled = true;
      try {
        const name = nameI.value.trim();
        const username = usernameI.value.trim();
        const password = passwordI.value;
        if (!name || !username) { toast('Name and username are required', 'danger'); return; }
        if (isNew && !password) { toast('Password is required', 'danger'); return; }
        if (password && password.length < MIN_PASSWORD_LENGTH) { toast(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`, 'danger'); return; }
        const dup = listActive('users').find(x => x.username === username && x.id !== u.id);
        if (dup) { toast('Username already taken', 'danger'); return; }
        // Prevent locking everyone out of user management: block demoting
        // the last remaining admin (including demoting yourself, since a
        // sole admin doing this would still leave zero admins afterward).
        if (!isNew && existing.role === 'admin' && roleS.value !== 'admin') {
          const otherAdmins = listActive('users').filter(x => x.role === 'admin' && x.id !== u.id).length;
          if (otherAdmins === 0) { toast('Cannot demote the last admin account — promote another user first', 'danger'); return; }
        }
        Object.assign(u, { name, username, role: roleS.value });
        if (password) {
          const { hash, salt, iter } = await hashPassword(password);
          u.passwordHash = hash;
          u.passwordSalt = salt;
          u.passwordIter = iter;
          // Ends this user's sessions on other devices (see requireAuth).
          if (!isNew) u.passwordChangedAt = Date.now();
        }
        upsert('users', u);
        if (password && !isNew && u.id === state.session?.userId) refreshSessionIssued();
        // The encryption key on this device is wrapped under a key derived
        // from the logged-in user's password — re-wrap it when that user
        // changes their OWN password, or their next sign-in here can't unlock
        // the data. (Another user's devices can't be updated from here: they
        // unlock with the new password once the team key is pasted again.)
        if (password && !isNew && u.id === state.session?.userId) {
          try { await rewrapKeysForNewPassword(password); }
          catch (e) { toast('Password changed, but the encryption key could not be re-secured on this device — you may need to paste the team key again after signing in. ' + e.message, 'warning', 10000); }
        } else if (password && !isNew) {
          toast('Password changed. If this user has the encryption key on their own device, they will need to paste the team key again after signing in with the new password.', 'info', 8000);
        }
        toast(isNew ? 'User created' : 'User updated', 'success');
        closeModal();
        const c = document.getElementById('content');
        c.innerHTML = '';
        c.appendChild(build());
      } finally {
        saveBtn.disabled = false;
      }
    }
  });

  openModal({ title: isNew ? 'New User' : 'Edit User', body, footer: [button('Cancel', { onClick: closeModal }), saveBtn] });
}
