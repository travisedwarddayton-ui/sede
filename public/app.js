/* Contra — dashboard app.js */

/* ─── State ─────────────────────────────────────────────────────────────── */
let me = null;          // /api/me response
let agents = [];        // /api/agent list
let activeAgent = null; // currently selected agent
let chatHistory = [];   // [{ role, content }]
let sending = false;
/**
 * Chart cards normally render inside the current chat bubble. The per-agent
 * dashboard views (Modelo 151 today) set this to 'dashboard' so cards land
 * in the agent's dedicated dashboard pane instead. handleSend's card-event
 * handler reads this on every event. Reset on view change.
 */
let cardTarget = 'chat';
/** Beckham-151 dashboard view state. */
let bk151TaxYear = new Date().getFullYear();

/* ─── Init ───────────────────────────────────────────────────────────────── */
(async () => {
  try {
    me = await apiFetch('/api/me');
  } catch {
    location.href = '/';
    return;
  }

  // Wire sidebar actions
  document.getElementById('btn-logout').addEventListener('click', () => {
    location.href = '/auth/logout';
  });
  document.getElementById('btn-integrations').addEventListener('click', openIntegrationModal);
  document.getElementById('btn-close-integration-modal').addEventListener('click', closeIntegrationModal);

  // Check if onboarding is needed
  if (me.onboardingStatus !== 'active') {
    await showOnboarding();
    return; // onboarding will call loadDashboard when complete
  }

  await loadDashboard();

  // If redirected back after connecting an integration, re-open settings modal
  const params = new URLSearchParams(location.search);
  if (params.get('connected')) {
    history.replaceState({}, '', '/dashboard.html');
    await openIntegrationModal();
  }

  // Post-OAuth toast for add-inbox / reconnect / conflict
  const accountsParam = params.get('accounts');
  if (accountsParam) {
    const address = params.get('address') || '';
    history.replaceState({}, '', '/dashboard.html');
    if (accountsParam === 'conflict') {
      showToast(`That inbox (${address}) is already attached to a different account.`, 'error');
    } else if (accountsParam === 'add-inbox') {
      showToast(`Added ${address} — syncing in background.`, 'success');
    } else if (accountsParam === 'reconnect') {
      showToast(`Reconnected ${address}.`, 'success');
    } else if (accountsParam === 'add-google-service') {
      showToast(`Connected Google service as ${address}.`, 'success');
    }
    await openIntegrationModal();
  }
})();

function showToast(message, kind = 'info') {
  const existing = document.getElementById('toast');
  if (existing) existing.remove();
  const el = document.createElement('div');
  el.id = 'toast';
  el.className = `toast toast-${kind}`;
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => { el.classList.add('toast-fade'); }, 3500);
  setTimeout(() => { el.remove(); }, 4200);
}

/* ─── Dashboard ──────────────────────────────────────────────────────────── */
async function loadDashboard() {
  try {
    agents = await apiFetch('/api/agents');
  } catch {
    agents = [];
  }
  renderSidebar();
}

/* Hierarchy state — persisted in localStorage so the user's expand/collapse
   choices survive a refresh. Key: agentId, value: 1=collapsed, 0=expanded. */
function isCollapsed(parentId) {
  try { return localStorage.getItem('sede.collapsed.' + parentId) === '1'; }
  catch { return false; }
}
function setCollapsed(parentId, collapsed) {
  try { localStorage.setItem('sede.collapsed.' + parentId, collapsed ? '1' : '0'); }
  catch { /* private mode etc. — fine */ }
}

function renderSidebar() {
  const list = document.getElementById('agent-list');
  if (agents.length === 0) {
    list.innerHTML = '<div class="agent-list-empty">No agents yet. Connect integrations to unlock agents.</div>';
    return;
  }

  // Partition into parents (no parentAgentId) and children (with one).
  // Order parents in their natural order from the array; children grouped under each parent.
  const parents  = agents.filter(a => !a.parentAgentId);
  const childrenByParent = new Map();
  for (const a of agents) {
    if (a.parentAgentId) {
      if (!childrenByParent.has(a.parentAgentId)) childrenByParent.set(a.parentAgentId, []);
      childrenByParent.get(a.parentAgentId).push(a);
    }
  }
  // Orphan children (parent missing) get promoted to top-level so they're still reachable.
  const orphans = agents.filter(a =>
    a.parentAgentId && !parents.find(p => p.agentId === a.parentAgentId)
  );

  const html = [];
  for (const p of parents) {
    const kids = childrenByParent.get(p.agentId) ?? [];
    const hasKids = kids.length > 0;
    const collapsed = hasKids && isCollapsed(p.agentId);
    html.push(`
      <div class="agent-group" data-parent="${esc(p.agentId)}">
        <button class="agent-item agent-parent ${hasKids ? 'has-children' : ''}" data-id="${esc(p.agentId)}">
          ${hasKids
            ? `<span class="agent-expand" data-parent-toggle="${esc(p.agentId)}">${collapsed ? '▸' : '▾'}</span>`
            : `<span class="agent-expand agent-expand-spacer"></span>`}
          <span class="agent-icon">${esc(p.icon)}</span>
          <span class="agent-name">${esc(p.name)}</span>
        </button>
        ${hasKids ? `
          <div class="agent-children" ${collapsed ? 'hidden' : ''}>
            ${kids.map(c => `
              <button class="agent-item agent-child" data-id="${esc(c.agentId)}">
                <span class="agent-icon">${esc(c.icon)}</span>
                <span class="agent-name">${esc(c.name)}</span>
              </button>
            `).join('')}
          </div>
        ` : ''}
      </div>
    `);
  }
  for (const o of orphans) {
    html.push(`
      <button class="agent-item agent-child" data-id="${esc(o.agentId)}">
        <span class="agent-icon">${esc(o.icon)}</span>
        <span class="agent-name">${esc(o.name)}</span>
      </button>
    `);
  }
  list.innerHTML = html.join('');

  // Wire clicks. Order matters — expand toggle stops propagation so the
  // parent's openAgent doesn't fire when the user clicks the chevron.
  list.querySelectorAll('[data-parent-toggle]').forEach(el => {
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const parentId = el.dataset.parentToggle;
      const group = list.querySelector(`.agent-group[data-parent="${parentId}"]`);
      const kidsEl = group?.querySelector('.agent-children');
      const nowCollapsed = kidsEl && !kidsEl.hasAttribute('hidden');
      if (kidsEl) {
        if (nowCollapsed) kidsEl.setAttribute('hidden', '');
        else              kidsEl.removeAttribute('hidden');
      }
      el.textContent = nowCollapsed ? '▸' : '▾';
      setCollapsed(parentId, nowCollapsed);
    });
  });
  list.querySelectorAll('.agent-item').forEach(el => {
    el.addEventListener('click', () => openAgent(el.dataset.id));
  });
}

/* ─── Agent view router ──────────────────────────────────────────────────── */
async function openAgent(agentId) {
  if (activeAgent?.agentId === agentId) return;
  activeAgent = agents.find(a => a.agentId === agentId);
  if (!activeAgent) return;
  chatHistory = [];

  document.querySelectorAll('.agent-item').forEach(el => {
    el.classList.toggle('active', el.dataset.id === agentId);
  });

  if (agentId === 'email') {
    cardTarget = 'chat';
    renderEmailAgentView();
  } else if (agentId === 'google_drive') {
    cardTarget = 'chat';
    renderDocumentChatView();
  } else if (agentId === 'calendar') {
    cardTarget = 'chat';
    renderCalendarAgentView();
  } else {
    cardTarget = 'chat';
    renderChatView();
    // Restore the saved conversation BEFORE firing the auto-brief. The
    // user reopening an agent expects to see their prior chat — not
    // a fresh auto-brief on top of vanished context. Auto-brief only
    // fires if there's no saved history (true cold-start for this
    // agent on this tenant).
    let restored = [];
    try {
      const resp = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/history`);
      restored = Array.isArray(resp?.messages) ? resp.messages : [];
    } catch { /* server unreachable / no history — fall through to auto-brief */ }
    if (restored.length > 0) {
      // History replay preserves both the text and any chart cards the
      // agent emitted on that turn. Charts are stored on the assistant
      // message; we replay them right after the text bubble so the
      // user sees the exact same layout they saw originally. Travis
      // 2026-05-12: "holded graphs are not resisting when I click off
      // them and return".
      chatHistory = restored.map(m => ({ role: m.role, content: m.content }));
      for (const m of restored) {
        const role = m.role === 'user' ? 'user' : 'agent';
        const bubble = appendMsg(role, m.content);
        if (role === 'agent' && Array.isArray(m.charts) && bubble) {
          for (const card of m.charts) {
            renderChartCard(bubble, card);
          }
        }
      }
      scrollChat();
    } else if (activeAgent.autoBrief) {
      handleSend(activeAgent.autoBrief, true);
    }
  }
}

/* ─── Calendar agent: 3-pane week grid + email-aware chat ──────────────── */
let calWeekStart = startOfWeek(new Date());
let calEvents = [];
let calChatHistory = [];
let calSelectedEventId = null;

function startOfWeek(d) {
  // Monday-as-week-start, midnight local.
  const day = d.getDay() === 0 ? 6 : d.getDay() - 1;
  const m = new Date(d);
  m.setDate(d.getDate() - day);
  m.setHours(0, 0, 0, 0);
  return m;
}
function addDays(d, n) { const r = new Date(d); r.setDate(d.getDate() + n); return r; }
function fmtDay(d)     { return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' }); }
function fmtRange(a,b) {
  const sameMonth = a.getMonth() === b.getMonth();
  const aS = a.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const bS = b.toLocaleDateString(undefined, { month: sameMonth ? undefined : 'short', day: 'numeric' });
  return `${aS} – ${bS}`;
}
function fmtTime(iso) {
  const d = new Date(iso);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function renderCalendarAgentView() {
  calChatHistory = [];
  calEvents = [];
  calSelectedEventId = null;
  const main = document.getElementById('main-area');
  main.innerHTML = `
    <div class="calview">
      <div class="calview-rail">
        <div class="calview-rail-header">
          <button class="calview-nav" id="cal-prev" title="Previous week">‹</button>
          <span class="calview-rail-title" id="cal-week-title">…</span>
          <button class="calview-nav" id="cal-next" title="Next week">›</button>
        </div>
        <button class="calview-today-btn" id="cal-today-btn">Today</button>
        <div class="calview-rail-section">Today</div>
        <div class="calview-rail-list" id="cal-today-list">
          <div class="calview-rail-loading">Loading…</div>
        </div>
        <div class="calview-rail-section">Upcoming this week</div>
        <div class="calview-rail-list" id="cal-upcoming-list"></div>
      </div>
      <div class="calview-grid-panel" id="cal-grid-panel">
        <div class="calview-grid-loading">Loading events…</div>
      </div>
      <div class="calview-chat-panel">
        <div class="calview-chat-header">Calendar · ask anything</div>
        <div class="chat-messages" id="cal-messages"></div>
        <div class="chat-input-area">
          <div class="chat-input-row">
            <textarea class="chat-textarea" id="cal-input" rows="1"
              placeholder="What should I prep for tomorrow?"></textarea>
            <button class="btn-send" id="cal-send" disabled>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="22" y1="2" x2="11" y2="13"></line>
                <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.getElementById('cal-prev').addEventListener('click',  () => { calWeekStart = addDays(calWeekStart, -7); loadCalendarWeek(); });
  document.getElementById('cal-next').addEventListener('click',  () => { calWeekStart = addDays(calWeekStart,  7); loadCalendarWeek(); });
  document.getElementById('cal-today-btn').addEventListener('click', () => { calWeekStart = startOfWeek(new Date()); loadCalendarWeek(); });

  // Chat input wiring
  const ta  = document.getElementById('cal-input');
  const btn = document.getElementById('cal-send');
  const sync = () => {
    btn.disabled = ta.value.trim().length === 0;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 180) + 'px';
  };
  ta.addEventListener('input', sync);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendCalendarChat(); }
  });
  btn.addEventListener('click', () => sendCalendarChat());
  sync();

  loadCalendarWeek();
}

async function loadCalendarWeek() {
  const weekEnd = addDays(calWeekStart, 7);
  document.getElementById('cal-week-title').textContent = fmtRange(calWeekStart, addDays(weekEnd, -1));
  const grid = document.getElementById('cal-grid-panel');
  grid.innerHTML = '<div class="calview-grid-loading">Loading events…</div>';
  document.getElementById('cal-today-list').innerHTML = '<div class="calview-rail-loading">…</div>';
  document.getElementById('cal-upcoming-list').innerHTML = '';

  let data;
  try {
    data = await apiFetch(`/api/agents/calendar/events?from=${encodeURIComponent(calWeekStart.toISOString())}&to=${encodeURIComponent(weekEnd.toISOString())}`);
  } catch (err) {
    // Two not-usable states: (a) Calendar MCP not registered yet, (b)
    // token lacks Calendar scope. Both surface the same banner; the
    // Reconnect button hits the /auth endpoint which returns the
    // Google OAuth URL we redirect to. Travis 2026-05-12 — token had
    // Gmail+Drive scope but no Calendar scope, so every list_events
    // returned "Invalid Credentials" until the user re-granted.
    const isNotRegistered = err.status === 409 && err.body?.error === 'calendar_not_registered';
    const isNotAuthorized = err.status === 403 && err.body?.error === 'calendar_not_authorized';
    const isApiDisabled   = err.status === 503 && err.body?.error === 'calendar_api_disabled';
    if (isApiDisabled) {
      // GCP-side config problem — the user has to enable the Calendar
      // API on their Google Cloud project. Not a reconnect button —
      // a direct link to the console URL Google provided.
      grid.innerHTML = `
        <div class="calview-empty">
          <div style="font-size:36px;margin-bottom:8px">⚙️</div>
          <div style="font-weight:600;margin-bottom:6px">Enable Google Calendar API</div>
          <div style="font-size:13px;color:#666;max-width:420px;line-height:1.5;margin-bottom:14px">${esc(err.body.message)}</div>
          <a class="btn btn-primary btn-sm" href="${esc(err.body.consoleUrl)}" target="_blank" rel="noopener">Open GCP Console</a>
          <div style="font-size:12px;color:#888;margin-top:12px;max-width:420px;line-height:1.4">After clicking <b>Enable</b> on Google's console, come back and refresh — propagation usually takes ~30 seconds.</div>
        </div>`;
      return;
    }
    if (isNotRegistered || isNotAuthorized) {
      const title   = isNotAuthorized ? 'Google Calendar permission needed' : 'Calendar not connected';
      grid.innerHTML = `
        <div class="calview-empty">
          <div style="font-size:36px;margin-bottom:8px">📅</div>
          <div style="font-weight:600;margin-bottom:6px">${esc(title)}</div>
          <div style="font-size:13px;color:#666;max-width:380px;line-height:1.5;margin-bottom:14px">${esc(err.body.message)}</div>
          <button class="btn btn-primary btn-sm" id="cal-reconnect-btn">Reconnect Google Calendar</button>
        </div>`;
      document.getElementById('cal-reconnect-btn').addEventListener('click', async () => {
        try {
          // GET the OAuth URL, then redirect the browser. The /auth
          // endpoint returns { authUrl } for OAuth integrations.
          const resp = await apiFetch(err.body.reconnectPath);
          if (resp?.authUrl) { window.location.href = resp.authUrl; }
          else { alert('Reconnect failed: no auth URL returned'); }
        } catch (e) { alert('Reconnect failed: ' + e.message); }
      });
      return;
    }
    grid.innerHTML = `<div class="calview-empty" style="color:#b91c1c">${esc(err.message)}</div>`;
    return;
  }
  calEvents = data.events ?? [];
  renderCalendarGrid();
  renderCalendarRail();
}

