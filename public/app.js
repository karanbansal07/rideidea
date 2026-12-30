const TOKEN_STORAGE_KEY = 'autoshare_tab_token';

const state = {
  authMode: 'login', // 'login' | 'register'
  activeTab: 'board', // 'board' | 'my-rides' | 'safety'
  user: null,
  token: sessionStorage.getItem(TOKEN_STORAGE_KEY) || null,
  rides: [],
  myRides: [],
  proposals: [],
  chats: [],
  emergencyContacts: [],
  blockedUsers: [],
  maxFellows: 3,
  activeRoom: null,
  activeThreadMeta: null,
  messages: [],
  unreadRooms: new Set(),
  eventSource: null,
  ws: null,
  liveTransport: null, // 'ws' | 'sse' | null
  seenEventIds: new Set(),
  ridesReqSeq: 0,
  filterDebounceTimer: null,
  modalCopyText: null,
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

  navTabs: document.querySelectorAll('.nav-tab[data-tab]'),
  panelBoard: document.getElementById('panel-board'),
  panelMyRides: document.getElementById('panel-my-rides'),
  panelSafety: document.getElementById('panel-safety'),
  proposalsBadge: document.getElementById('proposals-badge'),
  myRidesBadge: document.getElementById('my-rides-badge'),

  rideForm: document.getElementById('ride-form'),
  sourceInput: document.getElementById('source-input'),
  destinationInput: document.getElementById('destination-input'),
  pickupLat: document.getElementById('pickup-lat'),
  pickupLng: document.getElementById('pickup-lng'),
  destLat: document.getElementById('dest-lat'),
  destLng: document.getElementById('dest-lng'),
  coordsStatus: document.getElementById('coords-status'),
  useGpsBtn: document.getElementById('use-gps-btn'),
  swapBtn: document.getElementById('swap-btn'),
  fareInput: document.getElementById('fare-input'),
  departureSelect: document.getElementById('departure-select'),
  splitModeSelect: document.getElementById('split-mode-select'),
  customDurationGroup: document.getElementById('custom-duration-group'),
  durationValue: document.getElementById('duration-value'),
  durationUnit: document.getElementById('duration-unit'),
  noTimeBound: document.getElementById('no-time-bound'),
  noteInput: document.getElementById('note-input'),
  farePreview: document.getElementById('fare-preview'),
  estimateFareBtn: document.getElementById('estimate-fare-btn'),
  postRideBtn: document.getElementById('post-ride-btn'),
  rideError: document.getElementById('ride-error'),
  clearFilterBtn: document.getElementById('clear-filter-btn'),

  proposalsCount: document.getElementById('proposals-count'),
  proposalsList: document.getElementById('proposals-list'),
  refreshMatchesBtn: document.getElementById('refresh-matches-btn'),

  ridesCount: document.getElementById('rides-count'),
  filterStatus: document.getElementById('filter-status'),
  ridesList: document.getElementById('rides-list'),

  myRidesList: document.getElementById('my-rides-list'),
  refreshMyRidesBtn: document.getElementById('refresh-my-rides-btn'),

  phoneVerifiedBadge: document.getElementById('phone-verified-badge'),
  otpRequestForm: document.getElementById('otp-request-form'),
  verifyPhoneInput: document.getElementById('verify-phone-input'),
  otpVerifyForm: document.getElementById('otp-verify-form'),
  verifyOtpInput: document.getElementById('verify-otp-input'),
  ecForm: document.getElementById('ec-form'),
  ecName: document.getElementById('ec-name'),
  ecPhone: document.getElementById('ec-phone'),
  ecRelation: document.getElementById('ec-relation'),
  ecCount: document.getElementById('ec-count'),
  ecList: document.getElementById('ec-list'),
  blockedCount: document.getElementById('blocked-count'),
  blockedList: document.getElementById('blocked-list'),
  reportForm: document.getElementById('report-form'),
  reportUserId: document.getElementById('report-user-id'),
  reportRideId: document.getElementById('report-ride-id'),
  reportCategory: document.getElementById('report-category'),
  reportDesc: document.getElementById('report-desc'),

  chatCard: document.querySelector('.chat-card'),
  threadsCount: document.getElementById('threads-count'),
  chatThreads: document.getElementById('chat-threads'),
  chatActiveHeader: document.getElementById('chat-active-header'),
  chatMessages: document.getElementById('chat-messages'),
  chatQuickPrompts: document.getElementById('chat-quick-prompts'),
  chatError: document.getElementById('chat-error'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),

  infoModal: document.getElementById('info-modal'),
  modalTitle: document.getElementById('modal-title'),
  modalBody: document.getElementById('modal-body'),
  modalCloseBtn: document.getElementById('modal-close-btn'),
  modalOkBtn: document.getElementById('modal-ok-btn'),
  modalCopyBtn: document.getElementById('modal-copy-btn'),
  toastRegion: document.getElementById('toast-region'),
};

function showToast(message, type = 'info') {
  if (!els.toastRegion) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = String(message);
  els.toastRegion.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function openModal(title, bodyHtml, copyText = null) {
  els.modalTitle.textContent = title;
  els.modalBody.innerHTML = bodyHtml;
  state.modalCopyText = copyText;
  els.modalCopyBtn.classList.toggle('hidden', !copyText);
  els.infoModal.classList.remove('hidden');
}

function closeModal() {
  els.infoModal.classList.add('hidden');
  state.modalCopyText = null;
}

function setTabToken(token) {
  state.token = token || null;
  if (token) sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  else sessionStorage.removeItem(TOKEN_STORAGE_KEY);
}

async function api(path, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(path, { credentials: 'same-origin', ...options, headers });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg = payload?.error?.message || payload?.error || `Request failed (${res.status})`;
    throw new Error(errMsg);
  }
  return payload;
}

async function apiV1(path, options = {}) {
  const payload = await api(path, options);
  return payload?.data !== undefined ? payload.data : payload;
}

