const TOKEN_STORAGE_KEY = 'autoshare_tab_token';

const state = {
  authMode: 'login', // 'login' | 'register'
  user: null,
  token: sessionStorage.getItem(TOKEN_STORAGE_KEY) || null,
  rides: [],
  chats: [],
  maxFellows: 3,
  activeRoom: null, // 'dm:<rideId>:<passengerId>'
  activeThreadMeta: null,
  messages: [],
  unreadRooms: new Set(),
  eventSource: null,
};

const els = {
  authView: document.getElementById('auth-view'),
  appView: document.getElementById('app-view'),
  tabLogin: document.getElementById('tab-login'),
  tabRegister: document.getElementById('tab-register'),
  nameGroup: document.getElementById('name-field-group'),
  authForm: document.getElementById('auth-form'),
  authName: document.getElementById('auth-name'),
  authIdentifier: document.getElementById('auth-identifier'),
  authPassword: document.getElementById('auth-password'),
  authError: document.getElementById('auth-error'),
  authSubmitBtn: document.getElementById('auth-submit-btn'),
  demoLoginBtn: document.getElementById('demo-login-btn'),

  userBadge: document.getElementById('user-badge'),
  logoutBtn: document.getElementById('logout-btn'),
  liveIndicator: document.getElementById('live-indicator'),

  rideForm: document.getElementById('ride-form'),
  sourceInput: document.getElementById('source-input'),
  destinationInput: document.getElementById('destination-input'),
  swapBtn: document.getElementById('swap-btn'),
  fareInput: document.getElementById('fare-input'),
  departureSelect: document.getElementById('departure-select'),
  customDurationGroup: document.getElementById('custom-duration-group'),
  durationValue: document.getElementById('duration-value'),
  durationUnit: document.getElementById('duration-unit'),
  noTimeBound: document.getElementById('no-time-bound'),
  noteInput: document.getElementById('note-input'),
  farePreview: document.getElementById('fare-preview'),
  rideError: document.getElementById('ride-error'),
  clearFilterBtn: document.getElementById('clear-filter-btn'),
  ridesCount: document.getElementById('rides-count'),
  filterStatus: document.getElementById('filter-status'),
  ridesList: document.getElementById('rides-list'),

  chatCard: document.querySelector('.chat-card'),
  threadsCount: document.getElementById('threads-count'),
  chatThreads: document.getElementById('chat-threads'),
  chatActiveHeader: document.getElementById('chat-active-header'),
  chatMessages: document.getElementById('chat-messages'),
  chatQuickPrompts: document.getElementById('chat-quick-prompts'),
  chatError: document.getElementById('chat-error'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
};

function setTabToken(token) {
  state.token = token || null;
  if (token) {
    sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  } else {
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

async function api(path, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatRatingPill(avg, count) {
  if (!count || avg === null || avg === undefined) {
    return `<span class="rating-pill new">★ New</span>`;
  }
  return `<span class="rating-pill" title="${count} rating(s)">★ ${Number(avg).toFixed(1)} (${count})</span>`;
}

function formatExpiryLabel(ride) {
  if (!ride.isTimeBound || !ride.expiresAt) {
    return `<span class="badge badge-duration">∞ No time bound</span>`;
  }
  const diffMs = ride.expiresAt - Date.now();
  if (diffMs <= 0) {
    return `<span class="badge badge-rejected">Expired</span>`;
  }
  const mins = Math.ceil(diffMs / 60000);
  if (mins >= 1440) {
    const days = Math.floor(mins / 1440);
    const remHrs = Math.floor((mins % 1440) / 60);
    return `<span class="badge badge-duration">⏱ ${days}d ${remHrs > 0 ? remHrs + 'h ' : ''}left</span>`;
  }
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return `<span class="badge badge-duration">⏱ ${hrs}h ${rem > 0 ? rem + 'm ' : ''}left</span>`;
  }
  return `<span class="badge badge-duration">⏱ ${mins}m left</span>`;
}

function renderStarPicker(rideId, ratedUserId, currentScore = 0) {
  const stars = [1, 2, 3, 4, 5]
    .map(
      (n) =>
        `<button type="button" class="star-btn ${n <= (currentScore || 0) ? 'filled' : ''}" data-action="rate" data-ride-id="${rideId}" data-user-id="${ratedUserId}" data-score="${n}" title="Rate ${n} star(s)">★</button>`
    )
    .join('');
  return `<span class="star-picker" title="Rate co-rider">${stars}</span>`;
}

function setAuthMode(mode) {
  state.authMode = mode;
  const isRegister = mode === 'register';
  els.tabLogin.classList.toggle('active', !isRegister);
  els.tabRegister.classList.toggle('active', isRegister);
  els.tabLogin.setAttribute('aria-selected', String(!isRegister));
  els.tabRegister.setAttribute('aria-selected', String(isRegister));
  els.nameGroup.classList.toggle('hidden', !isRegister);
  els.authName.required = isRegister;
  els.authSubmitBtn.textContent = isRegister ? 'Create Account & Enter' : 'Log In';
  els.authError.classList.add('hidden');
}

function syncDurationInputs() {
  const noBound = els.noTimeBound.checked;
  els.customDurationGroup.classList.toggle('disabled', noBound);
  els.durationValue.disabled = noBound;
  els.durationUnit.disabled = noBound;
  els.durationValue.required = !noBound;
}

function updateFarePreview() {
  const total = Math.max(20, Number(els.fareInput.value) || 0);
  const per = Math.ceil(total / state.maxFellows);
  const saved = Math.max(0, total - per);
  els.farePreview.innerHTML = `Your share: <strong>₹${per} / fellow</strong> (${state.maxFellows} fellows • save ₹${saved} vs solo ₹${total})`;
}

function showAuthView() {
  disconnectEvents();
  setTabToken(null);
  state.user = null;
  state.rides = [];
  state.chats = [];
  state.messages = [];
  state.unreadRooms.clear();
  state.activeRoom = null;
  state.activeThreadMeta = null;
  els.appView.classList.add('hidden');
  els.authView.classList.remove('hidden');
}

function renderUserBadge() {
  if (!state.user) return;
  els.userBadge.innerHTML = `${escapeHtml(state.user.name)} ${formatRatingPill(state.user.ratingAvg, state.user.ratingCount)}`;
}

async function showAppView(user, token = null) {
  if (token) setTabToken(token);
  state.user = user;
  state.unreadRooms.clear();
  state.activeRoom = null;
  state.activeThreadMeta = null;
  renderUserBadge();
  syncDurationInputs();
  els.authView.classList.add('hidden');
  els.appView.classList.remove('hidden');
  updateFarePreview();
  await Promise.all([loadRides(), loadChats()]);
  if (!state.activeRoom && state.chats.length > 0) {
    await openPrivateChat(state.chats[0].roomKey, state.chats[0], { focusInput: false });
  } else {
    renderChatArea();
  }
  connectEvents();
}

function connectEvents() {
  disconnectEvents();
  const tokenParam = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  const es = new EventSource(`/api/events${tokenParam}`);
  state.eventSource = es;

  es.addEventListener('connected', () => {
    els.liveIndicator.textContent = '● Live';
  });

  es.addEventListener('rides_updated', async () => {
    await loadRides();
    await loadChats();
    const me = await api('/api/auth/me').catch(() => null);
    if (me?.user) {
      state.user = me.user;
      renderUserBadge();
    }
  });

  es.addEventListener('chats_updated', async () => {
    await loadChats();
    if (state.activeRoom) {
      const updated = state.chats.find((c) => c.roomKey === state.activeRoom);
      if (updated) state.activeThreadMeta = updated;
      renderChatHeader();
    }
  });

  es.addEventListener('message_created', async (event) => {
    let payload = {};
    try {
      payload = JSON.parse(event.data || '{}');
    } catch {
      payload = {};
    }

    await loadChats();

    if (payload.roomKey) {
      if (!state.activeRoom) {
        const incomingThread = state.chats.find((c) => c.roomKey === payload.roomKey);
        if (incomingThread) {
          await openPrivateChat(payload.roomKey, incomingThread, { focusInput: false });
          return;
        }
      }

      if (payload.roomKey === state.activeRoom) {
        state.unreadRooms.delete(payload.roomKey);
        await loadMessages(state.activeRoom);
        renderChatHeader();
      } else {
        state.unreadRooms.add(payload.roomKey);
        renderThreads();
      }
    } else if (state.activeRoom) {
      await loadMessages(state.activeRoom);
    }
  });

  es.onerror = () => {
    els.liveIndicator.textContent = '○ Reconnecting';
  };
}

function disconnectEvents() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

async function loadRides() {
  const src = els.sourceInput.value.trim();
  const dst = els.destinationInput.value.trim();
  const params = new URLSearchParams();
  if (src) params.set('source', src);
  if (dst) params.set('destination', dst);

  const query = params.toString();
  const data = await api(`/api/rides${query ? `?${query}` : ''}`);
  state.rides = data.rides || [];
  renderRides(src, dst);
}

function renderRides(srcFilter = '', dstFilter = '') {
  const rides = state.rides;
  els.ridesCount.textContent = String(rides.length);

  const hasFilter = Boolean(srcFilter || dstFilter);
  els.clearFilterBtn.classList.toggle('hidden', !hasFilter);
  els.filterStatus.textContent = hasFilter
    ? `Filtered by ${srcFilter || 'any source'} → ${dstFilter || 'any destination'}`
    : 'Showing all active routes';

  if (rides.length === 0) {
    els.ridesList.innerHTML = `
      <div class="empty-state">
        <strong>No matching rides found right now.</strong>
        <p style="margin: 6px 0 0;">Post your route above so co-riders can request to join and message you privately!</p>
      </div>
    `;
    return;
  }

  els.ridesList.innerHTML = rides
    .map((ride) => {
      const isFull = ride.currentFellows >= ride.maxFellows;
      const statusBadge = isFull
        ? `<span class="badge badge-full">Full (${ride.currentFellows}/${ride.maxFellows})</span>`
        : `<span class="badge badge-open">${ride.currentFellows}/${ride.maxFellows} accepted</span>`;

      let myStatusBadge = '';
      if (!ride.isCreator && ride.myRequestStatus === 'pending') {
        myStatusBadge = `<span class="badge badge-pending">Request Pending</span>`;
      } else if (!ride.isCreator && ride.myRequestStatus === 'accepted') {
        myStatusBadge = `<span class="badge badge-open">Accepted ✓</span>`;
      } else if (!ride.isCreator && ride.myRequestStatus === 'rejected') {
        myStatusBadge = `<span class="badge badge-rejected">Declined</span>`;
      }

      let buttonsHtml = '';
      if (ride.isCreator) {
        buttonsHtml = `<button type="button" class="btn btn-danger-soft btn-sm" data-action="cancel" data-id="${ride.id}">Close Ride</button>`;
      } else {
        const dmRoom = `dm:${ride.id}:${state.user.id}`;
        const chatActive = state.activeRoom === dmRoom;
        const msgBtn = `<button type="button" class="btn btn-secondary btn-sm" data-action="message-author" data-id="${ride.id}">${chatActive ? 'Chat Open' : 'Message Author'}</button>`;

        if (ride.myRequestStatus === 'accepted') {
          buttonsHtml = `${msgBtn} <button type="button" class="btn btn-outline btn-sm" data-action="leave" data-id="${ride.id}">Leave</button>`;
        } else if (ride.myRequestStatus === 'pending') {
          buttonsHtml = `${msgBtn} <button type="button" class="btn btn-outline btn-sm" data-action="leave" data-id="${ride.id}">Withdraw Request</button>`;
        } else if (ride.myRequestStatus === 'rejected') {
          buttonsHtml = `${msgBtn}`;
        } else if (!isFull) {
          buttonsHtml = `${msgBtn} <button type="button" class="btn btn-primary btn-sm" data-action="request" data-id="${ride.id}">Request to Join</button>`;
        } else {
          buttonsHtml = `${msgBtn}`;
        }
      }

      const membersHtml = ride.members
        .map((m) => {
          const isMe = state.user && m.id === state.user.id;
          const canRate = ride.isJoined && !isMe;
          const rateUi = canRate ? renderStarPicker(ride.id, m.id, m.myRating) : '';
          const authorChatBtn =
            ride.isCreator && !isMe
              ? `<button type="button" class="btn btn-ghost btn-xs" data-action="chat-passenger" data-id="${ride.id}" data-passenger-id="${m.id}" title="Open private 1-on-1 chat">💬</button>`
              : '';
          return `<span class="fellow-pill">${escapeHtml(m.name)} ${formatRatingPill(m.ratingAvg, m.ratingCount)} ${rateUi} ${authorChatBtn}</span>`;
        })
        .join('');

      let pendingRequestsHtml = '';
      if (ride.isCreator && ride.pendingRequests.length > 0) {
        const rows = ride.pendingRequests
          .map(
            (reqUser) => `
            <div class="request-row">
              <div class="request-user">
                <span>${escapeHtml(reqUser.name)}</span>
                ${formatRatingPill(reqUser.ratingAvg, reqUser.ratingCount)}
              </div>
              <div class="request-actions">
                <button type="button" class="btn btn-secondary btn-xs" data-action="chat-passenger" data-id="${ride.id}" data-passenger-id="${reqUser.id}">Chat</button>
                <button type="button" class="btn btn-success btn-xs" data-action="accept" data-id="${ride.id}" data-passenger-id="${reqUser.id}">Accept</button>
                <button type="button" class="btn btn-danger-soft btn-xs" data-action="reject" data-id="${ride.id}" data-passenger-id="${reqUser.id}">Reject</button>
              </div>
            </div>`
          )
          .join('');
        pendingRequestsHtml = `
          <div class="requests-panel">
            <div class="requests-title">Pending Join Requests (${ride.pendingRequests.length})</div>
            ${rows}
          </div>
        `;
      }

      const isSelectedChat =
        state.activeRoom &&
        state.activeRoom.startsWith(`dm:${ride.id}:`);

      return `
        <article class="ride-item ${isSelectedChat ? 'selected-chat' : ''}">
          <div class="ride-top">
            <div>
              <div class="ride-route">
                <span>${escapeHtml(ride.source)}</span>
                <span class="route-arrow">→</span>
                <span>${escapeHtml(ride.destination)}</span>
              </div>
              <div class="ride-author-line">
                <span>Posted by <strong>${escapeHtml(ride.creatorName)}</strong></span>
                ${formatRatingPill(ride.creatorRatingAvg, ride.creatorRatingCount)}
              </div>
              <div class="ride-meta">
                ${statusBadge}
                ${myStatusBadge}
                <span class="badge badge-time">${escapeHtml(ride.departureLabel)}</span>
                ${formatExpiryLabel(ride)}
              </div>
            </div>
            <div class="fare-box">
              <div class="fare-share">₹${ride.perPersonTarget}/person</div>
              <div class="fare-total">Full auto ₹${ride.estimatedFare} ÷ ${ride.maxFellows}</div>
            </div>
          </div>
          ${ride.note ? `<div class="ride-note">📍 ${escapeHtml(ride.note)}</div>` : ''}
          ${pendingRequestsHtml}
          <div class="ride-bottom">
            <div class="fellows-list">
              <span>Fellows:</span>
              ${membersHtml}
            </div>
            <div class="ride-buttons">
              ${buttonsHtml}
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

async function loadChats() {
  const data = await api('/api/chats');
  state.chats = data.chats || [];
  renderThreads();
}

function renderThreads() {
  const list = [...state.chats];

  if (
    state.activeThreadMeta &&
    !list.some((t) => t.roomKey === state.activeThreadMeta.roomKey)
  ) {
    list.unshift(state.activeThreadMeta);
  }

  els.threadsCount.textContent = String(list.length);

  if (list.length === 0) {
    els.chatThreads.innerHTML = `
      <div style="padding: 12px 14px; font-size: 0.82rem; color: var(--text-muted);">
        No private chats yet. Click <b>Message Author</b> on any ride to start a private 1-on-1 conversation.
      </div>
    `;
    return;
  }

  els.chatThreads.innerHTML = list
    .map((t) => {
      const isActive = state.activeRoom === t.roomKey;
      const isUnread = !isActive && state.unreadRooms.has(t.roomKey);
      const roleLabel = t.isAuthor ? 'Passenger' : 'Author';
      const statusPill =
        t.requestStatus === 'pending'
          ? `<span class="badge badge-pending">Pending</span>`
          : t.requestStatus === 'accepted'
          ? `<span class="badge badge-open">Accepted</span>`
          : t.requestStatus === 'rejected'
          ? `<span class="badge badge-rejected">Declined</span>`
          : '';
      const unreadPill = isUnread ? `<span class="badge badge-unread">New</span>` : '';

      return `
        <button type="button" class="thread-item ${isActive ? 'active' : ''} ${isUnread ? 'unread' : ''}" data-room="${escapeHtml(t.roomKey)}">
          <div class="thread-top">
            <div class="thread-peer">
              <span>${escapeHtml(t.peerName)}</span>
              ${formatRatingPill(t.peerRatingAvg, t.peerRatingCount)}
              <span class="badge badge-time">${roleLabel}</span>
            </div>
            <div style="display:flex;gap:4px;align-items:center;">
              ${unreadPill}
              ${statusPill}
            </div>
          </div>
          <div class="thread-route">${escapeHtml(t.source)} → ${escapeHtml(t.destination)}</div>
          <div class="thread-preview">${t.lastMessage ? escapeHtml(t.lastMessage) : 'Start private conversation...'}</div>
        </button>
      `;
    })
    .join('');
}

function renderChatHeader() {
  const meta =
    state.chats.find((c) => c.roomKey === state.activeRoom) || state.activeThreadMeta;

  if (!meta) {
    els.chatActiveHeader.classList.add('hidden');
    els.chatQuickPrompts.classList.add('hidden');
    els.chatForm.classList.add('hidden');
    els.chatError.classList.add('hidden');
    return;
  }

  els.chatActiveHeader.classList.remove('hidden');
  els.chatQuickPrompts.classList.remove('hidden');
  els.chatForm.classList.remove('hidden');

  let decisionBtns = '';
  if (meta.isAuthor && meta.requestStatus === 'pending') {
    decisionBtns = `
      <button type="button" class="btn btn-success btn-xs" data-chat-action="accept" data-ride-id="${meta.rideId}" data-passenger-id="${meta.passengerId}">Accept</button>
      <button type="button" class="btn btn-danger-soft btn-xs" data-chat-action="reject" data-ride-id="${meta.rideId}" data-passenger-id="${meta.passengerId}">Reject</button>
    `;
  }

  const rateSection = meta.canRatePeer
    ? `<span style="font-size:0.75rem;color:var(--text-muted);">Rate:</span> ${renderStarPicker(meta.rideId, meta.peerId, meta.myRatingForPeer)}`
    : '';

  const closedLabel =
    meta.rideStatus === 'closed'
      ? meta.currentFellows >= meta.maxFellows
        ? ' • <span class="badge badge-full">Ride Full (Removed from board)</span>'
        : ' • <span class="badge badge-rejected">Closed</span>'
      : '';

  els.chatActiveHeader.innerHTML = `
    <div class="chat-active-info">
      <div class="chat-active-peer">
        <span>${escapeHtml(meta.peerName)}</span>
        ${formatRatingPill(meta.peerRatingAvg, meta.peerRatingCount)}
      </div>
      <div class="chat-active-route">
        ${escapeHtml(meta.source)} → ${escapeHtml(meta.destination)} • ₹${meta.perPersonTarget}/person${closedLabel}
      </div>
    </div>
    <div class="chat-active-actions">
      ${decisionBtns}
      ${rateSection}
    </div>
  `;
}

function renderChatArea() {
  renderThreads();
  renderChatHeader();
  renderMessages();
}

async function openPrivateChat(roomKey, threadMeta = null, { focusInput = true } = {}) {
  state.activeRoom = roomKey;
  state.unreadRooms.delete(roomKey);
  state.activeThreadMeta = threadMeta || state.chats.find((c) => c.roomKey === roomKey) || null;
  els.chatError.classList.add('hidden');
  renderChatArea();
  renderRides(els.sourceInput.value.trim(), els.destinationInput.value.trim());
  await loadMessages(roomKey);
  if (focusInput) {
    if (window.innerWidth <= 1024 && els.chatCard) {
      els.chatCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    els.chatInput.focus();
  }
}

async function loadMessages(roomKey) {
  if (!roomKey) {
    state.messages = [];
    renderMessages();
    return;
  }
  const data = await api(`/api/messages?room=${encodeURIComponent(roomKey)}`);
  state.messages = data.messages || [];
  renderMessages();
}

function formatMessageTime(ts) {
  if (!ts) return '';
  const normalized = ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z';
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function renderMessages() {
  if (!state.activeRoom) {
    els.chatMessages.innerHTML = `
      <div class="empty-state" style="margin: auto 0;">
        <strong>Private 1-on-1 Chat</strong>
        <p style="margin: 6px 0 0;">Select a conversation above or click <b>Message Author</b> on any ride. Nobody else can see your messages.</p>
      </div>
    `;
    return;
  }

  if (state.messages.length === 0) {
    els.chatMessages.innerHTML = `
      <div class="empty-state" style="margin: auto 0;">
        <strong>No messages in this private chat yet.</strong>
        <p style="margin: 6px 0 0;">Send a direct message about pickup gate, timing, or seat availability.</p>
      </div>
    `;
    return;
  }

  els.chatMessages.innerHTML = state.messages
    .map((m) => {
      const isMine = state.user && m.userId === state.user.id;
      return `
        <div class="msg-row ${isMine ? 'mine' : 'theirs'}">
          <span class="msg-sender">${escapeHtml(isMine ? 'You' : m.senderName)}</span>
          <div class="msg-bubble">${escapeHtml(m.text)}</div>
          <span class="msg-time">${escapeHtml(formatMessageTime(m.createdAt))}</span>
        </div>
      `;
    })
    .join('');

  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

async function sendPrivateMessage(text) {
  if (!state.activeRoom) return;
  els.chatError.classList.add('hidden');
  try {
    await api('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ roomKey: state.activeRoom, text }),
    });
    await Promise.all([loadMessages(state.activeRoom), loadChats()]);
    const updated = state.chats.find((c) => c.roomKey === state.activeRoom);
    if (updated) state.activeThreadMeta = updated;
    renderChatHeader();
  } catch (err) {
    els.chatError.textContent = err.message;
    els.chatError.classList.remove('hidden');
    throw err;
  }
}

async function handleRate(rideId, ratedUserId, score) {
  await api('/api/ratings', {
    method: 'POST',
    body: JSON.stringify({ rideId, ratedUserId, score }),
  });
  await Promise.all([loadRides(), loadChats()]);
  const me = await api('/api/auth/me').catch(() => null);
  if (me?.user) {
    state.user = me.user;
    renderUserBadge();
  }
  renderChatHeader();
}

async function handleRespond(rideId, passengerId, decision) {
  await api(`/api/rides/${rideId}/respond`, {
    method: 'POST',
    body: JSON.stringify({ passengerId, decision }),
  });
  await Promise.all([loadRides(), loadChats()]);
  if (state.activeRoom) {
    const updated = state.chats.find((c) => c.roomKey === state.activeRoom);
    if (updated) state.activeThreadMeta = updated;
    renderChatHeader();
  }
}

// --- Event Listeners ---
els.tabLogin.addEventListener('click', () => setAuthMode('login'));
els.tabRegister.addEventListener('click', () => setAuthMode('register'));

els.authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.authError.classList.add('hidden');
  try {
    const payload = {
      identifier: els.authIdentifier.value.trim(),
      password: els.authPassword.value,
    };
    if (state.authMode === 'register') {
      payload.name = els.authName.value.trim();
      const res = await api('/api/auth/register', { method: 'POST', body: JSON.stringify(payload) });
      await showAppView(res.user, res.token);
    } else {
      const res = await api('/api/auth/login', { method: 'POST', body: JSON.stringify(payload) });
      await showAppView(res.user, res.token);
    }
  } catch (err) {
    els.authError.textContent = err.message;
    els.authError.classList.remove('hidden');
  }
});

els.demoLoginBtn.addEventListener('click', async () => {
  els.authError.classList.add('hidden');
  try {
    const res = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'aarav@demo.com', password: 'demo1234' }),
    });
    await showAppView(res.user, res.token);
  } catch (err) {
    els.authError.textContent = err.message;
    els.authError.classList.remove('hidden');
  }
});

els.logoutBtn.addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  showAuthView();
});

document.querySelectorAll('.quick-chips').forEach((group) => {
  group.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const input = document.getElementById(group.dataset.target);
    if (input) {
      input.value = chip.dataset.value;
      loadRides();
    }
  });
});

els.swapBtn.addEventListener('click', () => {
  const prevSource = els.sourceInput.value;
  els.sourceInput.value = els.destinationInput.value;
  els.destinationInput.value = prevSource;
  loadRides();
});

els.sourceInput.addEventListener('input', () => loadRides());
els.destinationInput.addEventListener('input', () => loadRides());

els.clearFilterBtn.addEventListener('click', () => {
  els.sourceInput.value = '';
  els.destinationInput.value = '';
  loadRides();
});

els.noTimeBound.addEventListener('change', syncDurationInputs);

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.maxFellows = Number(btn.dataset.fellows);
    updateFarePreview();
  });
});

els.fareInput.addEventListener('input', updateFarePreview);

els.rideForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.rideError.classList.add('hidden');
  try {
    let durationMinutes = null;
    if (!els.noTimeBound.checked) {
      const rawVal = Number(els.durationValue.value);
      const mult = els.durationUnit.value === 'hours' ? 60 : 1;
      const mins = Math.round(rawVal * mult);
      if (!Number.isFinite(mins) || mins < 1 || mins > 10080) {
        throw new Error('Custom time must be between 1 minute and 7 days (168 hours), or check No time bound.');
      }
      durationMinutes = mins;
    }

    await api('/api/rides', {
      method: 'POST',
      body: JSON.stringify({
        source: els.sourceInput.value.trim(),
        destination: els.destinationInput.value.trim(),
        maxFellows: state.maxFellows,
        estimatedFare: Number(els.fareInput.value),
        departureLabel: els.departureSelect.value,
        durationMinutes,
        note: els.noteInput.value.trim(),
      }),
    });
    els.noteInput.value = '';
    els.sourceInput.value = '';
    els.destinationInput.value = '';
    await loadRides();
  } catch (err) {
    els.rideError.textContent = err.message;
    els.rideError.classList.remove('hidden');
  }
});

els.ridesList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;

  try {
    if (action === 'rate') {
      await handleRate(
        Number(btn.dataset.rideId),
        Number(btn.dataset.userId),
        Number(btn.dataset.score)
      );
      return;
    }

    const rideId = Number(btn.dataset.id);
    const rideObj = state.rides.find((r) => r.id === rideId);

    if (action === 'message-author' && rideObj) {
      const roomKey = `dm:${rideId}:${state.user.id}`;
      const existing = state.chats.find((c) => c.roomKey === roomKey);
      const meta = existing || {
        roomKey,
        rideId,
        source: rideObj.source,
        destination: rideObj.destination,
        perPersonTarget: rideObj.perPersonTarget,
        isAuthor: false,
        passengerId: state.user.id,
        peerId: rideObj.creatorId,
        peerName: rideObj.creatorName,
        peerRatingAvg: rideObj.creatorRatingAvg,
        peerRatingCount: rideObj.creatorRatingCount,
        canRatePeer: rideObj.myRequestStatus === 'accepted',
        requestStatus: rideObj.myRequestStatus,
        lastMessage: null,
      };
      await openPrivateChat(roomKey, meta);
    } else if (action === 'chat-passenger' && rideObj) {
      const passengerId = Number(btn.dataset.passengerId);
      const roomKey = `dm:${rideId}:${passengerId}`;
      const reqUser =
        rideObj.pendingRequests.find((r) => r.id === passengerId) ||
        rideObj.members.find((m) => m.id === passengerId);
      const isAccepted = rideObj.members.some((m) => m.id === passengerId);
      const existing = state.chats.find((c) => c.roomKey === roomKey);
      const meta = existing || {
        roomKey,
        rideId,
        source: rideObj.source,
        destination: rideObj.destination,
        perPersonTarget: rideObj.perPersonTarget,
        isAuthor: true,
        passengerId,
        peerId: passengerId,
        peerName: reqUser?.name || 'Passenger',
        peerRatingAvg: reqUser?.ratingAvg ?? null,
        peerRatingCount: reqUser?.ratingCount ?? 0,
        canRatePeer: isAccepted,
        requestStatus: isAccepted ? 'accepted' : 'pending',
        lastMessage: null,
      };
      await openPrivateChat(roomKey, meta);
    } else if (action === 'request') {
      const res = await api(`/api/rides/${rideId}/request`, { method: 'POST' });
      await Promise.all([loadRides(), loadChats()]);
      const roomKey = `dm:${rideId}:${state.user.id}`;
      const meta = state.chats.find((c) => c.roomKey === roomKey) || {
        roomKey,
        rideId,
        source: res.ride.source,
        destination: res.ride.destination,
        perPersonTarget: res.ride.perPersonTarget,
        isAuthor: false,
        passengerId: state.user.id,
        peerId: res.ride.creatorId,
        peerName: res.ride.creatorName,
        peerRatingAvg: res.ride.creatorRatingAvg,
        peerRatingCount: res.ride.creatorRatingCount,
        canRatePeer: false,
        requestStatus: 'pending',
        lastMessage: null,
      };
      await openPrivateChat(roomKey, meta);
    } else if (action === 'accept' || action === 'reject') {
      await handleRespond(rideId, Number(btn.dataset.passengerId), action);
    } else if (action === 'leave') {
      await api(`/api/rides/${rideId}/leave`, { method: 'POST' });
      await Promise.all([loadRides(), loadChats()]);
      renderChatHeader();
    } else if (action === 'cancel') {
      await api(`/api/rides/${rideId}`, { method: 'DELETE' });
      await Promise.all([loadRides(), loadChats()]);
      renderChatHeader();
    }
  } catch (err) {
    alert(err.message);
  }
});

els.chatThreads.addEventListener('click', async (e) => {
  const item = e.target.closest('.thread-item[data-room]');
  if (!item) return;
  const roomKey = item.dataset.room;
  await openPrivateChat(roomKey);
});

els.chatActiveHeader.addEventListener('click', async (e) => {
  const rateBtn = e.target.closest('button[data-action="rate"]');
  if (rateBtn) {
    try {
      await handleRate(
        Number(rateBtn.dataset.rideId),
        Number(rateBtn.dataset.userId),
        Number(rateBtn.dataset.score)
      );
    } catch (err) {
      alert(err.message);
    }
    return;
  }

  const actionBtn = e.target.closest('button[data-chat-action]');
  if (actionBtn) {
    try {
      await handleRespond(
        Number(actionBtn.dataset.rideId),
        Number(actionBtn.dataset.passengerId),
        actionBtn.dataset.chatAction
      );
    } catch (err) {
      alert(err.message);
    }
  }
});

document.querySelectorAll('.prompt-chip').forEach((chip) => {
  chip.addEventListener('click', async () => {
    const text = chip.dataset.text;
    if (!text || !state.activeRoom) return;
    await sendPrivateMessage(text).catch(() => {});
  });
});

els.chatForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeRoom) return;
  const text = els.chatInput.value.trim();
  if (!text) return;
  try {
    await sendPrivateMessage(text);
    els.chatInput.value = '';
  } catch {
    // Error is shown in #chat-error; keep input intact
  }
});

// Periodic sync fallback + countdown refresh
setInterval(async () => {
  if (!state.user) return;
  renderRides(els.sourceInput.value.trim(), els.destinationInput.value.trim());
  try {
    await loadChats();
    if (state.activeRoom) {
      await loadMessages(state.activeRoom);
    }
  } catch {
    // ignore transient poll errors
  }
}, 5000);

// --- Bootstrap ---
(async function init() {
  try {
    const res = await api('/api/auth/me');
    await showAppView(res.user);
  } catch {
    showAuthView();
  }
})();