function renderCalendarGrid() {
  const grid = document.getElementById('cal-grid-panel');
  const days = Array.from({ length: 7 }, (_, i) => addDays(calWeekStart, i));
  // Fixed hour range covering business hours; out-of-range events still render
  // (clamped + a side note on the event card).
  const HOUR_START = 7;
  const HOUR_END   = 22;
  const HOURS = Array.from({ length: HOUR_END - HOUR_START }, (_, i) => HOUR_START + i);

  grid.innerHTML = `
    <div class="calview-grid-head">
      <div class="calview-grid-head-cell calview-grid-head-time"></div>
      ${days.map((d) => `
        <div class="calview-grid-head-cell${isSameDay(d, new Date()) ? ' today' : ''}">
          <div class="calview-grid-head-day">${esc(d.toLocaleDateString(undefined, { weekday: 'short' }))}</div>
          <div class="calview-grid-head-date">${d.getDate()}</div>
        </div>
      `).join('')}
    </div>
    <div class="calview-grid-body" id="cal-grid-body">
      ${HOURS.map(h => `
        <div class="calview-grid-row">
          <div class="calview-grid-time">${formatHour(h)}</div>
          ${days.map(() => '<div class="calview-grid-cell"></div>').join('')}
        </div>
      `).join('')}
    </div>
  `;

  // Position events as absolutely-positioned blocks per day column.
  // Body is the positioning context; rows are the time grid behind them.
  const body = document.getElementById('cal-grid-body');
  const rowHeight = 44;        // matches CSS
  const colCount  = 7;
  const blocks = document.createElement('div');
  blocks.className = 'calview-grid-blocks';
  for (const ev of calEvents) {
    const start = new Date(ev.start);
    const end   = new Date(ev.end);
    const dayIdx = days.findIndex(d => isSameDay(d, start));
    if (dayIdx < 0) continue;
    if (ev.isAllDay) continue;       // (all-day rendered in the rail; could add an all-day row later)
    const startHour = start.getHours() + start.getMinutes() / 60;
    const endHour   = end.getHours()   + end.getMinutes() / 60;
    const top    = Math.max(0, (startHour - HOUR_START) * rowHeight);
    const height = Math.max(18, (endHour - startHour) * rowHeight - 2);
    blocks.insertAdjacentHTML('beforeend', `
      <div class="calview-event"
           data-id="${esc(ev.id)}"
           style="grid-column: ${dayIdx + 2}; top: ${top}px; height: ${height}px;"
           title="${esc(ev.title)}">
        <div class="calview-event-time">${fmtTime(ev.start)}</div>
        <div class="calview-event-title">${esc(ev.title)}</div>
        ${ev.attendees.length > 0
          ? `<div class="calview-event-attendees">${esc(ev.attendees.slice(0, 3).map(a => a.name ?? a.email.split('@')[0]).join(', '))}${ev.attendees.length > 3 ? ` +${ev.attendees.length - 3}` : ''}</div>`
          : ''}
      </div>
    `);
  }
  body.appendChild(blocks);
  body.querySelectorAll('.calview-event').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      calSelectedEventId = el.dataset.id;
      body.querySelectorAll('.calview-event.selected').forEach(x => x.classList.remove('selected'));
      el.classList.add('selected');
      const ev = calEvents.find(e => e.id === calSelectedEventId);
      if (ev) openEventDetail(ev, el);
    });
  });
}

/**
 * Detail popover anchored to a clicked event block. Shows the title,
 * time, source/description, and any attendees + meeting URL. Click
 * anywhere else (or press Esc) to close. Travis 2026-05-12: "those
 * slots should be clickable" — the previous click-prefills-chat was
 * not what the user expected. They want to see WHY the slot exists.
 */
function openEventDetail(ev, anchorEl) {
  // Tear down any prior popover so opening a new event closes the old.
  document.getElementById('cal-event-detail')?.remove();

  const desc = (ev.description ?? '').trim();
  const start = new Date(ev.start);
  const end   = new Date(ev.end);
  const sameDay = start.toDateString() === end.toDateString();
  const timeStr = ev.isAllDay
    ? `${start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} · all day`
    : `${start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} · ${fmtTime(ev.start)}–${fmtTime(ev.end)}${sameDay ? '' : ' (' + end.toLocaleDateString() + ')'}`;

  const pop = document.createElement('div');
  pop.id = 'cal-event-detail';
  pop.className = 'cal-event-detail';
  pop.innerHTML = `
    <div class="cal-event-detail-header">
      <div class="cal-event-detail-title">${esc(ev.title)}</div>
      <button class="cal-event-detail-close" title="Close">×</button>
    </div>
    <div class="cal-event-detail-time">${esc(timeStr)}</div>
    ${ev.location   ? `<div class="cal-event-detail-row"><b>Where:</b> ${esc(ev.location)}</div>` : ''}
    ${ev.meetingUrl ? `<div class="cal-event-detail-row"><a href="${esc(ev.meetingUrl)}" target="_blank" rel="noopener">Join meeting</a></div>` : ''}
    ${ev.attendees?.length > 0
      ? `<div class="cal-event-detail-row"><b>Who:</b> ${esc(ev.attendees.map(a => a.name ?? a.email).join(', '))}</div>`
      : ''}
    <div class="cal-event-detail-body">${
      desc
        ? renderMarkdown(desc)
        : '<span style="color:#94a3b8;font-style:italic">No description.</span>'
    }</div>
    ${ev.htmlLink ? `<div class="cal-event-detail-footer"><a href="${esc(ev.htmlLink)}" target="_blank" rel="noopener">Open in Google Calendar</a></div>` : ''}
  `;
  document.body.appendChild(pop);

  // Position anchored to the clicked block — to the right of it if there's
  // room, otherwise to the left.
  const r = anchorEl.getBoundingClientRect();
  const popW = 340;
  const left = r.right + popW + 16 < window.innerWidth ? r.right + 8 : Math.max(8, r.left - popW - 8);
  const top  = Math.min(window.innerHeight - 280, Math.max(8, r.top));
  pop.style.left = `${left}px`;
  pop.style.top  = `${top}px`;

  // Dismiss on outside click / Esc.
  const close = () => {
    pop.remove();
    document.removeEventListener('click', onOutsideClick);
    document.removeEventListener('keydown', onKey);
  };
  const onOutsideClick = (e) => { if (!pop.contains(e.target) && e.target !== anchorEl) close(); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  // defer attaching so the current click event doesn't immediately close it
  setTimeout(() => {
    document.addEventListener('click', onOutsideClick);
    document.addEventListener('keydown', onKey);
  }, 0);
  pop.querySelector('.cal-event-detail-close').addEventListener('click', close);
}

function renderCalendarRail() {
  const today = new Date();
  const todayList = calEvents.filter(e => isSameDay(new Date(e.start), today)).slice(0, 12);
  const upcoming  = calEvents.filter(e => !isSameDay(new Date(e.start), today) && new Date(e.start) > today).slice(0, 8);
  const todayEl = document.getElementById('cal-today-list');
  const upEl    = document.getElementById('cal-upcoming-list');
  todayEl.innerHTML = todayList.length === 0
    ? '<div class="calview-rail-empty">Nothing scheduled today.</div>'
    : todayList.map(railRow).join('');
  upEl.innerHTML = upcoming.length === 0
    ? '<div class="calview-rail-empty">No further events this week.</div>'
    : upcoming.map(railRow).join('');
  document.querySelectorAll('.calview-rail-row').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const ev = calEvents.find(e => e.id === el.dataset.id);
      if (ev) openEventDetail(ev, el);
    });
  });
}

function railRow(e) {
  const time = e.isAllDay ? 'All day' : fmtTime(e.start);
  const sub = [
    e.attendees.slice(0, 2).map(a => a.name ?? a.email.split('@')[0]).join(', ') || (e.location || ''),
    e.attendees.length > 2 ? `+${e.attendees.length - 2}` : '',
  ].filter(Boolean).join(' ');
  return `
    <button class="calview-rail-row" data-id="${esc(e.id)}">
      <span class="calview-rail-time">${esc(time)}</span>
      <span class="calview-rail-meta">
        <span class="calview-rail-title-line">${esc(e.title)}</span>
        ${sub ? `<span class="calview-rail-sub">${esc(sub)}</span>` : ''}
      </span>
    </button>
  `;
}

async function sendCalendarChat() {
  const ta = document.getElementById('cal-input');
  const msg = ta.value.trim();
  if (!msg) return;
  ta.value = ''; ta.style.height = 'auto';
  document.getElementById('cal-send').disabled = true;

  appendCalChatMessage('user', msg);
  calChatHistory.push({ role: 'user', content: msg });

  const bubble = appendCalChatMessage('assistant', '');
  let text = '';
  const weekEnd = addDays(calWeekStart, 7);
  const res = await fetch('/api/agents/calendar/chat', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: msg,
      history: calChatHistory.slice(0, -1),
      from:    calWeekStart.toISOString(),
      to:      weekEnd.toISOString(),
    }),
  });
  if (!res.ok || !res.body) { bubble.textContent = 'Chat failed.'; return; }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() ?? '';
    for (const ev of events) {
      const line = ev.trim();
      if (!line.startsWith('data:')) continue;
      try {
        const data = JSON.parse(line.slice(5).trim());
        if (data.type === 'text_delta') {
          // renderMarkdown so **bold** / lists / code don't show as raw
          // asterisks (Travis 2026-05-12 — calendar panel was using
          // textContent which left `**Current Status**` literal).
          text += data.delta;
          bubble.innerHTML = renderMarkdown(text);
        } else if (data.type === 'calendar-changed') {
          // The agent just wrote to Google Calendar — refresh the grid
          // immediately so the user SEES the new event. Travis
          // 2026-05-12: "the agent shall update the actual calendar
          // widget! not just respond with dates via chat". Fire-and-
          // forget — the load is fast (Google API + render) and the
          // chat stream keeps flowing in parallel.
          loadCalendarWeek().catch((err) => console.warn('[cal] refresh failed:', err));
        } else if (data.type === 'error') {
          bubble.innerHTML = renderMarkdown(`**Error:** ${data.message}`);
        }
      } catch {}
    }
  }
  calChatHistory.push({ role: 'assistant', content: text });
}

function appendCalChatMessage(role, text) {
  const list = document.getElementById('cal-messages');
  const bubble = document.createElement('div');
  bubble.className = `chat-bubble chat-bubble-${role}`;
  bubble.textContent = text;
  list.appendChild(bubble);
  list.scrollTop = list.scrollHeight;
  return bubble;
}