function escapeHtml(str) {
  return String(str ?? '')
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
  if (diffMs <= 0) return `<span class="badge badge-rejected">Expired</span>`;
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

function formatStateBadge(lifecycleState) {
  const s = lifecycleState || 'SEARCHING';
  const cls =
    s === 'CONFIRMED' || s === 'READY' || s === 'COMPLETED'
      ? 'badge-confirmed'
      : s === 'IN_PROGRESS'
      ? 'badge-progress'
      : s === 'CANCELLED' || s === 'EXPIRED'
      ? 'badge-rejected'
      : s === 'MATCHED'
      ? 'badge-pending'
      : 'badge-state';
  return `<span class="badge ${cls}">${escapeHtml(s.replace('_', ' '))}</span>`;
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

function haversineClientKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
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

function switchTab(tabName) {
  state.activeTab = tabName;
  els.navTabs.forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  els.panelBoard.classList.toggle('hidden', tabName !== 'board');
  els.panelMyRides.classList.toggle('hidden', tabName !== 'my-rides');
  els.panelSafety.classList.toggle('hidden', tabName !== 'safety');

  if (tabName === 'my-rides') loadMyRides().catch((e) => showToast(e.message, 'error'));
  if (tabName === 'safety') loadSafetyData().catch((e) => showToast(e.message, 'error'));
  if (tabName === 'board') {
    loadProposals().catch(() => {});
    loadRides().catch(() => {});
  }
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
  const per = (total / state.maxFellows).toFixed(2);
  const saved = Math.max(0, total - total / state.maxFellows).toFixed(2);
  const modeLabel = els.splitModeSelect.value === 'distance' ? 'Distance-weighted' : 'Equal';
  const pLat = Number(els.pickupLat.value);
  const pLng = Number(els.pickupLng.value);
  const dLat = Number(els.destLat.value);
  const dLng = Number(els.destLng.value);
  let distNote = '';
  if (
    els.pickupLat.value !== '' &&
    els.pickupLng.value !== '' &&
    els.destLat.value !== '' &&
    els.destLng.value !== '' &&
    Number.isFinite(pLat) &&
    Number.isFinite(pLng) &&
    Number.isFinite(dLat) &&
    Number.isFinite(dLng)
  ) {
    const roadKm = (haversineClientKm(pLat, pLng, dLat, dLng) * 1.28).toFixed(1);
    distNote = ` • Est. ~${roadKm} km road`;
  }
  els.farePreview.innerHTML = `Your share (${modeLabel}): <strong>₹${per} / fellow</strong> (${state.maxFellows} fellows • save ₹${saved} vs solo ₹${total}${distNote})`;
}

function showAuthView() {
  disconnectRealtime();
  setTabToken(null);
  state.user = null;
  state.rides = [];
  state.myRides = [];
  state.proposals = [];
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
  const vTag = state.user.phoneVerified ? ' <span class="badge badge-confirmed" title="Phone Verified">✓ Verified</span>' : '';
  els.userBadge.innerHTML = `${escapeHtml(state.user.name)} ${formatRatingPill(state.user.ratingAvg, state.user.ratingCount)}${vTag}`;
  if (els.phoneVerifiedBadge) {
    els.phoneVerifiedBadge.textContent = state.user.phoneVerified ? 'Verified ✓' : 'Unverified';
    els.phoneVerifiedBadge.className = `badge ${state.user.phoneVerified ? 'badge-confirmed' : 'badge-pending'}`;
  }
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
  await Promise.all([loadRides(), loadProposals(), loadMyRides(), loadChats()]);
  if (!state.activeRoom && state.chats.length > 0) {
    await openPrivateChat(state.chats[0].roomKey, state.chats[0], { focusInput: false });
  } else {
    renderChatArea();
  }
  connectRealtime();
}

function handleDomainEvent(event, payload = {}) {
  if (payload.eventId) {
    if (state.seenEventIds.has(payload.eventId)) return;
    state.seenEventIds.add(payload.eventId);
    if (state.seenEventIds.size > 200) {
      const first = state.seenEventIds.values().next().value;
      state.seenEventIds.delete(first);
    }
  }

  if (event === 'connected') {
    els.liveIndicator.textContent = state.liveTransport === 'ws' ? '● Live (WS)' : '● Live (SSE)';
    return;
  }

  if (event === 'MATCH_FOUND') {
    showToast('Smart match found! Check Match Proposals.', 'success');
    loadProposals().catch(() => {});
    loadRides().catch(() => {});
    return;
  }
  if (event === 'FARE_UPDATED') {
    showToast('Fare updated after group change. Please review & confirm.', 'info');
    loadRides().catch(() => {});
    loadMyRides().catch(() => {});
    return;
  }
  if (event === 'RIDE_CONFIRMED' || event === 'RIDE_STARTED' || event === 'RIDE_COMPLETED' || event === 'RIDE_CANCELLED') {
    showToast(`Ride update: ${event.replaceAll('_', ' ')}`, 'info');
    loadRides().catch(() => {});
    loadMyRides().catch(() => {});
    loadProposals().catch(() => {});
    return;
  }
  if (event === 'rides_updated' || event === 'RIDE_REQUEST_CREATED' || event === 'PASSENGER_JOINED' || event === 'PASSENGER_LEFT') {
    loadRides().catch(() => {});
    loadMyRides().catch(() => {});
    loadChats().catch(() => {});
    loadProposals().catch(() => {});
    api('/api/v1/auth/me')
      .then((res) => {
        if (res?.data?.user) {
          state.user = res.data.user;
          renderUserBadge();
        }
      })
      .catch(() => {});
    return;
  }
  if (event === 'chats_updated') {
    loadChats()
      .then(() => {
        if (state.activeRoom) {
          const updated = state.chats.find((c) => c.roomKey === state.activeRoom);
          if (updated) state.activeThreadMeta = updated;
          renderChatHeader();
        }
      })
      .catch(() => {});
    return;
  }
  if (event === 'message_created') {
    const data = payload.data || payload;
    loadChats()
      .then(async () => {
        if (data.roomKey) {
          if (!state.activeRoom) {
            const incomingThread = state.chats.find((c) => c.roomKey === data.roomKey);
            if (incomingThread) {
              await openPrivateChat(data.roomKey, incomingThread, { focusInput: false });
              return;
            }
          }
          if (data.roomKey === state.activeRoom) {
            state.unreadRooms.delete(data.roomKey);
            await loadMessages(state.activeRoom);
            renderChatHeader();
          } else {
            state.unreadRooms.add(data.roomKey);
            renderThreads();
          }
        } else if (state.activeRoom) {
          await loadMessages(state.activeRoom);
        }
      })
      .catch(() => {});
  }
}

function connectSseFallback() {
  if (state.eventSource) return;
  const tokenParam = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  const es = new EventSource(`/api/events${tokenParam}`);
  state.eventSource = es;
  state.liveTransport = 'sse';

  const events = [
    'connected',
    'rides_updated',
    'chats_updated',
    'message_created',
    'RIDE_REQUEST_CREATED',
    'MATCH_FOUND',
    'PASSENGER_JOINED',
    'PASSENGER_LEFT',
    'RIDE_CONFIRMED',
    'FARE_UPDATED',
    'RIDE_STARTED',
    'RIDE_COMPLETED',
    'RIDE_CANCELLED',
  ];
  for (const name of events) {
    es.addEventListener(name, (ev) => {
      let data = {};
      try {
        data = JSON.parse(ev.data || '{}');
      } catch {
        data = {};
      }
      handleDomainEvent(name, { eventId: ev.lastEventId, data, ...data });
    });
  }
  es.onerror = () => {
    state.liveTransport = null;
    els.liveIndicator.textContent = '○ Reconnecting';
  };
}

function connectRealtime() {
  disconnectRealtime();
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const tokenParam = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  try {
    const ws = new WebSocket(`${proto}//${window.location.host}/ws${tokenParam}`);
    state.ws = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      state.liveTransport = 'ws';
      els.liveIndicator.textContent = '● Live (WS)';
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data || '{}');
        if (msg.event) handleDomainEvent(msg.event, msg);
      } catch {
        // ignore malformed frames
      }
    };
    ws.onclose = () => {
      if (state.ws === ws) state.ws = null;
      if (!opened && state.user) {
        connectSseFallback();
      } else if (state.user) {
        state.liveTransport = null;
        els.liveIndicator.textContent = '○ Reconnecting';
        connectSseFallback();
      }
    };
    ws.onerror = () => {
      // onclose handles fallback
    };
  } catch {
    connectSseFallback();
  }
}

