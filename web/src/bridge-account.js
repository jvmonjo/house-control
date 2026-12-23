import { h } from './ui/dom.js';
import { icon } from './ui/icons.js';
import { t, locale } from './i18n.js';

const ROLE_LABELS = () => ({
  admin: t('Admin'),
  member: t('Member'),
  guest: t('Guest'),
});

const KEY_SOURCE_LABELS = () => ({
  file: t('External key file / Docker secret'),
  env: t('HOUSE_MASTER_KEY environment variable'),
  generated: t('Auto-generated key file (/data/.master.key)'),
});

function formatDate(iso) {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
  } catch {
    return iso;
  }
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function makePasswordInput({ id, name, autocomplete, required = true, minLength = 8 }) {
  const input = h('input', {
    id,
    name,
    type: 'password',
    autocomplete,
    ...(required ? { required: true } : {}),
    ...(minLength ? { minlength: String(minLength) } : {}),
    'aria-invalid': 'false',
  });
  const btn = h('button.pw-toggle', { type: 'button', 'aria-pressed': 'false', 'aria-label': t('Show password') }, t('Show'));
  btn.addEventListener('click', () => {
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    btn.textContent = showing ? t('Show') : t('Hide');
    btn.setAttribute('aria-pressed', String(!showing));
    btn.setAttribute('aria-label', showing ? t('Show password') : t('Hide password'));
    input.focus();
  });
  return { input, el: h('div.pw-row', input, btn) };
}

