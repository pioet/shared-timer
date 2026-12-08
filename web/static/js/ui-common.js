/**
 * Shared UI utilities: formatting, theme, fullscreen, clipboard toast, SW registration.
 */

import { loadPrefs, savePrefs } from './storage.js';

/**
 * Formats remaining milliseconds as MM:SS (or HH:MM:SS if >= 1 hour).
 * For overtime (ms < 0), formats with leading "+" (e.g. "+00:05").
 * Uses ceiling for positive countdown so 00:01 stays 00:01 until 00:00.
 */
export function formatTimeMs(ms) {
  const isOvertime = ms < 0;
  const absMs = Math.abs(ms);
  const totalSeconds = isOvertime
    ? Math.floor(absMs / 1000)
    : Math.ceil(absMs / 1000);

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const pad = (n) => String(n).padStart(2, '0');
  const core = hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;

  return isOvertime ? `+${core}` : core;
}

/**
 * Formats a short duration (e.g. 60000 -> "1m", 90000 -> "1m 30s", 30000 -> "30s").
 */
export function formatDurationShort(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m > 0 && s > 0) return `${m}m ${s}s`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

/**
 * Formats relative time since last sync (e.g. "just now", "3s ago", "1m ago").
 */
export function formatRelativeAge(ageMs) {
  if (!Number.isFinite(ageMs) || ageMs < 0) return '—';
  const sec = Math.floor(ageMs / 1000);
  if (sec < 2) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s ago`;
  return `${Math.floor(min / 60)}h ago`;
}

/**
 * Computes visual phase ('normal' | 'warning' | 'overtime') from snapshot + projected remainingMs.
 */
export function computePhase(state, remainingMs) {
  if (!state) return 'normal';
  if (state.status === 'OVERTIME' || remainingMs <= 0) return 'overtime';
  if (Array.isArray(state.reminders) && state.reminders.length > 0) {
    const highest = Math.max(...state.reminders);
    if (remainingMs <= highest) return 'warning';
  }
  return 'normal';
}

/**
 * Computes progress bar percentage (0 to 100).
 */
export function computeProgressPct(durationMs, remainingMs) {
  if (!durationMs || durationMs <= 0) return 0;
  if (remainingMs <= 0) return 100;
  const elapsed = durationMs - remainingMs;
  return Math.max(0, Math.min(100, (elapsed / durationMs) * 100));
}

export function initTheme(toggleBtn) {
  const prefs = loadPrefs();
  const systemDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const initial = prefs.theme || (systemDark ? 'dark' : 'light');
  applyTheme(initial, toggleBtn);

  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      const next = current === 'dark' ? 'light' : 'dark';
      savePrefs({ theme: next });
      applyTheme(next, toggleBtn);
    });
  }
}

function applyTheme(theme, toggleBtn) {
  document.documentElement.setAttribute('data-theme', theme);
  if (toggleBtn) {
    toggleBtn.textContent = theme === 'dark' ? 'Light' : 'Dark';
    toggleBtn.setAttribute('aria-label', `Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`);
  }
}

export function initFullscreen(btn, targetEl = document.documentElement) {
  if (!btn) return;
  if (!document.fullscreenEnabled) {
    btn.hidden = true;
    return;
  }
  const updateLabel = () => {
    const active = Boolean(document.fullscreenElement);
    btn.textContent = active ? 'Exit Fullscreen' : 'Fullscreen';
    document.body.classList.toggle('is-fullscreen', active);
  };
  btn.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await targetEl.requestFullscreen();
      }
    } catch {
      // ignore browser rejection
    }
  });
  document.addEventListener('fullscreenchange', updateLabel);
  updateLabel();
}

let toastTimer = null;
export function showToast(message) {
  let el = document.getElementById('st-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'st-toast';
    el.className = 'toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add('visible');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.classList.remove('visible');
  }, 2200);
}

export async function copyToClipboard(text, successMsg = 'Copied to clipboard') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
    return true;
  } catch {
    // Fallback for non-HTTPS local LAN testing
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
    if (ok) showToast(successMsg);
    return ok;
  }
}

export function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
        // Non-fatal in environments without SW support
      });
    });
  }
}

export function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