function disconnectRealtime() {
  state.liveTransport = null;
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      // ignore
    }
    state.ws = null;
  }
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

async function loadRides() {
  const seq = ++state.ridesReqSeq;
  const src = els.sourceInput.value.trim();
  const dst = els.destinationInput.value.trim();
  const params = new URLSearchParams();
  if (src) params.set('source', src);
  if (dst) params.set('destination', dst);

  const query = params.toString();
  const data = await apiV1(`/api/v1/rides${query ? `?${query}` : ''}`);
  if (seq !== state.ridesReqSeq) return;
  state.rides = data.rides || [];
  renderRides(src, dst);
}

async function loadMyRides() {
  const data = await apiV1('/api/v1/rides?status=mine&limit=50');
  state.myRides = data.rides || [];
  els.myRidesBadge.textContent = String(state.myRides.length);
  renderMyRides();
}

async function loadProposals() {
  const data = await apiV1('/api/v1/matches');
  state.proposals = (data.proposals || []).filter((p) => p.status === 'pending' || p.status === 'confirmed');
  const pendingCount = state.proposals.filter((p) => p.status === 'pending').length;
  els.proposalsCount.textContent = String(state.proposals.length);
  els.proposalsBadge.textContent = String(pendingCount);
  els.proposalsBadge.classList.toggle('hidden', pendingCount === 0);
  renderProposals();
}

async function loadSafetyData() {
  const [ecData, blkData, meData] = await Promise.all([
    apiV1('/api/v1/safety/emergency-contacts'),
    apiV1('/api/v1/safety/blocks'),
    apiV1('/api/v1/auth/me'),
  ]);
  state.emergencyContacts = ecData.contacts || [];
  state.blockedUsers = blkData.blocked || [];
  if (meData.user) {
    state.user = meData.user;
    renderUserBadge();
  }
  renderSafety();
}

function scheduleLoadRides() {
  clearTimeout(state.filterDebounceTimer);
  state.filterDebounceTimer = setTimeout(() => {
    loadRides().catch((err) => showToast(err.message, 'error'));
  }, 220);
}

