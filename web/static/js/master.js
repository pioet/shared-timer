import { TimerCore, TIMER_STATUS } from './timer-core.js';
import { AudioEngine } from './audio.js';
import { SyncClient } from './sync.js';
import {
  generateRandomHex,
  loadMasterRecord,
  saveMasterRecord,
  removeMasterRecord,
} from './storage.js';
import {
  formatTimeMs,
  formatDurationShort,
  computeProgressPct,
  initTheme,
  initFullscreen,
  copyToClipboard,
  showToast,
  registerServiceWorker,
  escapeHtml,
} from './ui-common.js';

initTheme(document.getElementById('theme-toggle'));
initFullscreen(document.getElementById('fullscreen-btn'));
registerServiceWorker();

// Parse timer ID from /m/{id} and optional #token=... from URL fragment
const pathParts = window.location.pathname.split('/').filter(Boolean);
const timerId = decodeURIComponent(pathParts[1] || '');
const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
const hashToken = hashParams.get('token') || '';

const savedRecord = loadMasterRecord(timerId);
let masterToken = hashToken || savedRecord?.masterToken || '';
if (!masterToken) {
  masterToken = generateRandomHex(16);
}

const audio = new AudioEngine({ volume: 0.75, muted: false });
const timer = new TimerCore({
  id: timerId,
  name: savedRecord?.state?.name || 'Untitled Timer',
  durationMs: savedRecord?.state?.durationMs || 5 * 60 * 1000,
  reminders: savedRecord?.state?.reminders ?? [60 * 1000],
  isPublic: savedRecord?.state?.isPublic ?? true,
});

if (savedRecord?.state) {
  timer.hydrate(savedRecord.state);
}

function persistLocal() {
  saveMasterRecord(timerId, {
    masterToken,
    state: timer.toPersistedState(),
  });
}
persistLocal();

// DOM elements
const stageEl = document.getElementById('timer-stage');
const nameInput = document.getElementById('timer-name-input');
const digitsEl = document.getElementById('timer-digits');
const progressFill = document.getElementById('progress-fill');
const statusBadge = document.getElementById('timer-status-badge');
const connBadge = document.getElementById('conn-status-badge');
const connText = document.getElementById('conn-status-text');
const metaDuration = document.getElementById('meta-duration');
const metaReminders = document.getElementById('meta-reminders');
const metaObservers = document.getElementById('meta-observers');

const btnPrimary = document.getElementById('btn-primary');
const btnReset = document.getElementById('btn-reset');

const settingsPanel = document.getElementById('settings-panel');
const setMinInput = document.getElementById('set-min');
const setSecInput = document.getElementById('set-sec');
const applyDurationBtn = document.getElementById('apply-duration-btn');
const remMinInput = document.getElementById('rem-min');
const remSecInput = document.getElementById('rem-sec');
const addRemBtn = document.getElementById('add-rem-btn');
const reminderChipsEl = document.getElementById('reminder-chips');
const publicToggle = document.getElementById('public-toggle');
const deleteTimerBtn = document.getElementById('delete-timer-btn');

const copyObserverBtn = document.getElementById('copy-observer-btn');
const copyMasterBtn = document.getElementById('copy-master-btn');

const authErrorBanner = document.getElementById('auth-error-banner');
const authErrorText = document.getElementById('auth-error-text');
const fallbackObserverLink = document.getElementById('fallback-observer-link');
const offlineBanner = document.getElementById('offline-banner');
const audioBlockedBanner = document.getElementById('audio-blocked-banner');
const unlockAudioBtn = document.getElementById('unlock-audio-btn');

// Share URLs
const observerUrl = `${window.location.origin}/o/${encodeURIComponent(timerId)}`;
const masterUrl = `${window.location.origin}/m/${encodeURIComponent(timerId)}#token=${encodeURIComponent(masterToken)}`;
fallbackObserverLink.href = observerUrl;

copyObserverBtn.addEventListener('click', () => copyToClipboard(observerUrl, 'Observer link copied'));
copyMasterBtn.addEventListener('click', () => copyToClipboard(masterUrl, 'Master link copied'));

// Sync client (completely decoupled from TimerCore)
const sync = new SyncClient({
  role: 'master',
  timerId,
  masterToken,
  getSnapshot: (offsetMs) => timer.getSnapshot(offsetMs),
});