function isSameDay(a, b) {
  return a.getFullYear() === b.getFullYear()
      && a.getMonth()    === b.getMonth()
      && a.getDate()     === b.getDate();
}
function formatHour(h) {
  const ampm = h >= 12 ? 'p' : 'a';
  const hr = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${hr}${ampm}`;
}

/* ─── Drive agent: Document Chat (3-pane file viewer + chat-with-doc) ──── */
let driveOpenFiles = [];           // [{ id, name, mimeType, ... }]
let driveActiveFileId = null;      // which file the viewer is currently showing
let driveChatHistory = [];         // Anthropic-shaped { role, content }

function renderDocumentChatView() {
  driveOpenFiles = [];
  driveActiveFileId = null;
  driveChatHistory = [];
  const main = document.getElementById('main-area');
  main.innerHTML = `
    <div class="docchat-view">
      <div class="docchat-files-panel">
        <div class="docchat-files-header">
          <input type="search" class="docchat-search" id="docchat-search"
                 placeholder="Search Drive — name or content…" autocomplete="off" />
        </div>
        <div class="docchat-files-list" id="docchat-files-list">
          <div class="docchat-files-loading">Loading recent files…</div>
        </div>
        <div class="docchat-open-files" id="docchat-open-files"></div>
      </div>
      <div class="docchat-viewer-panel" id="docchat-viewer-panel">
        <div class="docchat-viewer-empty">
          <div style="font-size:36px;margin-bottom:8px">📁</div>
          <div style="font-weight:600">Document Chat</div>
          <div style="font-size:13px;color:#666;margin-top:6px;max-width:340px;line-height:1.5">
            Pick a file on the left to render it here. Open multiple — the chat on the right has every open file in context with prompt-caching, so you can summarize, compare, extract clauses, or ask anything.
          </div>
        </div>
      </div>
      <div class="docchat-chat-panel">
        <div class="docchat-chat-header">Drive · ask anything</div>
        <div class="chat-messages" id="docchat-messages"></div>
        <div class="chat-input-area">
          <div class="chat-input-row">
            <textarea class="chat-textarea" id="docchat-input" rows="1"
              placeholder="Open a file, then ask about it…"></textarea>
            <button class="btn-send" id="docchat-send" disabled>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="22" y1="2" x2="11" y2="13"></line>
                <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  `;
  loadDriveFiles();

  // Search — debounced.
  const search = document.getElementById('docchat-search');
  let searchTimer = null;
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = search.value.trim();
    searchTimer = setTimeout(() => loadDriveFiles(q), 220);
  });

  // Chat input — same UX pattern as the existing chat.
  const ta  = document.getElementById('docchat-input');
  const btn = document.getElementById('docchat-send');
  const sync = () => {
    btn.disabled = ta.value.trim().length === 0;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 180) + 'px';
  };
  ta.addEventListener('input', sync);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendDocumentChat(); }
  });
  btn.addEventListener('click', () => sendDocumentChat());
  sync();
}

async function loadDriveFiles(query) {
  const list = document.getElementById('docchat-files-list');
  if (!list) return;
  list.innerHTML = '<div class="docchat-files-loading">Loading…</div>';
  try {
    const url = query
      ? `/api/agents/google_drive/files/search?q=${encodeURIComponent(query)}`
      : '/api/agents/google_drive/files/recent?limit=40';
    let data;
    try {
      data = await apiFetch(url);
    } catch (err) {
      // 409 → Drive not registered (mcporter.json missing). Render a
      // one-click reconnect rather than a raw error.
      if (err.status === 409 && err.body?.error === 'drive_not_registered') {
        list.innerHTML = `
          <div class="docchat-files-empty" style="padding:24px;text-align:center">
            <div style="font-size:13px;color:#444;margin-bottom:10px;line-height:1.5">${esc(err.body.message)}</div>
            <button class="btn btn-primary btn-sm" id="docchat-reconnect">Reconnect Drive</button>
          </div>`;
        document.getElementById('docchat-reconnect')?.addEventListener('click', async () => {
          try {
            await apiFetch(err.body.reconnectPath, { method: 'POST' });
            loadDriveFiles(query);
          } catch (e) { alert('Reconnect failed: ' + e.message); }
        });
        return;
      }
      throw err;
    }
    if (!data.files?.length) {
      list.innerHTML = `<div class="docchat-files-empty">${query ? 'No files match.' : 'No recent files.'}</div>`;
      return;
    }
    list.innerHTML = data.files.map(f => `
      <button class="docchat-file-row" data-id="${esc(f.id)}" data-name="${esc(f.name)}" data-mime="${esc(f.mimeType || '')}">
        <span class="docchat-file-icon">${mimeIcon(f.mimeType)}</span>
        <span class="docchat-file-meta">
          <span class="docchat-file-name">${esc(f.name)}</span>
          <span class="docchat-file-sub">${formatMime(f.mimeType)} · ${relativeTime(f.modifiedTime)}</span>
        </span>
      </button>
    `).join('');
    list.querySelectorAll('.docchat-file-row').forEach(el => {
      el.addEventListener('click', () => openDriveFile({
        id:       el.dataset.id,
        name:     el.dataset.name,
        mimeType: el.dataset.mime,
      }));
    });
  } catch (err) {
    list.innerHTML = `<div class="docchat-files-empty" style="color:#b91c1c">${esc(err.message)}</div>`;
  }
}

function openDriveFile(file) {
  if (!driveOpenFiles.find(f => f.id === file.id)) {
    driveOpenFiles.push(file);
  }
  driveActiveFileId = file.id;
  renderViewer();
  renderOpenFilesStrip();
  // Update placeholder hint
  const ta = document.getElementById('docchat-input');
  if (ta) ta.placeholder = driveOpenFiles.length === 1
    ? `Ask about "${file.name}"…`
    : `Ask about your ${driveOpenFiles.length} open files…`;
}

function closeDriveFile(fileId) {
  driveOpenFiles = driveOpenFiles.filter(f => f.id !== fileId);
  if (driveActiveFileId === fileId) {
    driveActiveFileId = driveOpenFiles[0]?.id ?? null;
  }
  renderViewer();
  renderOpenFilesStrip();
}

function renderOpenFilesStrip() {
  const strip = document.getElementById('docchat-open-files');
  if (!strip) return;
  if (driveOpenFiles.length === 0) { strip.innerHTML = ''; return; }
  strip.innerHTML = `
    <div class="docchat-open-header">Open in chat (${driveOpenFiles.length})</div>
    ${driveOpenFiles.map(f => `
      <div class="docchat-open-row${f.id === driveActiveFileId ? ' active' : ''}" data-id="${esc(f.id)}">
        <span class="docchat-file-icon">${mimeIcon(f.mimeType)}</span>
        <span class="docchat-open-name" title="${esc(f.name)}">${esc(f.name)}</span>
        <button class="docchat-open-close" data-action="close" data-id="${esc(f.id)}" title="Remove from chat">✕</button>
      </div>
    `).join('')}
  `;
  strip.querySelectorAll('.docchat-open-row').forEach(el => {
    el.addEventListener('click', (e) => {
      if (e.target.dataset.action === 'close') {
        e.stopPropagation();
        closeDriveFile(e.target.dataset.id);
      } else {
        driveActiveFileId = el.dataset.id;
        renderViewer();
        renderOpenFilesStrip();
      }
    });
  });
}

function renderViewer() {
  const panel = document.getElementById('docchat-viewer-panel');
  if (!panel) return;
  if (!driveActiveFileId) {
    panel.innerHTML = `
      <div class="docchat-viewer-empty">
        <div style="font-size:36px;margin-bottom:8px">📁</div>
        <div style="font-weight:600">Document Chat</div>
        <div style="font-size:13px;color:#666;margin-top:6px;max-width:340px;line-height:1.5">
          Pick a file on the left to render it here.
        </div>
      </div>`;
    return;
  }
  const file = driveOpenFiles.find(f => f.id === driveActiveFileId);
  if (!file) return;
  const mime = file.mimeType || '';
  const rawUrl = `/api/agents/google_drive/files/${encodeURIComponent(file.id)}/raw`;
  // Three render strategies:
  //   PDF (also Google Docs/Sheets/Slides — server exports them to PDF for /raw)
  //   Image (jpg/png/gif/svg)
  //   Text fallback — fetch /text and render in a <pre>
  if (mime === 'application/pdf' || mime.startsWith('application/vnd.google-apps.')) {
    panel.innerHTML = `
      <div class="docchat-viewer-toolbar">
        <span class="docchat-viewer-name">${esc(file.name)}</span>
      </div>
      <iframe class="docchat-viewer-frame" src="${rawUrl}" title="${esc(file.name)}"></iframe>
    `;
  } else if (mime.startsWith('image/')) {
    panel.innerHTML = `
      <div class="docchat-viewer-toolbar">
        <span class="docchat-viewer-name">${esc(file.name)}</span>
      </div>
      <div class="docchat-viewer-image-wrap">
        <img class="docchat-viewer-image" src="${rawUrl}" alt="${esc(file.name)}" />
      </div>
    `;
  } else {
    panel.innerHTML = `
      <div class="docchat-viewer-toolbar">
        <span class="docchat-viewer-name">${esc(file.name)}</span>
      </div>
      <div class="docchat-viewer-text-wrap">
        <pre class="docchat-viewer-text" id="docchat-viewer-text">Loading…</pre>
      </div>
    `;
    apiFetch(`/api/agents/google_drive/files/${encodeURIComponent(file.id)}/text`)
      .then(r => {
        const el = document.getElementById('docchat-viewer-text');
        if (!el) return;
        el.textContent = r.ok ? r.text : (r.reason || 'Could not extract text.');
      })
      .catch(err => {
        const el = document.getElementById('docchat-viewer-text');
        if (el) el.textContent = err.message;
      });
  }
}

async function sendDocumentChat() {
  const ta = document.getElementById('docchat-input');
  const msg = ta.value.trim();
  if (!msg) return;
  ta.value = ''; ta.style.height = 'auto';
  document.getElementById('docchat-send').disabled = true;

  appendDocChatMessage('user', msg);
  driveChatHistory.push({ role: 'user', content: msg });

  const assistantBubble = appendDocChatMessage('assistant', '');
  let assistantText = '';

  const res = await fetch('/api/agents/google_drive/chat', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: msg,
      history: driveChatHistory.slice(0, -1),
      openFileIds: driveOpenFiles.map(f => f.id),
    }),
  });
  if (!res.ok || !res.body) {
    assistantBubble.textContent = 'Chat failed.';
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() ?? '';
    for (const ev of events) {
      const line = ev.trim();
      if (!line.startsWith('data:')) continue;
      try {
        const data = JSON.parse(line.slice(5).trim());
        if (data.type === 'text_delta') {
          assistantText += data.delta;
          assistantBubble.textContent = assistantText;
        } else if (data.type === 'error') {
          assistantBubble.textContent = `Error: ${data.message}`;
        }
      } catch {}
    }
  }
  driveChatHistory.push({ role: 'assistant', content: assistantText });
}

function appendDocChatMessage(role, text) {
  const list = document.getElementById('docchat-messages');
  const bubble = document.createElement('div');
  bubble.className = `chat-bubble chat-bubble-${role}`;
  bubble.textContent = text;
  list.appendChild(bubble);
  list.scrollTop = list.scrollHeight;
  return bubble;
}

function mimeIcon(mime = '') {
  if (mime === 'application/pdf')                                   return '📄';
  if (mime === 'application/vnd.google-apps.document')              return '📝';
  if (mime === 'application/vnd.google-apps.spreadsheet')           return '📊';
  if (mime === 'application/vnd.google-apps.presentation')          return '📈';
  if (mime === 'application/vnd.google-apps.folder')                return '📁';
  if (mime.startsWith('image/'))                                     return '🖼';
  if (mime.startsWith('video/'))                                     return '🎬';
  if (mime.startsWith('audio/'))                                     return '🎵';
  if (mime.startsWith('text/'))                                      return '📃';
  return '📎';
}

function formatMime(mime = '') {
  if (mime === 'application/pdf')                                   return 'PDF';
  if (mime === 'application/vnd.google-apps.document')              return 'Google Doc';
  if (mime === 'application/vnd.google-apps.spreadsheet')           return 'Google Sheet';
  if (mime === 'application/vnd.google-apps.presentation')          return 'Google Slides';
  if (mime === 'application/vnd.google-apps.folder')                return 'Folder';
  if (mime.startsWith('image/'))                                     return mime.replace('image/', '').toUpperCase();
  return mime.split('/').pop()?.toUpperCase() || 'File';
}

/* ─── Email agent view ───────────────────────────────────────────────────── */
function renderEmailAgentView() {
  const main = document.getElementById('main-area');
  main.innerHTML = `
    <div class="email-agent-view">
      <div class="email-inbox-panel">
        <div class="email-inbox-header">
          <span class="email-inbox-title">Inbox</span>
          <span class="email-unread-badge" id="email-unread-badge"></span>
        </div>
        <div class="email-list" id="email-list">
          <div class="email-list-loading">Loading emails…</div>
        </div>
      </div>
      <div class="email-chat-panel">
        <div class="chat-messages" id="chat-messages"></div>
        <div class="chat-input-area">
          <div class="chat-input-row">
            <textarea class="chat-textarea" id="chat-input" rows="1"
              placeholder="Ask about your inbox…"></textarea>
            <button class="btn-send" id="btn-send" disabled>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="22" y1="2" x2="11" y2="13"></line>
                <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  `;
  wireChatInput();
  loadEmailList();
}

async function loadEmailList() {
  try {
    const data = await apiFetch('/api/emails?limit=50');
    const badge = document.getElementById('email-unread-badge');
    if (badge && data.unread > 0) badge.textContent = `${data.unread} unread`;

    const list = document.getElementById('email-list');
    if (!list) return;
    if (!data.emails.length) {
      list.innerHTML = '<div class="email-list-empty">No emails found.</div>';
      return;
    }
    list.innerHTML = data.emails.map(e => `
      <div class="email-row${e.isRead ? '' : ' unread'}" data-id="${esc(e.messageId)}">
        <div class="email-row-dot"></div>
        <div class="email-row-body">
          <div class="email-row-top">
            ${sourceIcon(e.source)}
            <span class="email-row-sender">${esc(e.fromName || e.fromAddress)}</span>
            <span class="email-row-time">${relativeTime(e.receivedAt)}</span>
          </div>
          <div class="email-row-subject">${esc(e.subject)}</div>
          <div class="email-row-snippet">${esc(e.snippet || '')}</div>
        </div>
      </div>
    `).join('');
    list.querySelectorAll('.email-row').forEach(el =>
      el.addEventListener('click', () => openEmailModal(el.dataset.id))
    );
  } catch (err) {
    const list = document.getElementById('email-list');
    if (list) list.innerHTML = `<div class="email-list-empty">Failed to load: ${err.message}</div>`;
  }
}

/* ─── Email modal ────────────────────────────────────────────────────────── */
let currentModalMessageId = null;

function openEmailModal(messageId) {
  currentModalMessageId = messageId;
  // Remove any existing modal
  closeEmailModal();

  const overlay = document.createElement('div');
  overlay.className = 'email-modal-overlay';
  overlay.id = 'email-modal-overlay';
  overlay.innerHTML = `
    <div class="email-modal" id="email-modal">
      <div class="email-modal-top">
        <div class="email-modal-meta" id="modal-meta">
          <div class="email-modal-meta-loading">Loading…</div>
        </div>
        <button class="email-modal-close" id="email-modal-close">✕</button>
      </div>
      <div class="email-modal-content">
        <div class="email-modal-body" id="modal-body"></div>
        <div class="email-modal-draft-panel">
          <div class="email-modal-draft-header">✦ Draft reply</div>
          <div class="email-modal-draft-body" id="modal-draft" spellcheck="true">
            <span class="draft-generating">Generating…</span>
          </div>
          <div class="email-modal-draft-actions">
            <button class="btn-draft-secondary" id="btn-copy-draft" onclick="copyDraft()">Copy</button>
            <button class="btn-draft-primary" id="btn-send-draft" onclick="sendDraft()" disabled>Send</button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  overlay.addEventListener('click', e => { if (e.target === overlay) closeEmailModal(); });
  document.getElementById('email-modal-close').addEventListener('click', closeEmailModal);

  loadEmailAndDraft(messageId);
}

function closeEmailModal() {
  const el = document.getElementById('email-modal-overlay');
  if (el) el.remove();
}

async function loadEmailAndDraft(messageId) {
  try {
    const email = await apiFetch(`/api/emails/${messageId}`);

    const meta = document.getElementById('modal-meta');
    if (meta) meta.innerHTML = `
      <div class="modal-from">
        ${sourceIcon(email.source)}
        <strong>${esc(email.fromName || email.fromAddress)}</strong>
        ${email.fromName ? `<span class="modal-from-addr">&lt;${esc(email.fromAddress)}&gt;</span>` : ''}
      </div>
      <div class="modal-subject">${esc(email.subject)}</div>
      <div class="modal-date">${new Date(email.receivedAt).toLocaleString()}</div>
    `;

    const body = document.getElementById('modal-body');
    if (body) body.textContent = email.bodyText || email.snippet || '';

    streamDraft(email);
  } catch (err) {
    const meta = document.getElementById('modal-meta');
    if (meta) meta.textContent = `Error: ${err.message}`;
  }
}

async function streamDraft(email) {
  const draftEl = document.getElementById('modal-draft');
  if (!draftEl) return;
  draftEl.innerHTML = '';

  const prompt = `Write a short, direct reply to the email below. Rules:
- 2–4 sentences, plain language, no fluff.
- Answer or acknowledge what they asked. Propose a next step if one is obvious.
- No greeting ("Hi X,"), no sign-off ("Best,"), no subject line, no preamble.
- Output only the reply body as plain text. No markdown, no bullets.

From: ${email.fromName || email.fromAddress} <${email.fromAddress}>
Subject: ${email.subject}
Date: ${new Date(email.receivedAt).toLocaleString()}
---
${email.bodyText || email.snippet}`;

  let draftText = '';
  let streamError = null;
  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      // ephemeral: this is a one-shot draft generator, NOT part of the
      // user's chat with the agent. Server skips persistence + RAG on
      // ephemeral=true so draft turns don't pollute conversation history.
      body: JSON.stringify({ message: prompt, agentId: activeAgent.agentId, ephemeral: true }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        let event; try { event = JSON.parse(line.slice(6)); } catch { continue; }
        if (event.type === 'text_delta') {
          draftText += event.delta;
          if (draftEl) draftEl.textContent = draftText;
        } else if (event.type === 'error') {
          streamError = event.message || 'Agent stream error';
        }
      }
    }

    if (streamError && !draftText) throw new Error(streamError);

    // Stream done — hand control to the user: editable + Send enabled
    if (draftEl) {
      draftEl.contentEditable = 'true';
      draftEl.focus();
    }
    const sendBtn = document.getElementById('btn-send-draft');
    if (sendBtn) sendBtn.disabled = false;
  } catch (err) {
    if (draftEl) {
      draftEl.innerHTML = `<span class="draft-error">Could not generate draft: ${esc(err.message)}</span>`;
    }
  }
}

function copyDraft() {
  const text = document.getElementById('modal-draft')?.innerText ?? '';
  navigator.clipboard.writeText(text).then(() => {
    const btn = document.getElementById('btn-copy-draft');
    if (btn) { btn.textContent = 'Copied!'; setTimeout(() => { btn.textContent = 'Copy'; }, 1500); }
  });
}

async function sendDraft() {
  const btn = document.getElementById('btn-send-draft');
  const draftEl = document.getElementById('modal-draft');
  if (!btn || btn.disabled || !draftEl || !currentModalMessageId) return;

  const body = (draftEl.innerText || '').trim();
  if (!body) return;

  btn.disabled = true;
  draftEl.contentEditable = 'false';
  const originalLabel = btn.textContent;
  btn.textContent = 'Sending…';

  try {
    await apiFetch(`/api/emails/${currentModalMessageId}/reply`, {
      method: 'POST',
      body: JSON.stringify({ body }),
    });
    btn.textContent = 'Sent ✓';
    setTimeout(closeEmailModal, 900);
  } catch (err) {
    btn.textContent = originalLabel;
    btn.disabled = false;
    draftEl.contentEditable = 'true';
    alert(`Send failed: ${err.message}`);
  }
}

/* ─── Standard chat view ─────────────────────────────────────────────────── */
/* ─── Beckham · Modelo 151 — bespoke dashboard view ──────────────────────── */
//
// The agent runs Haiku on open. Haiku calls enrich_beckham_151_from_holded
// for the selected tax year, emits the chartManifest as a sequence of
// chart-tool calls (intercepted by the card handler and routed into the
// dashboard grid below the header), and surfaces anomalies as a final
// chat bubble. Chat below the grid handles follow-ups ("what if my salary
// were €X", "compute now with M149 election 2024", etc.).

function renderBeckham151View() {
  const main = document.getElementById('main-area');
  const years = beckham151YearOptions();
  // Single-canvas layout: header, scrolling cards area, sticky input.
  // No separate chat pane — user prompts render as inline chips, agent
  // responses are cards, and brief text headlines appear above the
  // cards they describe. No paragraphs.
  main.innerHTML = `
    <div class="bk151-view">
      <div class="bk151-header">
        <div class="bk151-title">
          <span class="bk151-title-icon">${esc(activeAgent.icon)}</span>
          <div>
            <div class="bk151-title-name">${esc(activeAgent.name)}</div>
            <div class="bk151-title-hint">${esc(activeAgent.hint || '')}</div>
          </div>
        </div>
        <div class="bk151-controls">
          <label class="bk151-year">
            <span>Tax year</span>
            <select id="bk151-year-select">
              ${years.map(y => `<option value="${y}" ${y === bk151TaxYear ? 'selected' : ''}>${y}</option>`).join('')}
            </select>
          </label>
          <button class="bk151-refresh" id="bk151-refresh-btn" title="Re-run the bridge against Holded">↻ Refresh</button>
        </div>
      </div>

      <div class="bk151-canvas" id="bk151-canvas">
        <div class="bk151-canvas-empty" id="bk151-canvas-empty">Loading your Beckham dashboard…</div>
        <div class="bk151-dashboard-grid" id="bk151-dashboard-grid"></div>
        <!-- chat-messages id kept so the existing handleSend pipeline writes
             any required clarifying questions here, but it's collapsed to
             a thin chip-style appearance via CSS. -->
        <div class="chat-messages bk151-chat-trail" id="chat-messages"></div>
      </div>

      <div class="bk151-input-bar">
        <div class="chat-input-row">
          <textarea class="chat-textarea" id="chat-input" rows="1"
            placeholder="Compute, adjust, or run a what-if…"></textarea>
          <button class="btn-send" id="btn-send" disabled>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="22" y1="2" x2="11" y2="13"></line>
              <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
            </svg>
          </button>
        </div>
      </div>
    </div>
  `;
  wireChatInput();

  const yearSelect = document.getElementById('bk151-year-select');
  if (yearSelect) {
    yearSelect.addEventListener('change', () => {
      const y = parseInt(yearSelect.value, 10);
      if (Number.isFinite(y) && y !== bk151TaxYear) {
        bk151TaxYear = y;
        fireBeckham151Refresh();
      }
    });
  }
  const refreshBtn = document.getElementById('bk151-refresh-btn');
  if (refreshBtn) refreshBtn.addEventListener('click', () => fireBeckham151Refresh());
}