function renderProposals() {
  if (state.proposals.length === 0) {
    els.proposalsList.innerHTML = `
      <div class="empty-state" style="padding:14px;">
        <strong>No smart match proposals yet.</strong>
        <p style="margin:4px 0 0;font-size:0.82rem;">Click station/hub chips (to include GPS coordinates) and post a ride — AutoShare automatically scores &amp; groups compatible 2–3 passenger rides.</p>
      </div>
    `;
    return;
  }

  els.proposalsList.innerHTML = state.proposals
    .map((p) => {
      const myMember = p.members.find((m) => m.userId === state.user?.id);
      const pct = Math.round((p.score || 0) * 100);
      const sb = p.scoreBreakdown || {};
      const membersHtml = p.members
        .map((m) => {
          const badge =
            m.decision === 'accepted'
              ? '<span class="badge badge-confirmed">Accepted</span>'
              : m.decision === 'rejected'
              ? '<span class="badge badge-rejected">Rejected</span>'
              : '<span class="badge badge-pending">Pending</span>';
          return `<span class="fellow-pill">${escapeHtml(m.name)} (₹${m.quotedFare ?? '-'}) ${badge}</span>`;
        })
        .join('');

      const actionsHtml =
        p.status === 'pending' && myMember?.decision === 'pending'
          ? `
            <button type="button" class="btn btn-success btn-sm" data-proposal-action="accept" data-proposal-id="${p.id}">Accept Match</button>
            <button type="button" class="btn btn-danger-soft btn-sm" data-proposal-action="reject" data-proposal-id="${p.id}">Reject</button>
          `
          : p.status === 'confirmed'
          ? `<span class="badge badge-confirmed">Group Confirmed ✓</span>`
          : `<span class="badge badge-pending">Waiting for co-riders...</span>`;

      const bar = (label, val) => `
        <div class="score-bar-item">
          <span>${label} ${Math.round((val || 0) * 100)}%</span>
          <div class="score-bar-track"><div class="score-bar-fill" style="width:${Math.round((val || 0) * 100)}%"></div></div>
        </div>`;

      return `
        <article class="proposal-card">
          <div class="ride-top">
            <div>
              <div class="ride-route">
                <span class="badge badge-ref">${escapeHtml(p.proposalRef)}</span>
                <span class="proposal-score">Match ${pct}%</span>
                <span class="badge badge-time">${p.groupSize} Fellows</span>
              </div>
              <div class="ride-meta">
                <span class="badge badge-duration">Detour: ${p.detourKm} km</span>
                <span class="badge badge-time">Wait diff: ${p.waitMinutes}m</span>
                ${p.fareBreakdown?.totalFare ? `<span class="badge badge-confirmed">Total ₹${p.fareBreakdown.totalFare} (reconciled)</span>` : ''}
              </div>
            </div>
            <div class="request-actions">${actionsHtml}</div>
          </div>
          <div class="score-bars">
            ${bar('Pickup', sb.pickupScore)}
            ${bar('Dest', sb.destinationScore)}
            ${bar('Time', sb.timeScore)}
            ${bar('Route', sb.routeScore)}
          </div>
          <div class="ride-bottom" style="border-top-color:#fde68a;">
            <div class="fellows-list">${membersHtml}</div>
          </div>
        </article>
      `;
    })
    .join('');
}