let observerCount = 0;

sync.on('wsState', (wsState) => {
  if (wsState === 'CONNECTED') {
    connBadge.setAttribute('data-conn-status', 'ONLINE');
    connText.textContent = 'ONLINE';
    offlineBanner.hidden = true;
  } else if (wsState === 'RECONNECTING' || wsState === 'CONNECTING') {
    connBadge.setAttribute('data-conn-status', 'STALE');
    connText.textContent = wsState;
    offlineBanner.hidden = wsState === 'CONNECTING';
  } else {
    connBadge.setAttribute('data-conn-status', 'OFFLINE');
    connText.textContent = 'OFFLINE';
    offlineBanner.hidden = false;
  }
});

sync.on('registered', (msg) => {
  authErrorBanner.hidden = true;
  if (typeof msg.observerCount === 'number') {
    observerCount = msg.observerCount;
    metaObservers.textContent = `${observerCount} watching`;
  }
});

sync.on('presence', (msg) => {
  if (typeof msg.observerCount === 'number') {
    observerCount = msg.observerCount;
    metaObservers.textContent = `${observerCount} watching`;
  }
});

sync.on('error', (msg) => {
  if (msg.code === 'forbidden') {
    authErrorText.textContent = 'Invalid Master token.';
    authErrorBanner.hidden = false;
  }
});

// Wire TimerCore events -> Audio + Persistence + Immediate Sync
timer.on('start', () => {
  audio.playStart();
  updateAudioBanner();
});

timer.on('reminder', () => {
  audio.playReminder();
  updateAudioBanner();
});

timer.on('overtime', () => {
  audio.startOvertimeAlarm();
  updateAudioBanner();
});

timer.on('stopAlarm', () => {
  audio.stopOvertimeAlarm();
});

timer.on('stateChange', () => {
  persistLocal();
  sync.pushState();
  renderAll();
});

timer.on('tick', (snap) => {
  renderDigits(snap);
});

function updateAudioBanner() {
  audioBlockedBanner.hidden = !audio.isBlocked();
}

audio.onStateChange(() => updateAudioBanner());

unlockAudioBtn.addEventListener('click', async () => {
  await audio.unlock();
  updateAudioBanner();
});

// Primary Timer Controls
async function handlePrimaryAction() {
  await audio.unlock();
  if (timer.status === TIMER_STATUS.READY) {
    timer.start();
  } else if (timer.status === TIMER_STATUS.PAUSED) {
    timer.resume();
  } else {
    timer.pause();
  }
}

btnPrimary.addEventListener('click', handlePrimaryAction);

btnReset.addEventListener('click', async () => {
  await audio.unlock();
  timer.reset();
});

// Inline rename
nameInput.addEventListener('change', () => {
  timer.configure({ name: nameInput.value });
});
nameInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    nameInput.blur();
  }
});

// Duration editor (only active in READY state)
applyDurationBtn.addEventListener('click', () => {
  const m = Math.max(0, Number(setMinInput.value) || 0);
  const s = Math.max(0, Number(setSecInput.value) || 0);
  const ms = Math.max(1000, Math.round((m * 60 + s) * 1000));
  timer.configure({ durationMs: ms });
});

document.querySelectorAll('.duration-preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    const sec = Number(btn.dataset.sec) || 300;
    setMinInput.value = String(Math.floor(sec / 60));
    setSecInput.value = String(sec % 60);
    timer.configure({ durationMs: sec * 1000 });
  });
});

// Reminder editor (only active in READY state)
addRemBtn.addEventListener('click', () => {
  const m = Math.max(0, Number(remMinInput.value) || 0);
  const s = Math.max(0, Number(remSecInput.value) || 0);
  const ms = Math.round((m * 60 + s) * 1000);
  if (ms <= 0 || ms >= timer.durationMs) {
    showToast('Reminder must be between 0 and duration');
    return;
  }
  timer.configure({ reminders: [...timer.reminders, ms] });
});

publicToggle.addEventListener('change', () => {
  timer.configure({ isPublic: publicToggle.checked });
});

