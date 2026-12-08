/**
 * Local storage persistence for Master timers, tokens, and UI preferences.
 */

const TIMER_KEY_PREFIX = 'shared_timer:v1:timer:';
const INDEX_KEY = 'shared_timer:v1:my_timers';
const PREFS_KEY = 'shared_timer:v1:prefs';

export function generateRandomHex(numBytes) {
  const bytes = new Uint8Array(numBytes);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function saveMasterRecord(id, record) {
  try {
    const payload = {
      ...record,
      id,
      updatedAt: Date.now(),
    };
    localStorage.setItem(TIMER_KEY_PREFIX + id, JSON.stringify(payload));
    const list = listMasterTimers();
    const filtered = list.filter((item) => item.id !== id);
    filtered.unshift({
      id,
      name: record.state?.name || record.name || 'Untitled Timer',
      updatedAt: payload.updatedAt,
    });
    localStorage.setItem(INDEX_KEY, JSON.stringify(filtered.slice(0, 50)));
  } catch (err) {
    console.warn('[Storage] saveMasterRecord failed:', err);
  }
}

export function loadMasterRecord(id) {
  try {
    const raw = localStorage.getItem(TIMER_KEY_PREFIX + id);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function removeMasterRecord(id) {
  try {
    localStorage.removeItem(TIMER_KEY_PREFIX + id);
    const list = listMasterTimers().filter((item) => item.id !== id);
    localStorage.setItem(INDEX_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
}

export function listMasterTimers() {
  try {
    const raw = localStorage.getItem(INDEX_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { volume: 0.7, muted: false, theme: null };
    const parsed = JSON.parse(raw);
    return {
      volume: typeof parsed.volume === 'number' ? parsed.volume : 0.7,
      muted: Boolean(parsed.muted),
      theme: parsed.theme === 'dark' || parsed.theme === 'light' ? parsed.theme : null,
    };
  } catch {
    return { volume: 0.7, muted: false, theme: null };
  }
}

export function savePrefs(partial) {
  try {
    const next = { ...loadPrefs(), ...partial };
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    return next;
  } catch {
    return partial;
  }
}