function renderRideCardHtml(ride, { showLifecycleControls = false } = {}) {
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
  const historyBtn = `<button type="button" class="btn btn-ghost btn-xs" data-action="history" data-id="${ride.id}">History</button>`;
  const shareBtn = ride.isJoined
    ? `<button type="button" class="btn btn-outline btn-xs" data-action="share" data-id="${ride.id}">Share</button>`
    : '';

  const lc = ride.lifecycleState || 'SEARCHING';
  let lifecycleBtns = '';
  if (showLifecycleControls && ride.isCreator) {
    if (lc === 'SEARCHING' || lc === 'MATCHED') {
      lifecycleBtns += `<button type="button" class="btn btn-success btn-xs" data-action="lifecycle" data-transition="confirm" data-id="${ride.id}">Confirm</button>`;
    } else if (lc === 'CONFIRMED' || lc === 'READY') {
      lifecycleBtns += `<button type="button" class="btn btn-primary btn-xs" data-action="lifecycle" data-transition="start" data-id="${ride.id}">Start Ride</button>`;
    } else if (lc === 'IN_PROGRESS') {
      lifecycleBtns += `<button type="button" class="btn btn-success btn-xs" data-action="lifecycle" data-transition="complete" data-id="${ride.id}">Complete</button>`;
    }
  }

  const isTerminal = lc === 'COMPLETED' || lc === 'CANCELLED' || lc === 'EXPIRED';

  if (ride.isCreator) {
    const closeBtn = !isTerminal
      ? `<button type="button" class="btn btn-danger-soft btn-sm" data-action="cancel" data-id="${ride.id}">Close Ride</button>`
      : '';
    buttonsHtml = `${lifecycleBtns} ${shareBtn} ${historyBtn} ${closeBtn}`;
  } else {
    const dmRoom = `dm:${ride.id}:${state.user.id}`;
    const chatActive = state.activeRoom === dmRoom;
    const msgBtn = `<button type="button" class="btn btn-secondary btn-sm" data-action="message-author" data-id="${ride.id}">${chatActive ? 'Chat Open' : 'Message Author'}</button>`;
    const blockBtn = `<button type="button" class="btn btn-ghost btn-xs" data-action="block-user" data-user-id="${ride.creatorId}" title="Block user">🚫</button>`;
    const reportBtn = `<button type="button" class="btn btn-ghost btn-xs" data-action="report-user" data-user-id="${ride.creatorId}" data-id="${ride.id}" title="Report user">🚩</button>`;

    if (ride.myRequestStatus === 'accepted' && !isTerminal) {
      buttonsHtml = `${msgBtn} ${shareBtn} ${historyBtn} <button type="button" class="btn btn-outline btn-sm" data-action="leave" data-id="${ride.id}">Leave</button> ${reportBtn} ${blockBtn}`;
    } else if (ride.myRequestStatus === 'pending' && !isTerminal) {
      buttonsHtml = `${msgBtn} ${historyBtn} <button type="button" class="btn btn-outline btn-sm" data-action="leave" data-id="${ride.id}">Withdraw</button> ${blockBtn}`;
    } else if (!isFull && !isTerminal && ride.myRequestStatus !== 'rejected') {
      buttonsHtml = `${msgBtn} <button type="button" class="btn btn-primary btn-sm" data-action="request" data-id="${ride.id}">Request to Join</button> ${historyBtn} ${reportBtn} ${blockBtn}`;
    } else {
      buttonsHtml = `${msgBtn} ${shareBtn} ${historyBtn} ${reportBtn}`;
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

  const isSelectedChat = state.activeRoom && state.activeRoom.startsWith(`dm:${ride.id}:`);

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
            ${ride.distanceKm ? `<span class="hint-text">• ~${ride.distanceKm} km</span>` : ''}
          </div>
          <div class="ride-meta">
            ${ride.rideRef ? `<span class="badge badge-ref">${escapeHtml(ride.rideRef)}</span>` : ''}
            ${formatStateBadge(ride.lifecycleState)}
            ${ride.ridePin ? `<span class="badge badge-pin" title="Share only with your auto driver">PIN: ${escapeHtml(ride.ridePin)}</span>` : ''}
            ${statusBadge}
            ${myStatusBadge}
            <span class="badge badge-time">${escapeHtml(ride.departureLabel)}</span>
            ${formatExpiryLabel(ride)}
          </div>
        </div>
        <div class="fare-box">
          <div class="fare-share">₹${ride.perPersonTarget}/person</div>
          <div class="fare-total">Full auto ₹${ride.estimatedFare} ÷ ${ride.maxFellows}</div>
          <div class="fare-total">${escapeHtml(ride.splitMode === 'distance' ? 'Distance split' : 'Equal split')}</div>
        </div>
      </div>
      ${ride.note ? `<div class="ride-note">📍 ${escapeHtml(ride.note)}</div>` : ''}
      ${
        ride.pendingFareAgreement
          ? `<div class="fare-agreement-banner">
              <span>Fare updated from <strong>₹${ride.pendingFareAgreement.previousFare ?? '-'}</strong> to <strong>₹${ride.pendingFareAgreement.proposedFare}</strong> after co-rider cancellation.</span>
              <div class="request-actions">
                <button type="button" class="btn btn-success btn-xs" data-action="accept-fare" data-agreement-id="${ride.pendingFareAgreement.id}">Accept</button>
                <button type="button" class="btn btn-danger-soft btn-xs" data-action="decline-fare" data-agreement-id="${ride.pendingFareAgreement.id}">Decline</button>
              </div>
            </div>`
          : ''
      }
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
        <p style="margin: 6px 0 0;">Post your route above so co-riders can match, request to join, and message you privately!</p>
      </div>
    `;
    return;
  }

  els.ridesList.innerHTML = rides.map((r) => renderRideCardHtml(r, { showLifecycleControls: true })).join('');
}

function renderMyRides() {
  if (state.myRides.length === 0) {
    els.myRidesList.innerHTML = `
      <div class="empty-state">
        <strong>No ride history yet.</strong>
        <p style="margin: 6px 0 0;">Post or join a ride from the Ride Board to manage its lifecycle, PIN, and history here.</p>
      </div>
    `;
    return;
  }
  els.myRidesList.innerHTML = state.myRides.map((r) => renderRideCardHtml(r, { showLifecycleControls: true })).join('');
}

function renderSafety() {
  els.ecCount.textContent = `${state.emergencyContacts.length}/5`;
  els.ecList.innerHTML =
    state.emergencyContacts.length === 0
      ? `<p class="hint-text" style="margin:0;">No emergency contacts added yet.</p>`
      : state.emergencyContacts
          .map(
            (c) => `
            <div class="safety-row">
              <div><strong>${escapeHtml(c.name)}</strong> (${escapeHtml(c.relation)}) — ${escapeHtml(c.phone)}</div>
              <button type="button" class="btn btn-danger-soft btn-xs" data-ec-delete="${c.id}">Remove</button>
            </div>`
          )
          .join('');

  els.blockedCount.textContent = String(state.blockedUsers.length);
  els.blockedList.innerHTML =
    state.blockedUsers.length === 0
      ? `<p class="hint-text" style="margin:0;">You have not blocked any users.</p>`
      : state.blockedUsers
          .map(
            (b) => `
            <div class="safety-row">
              <div><strong>${escapeHtml(b.name)}</strong> ${b.reason ? `— ${escapeHtml(b.reason)}` : ''}</div>
              <button type="button" class="btn btn-outline btn-xs" data-unblock-id="${b.userId}">Unblock</button>
            </div>`
          )
          .join('');
}

// --- Chats ---
async function loadChats() {
  const data = await api('/api/chats');
  state.chats = data.chats || [];
  renderThreads();
}

function renderThreads() {
  const list = [...state.chats];
  if (state.activeThreadMeta && !list.some((t) => t.roomKey === state.activeThreadMeta.roomKey)) {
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
            <div style="display:flex;gap:4px;align-items:center;">${unreadPill}${statusPill}</div>
          </div>
          <div class="thread-route">${escapeHtml(t.source)} → ${escapeHtml(t.destination)}</div>
          <div class="thread-preview">${t.lastMessage ? escapeHtml(t.lastMessage) : 'Start private conversation...'}</div>
        </button>
      `;
    })
    .join('');
}

function renderChatHeader() {
  const meta = state.chats.find((c) => c.roomKey === state.activeRoom) || state.activeThreadMeta;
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
        ? ' • <span class="badge badge-full">Ride Full</span>'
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
    <div class="chat-active-actions">${decisionBtns}${rateSection}</div>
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
    await api('/api/messages', { method: 'POST', body: JSON.stringify({ roomKey: state.activeRoom, text }) });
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
  await api('/api/ratings', { method: 'POST', body: JSON.stringify({ rideId, ratedUserId, score }) });
  await Promise.all([loadRides(), loadMyRides(), loadChats()]);
  const me = await apiV1('/api/v1/auth/me').catch(() => null);
  if (me?.user) {
    state.user = me.user;
    renderUserBadge();
  }
  renderChatHeader();
}

async function handleRespond(rideId, passengerId, decision) {
  await apiV1(`/api/v1/rides/${rideId}/respond`, {
    method: 'POST',
    body: JSON.stringify({ passengerId, decision }),
  });
  await Promise.all([loadRides(), loadMyRides(), loadChats()]);
  if (state.activeRoom) {
    const updated = state.chats.find((c) => c.roomKey === state.activeRoom);
    if (updated) state.activeThreadMeta = updated;
    renderChatHeader();
  }
}