function beckham151YearOptions() {
  const now = new Date().getFullYear();
  // Current + previous two years (covers in-progress year + already-filed years)
  return [now, now - 1, now - 2];
}

function fireBeckham151Refresh() {
  // Reset the dashboard grid + chat trail; Haiku repopulates from scratch.
  const grid  = document.getElementById('bk151-dashboard-grid');
  const empty = document.getElementById('bk151-canvas-empty');
  const trail = document.getElementById('chat-messages');
  if (grid)  grid.innerHTML  = '';
  if (trail) trail.innerHTML = '';
  if (empty) empty.style.display = 'block';
  const brief =
    `Dashboard refresh for tax year ${bk151TaxYear}. ` +
    `Call enrich_beckham_151_from_holded with tax_year=${bk151TaxYear} and modelo_149_election_year=${bk151TaxYear - 1}. ` +
    `Emit each chartManifest item via the chart tool (no text between charts). ` +
    `Then for each anomaly, emit a kpi card titled with the anomaly code, subtitle with the message, value 0. ` +
    `Do NOT write paragraphs — visuals only. If you must ask the user a question, keep it to one short sentence.`;
  handleSend(brief, true);
  const observer = new MutationObserver(() => {
    if (grid && grid.children.length > 0 && empty) {
      empty.style.display = 'none';
      observer.disconnect();
    }
  });
  if (grid) observer.observe(grid, { childList: true });
}

/* ─── Beckham · eligibility — dashboard view (mirrors bk151) ─────────────── */
//
// Same canvas shape as bk151: header + sticky year selector + dashboard grid
// + thin chat trail for the agent's single-sentence follow-up question. The
// agent calls check_beckham_eligibility, emits the chartManifest via the
// chart tool, then asks at most one question per turn. save_beckham_profile
// persists answers, the next refresh picks them up.

let bkEligTaxYear = new Date().getFullYear();

function renderBeckhamEligibilityView() {
  const main = document.getElementById('main-area');
  const years = beckham151YearOptions();
  main.innerHTML = `
    <div class="bk151-view">
      <div class="bk151-header">
        <div class="bk151-title">
          <span class="bk151-title-icon">${esc(activeAgent.icon)}</span>
          <div>
            <div class="bk151-title-name">${esc(activeAgent.name)}</div>
            <div class="bk151-title-hint">${esc(activeAgent.hint || '')}</div>
          </div>
        </div>
        <div class="bk151-controls">
          <label class="bk151-year">
            <span>Tax year</span>
            <select id="bk-elig-year-select">
              ${years.map(y => `<option value="${y}" ${y === bkEligTaxYear ? 'selected' : ''}>${y}</option>`).join('')}
            </select>
          </label>
          <button class="bk151-refresh" id="bk-elig-refresh-btn" title="Re-score eligibility">↻ Refresh</button>
        </div>
      </div>

      <div class="bk151-canvas" id="bk-elig-canvas">
        <div class="bk151-canvas-empty" id="bk-elig-canvas-empty">Loading your Beckham eligibility…</div>
        <div class="bk151-dashboard-grid" id="bk151-dashboard-grid"></div>
        <div class="chat-messages bk151-chat-trail" id="chat-messages"></div>
      </div>

      <div class="bk151-input-bar">
        <div class="chat-input-row">
          <textarea class="chat-textarea" id="chat-input" rows="1"
            placeholder="Answer the open gate, or ask a what-if…"></textarea>
          <button class="btn-send" id="btn-send" disabled>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="22" y1="2" x2="11" y2="13"></line>
              <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
            </svg>
          </button>
        </div>
      </div>
    </div>
  `;
  wireChatInput();

  const yearSelect = document.getElementById('bk-elig-year-select');
  if (yearSelect) {
    yearSelect.addEventListener('change', () => {
      const y = parseInt(yearSelect.value, 10);
      if (Number.isFinite(y) && y !== bkEligTaxYear) {
        bkEligTaxYear = y;
        fireBeckhamEligibilityRefresh();
      }
    });
  }
  const refreshBtn = document.getElementById('bk-elig-refresh-btn');
  if (refreshBtn) refreshBtn.addEventListener('click', () => fireBeckhamEligibilityRefresh());
}

function fireBeckhamEligibilityRefresh() {
  const grid  = document.getElementById('bk151-dashboard-grid');
  const empty = document.getElementById('bk-elig-canvas-empty');
  const trail = document.getElementById('chat-messages');
  if (grid)  grid.innerHTML  = '';
  if (trail) trail.innerHTML = '';
  if (empty) empty.style.display = 'block';
  const brief =
    `Refresh the Beckham eligibility advisory for tax year ${bkEligTaxYear}. ` +
    `Call check_beckham_eligibility with tax_year=${bkEligTaxYear}. ` +
    `Emit every entry in chartManifest via the chart tool in order. No text between charts. ` +
    `After the charts, write ONE short sentence: the verdict headline + the single most important recommended action.`;
  handleSend(brief, true);
  const observer = new MutationObserver(() => {
    if (grid && grid.children.length > 0 && empty) {
      empty.style.display = 'none';
      observer.disconnect();
    }
  });
  if (grid) observer.observe(grid, { childList: true });
}

/* ─── AEAT · Tributaria dashboard — cert-auth 12-card view ───────────────── */
function renderAeatDashboardView() {
  const main = document.getElementById('main-area');
  main.innerHTML = `
    <div class="bk151-view">
      <div class="bk151-header">
        <div class="bk151-title">
          <span class="bk151-title-icon">${esc(activeAgent.icon)}</span>
          <div>
            <div class="bk151-title-name">${esc(activeAgent.name)}</div>
            <div class="bk151-title-hint">${esc(activeAgent.hint || '')}</div>
          </div>
        </div>
        <div class="bk151-controls">
          <button class="bk151-refresh" id="aeat-refresh-btn" title="Re-run cert-auth fetch against sede.agenciatributaria.gob.es">↻ Refresh</button>
        </div>
      </div>

      <div class="bk151-canvas" id="aeat-canvas">
        <div class="bk151-canvas-empty" id="aeat-canvas-empty">Connecting to AEAT with your cert…</div>
        <div class="bk151-dashboard-grid" id="bk151-dashboard-grid"></div>
        <div class="chat-messages bk151-chat-trail" id="chat-messages"></div>
      </div>

      <div class="bk151-input-bar">
        <div class="chat-input-row">
          <textarea class="chat-textarea" id="chat-input" rows="1"
            placeholder="Ask about your AEAT status…"></textarea>
          <button class="btn-send" id="btn-send" disabled>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="22" y1="2" x2="11" y2="13"></line>
              <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
            </svg>
          </button>
        </div>
      </div>
    </div>
  `;
  wireChatInput();
  const btn = document.getElementById('aeat-refresh-btn');
  if (btn) btn.addEventListener('click', () => fireAeatDashboardRefresh());
}

function fireAeatDashboardRefresh() {
  const grid  = document.getElementById('bk151-dashboard-grid');
  const empty = document.getElementById('aeat-canvas-empty');
  const trail = document.getElementById('chat-messages');
  if (grid)  grid.innerHTML  = '';
  if (trail) trail.innerHTML = '';
  if (empty) empty.style.display = 'block';
  const brief =
    `Refresh the unified AEAT dashboard. Call get_unified_aeat_dashboard (no args). ` +
    `It runs all three pipelines (cert-auth download, Beckham eligibility, Calendario) and returns ONE chartManifest. ` +
    `Emit every entry via the chart tool in order. No text between charts. ` +
    `After all charts write ONE short plain-English sentence using the diagnostics object — never quote the prompt back.`;
  handleSend(brief, true);
  const observer = new MutationObserver(() => {
    if (grid && grid.children.length > 0 && empty) {
      empty.style.display = 'none';
      observer.disconnect();
    }
  });
  if (grid) observer.observe(grid, { childList: true });
}

/* ─── AEAT Calendario — real interactive calendar view ───────────────────── */
//
// Distinct from the dashboard-card flow: this view fetches the persisted
// calendario payload directly (engineered LangGraph runs server-side via
// /api/aeat/calendar) and renders:
//   1. A real month-grid for the current year with deadlines pinned.
//   2. A right-pane drawer with the focused item's description +
//      requirements + KB citations.
//   3. A chat input at the bottom for RAG questions ("what do I need for
//      Modelo 303?"), which routes through the standard agent loop and
//      uses the ask_about_calendar_item tool.

let calYear = new Date().getFullYear();
let calData = null;
let calFocusedCode = null;

function renderAeatCalendarioView() {
  const main = document.getElementById('main-area');
  const years = [calYear - 1, calYear, calYear + 1];
  main.innerHTML = `
    <div class="cal-view">
      <div class="cal-header">
        <div class="cal-title">
          <span class="cal-title-icon">${esc(activeAgent.icon)}</span>
          <div>
            <div class="cal-title-name">${esc(activeAgent.name)}</div>
            <div class="cal-title-hint">${esc(activeAgent.hint || '')}</div>
          </div>
        </div>
        <div class="cal-controls">
          <label class="cal-year">
            <span>Year</span>
            <select id="cal-year-select">
              ${years.map(y => `<option value="${y}" ${y === calYear ? 'selected' : ''}>${y}</option>`).join('')}
            </select>
          </label>
          <button class="cal-refresh" id="cal-refresh-btn" title="Re-run the AEAT Calendario LangGraph">↻ Refresh</button>
        </div>
      </div>

      <div class="cal-body">
        <div class="cal-month-grid" id="cal-month-grid">
          <div class="cal-loading">Loading your calendar…</div>
        </div>
        <aside class="cal-drawer" id="cal-drawer">
          <div class="cal-drawer-empty">Click an item to see its description, requirements, and corpus citations.</div>
        </aside>
      </div>

      <div class="cal-chat" id="cal-chat-messages">
        <div class="chat-messages" id="chat-messages"></div>
      </div>

      <div class="cal-input-bar">
        <div class="chat-input-row">
          <textarea class="chat-textarea" id="chat-input" rows="1"
            placeholder="Ask about a modelo (e.g. 'what do I need to file 303?')…"></textarea>
          <button class="btn-send" id="btn-send" disabled>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="22" y1="2" x2="11" y2="13"></line>
              <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
            </svg>
          </button>
        </div>
      </div>
    </div>
  `;
  wireChatInput();

  const yearSelect = document.getElementById('cal-year-select');
  if (yearSelect) yearSelect.addEventListener('change', () => {
    const y = parseInt(yearSelect.value, 10);
    if (Number.isFinite(y) && y !== calYear) {
      calYear = y;
      fetchAndRenderCalendar();
    }
  });
  const refreshBtn = document.getElementById('cal-refresh-btn');
  if (refreshBtn) refreshBtn.addEventListener('click', () => fetchAndRenderCalendar());

  fetchAndRenderCalendar();
}

async function fetchAndRenderCalendar() {
  const grid = document.getElementById('cal-month-grid');
  if (grid) grid.innerHTML = `<div class="cal-loading">Loading your calendar…</div>`;
  try {
    const resp = await apiFetch(`/api/aeat/calendar?year=${calYear}`);
    calData = resp;
    renderCalendarGrid();
  } catch (err) {
    if (grid) grid.innerHTML = `<div class="cal-loading">Calendar load failed: ${esc(String(err?.message ?? err))}</div>`;
  }
}

function renderCalendarGrid() {
  const grid = document.getElementById('cal-month-grid');
  if (!grid || !calData) return;

  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  // Group calendarPayload by month
  const byMonth = Array.from({ length: 12 }, () => []);
  for (const ev of calData.calendarPayload ?? []) {
    const m = parseInt(ev.date.slice(5, 7), 10);
    if (m >= 1 && m <= 12) byMonth[m - 1].push(ev);
  }

  const html = months.map((name, i) => {
    const events = byMonth[i].sort((a, b) => a.date.localeCompare(b.date));
    const eventsHtml = events.length === 0
      ? `<div class="cal-month-empty">—</div>`
      : events.map(ev => {
          const past = ev.daysUntil < 0;
          const soon = ev.daysUntil >= 0 && ev.daysUntil <= 30;
          const klass = past ? 'cal-event past' : soon ? 'cal-event soon' : 'cal-event';
          return `<button class="${klass}" data-code="${esc(ev.code)}" title="${esc(ev.title)} — ${ev.date}">
            <span class="cal-event-day">${ev.date.slice(8, 10)}</span>
            <span class="cal-event-code">M${esc(ev.code)}</span>
          </button>`;
        }).join('');
    return `<div class="cal-month">
      <div class="cal-month-name">${name}</div>
      <div class="cal-month-events">${eventsHtml}</div>
    </div>`;
  }).join('');
  grid.innerHTML = html;

  // Wire item clicks
  grid.querySelectorAll('.cal-event').forEach(btn => {
    btn.addEventListener('click', () => {
      const code = btn.dataset.code;
      focusCalendarItem(code);
    });
  });
}

function focusCalendarItem(code) {
  if (!calData) return;
  calFocusedCode = code;
  const item = (calData.items ?? []).find(it => it.code === code);
  const drawer = document.getElementById('cal-drawer');
  if (!drawer) return;
  if (!item) {
    drawer.innerHTML = `<div class="cal-drawer-empty">No persisted item with code ${esc(code)}.</div>`;
    return;
  }
  const citations = (item.kbCitations || []).slice(0, 3).map(c => {
    const title = (c.properties?.title ?? c.properties?.name ?? c.properties?.ref ?? '(see corpus)').toString();
    return `<li><strong>${esc(c.label)}</strong> — ${esc(title.slice(0, 120))}</li>`;
  }).join('');
  drawer.innerHTML = `
    <div class="cal-drawer-head">
      <div class="cal-drawer-code">Modelo ${esc(item.code)}</div>
      <div class="cal-drawer-title">${esc(item.title)}</div>
      <div class="cal-drawer-meta">${esc(item.recurrenceLabel)}${item.nextDue ? ` · next ${esc(item.nextDue)} (${item.daysUntilNext} d)` : ''}</div>
    </div>
    <div class="cal-drawer-section">
      <h4>Description</h4>
      <p>${esc(item.description)}</p>
    </div>
    <div class="cal-drawer-section">
      <h4>What you need to file</h4>
      <ul>${(item.requirements || []).map(r => `<li>${esc(r)}</li>`).join('')}</ul>
    </div>
    <div class="cal-drawer-section">
      <h4>Why it applies to you</h4>
      <p>${esc((item.appliesBecause || []).join(', ') || '—')}</p>
    </div>
    <div class="cal-drawer-section">
      <h4>If missed</h4>
      <p>${esc(item.penaltyNote)}</p>
    </div>
    ${citations ? `<div class="cal-drawer-section"><h4>Spain Tax KB</h4><ul>${citations}</ul></div>` : ''}
    <div class="cal-drawer-section">
      <button class="cal-ask-btn" id="cal-ask-btn">Ask about this modelo →</button>
    </div>
  `;
  const askBtn = document.getElementById('cal-ask-btn');
  if (askBtn) {
    askBtn.addEventListener('click', () => {
      const input = document.getElementById('chat-input');
      if (input) {
        input.value = `Ask about Modelo ${item.code}: `;
        input.focus();
      }
    });
  }
}

function renderChatView() {
  const main = document.getElementById('main-area');
  main.innerHTML = `
    <div class="chat-view">
      <div class="chat-header">
        <span class="chat-header-icon">${esc(activeAgent.icon)}</span>
        <div>
          <div class="chat-header-name">${esc(activeAgent.name)}</div>
          <div class="chat-header-hint">${esc(activeAgent.hint || '')}</div>
        </div>
      </div>
      <div class="chat-messages" id="chat-messages"></div>
      <div class="chat-input-area">
        <div class="chat-input-row">
          <textarea class="chat-textarea" id="chat-input" rows="1"
            placeholder="Ask anything…"></textarea>
          <button class="btn-send" id="btn-send" disabled>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="22" y1="2" x2="11" y2="13"></line>
              <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
            </svg>
          </button>
        </div>
      </div>
    </div>
  `;
  wireChatInput();
}

function wireChatInput() {
  const input = document.getElementById('chat-input');
  const btnSend = document.getElementById('btn-send');
  if (!input || !btnSend) return;
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 160) + 'px';
    btnSend.disabled = input.value.trim().length === 0 || sending;
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!btnSend.disabled) handleSend(input.value.trim());
    }
  });
  btnSend.addEventListener('click', () => {
    if (!btnSend.disabled) handleSend(input.value.trim());
  });
}

