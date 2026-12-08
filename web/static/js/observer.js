import {
  SyncClient,
  STALE_THRESHOLD_MS,
  OFFLINE_THRESHOLD_MS,
  projectRemainingMs,
} from './sync.js';
import {
  formatTimeMs,
  formatDurationShort,
  formatRelativeAge,
  computePhase,
  computeProgressPct,
  initTheme,
  initFullscreen,
  registerServiceWorker,
} from './ui-common.js';

initTheme(document.getElementById('theme-toggle'));
initFullscreen(document.getElementById('fullscreen-btn'));
registerServiceWorker();

const pathParts = window.location.pathname.split('/').filter(Boolean);
const timerId = decodeURIComponent(pathParts[1] || '');

// DOM elements
const stageEl = document.getElementById('timer-stage');
const titleEl = document.getElementById('timer-title');
const digitsEl = document.getElementById('timer-digits');
const progressFill = document.getElementById('progress-fill');
const statusBadge = document.getElementById('timer-status-badge');
const connBadge = document.getElementById('conn-status-badge');
const connText = document.getElementById('conn-status-text');
const estimatedBadge = document.getElementById('estimated-badge');
const metaDuration = document.getElementById('meta-duration');
const metaReminders = document.getElementById('meta-reminders');
const metaLastSync = document.getElementById('meta-last-sync');

const notFoundBanner = document.getElementById('not-found-banner');
const deletedBanner = document.getElementById('deleted-banner');
const estimatedBanner = document.getElementById('estimated-banner');
const estimatedText = document.getElementById('estimated-text');

// State
let currentState = null;
let serverConnStatus = 'OFFLINE';
let lastConfirmedPerfMs = null;
let lastConfirmedWallMs = null;
let wsState = 'CONNECTING';

function isNewerOrEqual(incoming, cur) {
  if (!cur) return true;
  if (incoming.roundId > cur.roundId) return true;
  if (incoming.roundId < cur.roundId) return false;
  return incoming.version >= cur.version;
}

const sync = new SyncClient({
  role: 'observer',
  timerId,
});

sync.on('wsState', (next) => {
  wsState = next;
  renderConnection();
});

sync.on('state', (msg) => {
  if (!msg.timer || !msg.timer.state) return;
  const view = msg.timer;
  const incoming = view.state;

  notFoundBanner.hidden = true;
  deletedBanner.hidden = true;

  if (isNewerOrEqual(incoming, currentState)) {
    currentState = incoming;
  }

  serverConnStatus = view.connectionStatus || 'ONLINE';
  if (serverConnStatus === 'ONLINE') {
    lastConfirmedPerfMs = performance.now();
    lastConfirmedWallMs = Date.now();
  } else if (view.lastHeartbeatAt && !lastConfirmedWallMs) {
    lastConfirmedWallMs = view.lastHeartbeatAt;
    const age = Math.max(0, Date.now() + sync.getClockOffsetMs() - view.lastHeartbeatAt);
    lastConfirmedPerfMs = performance.now() - age;
  }

  renderMeta();
  renderConnection();
});

sync.on('presence', (msg) => {
  if (msg.connectionStatus) {
    serverConnStatus = msg.connectionStatus;
    if (serverConnStatus === 'ONLINE') {
      lastConfirmedPerfMs = performance.now();
      lastConfirmedWallMs = Date.now();
    }
    renderConnection();
  }
});

sync.on('notFound', () => {
  if (!currentState) {
    notFoundBanner.hidden = false;
    titleEl.textContent = `Timer ${timerId}`;
  }
});

sync.on('deleted', () => {
  deletedBanner.hidden = false;
});

function computeEffectiveConnStatus() {
  if (!currentState) {
    return wsState === 'CONNECTED' ? 'OFFLINE' : wsState === 'OFFLINE' ? 'OFFLINE' : 'STALE';
  }

  let localStatus = 'ONLINE';
  if (lastConfirmedPerfMs === null) {
    localStatus = serverConnStatus;
  } else {
    const ageMs = performance.now() - lastConfirmedPerfMs;
    if (ageMs > OFFLINE_THRESHOLD_MS) {
      localStatus = 'OFFLINE';
    } else if (ageMs > STALE_THRESHOLD_MS) {
      localStatus = 'STALE';
    }
  }

  const rank = { ONLINE: 0, STALE: 1, OFFLINE: 2 };
  const wsRank = wsState === 'CONNECTED' ? 0 : wsState === 'OFFLINE' ? 2 : 1;
  const worst = Math.max(rank[serverConnStatus] ?? 2, rank[localStatus] ?? 2, wsRank);
  return worst === 0 ? 'ONLINE' : worst === 1 ? 'STALE' : 'OFFLINE';
}

function renderConnection() {
  const effective = computeEffectiveConnStatus();
  connBadge.setAttribute('data-conn-status', effective);
  connText.textContent = !currentState && wsState === 'CONNECTING' ? 'CONNECTING' : effective;

  const isRunningLike =
    currentState && (currentState.status === 'RUNNING' || currentState.status === 'OVERTIME');
  const isEstimated = Boolean(isRunningLike && effective !== 'ONLINE');

  estimatedBadge.hidden = !isEstimated;

  if (currentState && effective !== 'ONLINE') {
    estimatedBanner.hidden = false;
    if (wsState !== 'CONNECTED') {
      estimatedText.textContent = isEstimated ? 'Disconnected — estimated.' : 'Disconnected.';
    } else if (effective === 'STALE') {
      estimatedText.textContent = isEstimated ? 'Master stale (>10s) — estimated.' : 'Master stale (>10s).';
    } else {
      estimatedText.textContent = isEstimated ? 'Master offline (>20s) — estimated.' : 'Master offline (>20s).';
    }
  } else {
    estimatedBanner.hidden = true;
  }

  if (lastConfirmedPerfMs !== null) {
    const ageMs = performance.now() - lastConfirmedPerfMs;
    metaLastSync.textContent = `Synced: ${formatRelativeAge(ageMs)}`;
  } else {
    metaLastSync.textContent = 'Synced: —';
  }
}

function renderMeta() {
  if (!currentState) return;
  titleEl.textContent = currentState.name;
  metaDuration.textContent = `Duration: ${formatTimeMs(currentState.durationMs)}`;
  metaReminders.textContent =
    currentState.reminders && currentState.reminders.length > 0
      ? `Remind at: ${currentState.reminders.map((ms) => `${formatDurationShort(ms)} left`).join(', ')}`
      : 'No reminders';
}

function tickDisplay() {
  if (currentState) {
    const rem = projectRemainingMs(currentState, sync.getClockOffsetMs(), Date.now());
    const effectiveStatus =
      currentState.status === 'RUNNING' && rem <= 0 ? 'OVERTIME' : currentState.status;
    const phase = computePhase(currentState, rem);

    stageEl.setAttribute('data-phase', phase);
    const formatted = formatTimeMs(rem);
    digitsEl.textContent = formatted;
    progressFill.style.width = `${computeProgressPct(currentState.durationMs, rem).toFixed(2)}%`;

    statusBadge.setAttribute('data-timer-status', effectiveStatus);
    statusBadge.textContent = effectiveStatus;
    document.title = `${formatted} · ${currentState.name}`;
  }
  window.requestAnimationFrame(tickDisplay);
}

window.requestAnimationFrame(tickDisplay);
window.setInterval(renderConnection, 1000);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    renderConnection();
  }
});

sync.connect();