async function handleRideCardClick(e) {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;

  try {
    if (action === 'rate') {
      await handleRate(Number(btn.dataset.rideId), Number(btn.dataset.userId), Number(btn.dataset.score));
      showToast('Rating saved!', 'success');
      return;
    }

    const rideId = Number(btn.dataset.id);
    const rideObj = state.rides.find((r) => r.id === rideId) || state.myRides.find((r) => r.id === rideId);

    if (action === 'history') {
      const data = await apiV1(`/api/v1/rides/${rideId}/status`);
      const evHtml =
        (data.events || []).length === 0
          ? '<p class="hint-text">No lifecycle events recorded yet.</p>'
          : data.events
              .map(
                (ev) => `
              <div class="timeline-item">
                <strong>${escapeHtml(ev.eventType)}</strong>
                ${ev.toState ? `<span class="badge badge-state">${escapeHtml(ev.toState)}</span>` : ''}
                <span class="hint-text">${new Date(ev.createdAt).toLocaleString()}${ev.actorName ? ' • ' + escapeHtml(ev.actorName) : ''}</span>
              </div>`
              )
              .join('');
      openModal(`Ride ${data.rideRef || '#' + rideId} — Lifecycle History`, evHtml);
      return;
    }

    if (action === 'share') {
      const data = await apiV1(`/api/v1/rides/${rideId}/share`);
      const s = data.summary;
      const text = `AutoShare Ride ${s.rideRef}\nRoute: ${s.source} → ${s.destination}\nDeparture: ${s.departureLabel}\nStatus: ${s.status}\nEst. Fare: ₹${s.estimatedFare}\nCo-riders: ${s.coRiders.join(', ')}`;
      openModal(
        'Share Ride Summary (Privacy-Safe)',
        `<p class="hint-text" style="margin-top:0;">No PINs, passwords, or exact GPS coordinates are included.</p><pre>${escapeHtml(text)}</pre>`,
        text
      );
      return;
    }

    if (action === 'lifecycle') {
      const transition = btn.dataset.transition;
      const data = await apiV1(`/api/v1/rides/${rideId}/${transition}`, { method: 'POST' });
      showToast(`Ride is now ${data.ride.lifecycleState}!${data.ride.ridePin ? ' PIN: ' + data.ride.ridePin : ''}`, 'success');
      await Promise.all([loadRides(), loadMyRides()]);
      return;
    }

    if (action === 'block-user') {
      const uid = Number(btn.dataset.userId);
      if (!window.confirm('Block this user? They will be hidden from your rides and matches.')) return;
      await apiV1('/api/v1/safety/blocks', {
        method: 'POST',
        body: JSON.stringify({ blockedUserId: uid, reason: 'Blocked from ride board' }),
      });
      showToast('User blocked.', 'info');
      await Promise.all([loadRides(), loadProposals()]);
      return;
    }

    if (action === 'report-user') {
      els.reportUserId.value = btn.dataset.userId;
      els.reportRideId.value = rideId || '';
      switchTab('safety');
      els.reportDesc.focus();
      showToast('Report form pre-filled. Add details and submit.', 'info');
      return;
    }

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
        rideObj.pendingRequests.find((r) => r.id === passengerId) || rideObj.members.find((m) => m.id === passengerId);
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
      const res = await apiV1(`/api/v1/rides/${rideId}/join`, { method: 'POST' });
      await Promise.all([loadRides(), loadMyRides(), loadChats()]);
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
      showToast(action === 'accept' ? 'Passenger accepted!' : 'Request declined.', 'success');
    } else if (action === 'accept-fare' || action === 'decline-fare') {
      const agId = Number(btn.dataset.agreementId);
      const verb = action === 'accept-fare' ? 'accept' : 'decline';
      await apiV1(`/api/v1/fare-agreements/${agId}/${verb}`, { method: 'POST' });
      await Promise.all([loadRides(), loadMyRides()]);
      showToast(verb === 'accept' ? 'Updated fare accepted.' : 'Declined updated fare and left ride.', 'info');
    } else if (action === 'leave') {
      if (!window.confirm('Are you sure you want to leave/withdraw from this ride?')) return;
      await apiV1(`/api/v1/rides/${rideId}/cancel`, { method: 'POST' });
      await Promise.all([loadRides(), loadMyRides(), loadChats()]);
      renderChatHeader();
      showToast('Left ride.', 'info');
    } else if (action === 'cancel') {
      if (!window.confirm('Close this ride and remove it from the active board?')) return;
      await apiV1(`/api/v1/rides/${rideId}/cancel`, { method: 'POST' });
      await Promise.all([loadRides(), loadMyRides(), loadChats()]);
      renderChatHeader();
      showToast('Ride cancelled.', 'info');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// --- Event Listeners ---
els.tabLogin.addEventListener('click', () => setAuthMode('login'));
els.tabRegister.addEventListener('click', () => setAuthMode('register'));
els.navTabs.forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

els.modalCloseBtn.addEventListener('click', closeModal);
els.modalOkBtn.addEventListener('click', closeModal);
els.infoModal.addEventListener('click', (e) => {
  if (e.target === els.infoModal) closeModal();
});
els.modalCopyBtn.addEventListener('click', async () => {
  if (!state.modalCopyText) return;
  try {
    await navigator.clipboard.writeText(state.modalCopyText);
    showToast('Summary copied to clipboard!', 'success');
  } catch {
    showToast('Could not copy automatically — select text manually.', 'error');
  }
});

els.authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.authError.classList.add('hidden');
  try {
    const payload = { identifier: els.authIdentifier.value.trim(), password: els.authPassword.value };
    if (state.authMode === 'register') {
      payload.name = els.authName.value.trim();
      const data = await apiV1('/api/v1/auth/register', { method: 'POST', body: JSON.stringify(payload) });
      await showAppView(data.user, data.token);
    } else {
      const data = await apiV1('/api/v1/auth/login', { method: 'POST', body: JSON.stringify(payload) });
      await showAppView(data.user, data.token);
    }
  } catch (err) {
    els.authError.textContent = err.message;
    els.authError.classList.remove('hidden');
  }
});