export async function bootAccount(root) {
  let tab = 'profile';
  let me = null;
  let users = [];
  let homes = [];
  let message = null; // { text, bad }
  let revealedToken = null;
  let confirmDeleteId = null;

  const statusBanner = () => (message ? h(`p.acc-msg${message.bad ? '.bad' : '.ok'}`, { role: 'status', 'aria-live': 'polite' }, message.text) : null);
  const setMsg = (text, bad = false) => {
    message = text ? { text, bad } : null;
    render();
  };

  async function refresh() {
    me = await api('./api/account/me');
    if (me.permissions?.usersManage) {
      const res = await api('./api/admin/users');
      users = res.users || [];
      const homesRes = await api('./api/homes').catch(() => ({ homes: [] }));
      homes = homesRes.homes || [];
    } else {
      users = [];
      homes = [];
    }
    render();
  }

  function renderProfileTab() {
    const roles = ROLE_LABELS();
    const sources = KEY_SOURCE_LABELS();
    const curPw = makePasswordInput({ id: 'pw-current', name: 'current-password', autocomplete: 'current-password', minLength: 1 });
    const newPw = makePasswordInput({ id: 'pw-new', name: 'new-password', autocomplete: 'new-password', minLength: 8 });
    const revokeOthers = h('input', { type: 'checkbox', id: 'pw-revoke-others', checked: true });

    const form = h('form.acc-form',
      h('h3', t('Change password')),
      h('div.auth-field', h('label', { for: 'pw-current' }, t('Current password')), curPw.el),
      h('div.auth-field', h('label', { for: 'pw-new' }, t('New password (at least 8 characters)')), newPw.el),
      h('label.acc-check', revokeOthers, h('span', t('Sign out other active sessions'))),
      h('button.btn.primary', { type: 'submit' }, t('Update password')),
    );
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await api('./api/account/password', {
          method: 'POST',
          body: JSON.stringify({
            currentPassword: curPw.input.value,
            newPassword: newPw.input.value,
            revokeOtherSessions: revokeOthers.checked,
          }),
        });
        curPw.input.value = '';
        newPw.input.value = '';
        await refresh();
        setMsg(t('Password updated'));
      } catch (err) {
        setMsg(err.message, true);
      }
    });

    const cards = [
      h('section.acc-section',
        h('div.acc-row-head',
          h('div',
            h('strong', me.user.displayName || me.user.username),
            h('div.acc-muted', `@${me.user.username}`),
          ),
          h(`span.acc-badge.role-${me.role}`, roles[me.role] || me.role),
        ),
        me.vault ? h('div.acc-vault',
          icon('shield', 15),
          h('span', `${t('Credentials encrypted at rest')}: ${me.vault.algorithm} · ${sources[me.vault.keySource] || me.vault.keySource}`),
        ) : null,
      ),
      (me.permissions?.servicesManage || me.permissions?.planWrite) ? h('section.acc-section',
        h('h3', t('Home & devices')),
        h('div.acc-actions',
          me.permissions?.servicesManage ? h('button.btn', { type: 'button', onclick: () => { location.href = './?mode=editor&section=connections'; } }, icon('link', 14), t('Connections')) : null,
          me.permissions?.planWrite ? h('button.btn', { type: 'button', onclick: () => { location.href = './?mode=editor&section=devices'; } }, icon('sliders', 14), t('Link devices')) : null,
          me.permissions?.planWrite ? h('button.btn', { type: 'button', onclick: () => { location.href = './?mode=editor'; } }, icon('edit', 14), t('Edit home')) : null,
        ),
      ) : null,
      h('section.acc-section', form),
    ];
    return cards;
  }

  function renderTokensTab() {
    const roles = ROLE_LABELS();
    const roleOptions = me.role === 'admin' ? ['admin', 'member', 'guest'] : me.role === 'member' ? ['member', 'guest'] : ['guest'];
    const nameInput = h('input', { id: 'tok-name', name: 'token-name', type: 'text', required: true, placeholder: t('e.g. Home Assistant shortcut') });
    const roleSelect = h('select', { id: 'tok-role' }, roleOptions.map((r) => h('option', { value: r, selected: r === me.role }, roles[r] || r)));
    const expiryInput = h('input', { id: 'tok-days', name: 'expiry-days', type: 'number', min: '1', max: '3650', placeholder: t('Never') });

    const form = h('form.acc-form',
      h('h3', t('Create API token')),
      h('div.acc-grid',
        h('div.auth-field', h('label', { for: 'tok-name' }, t('Name')), nameInput),
        h('div.auth-field', h('label', { for: 'tok-role' }, t('Role')), roleSelect),
        h('div.auth-field', h('label', { for: 'tok-days' }, t('Expires in (days)')), expiryInput),
      ),
      h('button.btn.primary', { type: 'submit' }, t('Create token')),
    );
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const res = await api('./api/account/tokens', {
          method: 'POST',
          body: JSON.stringify({
            name: nameInput.value.trim(),
            role: roleSelect.value,
            expiresInDays: expiryInput.value ? Number(expiryInput.value) : null,
          }),
        });
        revealedToken = res.token;
        await refresh();
        setMsg(t('Token created — copy it now, it will not be shown again'));
      } catch (err) {
        setMsg(err.message, true);
      }
    });

    const revealBox = revealedToken ? h('section.acc-section.acc-reveal',
      h('div.acc-muted', t('Copy this API token now. For security, it is stored hashed and cannot be viewed again.')),
      h('div.acc-copy-row',
        h('code', revealedToken),
        h('button.btn', {
          type: 'button',
          onclick: async () => {
            try { await navigator.clipboard.writeText(revealedToken); setMsg(t('Copied')); } catch { /* ignore */ }
          },
        }, t('Copy')),
        h('button.btn', { type: 'button', onclick: () => { revealedToken = null; render(); } }, t('Done')),
      ),
    ) : null;

    const list = (me.tokens || []).length
      ? h('div.acc-list', me.tokens.map((tok) => h('div.acc-item',
        h('div.acc-item-main',
          h('strong', tok.name),
          h('div.acc-muted', [tok.prefix, tok.username && `@${tok.username}`, `${t('Last used')}: ${formatDate(tok.lastUsedAt)}`, tok.expiresAt ? `${t('Expires')}: ${formatDate(tok.expiresAt)}` : t('No expiry')].filter(Boolean).join(' · ')),
        ),
        h(`span.acc-badge.role-${tok.role}`, roles[tok.role] || tok.role),
        h('button.btn.danger', {
          type: 'button',
          onclick: async () => {
            try {
              await api(`./api/account/tokens/${encodeURIComponent(tok.id)}`, { method: 'DELETE' });
              await refresh();
              setMsg(t('Token revoked'));
            } catch (err) {
              setMsg(err.message, true);
            }
          },
        }, t('Revoke')),
      )))
      : h('p.acc-muted', t('No API tokens yet.'));

    return [revealBox, h('section.acc-section', form), h('section.acc-section', h('h3', t('Active tokens')), list)];
  }

  function renderSessionsTab() {
    const list = (me.sessions || []).length
      ? h('div.acc-list', me.sessions.map((s) => h('div.acc-item',
        h('div.acc-item-main',
          h('strong', s.current ? t('This device') : (s.userAgent || t('Browser session')).slice(0, 64)),
          h('div.acc-muted', [s.ip, `${t('Last active')}: ${formatDate(s.lastSeenAt)}`].filter(Boolean).join(' · ')),
        ),
        s.current ? h('span.acc-badge.role-admin', t('Current')) : null,
        h('button.btn.danger', {
          type: 'button',
          onclick: async () => {
            try {
              await api(`./api/account/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
              if (s.current) { location.reload(); return; }
              await refresh();
              setMsg(t('Session revoked'));
            } catch (err) {
              setMsg(err.message, true);
            }
          },
        }, t('Revoke')),
      )))
      : h('p.acc-muted', t('No active sessions.'));
    return [h('section.acc-section', h('h3', t('Active sessions')), list)];
  }

  function renderUsersTab() {
    const roles = ROLE_LABELS();
    // Checkbox group for home access. selected=null means every home.
    // onChange receives null when all are ticked, else the id array.
    const homesPicker = (selected, { disabled = false, onChange } = {}) => {
      if (!homes.length) return null;
      const boxes = homes.map((home) => {
        const box = h('input', {
          type: 'checkbox',
          checked: selected === null || selected === undefined || selected.includes(home.id),
          ...(disabled ? { disabled: true } : {}),
        });
        box.addEventListener('change', () => {
          const ids = homes.filter((_, i) => boxes[i].box.checked).map((h2) => h2.id);
          onChange?.(ids.length === homes.length ? null : ids);
        });
        return { home, box, el: h('label.acc-check', box, h('span', home.name)) };
      });
      return {
        el: h('div.acc-homes',
          h('div.acc-muted', t('Homes this user can access')),
          boxes.map((b) => b.el),
          disabled ? h('div.acc-muted', t('Admins can access every home')) : null,
        ),
        value: () => {
          const ids = boxes.filter((b) => b.box.checked).map((b) => b.home.id);
          return ids.length === homes.length ? null : ids;
        },
      };
    };
    const uName = h('input', { id: 'new-user-name', name: 'new-username', type: 'text', required: true, minlength: '2', spellcheck: 'false', autocorrect: 'off', autocapitalize: 'none', autocomplete: 'off' });
    const uDisplay = h('input', { id: 'new-user-display', name: 'new-display-name', type: 'text', autocomplete: 'off' });
    const uPw = makePasswordInput({ id: 'new-user-pw', name: 'new-user-password', autocomplete: 'new-password', minLength: 8 });
    const uRole = h('select', { id: 'new-user-role' },
      h('option', { value: 'member', selected: true }, roles.member),
      h('option', { value: 'guest' }, roles.guest),
      h('option', { value: 'admin' }, roles.admin),
    );
    const uCam = h('input', { type: 'checkbox', id: 'new-user-cam' });
    const newHomes = homesPicker(null);
    const camRow = h('label.acc-check', { hidden: true }, uCam, h('span', t('Allow cameras for guest')));
    uRole.addEventListener('change', () => { camRow.hidden = uRole.value !== 'guest'; });

    const form = h('form.acc-form',
      h('h3', t('Add user')),
      h('div.acc-grid',
        h('div.auth-field', h('label', { for: 'new-user-name' }, t('Username')), uName),
        h('div.auth-field', h('label', { for: 'new-user-display' }, t('Display name')), uDisplay),
        h('div.auth-field', h('label', { for: 'new-user-role' }, t('Role')), uRole),
      ),
      h('div.auth-field', h('label', { for: 'new-user-pw' }, t('Password (at least 8 characters)')), uPw.el),
      camRow,
      newHomes?.el,
      h('button.btn.primary', { type: 'submit' }, t('Create user')),
    );
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await api('./api/admin/users', {
          method: 'POST',
          body: JSON.stringify({
            username: uName.value.trim(),
            displayName: uDisplay.value.trim(),
            password: uPw.input.value,
            role: uRole.value,
            allowCameras: uCam.checked,
            homes: newHomes ? newHomes.value() : null,
          }),
        });
        await refresh();
        setMsg(t('User created'));
      } catch (err) {
        setMsg(err.message, true);
      }
    });

    const userList = h('div.acc-list', users.map((u) => {
      const roleSel = h('select.acc-mini-select', { 'aria-label': t('Role') },
        ['admin', 'member', 'guest'].map((r) => h('option', { value: r, selected: u.role === r }, roles[r])),
      );
      roleSel.addEventListener('change', async () => {
        try {
          await api(`./api/admin/users/${encodeURIComponent(u.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ role: roleSel.value }),
          });
          await refresh();
          setMsg(t('User updated'));
        } catch (err) {
          roleSel.value = u.role;
          setMsg(err.message, true);
        }
      });

      const camToggle = u.role === 'guest'
        ? h('button.btn', {
          type: 'button',
          onclick: async () => {
            try {
              await api(`./api/admin/users/${encodeURIComponent(u.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({ allowCameras: !u.allowCameras }),
              });
              await refresh();
              setMsg(t('User updated'));
            } catch (err) {
              setMsg(err.message, true);
            }
          },
        }, u.allowCameras ? t('Cameras: on') : t('Cameras: off'))
        : null;

      const disableBtn = h('button.btn', {
        type: 'button',
        onclick: async () => {
          try {
            await api(`./api/admin/users/${encodeURIComponent(u.id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ disabled: !u.disabled }),
            });
            await refresh();
            setMsg(u.disabled ? t('User enabled') : t('User disabled'));
          } catch (err) {
            setMsg(err.message, true);
          }
        },
      }, u.disabled ? t('Enable') : t('Disable'));

      const deleteControl = confirmDeleteId === u.id
        ? h('div.acc-inline-confirm',
          h('button.btn.danger', {
            type: 'button',
            onclick: async () => {
              try {
                await api(`./api/admin/users/${encodeURIComponent(u.id)}`, { method: 'DELETE' });
                confirmDeleteId = null;
                await refresh();
                setMsg(t('User deleted'));
              } catch (err) {
                confirmDeleteId = null;
                setMsg(err.message, true);
              }
            },
          }, t('Confirm')),
          h('button.btn', { type: 'button', onclick: () => { confirmDeleteId = null; render(); } }, t('Cancel')),
        )
        : h('button.btn.danger', { type: 'button', onclick: () => { confirmDeleteId = u.id; render(); } }, t('Delete'));

      const picker = homesPicker(u.homes, {
        disabled: u.role === 'admin',
        onChange: async (next) => {
          try {
            await api(`./api/admin/users/${encodeURIComponent(u.id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ homes: next }),
            });
            await refresh();
            setMsg(t('User updated'));
          } catch (err) {
            await refresh();
            setMsg(err.message, true);
          }
        },
      });

      return h(`div.acc-item${u.disabled ? '.disabled' : ''}`,
        h('div.acc-item-main',
          h('strong', `${u.displayName || u.username}${u.id === me.user.id ? ` (${t('you')})` : ''}`),
          h('div.acc-muted', [`@${u.username}`, u.disabled && t('Disabled'), u.lastLoginAt && `${t('Last sign-in')}: ${formatDate(u.lastLoginAt)}`].filter(Boolean).join(' · ')),
          picker?.el,
        ),
        h('div.acc-actions', roleSel, camToggle, disableBtn, deleteControl),
      );
    }));

    return [
      h('section.acc-section.acc-wide', h('h3', t('Users')), userList),
      h('section.acc-section', form),
      h('section.acc-section.acc-muted',
        h('strong', `${t('Roles')}: `),
        `${roles.admin} (${t('full access')}) · ${roles.member} (${t('control devices and cameras')}) · ${roles.guest} (${t('read-only, optional cameras')})`,
      ),
    ];
  }

  // iOS can hand over a file whose text() fails ("The object can not be
  // found here") for iCloud/chat attachments; FileReader materialises it.
  function readFileText(file) {
    return file.text().catch(() => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    }));
  }

  function downloadJson(obj, filename) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderBackupTab() {
    const exportPlanBtn = h('button.btn', {
      type: 'button',
      onclick: async () => {
        try {
          const plan = await api('./api/plan');
          const slug = String(plan?.name || 'home').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'home';
          downloadJson(plan, `${slug}.json`);
          setMsg(t('Plan exported'));
        } catch (err) {
          setMsg(err.message, true);
        }
      },
    }, t('Export plan (.json)'));

    const importPlan = (asNew) => () => {
      const input = h('input', { type: 'file', accept: 'application/json,.json' });
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
          const json = JSON.parse(await readFileText(file));
          const res = await api(`./api/plan${asNew ? '?as=new' : ''}`, { method: 'PUT', body: JSON.stringify(json) });
          setMsg(asNew ? t('Imported as new home “{name}”', { name: res.name || json.name || '' }) : t('Plan imported and applied'));
        } catch (err) {
          setMsg(err.message, true);
        }
      });
      input.click();
    };
    const importPlanBtn = h('button.btn', { type: 'button', onclick: importPlan(false) }, t('Import plan (.json)'));
    const importNewHomeBtn = h('button.btn', { type: 'button', onclick: importPlan(true) }, t('Import as new home (.json)'));

    const incPlan = h('input', { type: 'checkbox', id: 'bk-inc-plan', checked: true });
    const incSecrets = h('input', { type: 'checkbox', id: 'bk-inc-secrets', checked: true });
    const incUsers = h('input', { type: 'checkbox', id: 'bk-inc-users', checked: true });
    const expPw = makePasswordInput({ id: 'bk-export-pw', name: 'backup-passphrase', autocomplete: 'new-password', minLength: 8 });

    const exportForm = h('form.acc-form',
      h('h3', t('Export encrypted backup')),
      h('p.acc-muted', t('Encrypts your backup with AES-256-GCM using a passphrase derived via scrypt.')),
      h('label.acc-check', incPlan, h('span', t('Floor plan & device links'))),
      h('label.acc-check', incSecrets, h('span', t('Integration credentials (HA, Hue, Homebridge, Roborock, TVs)'))),
      h('label.acc-check', incUsers, h('span', t('Users & API tokens'))),
      h('div.auth-field', h('label', { for: 'bk-export-pw' }, t('Backup passphrase (at least 8 characters)')), expPw.el),
      h('button.btn.primary', { type: 'submit' }, t('Download encrypted backup')),
    );
    exportForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const res = await api('./api/admin/backup/export', {
          method: 'POST',
          body: JSON.stringify({
            passphrase: expPw.input.value,
            includePlan: incPlan.checked,
            includeSecrets: incSecrets.checked,
            includeUsers: incUsers.checked,
          }),
        });
        downloadJson(res.backup, res.filename || 'house-control-backup.hcbackup.json');
        expPw.input.value = '';
        setMsg(t('Encrypted backup downloaded'));
      } catch (err) {
        setMsg(err.message, true);
      }
    });

    const restoreFile = h('input', { id: 'bk-restore-file', type: 'file', accept: '.hcbackup.json,application/json,.json', required: true });
    const restorePw = makePasswordInput({ id: 'bk-restore-pw', name: 'restore-passphrase', autocomplete: 'off', minLength: 1 });
    const resPlan = h('input', { type: 'checkbox', id: 'bk-res-plan', checked: true });
    const resSecrets = h('input', { type: 'checkbox', id: 'bk-res-secrets', checked: true });
    const resUsers = h('input', { type: 'checkbox', id: 'bk-res-users', checked: false });

    const restoreForm = h('form.acc-form',
      h('h3', t('Restore encrypted backup')),
      h('div.auth-field', h('label', { for: 'bk-restore-file' }, t('Backup file (.hcbackup.json)')), restoreFile),
      h('div.auth-field', h('label', { for: 'bk-restore-pw' }, t('Backup passphrase')), restorePw.el),
      h('label.acc-check', resPlan, h('span', t('Restore floor plan & device links'))),
      h('label.acc-check', resSecrets, h('span', t('Restore integration credentials'))),
      h('label.acc-check', resUsers, h('span', t('Restore users & API tokens (signs out all active sessions)'))),
      h('button.btn.primary', { type: 'submit' }, t('Restore backup')),
    );
    restoreForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const file = restoreFile.files?.[0];
      if (!file) { setMsg(t('Choose a backup file'), true); return; }
      try {
        const backup = JSON.parse(await readFileText(file));
        const res = await api('./api/admin/backup/restore', {
          method: 'POST',
          body: JSON.stringify({
            passphrase: restorePw.input.value,
            backup,
            restorePlan: resPlan.checked,
            restoreSecrets: resSecrets.checked,
            restoreUsers: resUsers.checked,
          }),
        });
        restorePw.input.value = '';
        if (res.restored?.users) {
          location.href = './';
          return;
        }
        const parts = [];
        if (res.restored?.plan) parts.push(t('plan'));
        if (res.restored?.secrets?.length) parts.push(res.restored.secrets.join(', '));
        setMsg(parts.length ? `${t('Backup restored')}: ${parts.join(' · ')}` : t('Backup restored'));
      } catch (err) {
        setMsg(err.message, true);
      }
    });

    return [
      h('section.acc-section.acc-wide',
        h('h3', t('Plan file & devices')),
        h('p.acc-muted', t('Plain JSON plan of the active home, including rooms, furniture, scenes, and linked devices (no credentials). Import replaces the active home, or adds the plan as a new home.')),
        h('div.acc-actions', exportPlanBtn, importPlanBtn, importNewHomeBtn),
      ),
      h('section.acc-section', exportForm),
      h('section.acc-section', restoreForm),
    ];
  }

  function render() {
    if (!me) return;
    const tabs = [
      { id: 'profile', label: t('Account') },
      { id: 'tokens', label: t('API tokens') },
      { id: 'sessions', label: t('Sessions') },
    ];
    if (me.permissions?.usersManage) {
      tabs.push({ id: 'users', label: t('Users') });
      tabs.push({ id: 'backup', label: t('Backup') });
    }

    let content;
    if (tab === 'tokens') content = renderTokensTab();
    else if (tab === 'sessions') content = renderSessionsTab();
    else if (tab === 'users' && me.permissions?.usersManage) content = renderUsersTab();
    else if (tab === 'backup' && me.permissions?.usersManage) content = renderBackupTab();
    else content = renderProfileTab();

    const page = h('div.account-page',
      h('div.account-card',
        h('header.account-header',
          h('button.btn', { type: 'button', onclick: () => { location.href = './'; } }, icon('back', 15), t('Back')),
          h('h1', me.permissions?.usersManage ? t('Users & security') : t('Account')),
          h('button.btn.danger', {
            type: 'button',
            onclick: async () => {
              await fetch('./api/auth/logout', { method: 'POST' }).catch(() => {});
              location.href = './';
            },
          }, t('Sign out')),
        ),
        h('nav.account-tabs', tabs.map((item) => h(`button.acc-tab${tab === item.id ? '.active' : ''}`, {
          type: 'button',
          onclick: () => { tab = item.id; message = null; render(); },
        }, item.label))),
        statusBanner(),
        h('div.account-body', content),
      ),
    );
    root.replaceChildren(page);
  }

  await refresh();
}
