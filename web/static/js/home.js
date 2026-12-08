import { SyncClient, projectRemainingMs } from './sync.js';
import {
  generateRandomHex,
  saveMasterRecord,
  listMasterTimers,
  removeMasterRecord,
} from './storage.js';
import {
  formatTimeMs,
  computePhase,
  computeProgressPct,
  initTheme,
  registerServiceWorker,
  escapeHtml,
} from './ui-common.js';

initTheme(document.getElementById('theme-toggle'));
registerServiceWorker();

const form = document.getElementById('create-form');
const nameInput = document.getElementById('timer-name');
const minInput = document.getElementById('duration-min');
const secInput = document.getElementById('duration-sec');
const remInput = document.getElementById('reminder-min');
const publicCheckbox = document.getElementById('is-public');
const createBtn = document.getElementById('create-btn');

const lobbyConnBadge = document.getElementById('lobby-conn-badge');
const lobbyConnText = document.getElementById('lobby-conn-text');
const publicGrid = document.getElementById('public-timers-grid');
const publicEmpty = document.getElementById('public-empty');
const publicCount = document.getElementById('public-count');
const myTimersSection = document.getElementById('my-timers-section');
const myTimersList = document.getElementById('my-timers-list');

// Presets
document.querySelectorAll('.preset-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    minInput.value = btn.dataset.min;
    secInput.value = '0';
    remInput.value = btn.dataset.rem;
  });
});

// Create timer
form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  createBtn.disabled = true;

  const name = nameInput.value.trim() || 'Untitled Timer';
  const mins = Math.max(0, Number(minInput.value) || 0);
  const secs = Math.max(0, Number(secInput.value) || 0);
  const durationMs = Math.max(1000, Math.round((mins * 60 + secs) * 1000));

  const remMin = Number(remInput.value);
  const reminders = Number.isFinite(remMin) && remMin > 0 && remMin * 60000 < durationMs
    ? [Math.round(remMin * 60000)]
    : [];
  const isPublic = publicCheckbox.checked;

  let id = '';
  let masterToken = '';

  try {
    const res = await fetch('/api/timers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, durationMs, reminders, isPublic }),
    });
    if (res.ok) {
      const data = await res.json();
      id = data.timer.state.id;
      masterToken = data.masterToken;
    }
  } catch {
    // Offline fallback: Master can be created 100% locally and will auto-register when online.
  }

  if (!id) {
    id = generateRandomHex(5);
    masterToken = generateRandomHex(16);
  }

  saveMasterRecord(id, {
    masterToken,
    state: {
      id,
      name,
      durationMs,
      reminders,
      isPublic,
      status: 'READY',
      roundId: 1,
      version: 1,
      elapsedMs: 0,
      triggeredReminders: [],
      overtimeTriggered: false,
      savedAtWallMs: Date.now(),
    },
  });

  window.location.href = `/m/${encodeURIComponent(id)}#token=${encodeURIComponent(masterToken)}`;
});

// Local Master timers list
function renderMyTimers() {
  const mine = listMasterTimers();
  if (mine.length === 0) {
    myTimersSection.hidden = true;
    return;
  }
  myTimersSection.hidden = false;
  myTimersList.innerHTML = mine
    .map(
      (item) => `
      <span class="chip">
        <a href="/m/${encodeURIComponent(item.id)}" style="font-weight: 500;">${escapeHtml(item.name)}</a>
        <button type="button" class="chip-remove" data-remove-id="${escapeHtml(item.id)}" title="Remove from local list">&times;</button>
      </span>
    `
    )
    .join('');

  myTimersList.querySelectorAll('[data-remove-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      removeMasterRecord(btn.dataset.removeId);
      renderMyTimers();
    });
  });
}
renderMyTimers();

// Public timers live lobby
const timersMap = new Map(); // id -> TimerView
const sync = new SyncClient({ role: 'lobby' });

sync.on('wsState', (wsState) => {
  if (wsState === 'CONNECTED') {
    lobbyConnBadge.setAttribute('data-conn-status', 'ONLINE');
    lobbyConnText.textContent = 'LIVE';
  } else if (wsState === 'RECONNECTING' || wsState === 'CONNECTING') {
    lobbyConnBadge.setAttribute('data-conn-status', 'STALE');
    lobbyConnText.textContent = wsState;
  } else {
    lobbyConnBadge.setAttribute('data-conn-status', 'OFFLINE');
    lobbyConnText.textContent = 'OFFLINE';
  }
});