els.demoLoginBtn.addEventListener('click', async () => {
  els.authError.classList.add('hidden');
  try {
    const data = await apiV1('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'aarav@demo.com', password: 'demo1234' }),
    });
    await showAppView(data.user, data.token);
  } catch (err) {
    els.authError.textContent = err.message;
    els.authError.classList.remove('hidden');
  }
});

els.logoutBtn.addEventListener('click', async () => {
  await api('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
  showAuthView();
});

document.querySelectorAll('.quick-chips').forEach((group) => {
  group.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const input = document.getElementById(group.dataset.target);
    if (input) input.value = chip.dataset.value;
    const prefix = group.dataset.coordPrefix;
    if (prefix === 'pickup' && chip.dataset.lat) {
      els.pickupLat.value = chip.dataset.lat;
      els.pickupLng.value = chip.dataset.lng;
      els.coordsStatus.textContent = `Pickup coords set (${chip.dataset.lat}, ${chip.dataset.lng})`;
    } else if (prefix === 'dest' && chip.dataset.lat) {
      els.destLat.value = chip.dataset.lat;
      els.destLng.value = chip.dataset.lng;
      els.coordsStatus.textContent = `Destination coords set (${chip.dataset.lat}, ${chip.dataset.lng})`;
    }
    updateFarePreview();
    scheduleLoadRides();
  });
});

els.useGpsBtn.addEventListener('click', () => {
  if (!navigator.geolocation) {
    showToast('Geolocation is not supported in this browser.', 'error');
    return;
  }
  els.useGpsBtn.disabled = true;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      els.useGpsBtn.disabled = false;
      els.pickupLat.value = pos.coords.latitude.toFixed(5);
      els.pickupLng.value = pos.coords.longitude.toFixed(5);
      els.coordsStatus.textContent = 'Pickup GPS coordinates captured!';
      updateFarePreview();
      showToast('Pickup GPS coordinates added!', 'success');
    },
    () => {
      els.useGpsBtn.disabled = false;
      showToast('Could not read GPS location. Select a hub chip instead.', 'error');
    }
  );
});

els.swapBtn.addEventListener('click', () => {
  const prevSource = els.sourceInput.value;
  els.sourceInput.value = els.destinationInput.value;
  els.destinationInput.value = prevSource;
  const pLat = els.pickupLat.value;
  const pLng = els.pickupLng.value;
  els.pickupLat.value = els.destLat.value;
  els.pickupLng.value = els.destLng.value;
  els.destLat.value = pLat;
  els.destLng.value = pLng;
  updateFarePreview();
  loadRides();
});

els.sourceInput.addEventListener('input', scheduleLoadRides);
els.destinationInput.addEventListener('input', scheduleLoadRides);
[els.pickupLat, els.pickupLng, els.destLat, els.destLng, els.fareInput, els.splitModeSelect].forEach((el) =>
  el.addEventListener('input', updateFarePreview)
);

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

els.estimateFareBtn.addEventListener('click', async () => {
  try {
    const pLat = Number(els.pickupLat.value);
    const pLng = Number(els.pickupLng.value);
    const dLat = Number(els.destLat.value);
    const dLng = Number(els.destLng.value);
    const hasCoords =
      els.pickupLat.value !== '' &&
      els.pickupLng.value !== '' &&
      els.destLat.value !== '' &&
      els.destLng.value !== '' &&
      Number.isFinite(pLat) &&
      Number.isFinite(dLat);
    const distKm = hasCoords ? haversineClientKm(pLat, pLng, dLat, dLng) * 1.28 : 4;
    const passengers = Array.from({ length: state.maxFellows }, (_, i) => ({
      userId: i + 1,
      name: `Passenger ${i + 1}`,
      distanceKm: Number((distKm * (1 - i * 0.1)).toFixed(2)),
    }));
    const data = await apiV1('/api/v1/fare/estimate', {
      method: 'POST',
      body: JSON.stringify({
        distanceKm: distKm,
        totalFare: Number(els.fareInput.value) || undefined,
        mode: els.splitModeSelect.value,
        passengers,
      }),
    });
    const sp = data.split;
    const sharesText = sp.shares
      .map((s) => `${s.name}: ₹${s.amount.toFixed(2)}${sp.mode === 'distance' ? ` (${s.distanceKm} km)` : ''}`)
      .join('\n');
    openModal(
      'Transparent Fare Breakdown',
      `<pre>Mode: ${sp.mode.toUpperCase()}\nBase + Total: ₹${sp.totalFare.toFixed(2)}\nWaiting Charge: ₹${sp.waitingCharge.toFixed(2)}\nExtra Charges: ₹${sp.extraCharges.toFixed(2)}\nReconciled Exact Sum: ${sp.reconciled ? 'YES ✓' : 'NO'}\n\n${escapeHtml(sharesText)}</pre>`
    );
  } catch (err) {
    showToast(err.message, 'error');
  }
});

