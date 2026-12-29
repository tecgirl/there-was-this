(function () {
  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let data = null; // { totals, folders, unfiled, mutes }
  let scope = 'all'; // all | unread | starred | feed:<id> | folder:<id>
  let searchMuted = true; // whether search results include muted stories
  let searchField = 'all'; // what a search looks in: all | title | content
  let items = [];
  let hiddenHere = 0;
  let muteStats = null; // { days, total, perMute } for the filters list
  let selectedId = null;
  let readerToken = 0;
  const collapsed = new Set(JSON.parse(localStorage.getItem('twt-collapsed') || '[]'));

  // ---------- accounts ----------

  let authMode = 'login';
  let signupMode = 'open';

  function renderAuth() {
    const signup = authMode === 'signup';
    $('#authSubmit').textContent = signup ? 'Create account' : 'Sign in';
    $('#authSwitch').textContent = signup ? 'I already have an account' : 'Create an account';
    $('#authSwitch').hidden = !signup && signupMode === 'closed';
    $('#codeRow').hidden = !(signup && signupMode === 'code');
    $('#authForm').password.autocomplete = signup ? 'new-password' : 'current-password';
    $('#authError').textContent = '';
  }

  async function showAuth() {
    try { signupMode = (await api('/auth/config')).signup; } catch { /* keep default */ }
    $('#auth').hidden = false;
    document.body.classList.add('locked');
    renderAuth();
    $('#authForm').username.focus();
  }

  function hideAuth() {
    $('#auth').hidden = true;
    document.body.classList.remove('locked');
    $('#authForm').password.value = '';
  }

  function bindAuth() {
    $('#authSwitch').addEventListener('click', () => {
      authMode = authMode === 'login' ? 'signup' : 'login';
      renderAuth();
    });
    $('#authForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      const btn = $('#authSubmit');
      btn.disabled = true;
      $('#authError').textContent = '';
      try {
        await api(authMode === 'signup' ? '/auth/signup' : '/auth/login', {
          method: 'POST',
          body: { username: f.username.value.trim(), password: f.password.value, code: f.code.value.trim() },
        });
        hideAuth();
        await start();
      } catch (err) {
        $('#authError').textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    });
    $('#accountBtn').addEventListener('click', openAccount);
  }

  function openAccount() {
    let dlg = $('#accountDlg');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'accountDlg';
      document.body.appendChild(dlg);
      dlg.addEventListener('click', async (e) => {
        if (e.target === dlg || e.target.closest('[data-close]')) return dlg.close();
        if (e.target.closest('#openAdmin')) { dlg.close(); return openAdmin(); }
        if (e.target.closest('#signOut')) {
          await api('/auth/logout', { method: 'POST' }).catch(() => {});
          location.reload();
        }
        if (e.target.closest('#deleteAccount')) {
          const pw = prompt('This permanently deletes your account, feeds, folders, stars and mute filters. Type your password to confirm.');
          if (!pw) return;
          try {
            await api('/account', { method: 'DELETE', body: { password: pw } });
            location.reload();
          } catch (err) { toast(err.message); }
        }
      });
      dlg.addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target;
        try {
          await api('/account/password', { method: 'POST', body: { current: f.current.value, next: f.next.value } });
          f.reset();
          toast('Password changed. Other devices have been signed out.');
        } catch (err) { toast(err.message); }
      });
    }
    dlg.innerHTML = `<div class="dialog-inner">
      <div style="display:flex;justify-content:space-between;align-items:baseline"><h2>Account</h2><button type="button" data-close>Close</button></div>
        <p>Signed in as <strong>${esc(data?.user?.username || '')}</strong>.</p>
        <p class="hint">There Was This v${esc(data?.version || '')}</p>
        <p><button type="button" id="signOut">Sign out</button>${data?.user?.isAdmin ? ' <button type="button" id="openAdmin">Admin</button>' : ''}</p>
        <div class="section-label">Change password</div>
        <form class="account-form">
          <label>Current password<input name="current" type="password" autocomplete="current-password" required></label>
          <label>New password (8+ characters)<input name="next" type="password" autocomplete="new-password" minlength="8" required></label>
          <button type="submit">Change password</button>
        </form>
        <div class="section-label">Delete account</div>
        <p>Removes everything that belongs to you. There is no undo. Export your feeds first from Manage feeds.</p>
        <p><button type="button" id="deleteAccount" class="danger">Delete my account</button></p>
      </div>`;
    dlg.showModal();
  }

  // ---------- mute filters dialog ----------

  const allFeeds = () => data.folders.flatMap((f) => f.feeds).concat(data.unfiled);

  // How many recent stories each filter has hidden. Fetched only when the list or dialog is showing.
  let statsAt = 0;
  let statsLoading = false;
  function ensureMuteStats() {
    if (statsLoading || !data?.mutes?.length) return;
    if (muteStats && Date.now() - statsAt < 60000) return;
    statsLoading = true;
    api('/mutes/stats')
      .then((r) => { muteStats = r; statsAt = Date.now(); })
      .catch(() => {})
      .finally(() => {
        statsLoading = false;
        if (muteStats) {
          if (!document.activeElement?.closest?.('#sidebar form')) renderSidebar();
          if ($('#mutesDlg')?.open) renderMutes($('#mutesDlg [name=scope]')?.value || '');
        }
      });
  }
  const resetMuteStats = () => { muteStats = null; statsAt = 0; };
  const hidCount = (m) => (muteStats && muteStats.perMute[m.id] != null ? muteStats.perMute[m.id] : null);
  const hidText = (m) => { const n = hidCount(m); return n == null ? '' : n === 0 ? ' · nothing hidden yet' : ` · hid ${n}`; };

  function muteScopeLabel(m) {
    if (m.folderId) {
      const f = data.folders.find((x) => x.id === m.folderId);
      return f ? ` · in ${esc(f.name)}` : '';
    }
    if (m.feedId) {
      const f = allFeeds().find((x) => x.id === m.feedId);
      return f ? ` · ${esc(f.title)}` : '';
    }
    return '';
  }

  function openMutes() {
    let dlg = $('#mutesDlg');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'mutesDlg';
      document.body.appendChild(dlg);
      dlg.addEventListener('click', async (e) => {
        if (e.target === dlg || e.target.closest('[data-close]')) return dlg.close();
        const rm = e.target.closest('[data-unmute]');
        if (!rm) return;
        try {
          await api(`/mutes/${rm.dataset.unmute}`, { method: 'DELETE' });
          resetMuteStats();
          await loadFeeds();
          await loadItems();
          renderMutes();
        } catch (err) { toast(err.message); }
      });
      dlg.addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target;
        const phrase = f.phrase.value.trim();
        const [kind, id] = f.scope.value.split(':');
        const body = { phrase, wholeWord: f.wholeWord.checked };
        if (kind === 'folder') body.folderId = Number(id);
        if (kind === 'feed') body.feedId = Number(id);
        try {
          await api('/mutes', { method: 'POST', body });
          resetMuteStats();
          toast(`Muted “${phrase}”.`);
          await loadFeeds();
          await loadItems();
          renderMutes(f.scope.value);
        } catch (err) { toast(err.message); }
      });
    }
    renderMutes();
    dlg.showModal();
    dlg.querySelector('[name=phrase]')?.focus();
  }

  function renderMutes(keepScope = '') {
    const dlg = $('#mutesDlg');
    const folders = data.folders.map((f) => `<option value="folder:${f.id}">${esc(f.name)}</option>`).join('');
    const feeds = allFeeds().slice().sort((x, y) => x.title.localeCompare(y.title)).map((f) => `<option value="feed:${f.id}">${esc(f.title)}</option>`).join('');
    const rows = data.mutes.map((m) => `<div class="mute-row"><span>“${esc(m.phrase)}”${muteScopeLabel(m)}${m.wholeWord ? '' : ' · any part of a word'}${hidText(m)}</span>
      <button class="x" data-unmute="${m.id}" title="Remove this filter">×</button></div>`).join('');
    dlg.innerHTML = `<div class="dialog-inner">
      <div style="display:flex;justify-content:space-between;align-items:baseline"><h2>Mute filters</h2><button type="button" data-close>Close</button></div>
      <p>Stories with a muted word or phrase in the title, author, summary or article text are hidden. They stay unread, so removing the mute brings them back.</p>
      <div class="section-label">Add a mute filter</div>
      <form class="account-form mute-form">
        <label>Word or phrase<input name="phrase" required minlength="2" maxlength="100" autocomplete="off" placeholder="for example: celebrity gossip"></label>
        <label>Where
          <select name="scope">
            <option value="all">All feeds</option>
            ${folders ? `<optgroup label="A folder">${folders}</optgroup>` : ''}
            ${feeds ? `<optgroup label="One feed">${feeds}</optgroup>` : ''}
          </select>
        </label>
        <label class="check"><input type="checkbox" name="wholeWord" checked> Whole word only (so “AI” doesn’t match “said”)</label>
        <button type="submit">Add mute filter</button>
      </form>
      <div class="section-label">Your mute filters</div>
      ${muteStats && data.mutes.length ? `<p class="hint">${muteStats.total === 0 ? 'Nothing recent matches your filters.' : `Your filters hid ${muteStats.total} ${muteStats.total === 1 ? 'story' : 'stories'} in the last ${muteStats.days} days.`}</p>` : ''}
      ${rows || '<div class="mute-row" style="color:var(--muted)">None yet.</div>'}
    </div>`;
    if (keepScope) dlg.querySelector('[name=scope]').value = keepScope;
    ensureMuteStats();
  }

  // ---------- admin ----------

  async function openAdmin() {
    let dlg = $('#adminDlg');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'adminDlg';
      document.body.appendChild(dlg);
      dlg.addEventListener('change', (e) => {
        if (e.target.name === 'mode') dlg.querySelector('#codeField').hidden = e.target.value !== 'code';
      });
      dlg.addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target;
        try {
          await api('/admin/signup', { method: 'PUT', body: { mode: f.mode.value, code: f.code.value } });
          toast('Sign-up setting saved');
          await renderAdmin();
        } catch (err) { toast(err.message); }
      });
      dlg.addEventListener('click', async (e) => {
        if (e.target === dlg || e.target.closest('[data-close]')) return dlg.close();
        const reset = e.target.closest('[data-reset]');
        const del = e.target.closest('[data-del]');
        try {
          if (reset) {
            if (!confirm(`Set a new temporary password for ${reset.dataset.name}? They will be signed out everywhere.`)) return;
            const r = await api(`/admin/users/${reset.dataset.reset}/password`, { method: 'POST', body: {} });
            $('#adminNote').innerHTML = `New password for <strong>${esc(reset.dataset.name)}</strong>: <code>${esc(r.password)}</code><br>Shown once. Pass it on and ask them to change it from Account.`;
          } else if (del) {
            if (!confirm(`Delete ${del.dataset.name} and all of their data? This cannot be undone.`)) return;
            await api(`/admin/users/${del.dataset.del}`, { method: 'DELETE' });
            await renderAdmin();
          }
        } catch (err) { toast(err.message); }
      });
    }
    await renderAdmin();
    if (!dlg.open) dlg.showModal();
  }

  async function renderAdmin() {
    const dlg = $('#adminDlg');
    const r = await api('/admin/users');
    const rows = r.users.map((u) => `<tr>
      <td>${esc(u.username)}${u.you ? ' (you)' : ''}${u.admin ? ' · admin' : ''}</td>
      <td>${new Date(u.created).toLocaleDateString()}</td>
      <td>${u.signedIn ? 'signed in' : ''}</td>
      <td>${u.you || u.admin ? '' : `<button type="button" data-reset="${u.id}" data-name="${esc(u.username)}">New password</button> <button type="button" class="danger" data-del="${u.id}" data-name="${esc(u.username)}">Delete</button>`}</td></tr>`).join('');
    dlg.innerHTML = `<div class="dialog-inner">
      <div style="display:flex;justify-content:space-between;align-items:baseline"><h2>Admin</h2><button type="button" data-close>Close</button></div>
      <p>${r.total} of ${r.max} accounts. You can manage accounts here but you cannot see anyone's feeds or reading.</p>
      <div class="section-label">Who can sign up</div>
      <form class="account-form" id="signupForm">
        <label class="check"><input type="radio" name="mode" value="open" ${r.signup === 'open' ? 'checked' : ''}> Open: anyone can create an account</label>
        <label class="check"><input type="radio" name="mode" value="code" ${r.signup === 'code' ? 'checked' : ''}> Invitation code: only people with the code</label>
        <label id="codeField" ${r.signup === 'code' ? '' : 'hidden'}>Invitation code<input name="code" value="${esc(r.signupCode)}" autocomplete="off" maxlength="100"></label>
        <label class="check"><input type="radio" name="mode" value="closed" ${r.signup === 'closed' ? 'checked' : ''}> Closed: no new accounts</label>
        <button type="submit">Save</button>
        ${r.fromHost ? '<p class="hint">Currently set by the host. Saving here takes over.</p>' : ''}
      </form>
      <p id="adminNote" class="admin-note"></p>
      <table class="admin-table"><thead><tr><th>Username</th><th>Joined</th><th></th><th></th></tr></thead><tbody>${rows}</tbody></table>
    </div>`;
  }

  // ---------- helpers ----------

  async function api(path, { method = 'GET', body, text = false } = {}) {
    const opts = { method, headers: { 'x-requested-with': 'twt' } };
    if (body !== undefined) {
      if (text) {
        opts.headers['content-type'] = 'text/x-opml';
        opts.body = body;
      } else {
        opts.headers['content-type'] = 'application/json';
        opts.body = JSON.stringify(body);
      }
    }
    const res = await fetch('/api' + path, opts);
    if (res.status === 401 && !path.startsWith('/auth/')) {
      showAuth();
      throw new Error('Please sign in');
    }
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
      throw new Error(msg);
    }
    return res.status === 204 ? null : res.json();
  }

  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 3800);
  }

  function setStatus(msg) {
    $('#status').textContent = msg;
  }

  function relTime(ts) {
    const mins = Math.round((Date.now() - ts) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 48) return `${hrs}h ago`;
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  const fullDate = (ts) => new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

  function scopeName() {
    if (scope === 'all') return 'All stories';
    if (scope === 'unread') return 'Unread';
    if (scope === 'starred') return 'Starred';
    if (scope === 'top') return 'Top Stories';
    if (scope === 'muted') return 'Muted';
    if (scope.startsWith('muted:')) {
      const [, t, id] = scope.split(':');
      const name = t === 'feed'
        ? data.folders.flatMap((x) => x.feeds).concat(data.unfiled).find((x) => String(x.id) === id)?.title
        : data.folders.find((x) => String(x.id) === id)?.name;
      return `Muted · ${name || ''}`.trim();
    }
    if (scope.startsWith('search:')) return `Search: ${scope.slice(7)}`;
    const [type, id] = scope.split(':');
    if (type === 'feed') {
      const f = data.folders.flatMap((x) => x.feeds).concat(data.unfiled).find((x) => String(x.id) === id);
      return f ? f.title : 'Feed';
    }
    const folder = data.folders.find((x) => String(x.id) === id);
    return folder ? folder.name : 'Folder';
  }

  // ---------- sidebar ----------

  function folderBlock(key, name, unread, feeds) {
    const isCollapsed = collapsed.has(key);
    const scoped = key !== 'unfiled' && scope === 'folder:' + key;
    let h = `<div class="folder-row ${scoped ? 'active' : ''}">
      <span class="chev" data-collapse="${esc(key)}" title="Collapse">${isCollapsed ? '▸' : '▾'}</span>
      <span class="name" data-folder="${esc(key)}">${esc(name)}</span>
      <span class="count ${unread ? 'hot' : ''}">${unread || ''}</span></div>`;
    if (!isCollapsed) {
      for (const f of feeds) {
        h += `<button class="feed-row ${scope === 'feed:' + f.id ? 'active' : ''} ${f.lastError ? 'error' : ''}" data-feed="${f.id}" title="${esc(f.lastError || f.xmlUrl)}">
          <span class="name">${esc(f.title)}</span><span class="count ${f.unread ? 'hot' : ''}">${f.unread || ''}</span></button>`;
      }
    }
    return h;
  }

  function renderSidebar() {
    const unreadNav = data.totals.unread;
    const navRow = (key, label, count, hot) =>
      `<button class="nav-row ${scope === key ? 'active' : ''}" data-scope="${key}"><span>${label}</span><span class="count ${hot ? 'hot' : ''}">${count || ''}</span></button>`;

    let h = `<div class="section-label">Reading</div>
      ${navRow('all', 'All stories', '')}
      ${navRow('unread', 'Unread', unreadNav, unreadNav > 0)}
      ${navRow('starred', 'Starred', data.totals.starred)}
      ${navRow('top', 'Top Stories', '')}
      ${data.mutes.length ? navRow('muted', 'Muted', muteStats ? muteStats.total : '') : ''}`;
    ensureMuteStats();

    // Sections (folders) can be hidden as a whole; open by default, remembered in this browser.
    const sectionsOpen = localStorage.getItem('twt-sections-open') !== '0';
    h += `<div class="section-label"><button type="button" class="link-btn" data-toggle-sections aria-expanded="${sectionsOpen}">${sectionsOpen ? '▾' : '▸'} Sections</button></div>`;
    if (sectionsOpen) {
      for (const f of data.folders) h += folderBlock(String(f.id), f.name, f.unread, f.feeds);
      if (data.unfiled.length) {
        h += folderBlock('unfiled', 'Unfiled', data.unfiled.reduce((s, f) => s + f.unread, 0), data.unfiled);
      }
      if (data.saved?.length) {
        const savedOpen = !collapsed.has('saved');
        h += `<div class="folder-row saved-head"><span class="chev" data-collapse="saved" title="${savedOpen ? 'Collapse' : 'Expand'}">${savedOpen ? '▾' : '▸'}</span><span class="name section-label">Saved searches</span><span class="count">${data.saved.length}</span></div>`;
        if (savedOpen) for (const s of data.saved) {
          h += `<div class="folder-row"><span class="name" data-saved="${s.id}" title="Search: ${esc(s.query)}">${esc(s.query)}</span><button type="button" class="link-btn" data-del-saved="${s.id}" title="Remove saved search">✕</button></div>`;
        }
      }
    }

    // Collapsed by default; the choice is remembered in this browser.
    const mutesOpen = localStorage.getItem('twt-mutes-open') === '1';
    h += `<div class="section-label mutes-head"><button type="button" class="link-btn" data-toggle-mutes aria-expanded="${mutesOpen}">${mutesOpen ? '▾' : '▸'} Mute filters${data.mutes.length ? ` (${data.mutes.length})` : ''}</button>
      <button type="button" class="link-btn" data-open-mutes title="Add or manage mute filters">+ Add</button></div>`;
    if (mutesOpen) {
      if (!data.mutes.length) {
        h += `<div class="mute-row" style="color:var(--muted)">None yet. Use “+ Add”, or “Mute…” in the reader.</div>`;
      }
      for (const m of data.mutes) {
        h += `<div class="mute-row"><span>“${esc(m.phrase)}”${muteScopeLabel(m)}${m.wholeWord ? '' : ' · any part of a word'}${hidText(m)}</span>
          <button class="x" data-unmute="${m.id}" title="Remove this filter">×</button></div>`;
      }
      ensureMuteStats();
    }

    const options = [`<option value="">Unfiled</option>`]
      .concat(data.folders.map((f) => `<option value="${f.id}">${esc(f.name)}</option>`))
      .join('');
    h += `<div class="section-label">Search stories</div>
      <form id="searchForm" class="add-form">
        <input name="q" type="search" placeholder="Search titles and text" value="${scope.startsWith('search:') ? esc(scope.slice(7)) : ''}" autocomplete="off">
        <label class="check"><input type="checkbox" name="withMuted" ${searchMuted ? 'checked' : ''}> include muted stories</label>
        <div class="row"><select name="field" aria-label="Search in">${[['all', 'All'], ['title', 'Title'], ['content', 'Content']].map(([v, n]) => `<option value="${v}" ${searchField === v ? 'selected' : ''}>${n}</option>`).join('')}</select><button>Search</button>${scope.startsWith('search:') ? '<button type="button" data-save-search>Save</button><button type="button" data-clear-search>Clear</button>' : ''}</div>
      </form>
      <div class="section-label">Add a feed</div>
      <form id="addFeed" class="add-form">
        <input name="url" type="text" placeholder="https://example.com/feed.xml" required>
        <div class="row"><select name="folderId">${options}</select><button>Add</button></div>
      </form>`;
    h += `<div class="version">There Was This v${esc(data.version || '')}</div>
      <div class="made">Made with &lt;3 by <a href="https://tecgirl.me" target="_blank" rel="noopener">tecgirl</a></div>`;
    $('#sidebar').innerHTML = h;
  }

  // ---------- story list ----------

  function renderList() {
    const inMuted = scope === 'muted' || scope.startsWith('muted:');
    const canMarkAll = !inMuted && scope !== 'top' && !scope.startsWith('search:');
    let h = `<div class="list-head"><h2>${esc(scopeName())}</h2>${canMarkAll ? '<button id="markAll" type="button">Mark all read</button>' : ''}</div>`;
    if (inMuted) {
      h += `<div class="hidden-note">These stories from the last 14 days match your mute filters, so they stay out of every other list. <button type="button" class="link-btn" data-open-mutes>Manage filters</button></div>`;
    }
    if (hiddenHere > 0) {
      h += `<div class="hidden-note"><button type="button" class="link-btn" data-view-muted>${hiddenHere} ${hiddenHere === 1 ? 'story' : 'stories'} hidden by your mute filters</button></div>`;
    }
    if (!items.length) {
      h += scope === 'top'
        ? `<div class="empty">No unread stories from the last two days yet.</div>`
        : `<div class="empty">Nothing here yet. Try another folder, or press Refresh.</div>`;
    }
    let lastSection = '';
    for (const it of items) {
      if (it.section && it.section !== lastSection) {
        lastSection = it.section;
        h += `<div class="section-head">${esc(it.section)}</div>`;
      }
      h += `<div class="story ${it.read ? '' : 'unread'} ${it.id === selectedId ? 'selected' : ''}" data-item="${it.id}" tabindex="0">
        <span class="dot"></span>
        <div class="kicker">${esc(it.feedTitle)}</div>
        <h3>${esc(it.title)}</h3>
        <p class="dek">${esc(it.excerpt)}</p>
        ${it.mutedBy?.length ? `<div class="muted-by">Muted by ${it.mutedBy.map((k) => `“${esc(k)}”`).join(', ')}</div>` : ''}
        <div class="meta"><span>${relTime(it.published)}</span>${it.author ? `<span>${esc(it.author)}</span>` : ''}
          <span class="spacer"></span>
          <button class="star ${it.starred ? 'on' : ''}" data-star="${it.id}" title="${it.starred ? 'Unstar' : 'Star'}">${it.starred ? '★' : '☆'}</button>
        </div>
      </div>`;
    }
    $('#list').innerHTML = h;
    // Mark the search term in the story cards too, so it's easy to see why each one matched.
    if (scope.startsWith('search:')) highlightTerms($('#list'), scope.slice(7));
  }

  async function loadItems() {
    const hideMuted = scope.startsWith('search:') && !searchMuted ? '&muted=0' : '';
    const inField = scope.startsWith('search:') ? `&in=${searchField}` : '';
    const r = await api(`/items?scope=${encodeURIComponent(scope)}${hideMuted}${inField}`);
    items = r.items;
    hiddenHere = r.hidden || 0;
    renderList();
  }

  async function loadFeeds() {
    data = await api('/feeds');
    renderSidebar();
  }

  function setScope(next) {
    scope = next;
    selectedId = null;
    $('#list').scrollTop = 0; // a new folder or feed starts at the top
    if (isPhone()) showListPane(true);
    renderSidebar();
    $('#reader').innerHTML = `<div class="placeholder">Choose a story to read.</div>`;
    loadItems().catch((e) => toast(e.message));
  }

  // ---------- phone layout: one pane at a time (stories, reader or folders) ----------

  const isPhone = () => window.matchMedia('(max-width: 680px)').matches;
  let listScroll = 0;

  function setView(v) {
    document.body.dataset.view = v;
    const label = { list: '☰ Sections & feeds', reader: '← Back to stories', menu: '← Back to stories' }[v];
    $('#mobNav').textContent = label;
  }

  function showReaderPane() {
    if (!isPhone()) return;
    if (document.body.dataset.view !== 'reader') {
      listScroll = window.scrollY;
      history.pushState({ v: 'reader' }, '');
    }
    setView('reader');
    window.scrollTo(0, 0);
  }

  function showListPane(fromHistory) {
    if (!isPhone()) return;
    const was = document.body.dataset.view;
    setView('list');
    if (!fromHistory && was === 'reader' && history.state?.v === 'reader') history.back();
    if (was === 'reader') requestAnimationFrame(() => window.scrollTo(0, listScroll));
    else window.scrollTo(0, 0);
  }

  function bindPhone() {
    setView('list');
    $('#mobNav').addEventListener('click', () => {
      const v = document.body.dataset.view;
      if (v === 'list') { setView('menu'); window.scrollTo(0, 0); }
      else showListPane(false);
    });
    window.addEventListener('popstate', () => { if (document.body.dataset.view === 'reader') showListPane(true); });
    window.matchMedia('(max-width: 680px)').addEventListener('change', () => setView('list'));
  }

  // ---------- reader ----------

  function renderRelated(related) {
    if (!related.length) return '';
    return `<section class="related"><h4>Related coverage</h4>
      ${related.map((r) => `<a href="#" data-item="${r.id}"><span>${esc(r.feedTitle)} · ${relTime(r.published)}</span><h5>${esc(r.title)}</h5></a>`).join('')}
    </section>`;
  }

  async function openItem(id) {
    selectedId = id;
    showReaderPane();
    const token = ++readerToken;
    document.querySelectorAll('.story').forEach((el) => el.classList.toggle('selected', Number(el.dataset.item) === id));
    const row = items.find((i) => i.id === id);
    if (row) row.read = true;
    $('#reader').innerHTML = `<div class="placeholder">Opening story…</div>`;
    api(`/items/${id}/read`, { method: 'POST', body: { read: true } }).then(() => loadFeeds()).catch(() => {});

    try {
      const [d, rd] = await Promise.all([api(`/items/${id}`), api(`/items/${id}/reader`)]);
      if (token !== readerToken) return; // the reader moved on to another story
      renderReader(d, rd);
      renderList();
    } catch (e) {
      $('#reader').innerHTML = `<div class="placeholder">${esc(e.message)}</div>`;
    }
  }

  // Same rules as the server: "quoted phrases" match whole words, other words match anywhere.
  function queryTerms(query) {
    const out = [];
    const re = /["“”„]([^"“”„]+)["“”„]|(\S+)/g; // straight or curly quotes mark a phrase
    let m;
    while ((m = re.exec(String(query)))) {
      const whole = m[1] !== undefined;
      const text = (whole ? m[1] : m[2].replace(/["“”„]/g, '')).trim().toLowerCase();
      if (text.length >= 2) out.push({ text, whole });
    }
    return out;
  }

  // Wraps each matching term in <mark> inside the text of `root`, leaving tags and links intact.
  function highlightTerms(root, query) {
    const terms = queryTerms(query);
    if (!root || !terms.length) return;
    const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(terms.map((t) => esc(t.text)).join('|'), 'giu');
    const isWord = (c) => !!c && /[\p{L}\p{N}]/u.test(c);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const s = node.nodeValue;
      const ranges = [];
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(s))) {
        const start = m.index;
        const end = start + m[0].length;
        const low = m[0].toLowerCase();
        const needsWhole = terms.filter((t) => t.text === low).every((t) => t.whole);
        if (!needsWhole || (!isWord(s[start - 1]) && !isWord(s[end]))) ranges.push([start, end]);
      }
      if (!ranges.length) continue;
      const frag = document.createDocumentFragment();
      let at = 0;
      for (const [a, b] of ranges) {
        if (a > at) frag.appendChild(document.createTextNode(s.slice(at, a)));
        const mark = document.createElement('mark');
        mark.textContent = s.slice(a, b);
        frag.appendChild(mark);
        at = b;
      }
      if (at < s.length) frag.appendChild(document.createTextNode(s.slice(at)));
      node.parentNode.replaceChild(frag, node);
    }
  }

  function renderReader(d, rd) {
    const byline = [rd.byline || d.author, fullDate(d.published)].filter(Boolean).join(' · ');
    $('#reader').innerHTML = `<div class="reader-inner">
      <div class="kicker">${esc(d.feedTitle)}</div>
      <h1>${esc(rd.title || d.title)}</h1>
      <div class="byline">${esc(byline)}${rd.source === 'feed' ? ' · showing the feed’s own summary' : ''}</div>
      <div class="actions">
        <button id="shareBtn" type="button">Share link</button>
        <a class="button" href="${esc(d.url)}" target="_blank" rel="noopener">Original ↗</a>
        <button id="starBtn" type="button">${d.starred ? '★ Starred' : '☆ Star'}</button>
        <button id="readBtn" type="button">${d.read ? 'Mark unread' : 'Mark read'}</button>
        <button id="muteToggle" type="button">Mute…</button>
      </div>
      <form class="mute-box" id="muteBox">
        <input name="phrase" placeholder="word or phrase" required minlength="2" size="18">
        <label><input type="checkbox" name="wholeWord" checked> whole word</label>
        <label><input type="checkbox" name="thisFeed"> only from ${esc(d.feedTitle)}</label>
        <button type="submit">Mute</button>
      </form>
      <div class="body">${rd.html}</div>
      ${renderRelated(d.related || [])}
    </div>`;
    const reader = $('#reader');
    reader.scrollTop = 0;
    if (scope.startsWith('search:')) { highlightTerms(reader.querySelector('h1'), scope.slice(7)); highlightTerms(reader.querySelector('.body'), scope.slice(7)); }
    reader.querySelectorAll('.body a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener'; });
    // Drop cap on the first real paragraph, wherever the article HTML nests it.
    const firstP = [...reader.querySelectorAll('.body p')].find((p) => p.textContent.trim().length > 80);
    if (firstP) firstP.classList.add('dropcap');
    reader.dataset.item = d.id;
    reader.dataset.feedId = d.feedId;
    reader.dataset.url = d.url || '';
    reader.dataset.title = d.title;
    reader.dataset.read = d.read ? '1' : '0';
    reader.dataset.starred = d.starred ? '1' : '0';
  }

  const typeOptions = () =>
    window.TWT_THEME.types.map(([v, n]) => `<option value="${v}">Type: ${n}</option>`).join('');

  function applyType(v) {
    window.TWT_THEME.setType(v);
    const top = $('#typeSel');
    if (top) top.value = v;
  }

  async function share() {
    const reader = $('#reader');
    const url = reader.dataset.url || location.href;
    const title = reader.dataset.title;
    if (navigator.share) {
      try {
        await navigator.share({ title, url });
        return;
      } catch (e) {
        if (e.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied');
    } catch {
      window.prompt('Copy this link', url);
    }
  }

  // ---------- actions ----------

  async function refresh() {
    setStatus('Refreshing feeds… this can take a minute');
    try {
      await api('/refresh', { method: 'POST' });
      toast('Feeds refreshed');
    } catch (e) {
      toast(e.message);
    }
    setStatus('');
    await loadFeeds();
    await loadItems();
  }

  async function createMute(form) {
    const reader = $('#reader');
    const phrase = form.phrase.value.trim();
    const body = {
      phrase,
      wholeWord: form.wholeWord.checked,
      feedId: form.thisFeed.checked ? Number(reader.dataset.feedId) : null,
    };
    try {
      const r = await api('/mutes', { method: 'POST', body });
      resetMuteStats();
      toast(`Muted “${phrase}”. Matching stories are hidden from every list.`);
      await loadFeeds();
      await loadItems();
    } catch (e) {
      toast(e.message);
    }
  }

  async function starToggle(id, on) {
    await api(`/items/${id}/star`, { method: 'POST', body: { starred: on } });
    await loadFeeds();
    await loadItems();
    if (selectedId === id) openItem(id);
  }

  // ---------- manage dialog ----------

  function openManage() {
    let dlg = $('#manage');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'manage';
      document.body.appendChild(dlg);
      dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
      dlg.addEventListener('click', manageClick);
      dlg.addEventListener('change', manageChange);
      dlg.addEventListener('focusout', manageBlur);
      dlg.addEventListener('submit', manageSubmit);
      dlg.addEventListener('dragstart', manageDragStart);
      dlg.addEventListener('dragover', manageDragOver);
      dlg.addEventListener('dragend', manageDragEnd);
      dlg.addEventListener('drop', (e) => e.preventDefault());
    }
    renderManage();
    dlg.showModal();
  }

  function folderOptions(selected) {
    return [`<option value="">Unfiled</option>`]
      .concat(data.folders.map((f) => `<option value="${f.id}" ${String(f.id) === String(selected) ? 'selected' : ''}>${esc(f.name)}</option>`))
      .join('');
  }

  function renderManage() {
    const dlg = $('#manage');
    const scrollTop = dlg.querySelector('.dialog-inner')?.scrollTop || 0;
    const groups = data.folders.map((f) => ({ id: f.id, name: f.name, feeds: f.feeds }));
    if (data.unfiled.length) groups.push({ id: null, name: 'Unfiled', feeds: data.unfiled });
    let h = `<div class="dialog-inner">
      <div class="dhead" style="display:flex;justify-content:space-between;align-items:baseline">
        <h2>Manage feeds</h2><button type="button" data-close>Close</button></div>
      <div class="section-label">Add a feed</div>
      <form data-form="addFeed" class="add-form" style="grid-template-columns:1fr">
        <div class="row"><input name="url" placeholder="https://example.com/feed.xml" required style="flex:1">
        <select name="folderId">${folderOptions('')}</select><button>Add feed</button></div>
      </form>
      <div class="section-label">New folder</div>
      <form data-form="addFolder" class="add-form"><div class="row"><input name="name" placeholder="Folder name" required style="flex:1"><button>Add folder</button></div></form>
      <div class="section-label">Library</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button type="button" data-import>Import OPML</button>
        <a class="button" href="/api/export">Export OPML</a>
      </div>
      <div class="section-label" style="display:flex;justify-content:space-between;align-items:center">
        <span>Folders and feeds · <span class="drag-hint">drag ⠿ to reorder feeds · </span>arrows reorder folders</span>
        <button type="button" data-sort-folders>Sort folders A–Z</button></div>
      <div id="groups">`;
    groups.forEach((g, gi) => {
      const key = g.id == null ? 'unfiled' : g.id;
      const movable = g.id != null;
      h += `<div class="mgroup" data-gid="${key}">
      <div class="section-label ghead">
        ${movable ? `<span class="grip" data-grip draggable="true" title="Drag to reorder folder">⠿</span>` : ''}
        ${movable ? `<input value="${esc(g.name)}" data-folder-name="${g.id}" style="flex:1;font-family:var(--mono);text-transform:uppercase">`
                  : `<span style="flex:1">Unfiled</span>`}
        ${movable ? `<button type="button" data-move-folder="up" data-id="${g.id}" title="Move folder up" ${gi === 0 ? 'disabled' : ''}>▲</button>
        <button type="button" data-move-folder="down" data-id="${g.id}" title="Move folder down" ${gi >= data.folders.length - 1 ? 'disabled' : ''}>▼</button>` : ''}
        <button type="button" data-sort-feeds="${key}" title="Sort this folder's feeds A–Z">A–Z</button>
        ${movable ? `<button type="button" data-delete-folder="${g.id}" title="Delete folder (feeds stay, moved to Unfiled)">Delete</button>` : ''}
      </div>
      <table class="feed-table"><tbody data-gid="${key}">`;
      if (!g.feeds.length) h += `<tr class="nodrag"><td colspan="4" style="color:var(--muted)">No feeds in this folder.</td></tr>`;
      g.feeds.forEach((f, fi) => {
        h += `<tr data-fid="${f.id}" draggable="true">
          <td class="grip" title="Drag to reorder">⠿</td>
          <td class="grow"><a class="feed-link" href="${esc(f.htmlUrl || f.xmlUrl)}" target="_blank" rel="noopener" title="Open ${esc(f.title)}">${esc(f.title)}</a>
            <input class="feed-edit" hidden value="${esc(f.title)}" data-feed-title="${f.id}" title="${esc(f.xmlUrl)}">
            ${f.lastError ? `<div class="err">${esc(f.lastError)} <button type="button" class="link-btn" data-fix-feed="${f.id}">Find new feed</button></div>` : ''}</td>
          <td><select data-feed-folder="${f.id}">${folderOptions(g.id)}</select></td>
          <td class="nowrap"><button type="button" data-rename-feed="${f.id}">Rename</button>
            <button type="button" data-delete-feed="${f.id}">Remove</button></td>
        </tr>`;
      });
      h += `</tbody></table></div>`;
    });
    h += `</div></div>`;
    dlg.innerHTML = h;
    dlg.querySelector('.dialog-inner').scrollTop = scrollTop;
  }

  // ---------- ordering ----------

  async function saveOrder(folderIds, feedMap) {
    try {
      await api('/order', { method: 'PUT', body: { folders: folderIds, feeds: feedMap } });
    } catch (e) {
      toast(e.message);
    }
    await loadFeeds();
    if ($('#manage')?.open) renderManage();
  }

  // The current order, straight from the loaded data.
  function currentOrder() {
    const feedMap = {};
    for (const f of data.folders) feedMap[f.id] = f.feeds.map((x) => x.id);
    feedMap.unfiled = data.unfiled.map((x) => x.id);
    return { folders: data.folders.map((f) => f.id), feeds: feedMap };
  }

  const byTitle = (list) => list.slice().sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
  const move = (arr, id, dir) => {
    const i = arr.indexOf(id);
    const j = dir === 'up' ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= arr.length) return arr;
    const out = arr.slice();
    [out[i], out[j]] = [out[j], out[i]];
    return out;
  };

  // The order shown on screen after a drag, read back from the dialog.
  function orderFromDom() {
    const feedMap = {};
    $('#manage').querySelectorAll('.mgroup').forEach((g) => {
      feedMap[g.dataset.gid] = [...g.querySelectorAll('tr[data-fid]')].map((r) => Number(r.dataset.fid));
    });
    const folders = [...$('#manage').querySelectorAll('.mgroup')]
      .filter((g) => g.dataset.gid !== 'unfiled')
      .map((g) => Number(g.dataset.gid));
    return { folders, feedMap };
  }

  let dragging = null; // { type: 'feed'|'folder', el }

  function manageDragStart(e) {
    const t = e.target;
    if (t.matches?.('.ghead .grip')) {
      const grp = t.closest('.mgroup');
      dragging = { type: 'folder', el: grp };
      // Fold every folder to its header so they all fit on screen while dragging.
      requestAnimationFrame(() => $('#groups')?.classList.add('folder-dragging'));
      e.dataTransfer.setDragImage(grp.querySelector('.ghead'), 20, 10);
    } else if (t.matches?.('tr[data-fid]')) {
      dragging = { type: 'feed', el: t };
    } else {
      return;
    }
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', 'x');
    requestAnimationFrame(() => dragging?.el.classList.add('dragging'));
  }

  function manageDragOver(e) {
    if (!dragging) return;
    if (dragging.type === 'feed') {
      const over = e.target.closest('tr[data-fid]');
      if (!over || over === dragging.el || over.parentNode !== dragging.el.parentNode) return;
      e.preventDefault();
      const after = e.clientY > over.getBoundingClientRect().top + over.offsetHeight / 2;
      over.parentNode.insertBefore(dragging.el, after ? over.nextSibling : over);
    } else {
      const over = e.target.closest('.mgroup');
      if (!over || over === dragging.el || over.dataset.gid === 'unfiled') return;
      e.preventDefault();
      const after = e.clientY > over.getBoundingClientRect().top + over.offsetHeight / 2;
      over.parentNode.insertBefore(dragging.el, after ? over.nextSibling : over);
    }
  }

  function manageDragEnd() {
    if (!dragging) return;
    dragging.el.classList.remove('dragging');
    $('#groups')?.classList.remove('folder-dragging');
    dragging = null;
    const o = orderFromDom();
    saveOrder(o.folders, o.feedMap);
  }

  async function manageClick(e) {
    const dlg = $('#manage');
    const mf = e.target.closest('[data-move-folder]');
    if (mf) {
      const o = currentOrder();
      return saveOrder(move(o.folders, Number(mf.dataset.id), mf.dataset.moveFolder), o.feeds);
    }
    const fix = e.target.closest('[data-fix-feed]');
    if (fix) {
      fix.disabled = true;
      fix.textContent = 'Looking…';
      try {
        const r = await api(`/feeds/${fix.dataset.fixFeed}/rediscover`, { method: 'POST' });
        toast(`Found a working feed${r.added ? ` and ${r.added} new ${r.added === 1 ? 'story' : 'stories'}` : ''}.`);
        await loadFeeds();
        if (scope !== 'muted') await loadItems().catch(() => {});
      } catch (err) {
        toast(err.message);
      }
      return renderManage();
    }
    const rn = e.target.closest('[data-rename-feed]');
    if (rn) {
      const row = rn.closest('tr');
      row.querySelector('.feed-link').hidden = true;
      const input = row.querySelector('.feed-edit');
      input.hidden = false;
      input.focus();
      input.select();
      return;
    }
    if (e.target.closest('[data-sort-folders]')) {
      const o = currentOrder();
      o.folders = byTitle(data.folders.map((f) => ({ id: f.id, title: f.name }))).map((f) => f.id);
      return saveOrder(o.folders, o.feeds);
    }
    const sf = e.target.closest('[data-sort-feeds]');
    if (sf) {
      const o = currentOrder();
      const list = sf.dataset.sortFeeds === 'unfiled' ? data.unfiled : data.folders.find((f) => String(f.id) === sf.dataset.sortFeeds).feeds;
      o.feeds[sf.dataset.sortFeeds] = byTitle(list).map((f) => f.id);
      return saveOrder(o.folders, o.feeds);
    }
    if (e.target.closest('[data-close]')) return dlg.close();
    if (e.target.closest('[data-import]')) return $('#importFile').click();
    const delFolder = e.target.closest('[data-delete-folder]');
    if (delFolder) {
      if (!confirm('Delete this folder? Its feeds will move to Unfiled.')) return;
      await api(`/folders/${delFolder.dataset.deleteFolder}`, { method: 'DELETE' });
      if (scope === 'folder:' + delFolder.dataset.deleteFolder) scope = 'all';
    }
    const delFeed = e.target.closest('[data-delete-feed]');
    if (delFeed) {
      if (!confirm('Stop following this feed? Its stories will be removed.')) return;
      await api(`/feeds/${delFeed.dataset.deleteFeed}`, { method: 'DELETE' });
      if (scope === 'feed:' + delFeed.dataset.deleteFeed) scope = 'all';
    }
    if (delFolder || delFeed) {
      await loadFeeds();
      renderManage();
      await loadItems();
    }
  }

  async function manageChange(e) {
    const t = e.target;
    if (t.matches('[data-feed-folder]')) {
      await api(`/feeds/${t.dataset.feedFolder}`, { method: 'PATCH', body: { folderId: t.value ? Number(t.value) : null } });
      await loadFeeds();
      renderManage();
    }
  }

  async function manageBlur(e) {
    const t = e.target;
    if (t.matches('[data-feed-title]')) {
      const title = t.value.trim();
      if (!title) return;
      await api(`/feeds/${t.dataset.feedTitle}`, { method: 'PATCH', body: { title } });
      await loadFeeds();
      renderManage();
    }
    if (t.matches('[data-folder-name]')) {
      const name = t.value.trim();
      if (!name) return;
      try {
        await api(`/folders/${t.dataset.folderName}`, { method: 'PATCH', body: { name } });
        await loadFeeds();
      } catch (err) {
        toast(err.message);
      }
    }
  }

  async function manageSubmit(e) {
    e.preventDefault();
    const form = e.target;
    const kind = form.dataset.form;
    try {
      if (kind === 'addFeed') {
        toast('Checking the feed…');
        const r = await api('/feeds', { method: 'POST', body: { url: form.url.value.trim(), folderId: form.folderId.value ? Number(form.folderId.value) : null } });
        toast(r?.feedUrl ? `Feed added. The site's feed is at ${r.feedUrl}` : 'Feed added');
      }
      if (kind === 'addFolder') {
        await api('/folders', { method: 'POST', body: { name: form.name.value.trim() } });
      }
    } catch (err) {
      toast(err.message);
      return;
    }
    await loadFeeds();
    renderManage();
    await loadItems();
  }

  async function importFile(input) {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const r = await api('/import', { method: 'POST', body: text, text: true });
      toast(`Imported ${r.feeds} feeds into ${r.folders} new folders${r.skipped ? ` (${r.skipped} already followed)` : ''}. Fetching stories in the background.`);
      await loadFeeds();
      if ($('#manage')?.open) renderManage();
      setTimeout(() => { loadFeeds(); loadItems(); }, 45000);
    } catch (err) {
      toast(err.message);
    }
  }

  // ---------- wiring ----------

  function bind() {
    bindPhone();
    // The date line follows today's date: refresh it when the app comes back into view, and once a minute.
    const updateDateline = () => {
      const s = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
      if ($('#dateline').textContent !== s) $('#dateline').textContent = s;
    };
    updateDateline();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) updateDateline(); });
    window.addEventListener('focus', updateDateline);
    setInterval(updateDateline, 60_000);

    $('#refreshBtn').addEventListener('click', refresh);
    $('#manageBtn').addEventListener('click', openManage);

    const themeLabel = () => {
      const p = window.TWT_THEME.getPref();
      $('#themeBtn').textContent = 'Theme: ' + ({ auto: 'Auto', light: 'Light', dark: 'Dark' }[p] || 'Auto');
    };
    $('#themeBtn').addEventListener('click', () => {
      const order = ['auto', 'light', 'dark'];
      const next = order[(order.indexOf(window.TWT_THEME.getPref()) + 1) % order.length];
      window.TWT_THEME.setPref(next);
      themeLabel();
    });
    themeLabel();

    const syncSize = () => {
      const i = window.TWT_THEME.getSizeIndex();
      $('#sizeDown').disabled = i === 0;
      $('#sizeUp').disabled = i === window.TWT_THEME.sizeCount - 1;
    };
    $('#sizeDown').addEventListener('click', () => { window.TWT_THEME.stepSize(-1); syncSize(); });
    $('#sizeUp').addEventListener('click', () => { window.TWT_THEME.stepSize(1); syncSize(); });
    syncSize();

    const sel = $('#typeSel');
    sel.innerHTML = typeOptions();
    sel.value = window.TWT_THEME.getType();
    sel.addEventListener('change', () => applyType(sel.value));

    const palSel = $('#paletteSel');
    const opt = ([v, n]) => `<option value="${v}">${n}</option>`;
    const [classic, ...kusokan] = window.TWT_THEME.palettes;
    palSel.innerHTML = `${opt(classic)}<optgroup label="Kusokan">${kusokan.map(opt).join('')}</optgroup>`;
    palSel.value = window.TWT_THEME.getPalette();
    // Closed, the menu shows the palette's three colours in a small square; the names are in the open list.
    const paintSwatch = () => {
      const [v, name, a, b, c] = window.TWT_THEME.palettes.find((p) => p[0] === palSel.value);
      palSel.style.backgroundImage = `linear-gradient(90deg, ${a} 33.33%, ${b} 33.33% 66.67%, ${c} 66.67%)`;
      palSel.title = v === 'classic' ? 'Palette: Classic' : `Palette: Kusokan ${name}`;
    };
    palSel.addEventListener('change', () => { window.TWT_THEME.setPalette(palSel.value); paintSwatch(); });
    paintSwatch();

    $('#sidebar').addEventListener('click', async (e) => {
      const t = e.target;
      if (t.closest('[data-save-search]')) {
        const query = scope.slice(7);
        return api('/searches', { method: 'POST', body: { query, field: searchField, includeMuted: searchMuted } })
          .then(() => { toast('Search saved under Sections'); return loadFeeds(); })
          .catch((err) => toast(err.message));
      }
      const delSaved = t.closest('[data-del-saved]');
      if (delSaved) {
        return api(`/searches/${delSaved.dataset.delSaved}`, { method: 'DELETE' }).then(loadFeeds).catch((err) => toast(err.message));
      }
      const savedBtn = t.closest('[data-saved]');
      if (savedBtn) {
        const s = data.saved.find((x) => String(x.id) === savedBtn.dataset.saved);
        if (s) { searchField = s.field; searchMuted = s.includeMuted; return setScope(`search:${s.query}`); }
      }
      if (t.closest('[data-clear-search]')) return setScope('all');
      const navBtn = t.closest('[data-scope]');
      if (navBtn) return setScope(navBtn.dataset.scope);
      const feedBtn = t.closest('[data-feed]');
      if (feedBtn) return setScope('feed:' + feedBtn.dataset.feed);
      const chev = t.closest('[data-collapse]');
      if (chev) {
        const key = chev.dataset.collapse;
        collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key);
        localStorage.setItem('twt-collapsed', JSON.stringify([...collapsed]));
        return renderSidebar();
      }
      const folderName = t.closest('[data-folder]');
      if (folderName && folderName.dataset.folder !== 'unfiled') return setScope('folder:' + folderName.dataset.folder);
      if (t.closest('[data-toggle-sections]')) {
        localStorage.setItem('twt-sections-open', localStorage.getItem('twt-sections-open') === '0' ? '1' : '0');
        return renderSidebar();
      }
      if (t.closest('[data-toggle-mutes]')) {
        localStorage.setItem('twt-mutes-open', localStorage.getItem('twt-mutes-open') === '1' ? '0' : '1');
        return renderSidebar();
      }
      if (t.closest('[data-open-mutes]')) return openMutes();
      const unmute = t.closest('[data-unmute]');
      if (unmute) {
        try {
          await api(`/mutes/${unmute.dataset.unmute}`, { method: 'DELETE' });
          resetMuteStats();
          toast('Filter removed. Stories it already hid stay marked read.');
          await loadFeeds();
          await loadItems();
        } catch (err) {
          toast(err.message);
        }
      }
    });

    $('#sidebar').addEventListener('submit', (e) => {
      if (e.target.id !== 'searchForm') return;
      e.preventDefault();
      const q = e.target.q.value.trim();
      searchMuted = e.target.withMuted.checked;
      searchField = e.target.field.value;
      if (q) setScope(`search:${q}`);
    });
    $('#sidebar').addEventListener('submit', async (e) => {
      if (e.target.id !== 'addFeed') return;
      e.preventDefault();
      const f = e.target;
      try {
        toast('Checking the feed…');
        const r = await api('/feeds', { method: 'POST', body: { url: f.url.value.trim(), folderId: f.folderId.value ? Number(f.folderId.value) : null } });
        toast(r?.feedUrl ? `Feed added. The site's feed is at ${r.feedUrl}` : 'Feed added');
        await loadFeeds();
        await loadItems();
      } catch (err) {
        toast(err.message);
      }
    });

    $('#list').addEventListener('click', (e) => {
      if (e.target.closest('[data-view-muted]')) return setScope(scope.startsWith('feed:') || scope.startsWith('folder:') ? `muted:${scope}` : 'muted');
      if (e.target.closest('[data-open-mutes]')) return openMutes();
      const star = e.target.closest('[data-star]');
      if (star) {
        e.stopPropagation();
        const it = items.find((i) => i.id === Number(star.dataset.star));
        return starToggle(Number(star.dataset.star), !(it && it.starred));
      }
      if (e.target.closest('#markAll')) {
        return api('/read-all', { method: 'POST', body: { scope } })
          .then((r) => { toast(`Marked ${r.marked} stories read`); return loadFeeds(); })
          .then(loadItems)
          .catch((err) => toast(err.message));
      }
      const story = e.target.closest('[data-item]');
      if (story) openItem(Number(story.dataset.item));
    });
    $('#list').addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.story')) {
        e.preventDefault();
        openItem(Number(e.target.dataset.item));
      }
    });

    $('#reader').addEventListener('click', (e) => {
      const t = e.target;
      const related = t.closest('a[data-item]');
      if (related) {
        e.preventDefault();
        return openItem(Number(related.dataset.item));
      }
      if (t.closest('#shareBtn')) return share();
      if (t.closest('#muteToggle')) {
        const box = $('#muteBox');
        box.classList.toggle('open');
        box.phrase.focus();
        return;
      }
      if (t.closest('#starBtn')) {
        return starToggle(Number($('#reader').dataset.item), $('#reader').dataset.starred !== '1');
      }
      if (t.closest('#readBtn')) {
        const id = Number($('#reader').dataset.item);
        const nowRead = $('#reader').dataset.read !== '1';
        return api(`/items/${id}/read`, { method: 'POST', body: { read: nowRead } })
          .then(() => { $('#reader').dataset.read = nowRead ? '1' : '0'; return loadFeeds(); })
          .then(loadItems)
          .catch((err) => toast(err.message));
      }
    });
    $('#reader').addEventListener('submit', (e) => {
      if (e.target.id !== 'muteBox') return;
      e.preventDefault();
      createMute(e.target);
    });

    $('#importFile').addEventListener('change', (e) => importFile(e.target));

    // Keyboard: j and k move through stories when no field has focus.
    document.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest('input, select, textarea, dialog')) return;
      if (e.key === 't') {
        const list = window.TWT_THEME.types.map((t) => t[0]);
        return applyType(list[(list.indexOf(window.TWT_THEME.getType()) + 1) % list.length]);
      }
      if (e.key !== 'j' && e.key !== 'k') return;
      if (!items.length) return;
      const idx = items.findIndex((i) => i.id === selectedId);
      const next = Math.min(items.length - 1, Math.max(0, e.key === 'j' ? idx + 1 : idx - 1));
      const target = items[next];
      if (!target) return;
      openItem(target.id);
      document.querySelector(`.story[data-item="${target.id}"]`)?.scrollIntoView({ block: 'nearest' });
    });

    setInterval(() => { loadFeeds().then(loadItems).catch(() => {}); }, 5 * 60 * 1000);
  }

  async function start() {
    $('#accountBtn').hidden = false;
    try {
      await loadFeeds();
      await loadItems();
      if (!data.folders.length && !data.unfiled.length) {
        $('#reader').innerHTML = `<div class="reader-inner"><h1>Welcome, ${esc(data.user.username)}.</h1>
          <p>Your library is empty and private to you. Open <strong>Manage feeds</strong> to add a feed, or choose <strong>Import OPML</strong> to bring in an export from Feedly or another reader.</p></div>`;
      } else {
        $('#reader').innerHTML = `<div class="placeholder">Choose a story to read.</div>`;
      }
    } catch (e) {
      if (e.message !== 'Please sign in') toast(e.message);
    }
  }

  async function init() {
    bind();
    bindAuth();
    try {
      await api('/auth/me');
    } catch {
      return showAuth();
    }
    await start();
  }

  init();
})();