/* ─── Helpers ────────────────────────────────────────────────────────────── */
function relativeTime(iso) {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 60) return m <= 1 ? 'just now' : `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

async function handleSend(text, hidden = false) {
  // `hidden` means this is the agent's auto-brief, not a typed message. The
  // server needs to know so it can put it in the instruction channel instead
  // of the user channel — see the note in /api/chat.
  if (!text || sending) return;
  sending = true;

  if (!hidden) {
    // Dashboard views render the user prompt as a compact inline chip
    // (no avatar / bubble) inside the same canvas the cards live in.
    if (cardTarget === 'dashboard') {
      appendUserChip(text);
    } else {
      appendMsg('user', text);
    }
    const input = document.getElementById('chat-input');
    if (input) { input.value = ''; input.style.height = 'auto'; }
    const btn = document.getElementById('btn-send');
    if (btn) btn.disabled = true;
  }

  chatHistory.push({ role: 'user', content: text });

  // Always show typing indicator (including autoBrief)
  const typingId = 'typing-' + Date.now();
  appendTyping(typingId);

  let agentBubble = null;  // streaming text target
  let fullText = '';

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      // No `history` field — the server now owns conversation memory.
      // It loads the persisted thread, applies the RAW_WINDOW tail, and
      // RAGs older messages by similarity. Sending history from here
      // would be redundant at best and conflicting at worst.
      body: JSON.stringify({
        message: text,
        brief: hidden,   // instruction channel, not the user channel
        agentId: activeAgent.agentId,
      }),
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        let event;
        try { event = JSON.parse(line.slice(6)); } catch { continue; }

        if (event.type === 'tool_progress') {
          updateTypingStatus(typingId, event.message);

        } else if (event.type === 'text_delta') {
          if (!agentBubble) {
            removeEl(typingId);
            agentBubble = appendMsgStreaming();
          }
          fullText += event.delta;
          // Cards may already be inside this bubble. Re-render markdown
          // into a separate text node so we don't clobber chart canvases.
          const textNode = agentBubble.querySelector('.msg-text')
            || agentBubble.appendChild(Object.assign(document.createElement('div'), { className: 'msg-text' }));
          textNode.innerHTML = renderMarkdown(fullText);
          scrollChat();

        } else if (event.type === 'card') {
          // Chart card routing — dashboard views append into the grid
          // (cards-only, no chat bubble pollution). Auto-scroll new
          // cards into view so the user sees the agent "working".
          if (cardTarget === 'dashboard') {
            const grid = document.getElementById('bk151-dashboard-grid');
            if (grid) {
              const wrap = document.createElement('div');
              wrap.className = 'bk151-dashboard-cell';
              grid.appendChild(wrap);
              renderChartCard(wrap, event.card);
              const canvas = document.getElementById('bk151-canvas');
              if (canvas) canvas.scrollTop = canvas.scrollHeight;
            }
          } else {
            if (!agentBubble) {
              removeEl(typingId);
              agentBubble = appendMsgStreaming();
            }
            renderChartCard(agentBubble, event.card);
            scrollChat();
          }

        } else if (event.type === 'done') {
          removeEl(typingId);
          if (!agentBubble && event.full_text) {
            appendMsg('agent', event.full_text);
            fullText = event.full_text;
          }
          chatHistory.push({ role: 'assistant', content: fullText });

        } else if (event.type === 'error') {
          removeEl(typingId);
          appendMsg('agent', `Something went wrong: ${event.message}`);
        }
      }
    }
  } catch (err) {
    removeEl(typingId);
    appendMsg('agent', `Sorry, something went wrong: ${err.message}`);
  }

  sending = false;
  const btn = document.getElementById('btn-send');
  if (btn) btn.disabled = false;
}

function appendMsg(role, content) {
  const msgs = document.getElementById('chat-messages');
  if (!msgs) return null;
  const div = document.createElement('div');
  div.className = `msg msg-${role}`;
  div.innerHTML = `<div class="msg-bubble">${renderMarkdown(content)}</div>`;
  msgs.appendChild(div);
  scrollChat();
  // Return the bubble so callers (history replay) can append chart
  // cards directly under the assistant's text.
  return div.querySelector('.msg-bubble');
}

// Creates an agent bubble and returns its inner content element for streaming updates
// Compact inline user chip for dashboard views — sits in the grid flow so
// agent cards that follow appear "as the response" without a chat-bubble
// look. Anchored into the dashboard grid so it scrolls with the cards.
function appendUserChip(text) {
  const grid = document.getElementById('bk151-dashboard-grid');
  if (!grid) return;
  const chip = document.createElement('div');
  chip.className = 'bk151-user-chip';
  chip.textContent = text.trim();
  grid.appendChild(chip);
  const canvas = document.getElementById('bk151-canvas');
  if (canvas) canvas.scrollTop = canvas.scrollHeight;
}

function appendMsgStreaming() {
  const msgs = document.getElementById('chat-messages');
  if (!msgs) return null;
  const div = document.createElement('div');
  div.className = 'msg msg-agent';
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  div.appendChild(bubble);
  msgs.appendChild(div);
  scrollChat();
  return bubble;
}

// ─── Chart cards ───────────────────────────────────────────────────────────
// Renders the structured chart payload the Holded / Insights agents emit
// via the `chart` tool (server-side: src/agents/tools.ts PRESENTATION_TOOLS).
// Six card kinds: line, bar, stacked_bar, pie use Chart.js canvases;
// kpi + table render as pure DOM. All visual styling lives in style.css
// under `.chart-card`.

function renderChartCard(bubble, card) {
  if (!bubble || !card || !card.type) return;
  const wrap = document.createElement('div');
  wrap.className = `chart-card chart-card-${card.type}`;

  if (card.title) {
    const h = document.createElement('div');
    h.className = 'chart-card-title';
    h.textContent = card.title;
    wrap.appendChild(h);
  }
  if (card.subtitle) {
    const s = document.createElement('div');
    s.className = 'chart-card-subtitle';
    s.textContent = card.subtitle;
    wrap.appendChild(s);
  }

  const unit = typeof card.unit === 'string' ? card.unit : '';
  const fmt = (n) => formatChartValue(n, unit);

  if (card.type === 'kpi') {
    const big = document.createElement('div');
    big.className = 'chart-kpi-value';
    big.textContent = fmt(card.value);
    wrap.appendChild(big);
    if (typeof card.delta === 'number') {
      const d = document.createElement('div');
      const up = card.delta >= 0;
      d.className = `chart-kpi-delta ${up ? 'up' : 'down'}`;
      d.textContent = `${up ? '▲' : '▼'} ${fmt(Math.abs(card.delta))}${card.delta_label ? ' ' + card.delta_label : ''}`;
      wrap.appendChild(d);
    }
  } else if (card.type === 'status_kpi') {
    // Status card — colored dot + free-text status string. Used by the AEAT
    // dashboard for fields like "Tax regime: Unknown — connect more sources"
    // where there's nothing numeric to show. Differentiated from the
    // numeric KPI so the 32px tabular-nums font doesn't try to render text.
    const row = document.createElement('div');
    row.className = 'chart-kpi-status';
    const dot = document.createElement('span');
    const sev = (card.severity === 'ok' || card.severity === 'warn' || card.severity === 'bad' || card.severity === 'idle') ? card.severity : 'idle';
    dot.className = `chart-kpi-status-dot ${sev}`;
    row.appendChild(dot);
    const txt = document.createElement('span');
    txt.textContent = String(card.status ?? card.value ?? '—');
    row.appendChild(txt);
    wrap.appendChild(row);
  } else if (card.type === 'table') {
    const tbl = document.createElement('table');
    tbl.className = 'chart-table';
    const cols = Array.isArray(card.columns) ? card.columns : [];
    const rows = Array.isArray(card.rows) ? card.rows : [];
    if (cols.length) {
      const thead = tbl.appendChild(document.createElement('thead'));
      const tr = thead.appendChild(document.createElement('tr'));
      for (const c of cols) {
        const th = document.createElement('th');
        th.textContent = String(c);
        tr.appendChild(th);
      }
    }
    const tbody = tbl.appendChild(document.createElement('tbody'));
    for (const row of rows) {
      const tr = document.createElement('tr');
      for (const cell of row) {
        const td = document.createElement('td');
        td.textContent = typeof cell === 'number' ? fmt(cell) : String(cell ?? '');
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    wrap.appendChild(tbl);
  } else if (card.type === 'comparison') {
    // Modelo 303 scenario comparison — feasible scenarios ranked by net IVA.
    const tbl = document.createElement('table');
    tbl.className = 'chart-table chart-table-comparison';
    const thead = tbl.appendChild(document.createElement('thead'));
    const trh = thead.appendChild(document.createElement('tr'));
    for (const c of ['Rank', 'Scenario', 'Net result', 'vs baseline', 'Status']) {
      const th = document.createElement('th');
      th.textContent = c;
      trh.appendChild(th);
    }
    const tbody = tbl.appendChild(document.createElement('tbody'));
    const rows = Array.isArray(card.rows) ? card.rows : [];
    for (const r of rows) {
      const tr = document.createElement('tr');
      const cells = [
        r.rank == null ? '—' : String(r.rank),
        r.name,
        `€${Number(r.netTaxQuarter ?? 0).toFixed(2)}`,
        r.feasible ? (Number(r.vsBaselineDelta) < 0 ? `saves €${Math.abs(r.vsBaselineDelta).toFixed(2)}` : Number(r.vsBaselineDelta) > 0 ? `costs €${Number(r.vsBaselineDelta).toFixed(2)} more` : 'baseline') : '—',
        r.feasible ? 'feasible' : (r.infeasibilityNote ?? 'infeasible'),
      ];
      for (const cell of cells) {
        const td = document.createElement('td');
        td.textContent = String(cell ?? '');
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    wrap.appendChild(tbl);
  } else if (card.type === 'casillas') {
    // Modelo 303 casillas — per-scenario casilla diff vs baseline.
    const tbl = document.createElement('table');
    tbl.className = 'chart-table chart-table-casillas';
    const thead = tbl.appendChild(document.createElement('thead'));
    const trh = thead.appendChild(document.createElement('tr'));
    for (const c of ['Casilla', 'Description', 'Value', 'Δ vs baseline']) {
      const th = document.createElement('th');
      th.textContent = c;
      trh.appendChild(th);
    }
    const tbody = tbl.appendChild(document.createElement('tbody'));
    const rows = Array.isArray(card.rows) ? card.rows : [];
    for (const r of rows) {
      const tr = document.createElement('tr');
      const delta = Number(r.deltaVsBaseline ?? 0);
      const cells = [
        String(r.n),
        r.label,
        `€${Number(r.value ?? 0).toFixed(2)}`,
        delta === 0 ? '—' : (delta < 0 ? `−€${Math.abs(delta).toFixed(2)}` : `+€${delta.toFixed(2)}`),
      ];
      for (const cell of cells) {
        const td = document.createElement('td');
        td.textContent = String(cell ?? '');
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    wrap.appendChild(tbl);
  } else if (card.type === 'levers') {
    // Modelo 303 levers applied — non-default scenario knobs.
    const tbl = document.createElement('table');
    tbl.className = 'chart-table chart-table-levers';
    const thead = tbl.appendChild(document.createElement('thead'));
    const trh = thead.appendChild(document.createElement('tr'));
    for (const c of ['Lever', 'Detail']) {
      const th = document.createElement('th');
      th.textContent = c;
      trh.appendChild(th);
    }
    const tbody = tbl.appendChild(document.createElement('tbody'));
    const rows = Array.isArray(card.rows) ? card.rows : [];
    for (const r of rows) {
      const tr = document.createElement('tr');
      for (const cell of [r.kind, r.description]) {
        const td = document.createElement('td');
        td.textContent = String(cell ?? '');
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    wrap.appendChild(tbl);
  } else {
    // Chart.js path — line / bar / stacked_bar / pie
    const canvas = document.createElement('canvas');
    canvas.className = 'chart-canvas';
    wrap.appendChild(canvas);
    // Defer Chart() until canvas is in the DOM so layout sizing works.
    requestAnimationFrame(() => buildChartJs(canvas, card, unit));
  }

  bubble.appendChild(wrap);
}

function buildChartJs(canvas, card, unit) {
  if (typeof window.Chart === 'undefined') {
    // Chart.js failed to load (CDN blocked, offline). Fail visibly so
    // the user knows the card was meant to be a chart, not silent text.
    canvas.replaceWith(Object.assign(document.createElement('div'), {
      className: 'chart-card-error',
      textContent: '(chart library failed to load)',
    }));
    return;
  }
  const palette = ['#6366f1', '#22d3ee', '#f59e0b', '#ec4899', '#10b981', '#a855f7', '#ef4444'];

  const tickFmt = (val) => formatChartValue(val, unit);
  const tooltipFmt = (ctx) => `${ctx.dataset.label ? ctx.dataset.label + ': ' : ''}${formatChartValue(ctx.parsed.y ?? ctx.parsed, unit)}`;

  let chartConfig;
  if (card.type === 'pie') {
    const slices = Array.isArray(card.slices) ? card.slices : [];
    chartConfig = {
      type: 'doughnut',
      data: {
        labels: slices.map(s => s.name ?? ''),
        datasets: [{ data: slices.map(s => Number(s.value) || 0), backgroundColor: slices.map((_, i) => palette[i % palette.length]) }],
      },
      options: {
        responsive: true, maintainAspectRatio: false, cutout: '60%',
        plugins: {
          // Bottom legend wraps naturally across rows — right-aligned
          // legend was getting clipped on long labels ("BAYER U.S. LLC"
          // truncated to "BAYER U.S. L"). Truncate at 24 chars as a
          // backstop so the longest brand names don't push the legend
          // height up too far. Travis 2026-05-12.
          legend: {
            position: 'bottom',
            labels: {
              color: '#cbd5e1',
              boxWidth: 12,
              padding: 10,
              generateLabels: (chart) => {
                const data = chart.data;
                if (!data.labels?.length || !data.datasets?.length) return [];
                const ds = data.datasets[0];
                const bg = ds.backgroundColor;
                return data.labels.map((label, i) => {
                  const s = String(label);
                  const truncated = s.length > 24 ? s.slice(0, 22) + '…' : s;
                  return {
                    text:      truncated,
                    fillStyle: Array.isArray(bg) ? bg[i] : bg,
                    hidden:    false,
                    index:     i,
                  };
                });
              },
            },
          },
          tooltip: { callbacks: { label: (ctx) => `${ctx.label}: ${formatChartValue(ctx.parsed, unit)}` } },
        },
      },
    };
  } else {
    // line / bar / stacked_bar
    const series = Array.isArray(card.series) ? card.series : [];
    const isStacked = card.type === 'stacked_bar';
    const isLine = card.type === 'line';
    chartConfig = {
      type: isLine ? 'line' : 'bar',
      data: {
        labels: Array.isArray(card.labels) ? card.labels : [],
        datasets: series.map((s, i) => ({
          label: s.name ?? `Series ${i+1}`,
          data: Array.isArray(s.values) ? s.values.map(Number) : [],
          backgroundColor: s.color ?? palette[i % palette.length],
          borderColor:     s.color ?? palette[i % palette.length],
          borderWidth: isLine ? 2 : 1,
          tension: isLine ? 0.3 : 0,
          fill: isLine && series.length === 1 ? 'origin' : false,
          stack: isStacked ? 'stack0' : undefined,
        })),
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        scales: {
          x: { stacked: isStacked, grid: { color: 'rgba(148,163,184,0.08)' }, ticks: { color: '#94a3b8' } },
          y: { stacked: isStacked, grid: { color: 'rgba(148,163,184,0.08)' }, ticks: { color: '#94a3b8', callback: tickFmt } },
        },
        plugins: {
          legend: { display: series.length > 1, labels: { color: '#cbd5e1', boxWidth: 12 } },
          tooltip: { callbacks: { label: tooltipFmt } },
        },
      },
    };
  }
  new window.Chart(canvas, chartConfig);
}

function formatChartValue(n, unit) {
  if (n == null || isNaN(n)) return '—';
  const abs = Math.abs(n);
  let body;
  if (abs >= 1_000_000) body = (n / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1) + 'M';
  else if (abs >= 10_000) body = Math.round(n / 1000) + 'k';
  else if (abs >= 1000) body = (n / 1000).toFixed(1) + 'k';
  else body = (Math.round(n * 100) / 100).toString();
  if (unit === '%') return body + '%';
  if (unit === '€' || unit === '$') return unit + body;
  return unit ? unit + body : body;
}

function appendTyping(id) {
  const msgs = document.getElementById('chat-messages');
  if (!msgs) return;
  const div = document.createElement('div');
  div.className = 'msg msg-agent';
  div.id = id;
  div.innerHTML = `<div class="msg-bubble typing-indicator"><span></span><span></span><span></span><span class="typing-status"></span></div>`;
  msgs.appendChild(div);
  scrollChat();
}

function updateTypingStatus(id, message) {
  const el = document.getElementById(id);
  if (!el) return;
  const status = el.querySelector('.typing-status');
  if (status) status.textContent = message;
}

function scrollChat() {
  const msgs = document.getElementById('chat-messages');
  if (msgs) msgs.scrollTop = msgs.scrollHeight;
}

function removeEl(id) {
  const el = document.getElementById(id);
  if (el) el.remove();
}

/* ─── Simple markdown renderer ───────────────────────────────────────────── */
function renderMarkdown(text) {
  // Escape HTML first
  let s = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  // Code blocks
  s = s.replace(/```[\w]*\n?([\s\S]*?)```/g, (_, code) =>
    `<pre><code>${code.trim()}</code></pre>`);
  // Inline code
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  // Bold
  s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  // Italic
  s = s.replace(/\*(.+?)\*/g, '<em>$1</em>');
  // Headings
  s = s.replace(/^### (.+)$/gm, '<h4>$1</h4>');
  s = s.replace(/^## (.+)$/gm, '<h3>$1</h3>');
  s = s.replace(/^# (.+)$/gm, '<h2>$1</h2>');
  // Unordered list
  s = s.replace(/^\s*[-*] (.+)$/gm, '<li>$1</li>');
  s = s.replace(/(<li>.*<\/li>\n?)+/g, m => `<ul>${m}</ul>`);
  // Paragraphs (double newline)
  s = s.split(/\n\n+/).map(p => {
    if (p.startsWith('<')) return p;
    return `<p>${p.replace(/\n/g, '<br>')}</p>`;
  }).join('');

  return s;
}

/* ─── Onboarding ─────────────────────────────────────────────────────────── */
const OB_STEPS = [
  { title: 'Set up your organisation', subtitle: 'Tell us about your team so we can configure your agents.' },
  { title: 'Connect your data sources', subtitle: 'Connect at least one integration to unlock your first agents.' },
];

let obStep = 0;

async function showOnboarding() {
  obStep = (me.onboardingStatus === 'integrating') ? 1 : 0;
  document.getElementById('onboarding-modal').style.display = 'flex';
  renderObStep();
}

function renderObStep() {
  const step = OB_STEPS[obStep];
  renderStepDots(OB_STEPS.length, obStep);
  document.getElementById('ob-title').textContent = step.title;
  document.getElementById('ob-subtitle').textContent = step.subtitle;
  if (obStep === 0) renderObOrg();
  else renderObIntegrations();
}

function renderStepDots(total, current) {
  const container = document.getElementById('step-dots');
  container.innerHTML = Array.from({ length: total }, (_, i) =>
    `<div class="step-dot${i <= current ? ' done' : ''}"></div>`
  ).join('');
}

/* Step 1 — org form */
function renderObOrg() {
  const body = document.getElementById('ob-body');
  const industries = [
    'Restaurant / Food & Beverage', 'Retail', 'Hospitality',
    'Healthcare', 'Professional Services', 'Finance',
    'Real Estate', 'Technology', 'Other'
  ];
  body.innerHTML = `
    <div class="form-group">
      <label class="form-label">Organisation name</label>
      <input class="form-input" id="ob-org-name" type="text" placeholder="Acme Corp" value="${esc(me.orgName || '')}" />
    </div>
    <div class="form-group">
      <label class="form-label">Industry</label>
      <select class="form-select" id="ob-industry">
        <option value="">Select an industry…</option>
        ${industries.map(i => `<option value="${i}"${me.industry === i ? ' selected' : ''}>${i}</option>`).join('')}
      </select>
    </div>
  `;

  const footer = document.getElementById('ob-footer');
  footer.innerHTML = `<button class="btn btn-primary" id="ob-org-next">Continue →</button>`;
  document.getElementById('ob-org-next').addEventListener('click', submitObOrg);
}

async function submitObOrg() {
  const orgName = document.getElementById('ob-org-name').value.trim();
  const industry = document.getElementById('ob-industry').value;
  if (!orgName || !industry) {
    alert('Please fill in both fields.');
    return;
  }
  const btn = document.getElementById('ob-org-next');
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    await apiFetch('/api/onboarding/org', {
      method: 'POST',
      body: JSON.stringify({ orgName, industry }),
    });
    me.orgName = orgName;
    me.industry = industry;
    me.onboardingStatus = 'integrating';
    obStep = 1;
    renderObStep();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = 'Continue →';
    alert('Failed to save: ' + err.message);
  }
}

/* Step 2 — integration marketplace */
let integrations = [];
let pendingCreds = {}; // integrationId -> { key: value }

// Filter + search state for the marketplace UI
let marketSearch = '';
let marketCategory = 'all';

// Onboarding-wizard select-then-next state. In the wizard, clicking an
// integration selects it (visual highlight); clicking the footer's "Connect
// <Name> →" button is what actually starts the connect flow. The settings
// modal continues to use immediate-click since power users know what they
// want and don't need the extra step.
let selectedIntegrationId = null;

async function renderObIntegrations() {
  const body = document.getElementById('ob-body');
  body.innerHTML = '<div style="color:#888;font-size:13px">Loading integrations…</div>';

  selectedIntegrationId = null;        // reset selection on each entry to step
  renderObIntegrationsFooter();

  try {
    integrations = await apiFetch('/api/onboarding/integrations');
  } catch {
    body.innerHTML = '<div style="color:#f00">Failed to load integrations.</div>';
    return;
  }

  renderIntegrationGrid(body);
}

/**
 * Wizard footer for the integration step. Stays simple and stable — the
 * actual "Connect <Name> →" affordance lives INLINE on the selected card
 * (rendered by renderIntegrationCard), not down here. That keeps the
 * call-to-action close to the user's click and removes the discoverability
 * problem of having to find a button at the bottom of a long modal.
 */
function renderObIntegrationsFooter() {
  const footer = document.getElementById('ob-footer');
  if (!footer) return;
  footer.innerHTML = `
    <button class="btn btn-ghost" id="ob-back-btn">← Back</button>
    <span class="ob-footer-spacer" style="flex:1"></span>
    <button class="btn btn-primary" id="ob-finish-btn">Let's go →</button>
  `;
  document.getElementById('ob-back-btn').addEventListener('click', () => {
    obStep = 0; renderObStep();
  });
  document.getElementById('ob-finish-btn').addEventListener('click', finishOnboarding);
}

// CSS.escape for IDs we put into selectors. Older browsers fall back to a
// passthrough, which is safe because integration ids are slug-shaped.
function cssEscape(s) {
  return (window.CSS && CSS.escape) ? CSS.escape(s) : s;
}

function renderIntegrationGrid(container) {
  const filtered = filterIntegrations(integrations, marketSearch, marketCategory);
  const categories = uniqueCategories(integrations);

  container.innerHTML = `
    <div class="market-controls">
      <div class="market-search">
        <span class="market-search-icon">🔍</span>
        <input type="search" id="market-search-input"
               placeholder="Search integrations (e.g. stripe, accounting, whatsapp)…"
               value="${esc(marketSearch)}"
               autocomplete="off" />
        ${marketSearch ? '<button class="market-search-clear" id="market-search-clear" title="Clear">✕</button>' : ''}
      </div>
      <div class="market-category-chips">
        <button class="cat-chip${marketCategory === 'all' ? ' active' : ''}" data-cat="all">All</button>
        ${categories.map(cat => `
          <button class="cat-chip${marketCategory === cat ? ' active' : ''}" data-cat="${esc(cat)}">${esc(catLabel(cat))}</button>
        `).join('')}
      </div>
      <div class="market-summary">${filtered.length} of ${integrations.length}</div>
    </div>

    ${filtered.length === 0 ? `
      <div class="market-empty">No integrations match your search. Try a different term or category.</div>
    ` : `
      <div class="integration-grid">
        ${filtered.map(renderIntegrationCard).join('')}
      </div>
    `}
    <div id="cred-form-area" style="margin-top:16px"></div>
  `;

  // Search input
  const searchInput = container.querySelector('#market-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      marketSearch = e.target.value;
      renderIntegrationGrid(container);
      // Preserve focus + cursor after re-render
      const refocus = container.querySelector('#market-search-input');
      if (refocus) {
        refocus.focus();
        refocus.setSelectionRange(refocus.value.length, refocus.value.length);
      }
    });
  }
  const searchClear = container.querySelector('#market-search-clear');
  if (searchClear) {
    searchClear.addEventListener('click', () => {
      marketSearch = '';
      renderIntegrationGrid(container);
    });
  }

  // Category chips
  container.querySelectorAll('.cat-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      marketCategory = chip.dataset.cat;
      renderIntegrationGrid(container);
    });
  });

  // Per-card-body click (main row only): toggle selection (or pass through
  // for coming-soon / partner / connected cards — see handleIntegrationClick).
  container.querySelectorAll('.integration-card:not(.disabled)').forEach(card => {
    const main = card.querySelector('.integration-card-main');
    if (!main) return;
    main.addEventListener('click', (e) => {
      if (e.target.closest('.integration-action')) return;
      if (e.target.closest('.inbox-row')) return;
      if (e.target.closest('.integration-card-action-row')) return; // inline buttons handle themselves
      handleIntegrationClick(card);
    });
  });

  // Inline "Connect <Name> →" button on the selected card — the actual
  // trigger for the connect flow. Reads the id off the button itself so we
  // don't have to walk the DOM.
  container.querySelectorAll('[data-action="connect-selected"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      selectedIntegrationId = null;            // consume the selection
      runIntegrationActionById(id);
      // Pull the form area into view so the user always sees what's happening,
      // even if the list above it is long.
      requestAnimationFrame(() => {
        const area = document.getElementById('cred-form-area');
        if (area) area.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    });
  });
  container.querySelectorAll('[data-action="cancel-select"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      selectedIntegrationId = null;
      rerenderMarketplace();
    });
  });

  // Manual API-key box under Connect. POSTs { apiKey } to the same
  // /api/integrations/<id>/connect the agentic flow finishes on, so a key
  // pasted here lands in the identical state: credentials saved, refresh
  // scheduled, backfill queued, optional cert step offered.
  container.querySelectorAll('[data-action="connect-manual-key"]').forEach(btn => {
    const id     = btn.dataset.id;
    const input  = container.querySelector(`[data-manual-key-input="${id}"]`);
    const errBox = container.querySelector(`[data-manual-key-error="${id}"]`);
    const intg   = integrations.find(i => i.id === id);

    const showError = (msg) => {
      if (!errBox) return;
      errBox.textContent = msg;
      errBox.style.display = 'block';
    };

    const submit = async () => {
      if (errBox) errBox.style.display = 'none';
      const apiKey = (input?.value || '').trim();
      if (!apiKey) {
        showError('Paste a key first.');
        input?.focus();
        return;
      }
      btn.disabled = true;
      const label = btn.textContent;
      btn.textContent = 'Connecting…';
      try {
        const res = await apiFetch(`/api/integrations/${id}/connect`, {
          method: 'POST',
          body:   JSON.stringify({ apiKey }),
        });
        // The route answers 'apikey-required' when it saw no key at all, and
        // 'error' when the provider rejected the one we sent. Anything that
        // isn't a clean 'connected' is a failure the user needs to see —
        // never close the box on an ambiguous status.
        if (res.status !== 'connected') {
          throw new Error(res.reason || res.message || `Could not connect (${res.status || 'no status'}).`);
        }
        if (input) input.value = '';
        selectedIntegrationId = null;
        // Optional inline second step (Holded's digital cert). Chain into it
        // exactly as the agentic and credential-form paths do.
        if (res.certPrompt) {
          showAgentCertForm(id, res.certPrompt);
          return;
        }
        showToast(`Connected ${intg?.name || id}.`, 'success');
        await refreshAfterConnect();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = label;
        showError(err.message || 'Could not connect.');
      }
    };

    btn.addEventListener('click', (e) => { e.stopPropagation(); submit(); });
    // Keep typing and clicking inside the box away from the card's
    // select/deselect handler, and let Enter submit like any login field.
    input?.addEventListener('click', (e) => e.stopPropagation());
    input?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    });
  });

  // Integration-level disconnect (non-email only — email uses per-account actions)
  container.querySelectorAll('[data-action="disconnect-integration"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      disconnectIntegration(btn.dataset.id);
    });
  });

  // Per-inbox actions
  container.querySelectorAll('[data-action="inbox-reconnect"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      reconnectInbox(btn.dataset.accountId);
    });
  });
  container.querySelectorAll('[data-action="inbox-resync"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      resyncInbox(btn.dataset.accountId);
    });
  });
  container.querySelectorAll('[data-action="inbox-disconnect"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      disconnectInbox(btn.dataset.accountId, btn.dataset.address);
    });
  });

  // + Add another inbox
  container.querySelectorAll('[data-action="add-inbox"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      addInbox(btn.dataset.provider);
    });
  });
}

function renderIntegrationCard(intg) {
  const isEmail = intg.category === 'email';
  const hasAccounts = Array.isArray(intg.accounts) && intg.accounts.length > 0;

  const stateBadge = intg.comingSoon
    ? '<span class="integration-badge badge-soon">Coming soon</span>'
    : intg.needsReauth
      ? `<span class="integration-badge badge-reauth">Reconnect needed</span>`
      : intg.connected
        ? (isEmail && hasAccounts
            ? `<span class="integration-badge badge-connected">${intg.accounts.length} inbox${intg.accounts.length > 1 ? 'es' : ''}</span>`
            : '<span class="integration-badge badge-connected">Connected</span>')
        : '';

  const complexityBadge = renderComplexityBadge(intg.onboardingComplexity, intg.authType);
  const countryBadge = intg.countryHint === 'ES' ? '<span class="integration-flag" title="Spain-first integration">🇪🇸</span>' : '';

  // For non-email integrations that are connected, keep the single ✕ action
  const nonEmailActions = (intg.connected && !intg.comingSoon && !isEmail)
    ? `<div class="integration-actions">
         <button class="integration-action integration-action-disconnect" data-action="disconnect-integration" data-id="${esc(intg.id)}" title="Disconnect">✕</button>
       </div>`
    : '';

  const mainRow = `
    <div class="integration-card-main">
      <span class="integration-icon">${esc(intg.icon)}</span>
      <div class="integration-info">
        <div class="integration-name-row">
          <span class="integration-name">${esc(intg.name)}</span>
          ${countryBadge}
        </div>
        <div class="integration-desc">${esc(intg.description)}</div>
        <div class="integration-badges">
          ${stateBadge}
          ${complexityBadge}
        </div>
      </div>
      ${nonEmailActions || (intg.connected ? '<span class="integration-check">✓</span>' : '')}
    </div>
  `;

  const subbody = (isEmail && intg.connected && hasAccounts)
    ? renderInboxList(intg)
    : '';

  // Inline action row — shown when the card is selected. Renders a clear
  // "Connect <Name> →" button right on the card (much more discoverable
  // than the footer-only approach). Works in both onboarding and settings.
  const isSelected = intg.id === selectedIntegrationId && !intg.connected;
  const actionRow = isSelected ? `
    <div class="integration-card-action-row">
      <span class="integration-card-action-hint">Ready to connect ${esc(intg.name)}?</span>
      <button class="btn btn-ghost btn-sm" data-action="cancel-select">Cancel</button>
      <button class="btn btn-primary btn-sm" data-action="connect-selected" data-id="${esc(intg.id)}">Connect ${esc(intg.name)} →</button>
    </div>
  ` : '';

  // Manual key box, directly under Connect. Shown for any integration whose
  // catalog entry declares `manualApiKey` (see IntegrationMeta) — the button
  // above is still the recommended path, this is for the user who already
  // holds a key or whose streamed sign-in won't run. Same POST /connect the
  // agentic flow finishes on, so it lands in exactly the same state.
  const manualKeyRow = (isSelected && intg.manualApiKey) ? `
    <div class="integration-card-manual-row">
      <label class="integration-card-manual-label" for="manual-key-${esc(intg.id)}">
        Or paste a key you already have
      </label>
      <div class="integration-card-manual-controls">
        <input class="integration-card-manual-input"
               id="manual-key-${esc(intg.id)}"
               type="password"
               autocomplete="off" spellcheck="false"
               placeholder="${esc(intg.manualApiKey.label)}"
               aria-label="${esc(intg.manualApiKey.label)}"
               data-manual-key-input="${esc(intg.id)}" />
        <button class="btn btn-ghost btn-sm" data-action="connect-manual-key" data-id="${esc(intg.id)}">Use key</button>
      </div>
      ${intg.manualApiKey.helpText ? `<div class="integration-card-manual-help">${esc(intg.manualApiKey.helpText)}</div>` : ''}
      <div class="integration-card-manual-error" data-manual-key-error="${esc(intg.id)}" style="display:none"></div>
    </div>
  ` : '';

  // A card is truly `.disabled` (muted, unclickable) only when it has no
  // guidance path. Partner integrations with guidance stay active — clicking
  // opens the guidance modal.
  const hasGuidance = !!intg.guidance || intg.authType === 'partner';
  const isDisabled = intg.comingSoon && !hasGuidance;
  const isGated = intg.comingSoon && hasGuidance;

  return `
    <div class="integration-card${intg.connected ? ' connected' : ''}${isDisabled ? ' disabled' : ''}${isGated ? ' gated' : ''}${intg.needsReauth ? ' needs-reauth' : ''}${isSelected ? ' selected' : ''}"
         data-id="${esc(intg.id)}"
         data-auth="${esc(intg.authType)}"
         data-category="${esc(intg.category)}"
         data-complexity="${esc(intg.onboardingComplexity || 'instant')}">
      ${mainRow}
      ${actionRow}
      ${manualKeyRow}
      ${subbody}
    </div>
  `;
}

function renderComplexityBadge(complexity, authType) {
  if (authType === 'partner' || complexity === 'partner-approval') {
    return '<span class="integration-badge badge-complexity-partner" title="Requires partner contract or out-of-band approval">Partner approval</span>';
  }
  if (complexity === 'oauth-review') {
    return '<span class="integration-badge badge-complexity-review" title="Requires provider app review before production use">App review</span>';
  }
  if (complexity === 'cert-install') {
    return '<span class="integration-badge badge-complexity-cert" title="Requires digital certificate installation">Cert install</span>';
  }
  return '';
}

function filterIntegrations(list, search, category) {
  const q = search.trim().toLowerCase();
  const filtered = list.filter(i => {
    if (category !== 'all' && i.category !== category) return false;
    if (!q) return true;
    const hay = [
      i.name,
      i.description,
      i.category,
      i.countryHint,
      ...(i.tags || []),
    ].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  });
  // Featured items pin to the top of every view (all categories, every
  // search). Within "featured" and "rest" buckets we preserve catalog
  // order so adding multiple featured items keeps a deterministic
  // top-of-pane ordering.
  return [
    ...filtered.filter(i => i.featured),
    ...filtered.filter(i => !i.featured),
  ];
}

function uniqueCategories(list) {
  const set = new Set(list.map(i => i.category));
  // Preserve a sensible display order
  const order = ['email', 'comms', 'finance', 'payments', 'pos', 'reservations',
                 'delivery', 'marketing', 'reviews', 'scheduling', 'docs',
                 'crm', 'data', 'ecommerce', 'hr', 'banking'];
  return order.filter(c => set.has(c));
}

function catLabel(cat) {
  const map = {
    email: 'Email', comms: 'Messaging', finance: 'Finance', payments: 'Payments',
    pos: 'POS', reservations: 'Reservations', delivery: 'Delivery',
    marketing: 'Marketing', reviews: 'Reviews', scheduling: 'Calendar',
    docs: 'Docs', crm: 'CRM', data: 'Data', ecommerce: 'E-commerce',
    hr: 'HR', banking: 'Banking',
  };
  return map[cat] || cat;
}

function renderInboxList(intg) {
  const canAddMore = intg.id === 'gmail'; // outlook add-inbox not yet wired
  const rows = intg.accounts.map(acc => {
    const stateLabel = acc.needsReauth
      ? `<span class="inbox-state inbox-state-reauth" title="${esc(acc.reauthReason || '')}">reconnect needed</span>`
      : acc.lastSyncAt
        ? `<span class="inbox-state">synced ${relativeTime(acc.lastSyncAt)}</span>`
        : '<span class="inbox-state">syncing…</span>';

    const reconnectBtn = intg.id === 'gmail'
      ? `<button class="inbox-action" data-action="inbox-reconnect" data-account-id="${esc(acc.accountId)}" title="Reconnect">↻</button>`
      : '';

    return `
      <div class="inbox-row${acc.needsReauth ? ' inbox-needs-reauth' : ''}">
        <div class="inbox-meta">
          <div class="inbox-address">${esc(acc.address)}</div>
          ${stateLabel}
        </div>
        <div class="inbox-actions">
          ${reconnectBtn}
          <button class="inbox-action" data-action="inbox-resync" data-account-id="${esc(acc.accountId)}" title="Resync now">⟳</button>
          <button class="inbox-action inbox-action-danger" data-action="inbox-disconnect" data-account-id="${esc(acc.accountId)}" data-address="${esc(acc.address)}" title="Disconnect">✕</button>
        </div>
      </div>
    `;
  }).join('');

  const addRow = canAddMore
    ? `<button class="inbox-add-row" data-action="add-inbox" data-provider="${esc(intg.id)}">+ Add another ${esc(intg.name)} inbox</button>`
    : '';

  return `
    <div class="integration-subbody">
      ${rows}
      ${addRow}
    </div>
  `;
}

function relativeTime(iso) {
  if (!iso) return 'never';
  const t = typeof iso === 'string' ? new Date(iso).getTime() : iso;
  const diff = Date.now() - t;
  if (diff < 60_000) return 'just now';
  if (diff < 3600_000) return Math.floor(diff / 60_000) + 'm ago';
  if (diff < 86400_000) return Math.floor(diff / 3600_000) + 'h ago';
  return Math.floor(diff / 86400_000) + 'd ago';
}

function addInbox(provider) {
  if (provider !== 'gmail') {
    alert(`Add-inbox not yet supported for ${provider}.`);
    return;
  }
  apiFetch('/api/accounts/gmail/add')
    .then(data => { location.href = data.authUrl; })
    .catch(err => alert('Could not start add-inbox: ' + err.message));
}

function reconnectInbox(accountId) {
  apiFetch(`/api/accounts/${accountId}/reconnect`, { method: 'POST' })
    .then(data => { location.href = data.authUrl; })
    .catch(err => alert('Reconnect failed: ' + err.message));
}

async function resyncInbox(accountId) {
  try {
    await apiFetch(`/api/accounts/${accountId}/resync`, { method: 'POST' });
    showToast('Resync queued.', 'success');
  } catch (err) {
    alert('Resync failed: ' + err.message);
  }
}

async function disconnectInbox(accountId, address) {
  if (!confirm(`Disconnect ${address}? Emails already synced will be kept.`)) return;
  try {
    await apiFetch(`/api/accounts/${accountId}`, { method: 'DELETE' });
    // Refresh the integrations view
    integrations = await apiFetch('/api/integrations');
    const body = document.getElementById('integration-modal-body') || document.getElementById('ob-body');
    if (body) renderIntegrationGrid(body);
    showToast(`Disconnected ${address}.`, 'success');
  } catch (err) {
    alert('Disconnect failed: ' + err.message);
  }
}

/**
 * Card click dispatcher (universal select-then-next).
 *
 * Clicking ANY selectable integration card toggles selection — both in the
 * onboarding wizard and in the settings modal. The selected card grows an
 * inline "Connect <Name> →" button (rendered by renderIntegrationCard) that
 * is the actual connect trigger. This keeps the call-to-action right where
 * the user clicked, regardless of how long the marketplace list is.
 *
 * Non-selectable cards pass straight through to their existing immediate
 * behaviour:
 *   - connected             → no-op (use ✕ to disconnect)
 *   - coming-soon / partner → guidance modal
 *   - disabled              → no-op
 */
function handleIntegrationClick(card) {
  const id = card.dataset.id;
  const authType = card.dataset.auth;
  const intg = integrations.find(i => i.id === id);
  if (!intg) return;

  // Coming-soon / partner cards always show the guidance modal — there's no
  // form to render, no need for a select step.
  if (intg.comingSoon || authType === 'partner') {
    runIntegrationAction(card);
    return;
  }
  // Already-connected cards: no-op on body click. The ✕ disconnect button
  // is the affordance.
  if (intg.connected) return;

  // Toggle selection, re-render the marketplace + (in the wizard) the footer.
  selectedIntegrationId = (selectedIntegrationId === id) ? null : id;
  rerenderMarketplace();
}

/**
 * Re-render whichever marketplace container is currently visible. Both
 * onboarding wizard (`ob-body`) and settings modal (`integration-modal-body`)
 * use the same renderer; we pick the one whose modal is actually shown.
 */
function rerenderMarketplace() {
  const obModal = document.getElementById('onboarding-modal');
  const intgModal = document.getElementById('integration-modal');
  const obOpen   = obModal   && obModal.style.display === 'flex';
  const intgOpen = intgModal && intgModal.style.display === 'flex';
  if (obOpen) {
    const body = document.getElementById('ob-body');
    if (body) renderIntegrationGrid(body);
    renderObIntegrationsFooter();
  } else if (intgOpen) {
    const body = document.getElementById('integration-modal-body');
    if (body) renderIntegrationGrid(body);
  }
}

/**
 * Call after every successful integration connect. Re-fetches BOTH the
 * marketplace state AND the sidebar agent list, then re-renders both.
 * Without this, server-side provisionAgents fires correctly but the
 * sidebar stays stale until the user reloads the page.
 */
async function refreshAfterConnect() {
  try {
    [integrations, agents] = await Promise.all([
      apiFetch('/api/integrations').catch(() => integrations),
      apiFetch('/api/agents').catch(() => agents),
    ]);
  } catch { /* keep prior state */ }
  rerenderMarketplace();
  renderSidebar();
}

/**
 * Actually run the integration's connect flow — this is what the wizard's
 * "Connect <Name> →" button calls, and what the settings modal calls
 * directly on click. Split out so both code paths share one source of truth.
 */
function runIntegrationAction(card) {
  const id = card.dataset.id;
  const authType = card.dataset.auth;
  const category = card.dataset.category;
  const intg = integrations.find(i => i.id === id);
  if (!intg) return;

  // Coming-soon / partner-approval → show guidance modal instead of form
  if (intg.comingSoon || authType === 'partner') {
    showGuidanceModal(id);
    return;
  }

  // Email integrations manage accounts inline (sub-list)
  if (category === 'email') {
    if (!intg.connected) {
      if (id === 'gmail') return addInbox('gmail');
      if (id === 'outlook') {
        apiFetch(`/api/integrations/${id}/auth`)
          .then(data => { location.href = data.authUrl; })
          .catch(err => alert('OAuth error: ' + err.message));
        return;
      }
    }
    return;
  }

  // Already connected & healthy → no-op on card body click (use ✕ to disconnect)
  if (intg.connected) return;

  if (authType === 'oauth2') {
    apiFetch(`/api/integrations/${id}/auth`).then(data => {
      location.href = data.authUrl;
    }).catch(err => alert('OAuth error: ' + err.message));
    return;
  }

  // 'agent' authType (rev-4). Two sub-flows:
  //
  //   - agenticLogin: user signs in to the provider in a popup window
  //     streamed from a server-side Chromium; the agent extracts API
  //     credentials. Used for non-OAuth providers (Holded, Toast, …).
  //     The user never sees an API key.
  //
  //   - otherwise: invoke the integration agent's connect graph directly
  //     (handles OAuth-via-MCP for Stripe, reused-OAuth for Gmail/Outlook/
  //     GCal, etc).
  if (authType === 'agent') {
    if (intg.agenticLogin) {
      startRemoteBrowserFlow(id);
      return;
    }
    handleAgentConnect(id);
    return;
  }

  // apikey / credentials — fetch the field schema from server and render a form
  showCredForm(id);
}

/**
 * Fallback used when the selected card has been filtered out of the visible
 * grid by search/category — synthesise a card-shaped object with the data
 * attributes runIntegrationAction reads.
 */
function runIntegrationActionById(id) {
  const intg = integrations.find(i => i.id === id);
  if (!intg) return;
  const fakeCard = {
    dataset: {
      id,
      auth:     intg.authType,
      category: intg.category,
    },
  };
  runIntegrationAction(fakeCard);
}

/**
 * Remote-browser flow (Phase 3f). Opens a popup window pointing at a small
 * loader page, then asks the server to spin up a remote Chromium session.
 * Once the server returns the popup URL, we redirect the popup to it.
 *
 * Why open the popup BEFORE the API call: popup blockers only allow
 * window.open() inside a user-gesture handler. By the time the await
 * resolves we'd be outside that gesture and most browsers would block.
 *
 * The popup itself handles the WebSocket stream + SSE status; on success
 * it postMessage()s us so we can refresh the integration list.
 */
function startRemoteBrowserFlow(integrationId) {
  const intg = integrations.find(i => i.id === integrationId);
  // about:blank popup with sensible window features.
  const popup = window.open('about:blank', 'contra-remote-browser', 'width=1320,height=920');
  if (!popup) {
    alert(`Pop-up blocked. Please allow pop-ups for this site so the agent can sign you in to ${intg?.name || integrationId}.`);
    return;
  }
  const providerName = intg?.name || integrationId;
  popup.document.write(
    `<!DOCTYPE html><html><body style="margin:0;background:#0f0f17;color:#f5f5fa;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh">
       <div style="text-align:center;max-width:420px;padding:24px">
         <div style="width:40px;height:40px;margin:0 auto 16px;border:3px solid #25253a;border-top-color:#5b5bd6;border-radius:50%;animation:spin .9s linear infinite"></div>
         <div style="font-size:15px;font-weight:600;margin-bottom:8px">Opening ${esc(providerName)} sign-in</div>
         <div style="font-size:13px;color:#888;line-height:1.5">
           Contra's agent is launching a secure browser to ${esc(providerName)}.
           When it loads, sign in normally — the agent will then fetch your API credentials and close this window.
         </div>
       </div>
       <style>@keyframes spin { to { transform: rotate(360deg); } }</style>
     </body></html>`
  );
  apiFetch(`/api/integrations/${integrationId}/remote-browser/start`, { method: 'POST' })
    .then((res) => {
      if (res.status === 'remote-browser-ready' && res.popupUrl) {
        popup.location.href = res.popupUrl;
      } else {
        popup.close();
        alert(`Could not start the connection: ${res?.error || 'unknown error'}`);
      }
    })
    .catch((err) => {
      // Render the error inside the popup itself rather than closing it +
      // alerting — easier to copy/screenshot when reporting issues.
      try {
        popup.document.body.innerHTML = `
          <div style="text-align:center;max-width:420px;padding:24px">
            <div style="font-size:18px;color:#fca5a5;margin-bottom:8px">Couldn't start the connection</div>
            <div style="font-size:13px;color:#aaa;line-height:1.5;font-family:ui-monospace,monospace">${esc(err.message || 'unknown error')}</div>
            <div style="margin-top:20px"><button onclick="window.close()" style="padding:8px 16px;border-radius:6px;border:0;background:#5b5bd6;color:#fff;cursor:pointer">Close</button></div>
          </div>`;
      } catch { try { popup.close(); } catch {} }
    });

  // Listen for the popup's success/failure message.
  const onMessage = async (e) => {
    if (e.origin !== location.origin) return;
    const m = e.data;
    if (!m || m.type !== 'contra-remote-browser') return;
    window.removeEventListener('message', onMessage);
    if (m.ok) {
      showToast(`Connected ${intg?.name || integrationId}.`, 'success');
      await refreshAfterConnect();
    } else {
      showToast(`Could not connect ${intg?.name || integrationId}: ${m.error || 'unknown error'}`, 'error');
    }
  };
  window.addEventListener('message', onMessage);
}

async function handleAgentConnect(id) {
  const intg = integrations.find(i => i.id === id);
  const area = document.getElementById('cred-form-area');
  if (area) {
    area.innerHTML = `<div style="color:#888;font-size:13px">Configuring ${esc(intg?.name || id)}…</div>`;
    area.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  let res;
  try {
    res = await apiFetch(`/api/integrations/${id}/connect`, { method: 'POST' });
  } catch (err) {
    if (area) area.innerHTML = `<div style="color:#b91c1c">Failed to start configuration: ${esc(err.message)}</div>`;
    return;
  }
  if (res.status === 'connected') {
    // Some agents (Holded today) attach an optional inline second step —
    // e.g. digital-cert upload. Handle that before closing the wizard.
    if (res.certPrompt) {
      showAgentCertForm(id, res.certPrompt);
      return;
    }
    showToast(`Connected ${intg?.name || id}.`, 'success');
    await refreshAfterConnect();
    return;
  }
  if (res.status === 'oauth-required') {
    // Browser navigates to the provider's authorize URL; the OAuth callback
    // route on Contra will receive the code, exchange it, persist the token,
    // and redirect back to the dashboard.
    location.href = res.authUrl;
    return;
  }
  if (res.status === 'apikey-required' || res.status === 'apikey-suggested') {
    showAgentApikeyForm(id, res);
    return;
  }
  if (res.status === 'error') {
    if (area) area.innerHTML = `<div style="color:#b91c1c">Configuration failed: ${esc(res.message || 'unknown error')}</div>`;
    return;
  }
}

/**
 * Render an apikey form for the agent-backed connect flow. The form POSTs
 * back to /api/integrations/<id>/connect with the form values; the agent's
 * connect graph re-runs with the credentials present, registers the MCP
 * server, and either succeeds or returns an error.
 *
 * If the connect response carries a `certPrompt` (Holded today), this
 * function chains into the inline cert-upload step before closing the wizard.
 *
 * Optional `payload.suggestedKey` pre-fills a candidate the planner found via
 * cross-system credential discovery — the user MUST explicitly approve.
 */
function showAgentApikeyForm(id, payload) {
  const intg = integrations.find(i => i.id === id);
  const area = document.getElementById('cred-form-area');
  if (!area) return;
  const fields = payload.fields || [{ key: 'apiKey', label: 'API Key' }];
  const suggested = payload.suggestedKey || '';
  const suggestionBanner = suggested ? `
    <div class="cred-form-suggestion" style="background:#f0f7ff;padding:8px;border-radius:6px;margin-bottom:8px;font-size:13px">
      🔍 Found a candidate credential in your <strong>${esc(payload.source || 'connected systems')}</strong>.
      Review and click <em>Connect</em> to use it, or paste your own key.
    </div>
  ` : '';
  area.innerHTML = `
    <div class="cred-form">
      <div class="cred-form-title">${esc(intg?.icon || '')} Connect ${esc(intg?.name || id)}</div>
      ${payload.reason ? `<div class="cred-form-help" style="color:#666;font-size:12px;margin-bottom:8px">${esc(payload.reason)}</div>` : ''}
      ${suggestionBanner}
      ${fields.map(f => `
        <div class="form-group">
          <label class="form-label" for="cred-${esc(id)}-${esc(f.key)}">${esc(f.label)}${f.required === false ? '' : ' *'}</label>
          <input class="form-input" id="cred-${esc(id)}-${esc(f.key)}"
                 type="${f.secret === true || f.key.toLowerCase().includes('secret') || f.key.toLowerCase().includes('key') || f.key.toLowerCase().includes('passphrase') ? 'password' : 'text'}"
                 autocomplete="off" spellcheck="false"
                 value="${esc(f.key === 'apiKey' ? suggested : '')}" />
          ${f.helpText ? `<div class="form-help">${esc(f.helpText)}</div>` : ''}
        </div>
      `).join('')}
      <div class="cred-form-error" id="cred-form-error" style="display:none"></div>
      <div class="cred-form-actions">
        <button class="btn btn-primary btn-sm" id="cred-save-btn">Connect</button>
        <button class="btn btn-ghost btn-sm" id="cred-cancel-btn">Cancel</button>
      </div>
    </div>
  `;
  document.getElementById('cred-cancel-btn').addEventListener('click', () => { area.innerHTML = ''; });
  document.getElementById('cred-save-btn').addEventListener('click', async () => {
    const creds = {};
    for (const f of fields) {
      creds[f.key] = (document.getElementById(`cred-${id}-${f.key}`)?.value || '').trim();
    }
    const btn = document.getElementById('cred-save-btn');
    btn.disabled = true; btn.textContent = 'Validating…';
    try {
      // Agent-backed connect: POST back to /connect with the credentials.
      // The connect graph re-runs with the values present, registers MCP, probes.
      const res = await apiFetch(`/api/integrations/${id}/connect`, {
        method: 'POST',
        body: JSON.stringify(creds),
      });
      if (res.status === 'error') {
        throw new Error(res.message || 'Connect failed.');
      }
      // Inline cert step (Holded). Chain into it before closing the wizard.
      if (res.certPrompt) {
        showAgentCertForm(id, res.certPrompt);
        return;
      }
      showToast(`Connected ${intg?.name || id}.`, 'success');
      await refreshAfterConnect();
    } catch (err) {
      btn.disabled = false; btn.textContent = 'Connect';
      const errBox = document.getElementById('cred-form-error');
      if (errBox) { errBox.textContent = err.message || 'Failed to connect.'; errBox.style.display = 'block'; }
    }
  });
}

/**
 * Render the inline OPTIONAL cert-upload step (Phase: Holded digital cert).
 *
 * Spec: payload.fields = [{ key: 'pfxBase64', type: 'file', accept, encoding: 'base64' },
 *                         { key: 'passphrase', type: 'password' }]
 *       payload.postPath = '/api/integrations/holded/cert'
 *       payload.skipPath = '/api/integrations/holded/cert?skip=1'
 *
 * The .p12 / .pfx file is read in the browser, base64-encoded via
 * FileReader.readAsDataURL, and submitted along with the passphrase.
 * "Skip" closes the wizard with the integration still connected (cert is
 * documented as optional).
 */
function showAgentCertForm(id, certPrompt) {
  const intg = integrations.find(i => i.id === id);
  const area = document.getElementById('cred-form-area');
  if (!area) return;
  const fields = certPrompt.fields || [];
  area.innerHTML = `
    <div class="cred-form">
      <div class="cred-form-title">${esc(intg?.icon || '')} ${esc(certPrompt.heading || 'Optional')}</div>
      ${certPrompt.description ? `<div class="cred-form-help" style="color:#666;font-size:12px;margin-bottom:8px">${esc(certPrompt.description)}</div>` : ''}
      ${fields.map(f => `
        <div class="form-group">
          <label class="form-label" for="cert-${esc(id)}-${esc(f.key)}">
            ${esc(f.label)}${f.required ? ' *' : ''}
          </label>
          ${f.type === 'file'
            ? `<input class="form-input" id="cert-${esc(id)}-${esc(f.key)}" type="file" accept="${esc(f.accept || '')}" />`
            : `<input class="form-input" id="cert-${esc(id)}-${esc(f.key)}" type="password" autocomplete="off" spellcheck="false" />`
          }
          ${f.helpText ? `<div class="form-help">${esc(f.helpText)}</div>` : ''}
        </div>
      `).join('')}
      <div class="cred-form-error" id="cert-form-error" style="display:none"></div>
      <div class="cred-form-actions">
        <button class="btn btn-primary btn-sm" id="cert-save-btn">Attach certificate</button>
        <button class="btn btn-ghost btn-sm"   id="cert-skip-btn">Skip — I'll add it later</button>
      </div>
    </div>
  `;

  const closeWizard = async (toastMsg) => {
    showToast(toastMsg, 'success');
    await refreshAfterConnect();
  };

  document.getElementById('cert-skip-btn').addEventListener('click', async () => {
    try {
      await apiFetch(certPrompt.skipPath || `${certPrompt.postPath}?skip=1`, { method: 'POST' });
    } catch (err) { /* skip is best-effort */ }
    closeWizard(`Connected ${intg?.name || id}.`);
  });

  document.getElementById('cert-save-btn').addEventListener('click', async () => {
    const fileField = fields.find(f => f.type === 'file');
    const passField = fields.find(f => f.type === 'password' || f.type === 'text');
    const fileInput = document.getElementById(`cert-${id}-${fileField?.key}`);
    const passInput = document.getElementById(`cert-${id}-${passField?.key}`);
    const errBox    = document.getElementById('cert-form-error');
    const btn       = document.getElementById('cert-save-btn');
    const file = fileInput?.files?.[0];
    if (!file) {
      errBox.textContent = 'Choose a .p12 or .pfx file first.'; errBox.style.display = 'block'; return;
    }
    const passphrase = (passInput?.value || '').trim();
    if (!passphrase) {
      errBox.textContent = 'Enter the certificate passphrase.'; errBox.style.display = 'block'; return;
    }
    btn.disabled = true; btn.textContent = 'Attaching…';
    try {
      const pfxBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          // FileReader.readAsDataURL yields "data:application/...;base64,<b64>"
          const u = String(reader.result || '');
          const idx = u.indexOf(',');
          resolve(idx >= 0 ? u.slice(idx + 1) : u);
        };
        reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
        reader.readAsDataURL(file);
      });
      const r = await apiFetch(certPrompt.postPath, {
        method: 'POST',
        body: JSON.stringify({ pfxBase64, passphrase }),
      });
      if (r.status === 'error') throw new Error(r.message || 'Attach failed.');
      const meta = r.metadata || {};
      const expiry = meta.validTo ? new Date(meta.validTo).toLocaleDateString() : '';
      closeWizard(`Connected ${intg?.name || id} — cert valid until ${expiry}.`);
    } catch (err) {
      btn.disabled = false; btn.textContent = 'Attach certificate';
      errBox.textContent = err.message || 'Could not attach certificate.';
      errBox.style.display = 'block';
    }
  });
}

async function showCredForm(id) {
  const area = document.getElementById('cred-form-area');
  const intg = integrations.find(i => i.id === id);
  area.innerHTML = `<div style="color:#888;font-size:13px">Loading ${esc(intg?.name || id)} form…</div>`;

  let schema;
  try {
    schema = await apiFetch(`/api/integrations/${id}/schema`);
  } catch (err) {
    area.innerHTML = `<div style="color:#b91c1c">Failed to load schema: ${esc(err.message)}</div>`;
    return;
  }

  const fields = schema.fields || [];
  area.innerHTML = `
    <div class="cred-form">
      <div class="cred-form-title">
        ${esc(intg?.icon || '')} Connect ${esc(intg?.name || id)}
      </div>
      ${intg?.docsUrl ? `<div class="cred-form-docs">📘 <a href="${esc(intg.docsUrl)}" target="_blank" rel="noopener">Provider docs</a></div>` : ''}
      ${fields.map(f => `
        <div class="form-group">
          <label class="form-label" for="cred-${esc(id)}-${esc(f.key)}">
            ${esc(f.label)}${f.required ? ' *' : ''}
          </label>
          <input class="form-input" id="cred-${esc(id)}-${esc(f.key)}"
                 type="${f.type === 'password' ? 'password' : 'text'}"
                 placeholder="${esc(f.placeholder || f.label)}"
                 autocomplete="off"
                 spellcheck="false" />
          ${f.helpText ? `<div class="form-help">${esc(f.helpText)}</div>` : ''}
        </div>
      `).join('')}
      <div class="cred-form-error" id="cred-form-error" style="display:none"></div>
      <div class="cred-form-actions">
        <button class="btn btn-primary btn-sm" id="cred-save-btn">Connect</button>
        <button class="btn btn-ghost btn-sm"   id="cred-cancel-btn">Cancel</button>
      </div>
    </div>
  `;

  const errBox = document.getElementById('cred-form-error');
  const showError = (msg) => {
    if (!errBox) return;
    errBox.textContent = msg;
    errBox.style.display = 'block';
  };

  document.getElementById('cred-cancel-btn').addEventListener('click', () => { area.innerHTML = ''; });
  document.getElementById('cred-save-btn').addEventListener('click', async () => {
    if (errBox) errBox.style.display = 'none';
    const creds = {};
    for (const f of fields) {
      const v = (document.getElementById(`cred-${id}-${f.key}`)?.value || '').trim();
      if (f.required && !v) {
        showError(`${f.label} is required.`);
        return;
      }
      creds[f.key] = v;
    }
    const btn = document.getElementById('cred-save-btn');
    btn.disabled = true; btn.textContent = 'Validating…';
    try {
      await apiFetch(`/api/integrations/${id}/credentials`, {
        method: 'POST',
        body: JSON.stringify(creds),
      });
      if (intg) intg.connected = true;
      // Refresh full state from server (reflects validation outcome) AND
      // pull in any newly-provisioned agents.
      await refreshAfterConnect();
      showToast(`Connected ${intg?.name || id}.`, 'success');
    } catch (err) {
      btn.disabled = false; btn.textContent = 'Connect';
      showError(err.message || 'Failed to connect.');
    }
  });
}

async function showGuidanceModal(id) {
  let data;
  try {
    data = await apiFetch(`/api/integrations/${id}/guidance`);
  } catch (err) {
    alert('Could not load guidance: ' + err.message);
    return;
  }
  const existing = document.getElementById('guidance-modal-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.className = 'guidance-modal-overlay';
  overlay.id = 'guidance-modal-overlay';
  const complexityLabel = {
    'partner-approval': 'Partner approval required',
    'oauth-review':     'Provider app review required',
    'cert-install':     'Digital certificate required',
    'instant':          '',
  }[data.onboardingComplexity] || '';

  overlay.innerHTML = `
    <div class="guidance-modal">
      <div class="guidance-modal-header">
        <div class="guidance-modal-title">${esc(data.name)}</div>
        <button class="guidance-modal-close" id="guidance-modal-close">✕</button>
      </div>
      ${complexityLabel ? `<div class="guidance-modal-complexity">${esc(complexityLabel)}</div>` : ''}
      <div class="guidance-modal-body">${esc(data.guidance)}</div>
      ${data.docsUrl ? `
        <div class="guidance-modal-footer">
          <a class="btn btn-primary btn-sm" href="${esc(data.docsUrl)}" target="_blank" rel="noopener">Open provider docs ↗</a>
          <button class="btn btn-ghost btn-sm" id="guidance-modal-ack">Got it</button>
        </div>
      ` : `
        <div class="guidance-modal-footer">
          <button class="btn btn-primary btn-sm" id="guidance-modal-ack">Got it</button>
        </div>
      `}
    </div>
  `;
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
  document.getElementById('guidance-modal-close').addEventListener('click', () => overlay.remove());
  document.getElementById('guidance-modal-ack').addEventListener('click', () => overlay.remove());
}

async function disconnectIntegration(id) {
  if (!confirm('Disconnect this integration?')) return;
  try {
    await apiFetch(`/api/integrations/${id}`, { method: 'DELETE' });
    const intg = integrations.find(i => i.id === id);
    if (intg) intg.connected = false;
    renderIntegrationGrid(document.getElementById('ob-body') || document.getElementById('integration-modal-body'));
    // Refresh the sidebar agent list — without this, an agent backed by
    // the just-disconnected integration would visually persist (the
    // server already deactivated its config but the client cached the
    // old list). This was the "I clicked disconnect but the agent
    // didn't go away" bug.
    await loadDashboard();
  } catch (err) {
    alert('Failed to disconnect: ' + err.message);
  }
}

async function finishOnboarding() {
  const connected = integrations.filter(i => i.connected);
  if (connected.length === 0) {
    alert('Connect at least one integration to continue.');
    return;
  }
  const btn = document.getElementById('ob-finish-btn');
  btn.disabled = true; btn.textContent = 'Setting up…';
  try {
    await apiFetch('/api/onboarding/complete', { method: 'POST' });
    document.getElementById('onboarding-modal').style.display = 'none';
    me.onboardingStatus = 'active';
    await loadDashboard();
  } catch (err) {
    btn.disabled = false; btn.textContent = "Let's go →";
    alert('Setup failed: ' + err.message);
  }
}

/* ─── Integration settings modal ─────────────────────────────────────────── */
async function openIntegrationModal() {
  const modal = document.getElementById('integration-modal');
  const body = document.getElementById('integration-modal-body');
  modal.style.display = 'flex';
  body.innerHTML = '<div style="color:#888;font-size:13px;padding:8px 0">Loading…</div>';

  try {
    integrations = await apiFetch('/api/integrations');
  } catch {
    body.innerHTML = '<div style="color:#f00">Failed to load integrations.</div>';
    return;
  }

  renderIntegrationGrid(body);
}

function closeIntegrationModal() {
  document.getElementById('integration-modal').style.display = 'none';
}

/* ─── Utilities ──────────────────────────────────────────────────────────── */
async function apiFetch(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...opts.headers },
    credentials: 'same-origin',
    ...opts,
  });
  if (res.status === 401) { location.href = '/'; throw new Error('Unauthorized'); }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // Preserve status + body on the error so callers (e.g. document-chat
    // file list handling 409 → drive_not_registered) can branch.
    const err = new Error(body.error || body.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.body   = body;
    throw err;
  }
  return res.json();
}

function esc(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sourceIcon(source) {
  if (source === 'gmail')   return '<span class="source-icon source-icon-gmail" title="Gmail">G</span>';
  if (source === 'outlook') return '<span class="source-icon source-icon-outlook" title="Outlook">O</span>';
  return '';
}