els.rideForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.rideError.classList.add('hidden');
  els.postRideBtn.disabled = true;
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

    const offsetMins = Number(els.departureSelect.selectedOptions[0]?.dataset.offset || 0);
    const body = {
      source: els.sourceInput.value.trim(),
      destination: els.destinationInput.value.trim(),
      maxFellows: state.maxFellows,
      estimatedFare: Number(els.fareInput.value),
      departureLabel: els.departureSelect.value,
      departureTime: Date.now() + offsetMins * 60_000,
      splitMode: els.splitModeSelect.value,
      durationMinutes,
      note: els.noteInput.value.trim(),
    };
    if (els.pickupLat.value !== '' && els.pickupLng.value !== '') {
      body.pickupLat = Number(els.pickupLat.value);
      body.pickupLng = Number(els.pickupLng.value);
    }
    if (els.destLat.value !== '' && els.destLng.value !== '') {
      body.destLat = Number(els.destLat.value);
      body.destLng = Number(els.destLng.value);
    }

    const res = await apiV1('/api/v1/rides/request', { method: 'POST', body: JSON.stringify(body) });
    const matchCount = res.matches?.length || 0;
    showToast(
      matchCount > 0
        ? `Ride ${res.ride.rideRef} posted — ${matchCount} smart match(es) found!`
        : `Ride ${res.ride.rideRef} posted and searching for matches!`,
      'success'
    );
    els.noteInput.value = '';
    els.sourceInput.value = '';
    els.destinationInput.value = '';
    els.pickupLat.value = '';
    els.pickupLng.value = '';
    els.destLat.value = '';
    els.destLng.value = '';
    await Promise.all([loadRides(), loadProposals(), loadMyRides()]);
  } catch (err) {
    els.rideError.textContent = err.message;
    els.rideError.classList.remove('hidden');
  } finally {
    els.postRideBtn.disabled = false;
  }
});

els.proposalsList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-proposal-action]');
  if (!btn) return;
  try {
    const id = Number(btn.dataset.proposalId);
    const action = btn.dataset.proposalAction;
    const res = await apiV1(`/api/v1/matches/${id}/${action}`, { method: 'POST' });
    showToast(
      res.confirmed
        ? `Group confirmed! Ride ${res.rideRef} is ready (check My Rides for PIN).`
        : action === 'accept'
        ? 'Match accepted! Waiting for co-riders to confirm.'
        : 'Match rejected.',
      'success'
    );
    await Promise.all([loadProposals(), loadRides(), loadMyRides()]);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

els.refreshMatchesBtn.addEventListener('click', () => loadProposals().catch((e) => showToast(e.message, 'error')));
els.refreshMyRidesBtn.addEventListener('click', () => loadMyRides().catch((e) => showToast(e.message, 'error')));

els.ridesList.addEventListener('click', handleRideCardClick);
els.myRidesList.addEventListener('click', handleRideCardClick);

// Safety tab handlers
els.otpRequestForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const phone = els.verifyPhoneInput.value.trim();
    await apiV1('/api/v1/auth/phone/request-otp', { method: 'POST', body: JSON.stringify({ phone }) });
    showToast('Verification challenge generated! (Connect an SMS provider to deliver OTPs in production.)', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

els.otpVerifyForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await apiV1('/api/v1/auth/phone/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ phone: els.verifyPhoneInput.value.trim(), otp: els.verifyOtpInput.value.trim() }),
    });
    showToast('Phone number verified!', 'success');
    els.verifyOtpInput.value = '';
    await loadSafetyData();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

els.ecForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await apiV1('/api/v1/safety/emergency-contacts', {
      method: 'POST',
      body: JSON.stringify({
        name: els.ecName.value.trim(),
        phone: els.ecPhone.value.trim(),
        relation: els.ecRelation.value.trim() || 'Family',
      }),
    });
    els.ecName.value = '';
    els.ecPhone.value = '';
    showToast('Emergency contact added!', 'success');
    await loadSafetyData();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

els.ecList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-ec-delete]');
  if (!btn) return;
  try {
    await apiV1(`/api/v1/safety/emergency-contacts/${btn.dataset.ecDelete}`, { method: 'DELETE' });
    showToast('Emergency contact removed.', 'info');
    await loadSafetyData();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

els.blockedList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-unblock-id]');
  if (!btn) return;
  try {
    await apiV1(`/api/v1/safety/blocks/${btn.dataset.unblockId}`, { method: 'DELETE' });
    showToast('User unblocked.', 'success');
    await Promise.all([loadSafetyData(), loadRides()]);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

els.reportForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await apiV1('/api/v1/safety/reports', {
      method: 'POST',
      body: JSON.stringify({
        reportedUserId: Number(els.reportUserId.value),
        rideId: els.reportRideId.value ? Number(els.reportRideId.value) : null,
        category: els.reportCategory.value,
        description: els.reportDesc.value.trim(),
      }),
    });
    els.reportForm.reset();
    showToast('Safety report submitted. Thank you for helping keep AutoShare safe.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Chat listeners
els.chatThreads.addEventListener('click', async (e) => {
  const item = e.target.closest('.thread-item[data-room]');
  if (!item) return;
  await openPrivateChat(item.dataset.room);
});

els.chatActiveHeader.addEventListener('click', async (e) => {
  const rateBtn = e.target.closest('button[data-action="rate"]');
  if (rateBtn) {
    try {
      await handleRate(Number(rateBtn.dataset.rideId), Number(rateBtn.dataset.userId), Number(rateBtn.dataset.score));
      showToast('Rating saved!', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
    return;
  }
  const actionBtn = e.target.closest('button[data-chat-action]');
  if (actionBtn) {
    try {
      await handleRespond(Number(actionBtn.dataset.rideId), Number(actionBtn.dataset.passengerId), actionBtn.dataset.chatAction);
      showToast(actionBtn.dataset.chatAction === 'accept' ? 'Passenger accepted!' : 'Request declined.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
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
    // Error shown in #chat-error
  }
});

// Only poll API if neither WebSocket nor SSE is live
setInterval(async () => {
  if (!state.user || state.liveTransport) return;
  try {
    await Promise.all([loadChats(), loadProposals()]);
    if (state.activeRoom) await loadMessages(state.activeRoom);
  } catch {
    // ignore transient poll errors
  }
}, 5000);

// --- Bootstrap ---
(async function init() {
  try {
    const data = await apiV1('/api/v1/auth/me');
    await showAppView(data.user);
  } catch {
    showAuthView();
  }
})();