deleteTimerBtn.addEventListener('click', async () => {
  if (!window.confirm('Delete this timer?')) return;
  audio.stopOvertimeAlarm();
  sync.deleteTimer();
  try {
    await fetch(`/api/timers/${encodeURIComponent(timerId)}`, {
      method: 'DELETE',
      headers: { 'X-Master-Token': masterToken },
    });
  } catch {
    // offline delete is fine locally
  }
  removeMasterRecord(timerId);
  window.location.href = '/';
});

// Keyboard shortcuts:
// - When overtime alarm is ringing, ANY key stops the alarm and pauses (or resets on R)
// - Otherwise: Space = start/pause/resume, R = reset, F = fullscreen
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

window.addEventListener('keydown', (ev) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (MODIFIER_KEYS.has(ev.key)) return;

  if (timer.isAlarmActive()) {
    ev.preventDefault();
    if (ev.key === 'r' || ev.key === 'R') {
      timer.reset();
    } else {
      timer.pause();
    }
    return;
  }

  if (ev.code === 'Space') {
    ev.preventDefault();
    handlePrimaryAction();
  } else if (ev.key === 'r' || ev.key === 'R') {
    ev.preventDefault();
    timer.reset();
  } else if (ev.key === 'f' || ev.key === 'F') {
    ev.preventDefault();
    document.getElementById('fullscreen-btn')?.click();
  }
});

// Render functions
function renderDigits(snap) {
  const phase = timer.getPhase();
  stageEl.setAttribute('data-phase', phase);
  const formatted = formatTimeMs(snap.remainingMs);
  digitsEl.textContent = formatted;
  progressFill.style.width = `${computeProgressPct(snap.durationMs, snap.remainingMs).toFixed(2)}%`;
  document.title = `${formatted} · ${snap.name}`;
}

function renderControls() {
  statusBadge.setAttribute('data-timer-status', timer.status);
  statusBadge.textContent = timer.status;

  if (timer.status === TIMER_STATUS.READY) {
    btnPrimary.textContent = 'Start';
  } else if (timer.status === TIMER_STATUS.PAUSED) {
    btnPrimary.textContent = 'Resume';
  } else {
    btnPrimary.textContent = 'Pause';
  }

  // Parameters panel is ONLY visible in initial/reset (READY) state
  settingsPanel.hidden = timer.status !== TIMER_STATUS.READY;
}

function renderSettings() {
  if (document.activeElement !== nameInput) {
    nameInput.value = timer.name;
  }
  const totalSec = Math.round(timer.durationMs / 1000);
  if (document.activeElement !== setMinInput && document.activeElement !== setSecInput) {
    setMinInput.value = String(Math.floor(totalSec / 60));
    setSecInput.value = String(totalSec % 60);
  }
  publicToggle.checked = timer.isPublic;

  metaDuration.textContent = formatTimeMs(timer.durationMs);
  metaReminders.textContent =
    timer.reminders.length > 0
      ? `Remind: ${timer.reminders.map(formatDurationShort).join(', ')}`
      : 'No reminders';

  reminderChipsEl.innerHTML = timer.reminders
    .map(
      (ms) => `
        <span class="chip">
          ${escapeHtml(formatDurationShort(ms))}
          <button type="button" class="chip-remove" data-rem-ms="${ms}" aria-label="Remove">&times;</button>
        </span>
      `
    )
    .join('');

  reminderChipsEl.querySelectorAll('[data-rem-ms]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = Number(btn.dataset.remMs);
      timer.configure({ reminders: timer.reminders.filter((r) => r !== target) });
    });
  });
}

function renderAll() {
  renderDigits(timer.getSnapshot());
  renderControls();
  renderSettings();
}

// High-precision loop (rAF when visible + 250ms fallback interval for background tabs)
function loop() {
  timer.tick();
  window.requestAnimationFrame(loop);
}
window.requestAnimationFrame(loop);

window.setInterval(() => {
  if (timer.isRunningLike()) {
    timer.tick();
  }
}, 250);

// Immediate recovery when returning from a throttled background tab
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    timer.tick();
    persistLocal();
    if (sync.getWsState() === 'CONNECTED') {
      sync.sendHeartbeat();
    }
    updateAudioBanner();
  }
});

window.addEventListener('beforeunload', () => {
  persistLocal();
});

renderAll();
sync.connect();