sync.on('lobbySnapshot', (msg) => {
  timersMap.clear();
  for (const t of msg.timers || []) {
    timersMap.set(t.state.id, t);
  }
  renderGrid();
});

sync.on('state', (msg) => {
  if (msg.timer && msg.timer.state) {
    timersMap.set(msg.timer.state.id, msg.timer);
    renderGrid();
  }
});

sync.on('presence', (msg) => {
  const existing = timersMap.get(msg.id);
  if (!existing) return;
  if (msg.connectionStatus) existing.connectionStatus = msg.connectionStatus;
  if (msg.lastHeartbeatAt) existing.lastHeartbeatAt = msg.lastHeartbeatAt;
  if (typeof msg.observerCount === 'number') existing.observerCount = msg.observerCount;
  renderGrid();
});

sync.on('deleted', (msg) => {
  if (timersMap.delete(msg.id)) {
    renderGrid();
  }
});

function renderGrid() {
  const list = Array.from(timersMap.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  publicCount.textContent = `${list.length} ${list.length === 1 ? 'timer' : 'timers'}`;
  publicEmpty.hidden = list.length > 0;
  publicGrid.hidden = list.length === 0;

  if (list.length === 0) {
    publicGrid.innerHTML = '';
    return;
  }

  const offset = sync.getClockOffsetMs();
  const now = Date.now();

  publicGrid.innerHTML = list
    .map((view) => {
      const st = view.state;
      const rem = projectRemainingMs(st, offset, now);
      const phase = computePhase(st, rem);
      const pct = computeProgressPct(st.durationMs, rem);
      const effectiveStatus = st.status === 'RUNNING' && rem <= 0 ? 'OVERTIME' : st.status;
      const estimated = view.connectionStatus !== 'ONLINE' && (st.status === 'RUNNING' || st.status === 'OVERTIME');

      return `
        <a class="timer-card" href="/o/${encodeURIComponent(st.id)}" data-timer-id="${escapeHtml(st.id)}" data-phase="${phase}">
          <div class="timer-card-top">
            <div class="timer-card-name">${escapeHtml(st.name)}</div>
            <span class="badge" data-conn-status="${view.connectionStatus}">
              <span class="badge-dot"></span>${view.connectionStatus}
            </span>
          </div>
          <div class="timer-card-digits" data-digits>${formatTimeMs(rem)}</div>
          <div class="progress-track">
            <div class="progress-fill" data-progress style="width: ${pct.toFixed(2)}%;"></div>
          </div>
          <div class="timer-card-footer">
            <div class="badge-row">
              <span class="badge" data-timer-status="${effectiveStatus}" data-status-badge>${effectiveStatus}</span>
              ${estimated ? '<span class="badge badge-estimated">EST</span>' : ''}
            </div>
            <span class="mono">${view.observerCount} watching</span>
          </div>
        </a>
      `;
    })
    .join('');
}

// Smooth local projection loop for running cards without re-creating DOM nodes
function tickCards() {
  const offset = sync.getClockOffsetMs();
  const now = Date.now();
  for (const [id, view] of timersMap.entries()) {
    const st = view.state;
    if (st.status !== 'RUNNING' && st.status !== 'OVERTIME') continue;
    const card = publicGrid.querySelector(`[data-timer-id="${CSS.escape(id)}"]`);
    if (!card) continue;
    const rem = projectRemainingMs(st, offset, now);
    const phase = computePhase(st, rem);
    const pct = computeProgressPct(st.durationMs, rem);
    const effectiveStatus = st.status === 'RUNNING' && rem <= 0 ? 'OVERTIME' : st.status;

    card.setAttribute('data-phase', phase);
    const digitsEl = card.querySelector('[data-digits]');
    const progEl = card.querySelector('[data-progress]');
    const badgeEl = card.querySelector('[data-status-badge]');
    if (digitsEl) digitsEl.textContent = formatTimeMs(rem);
    if (progEl) progEl.style.width = `${pct.toFixed(2)}%`;
    if (badgeEl) {
      badgeEl.setAttribute('data-timer-status', effectiveStatus);
      badgeEl.textContent = effectiveStatus;
    }
  }
}

window.setInterval(tickCards, 200);
sync.connect();
