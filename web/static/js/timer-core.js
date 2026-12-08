/**
 * TimerCore — Pure local countdown engine for Master.
 *
 * Strictly decoupled from DOM, Audio, and Network.
 * Uses a monotonic clock (performance.now()) so timer accuracy is immune to
 * setInterval drift, browser tab throttling, and wall-clock jumps.
 */

export const TIMER_STATUS = Object.freeze({
  READY: 'READY',
  RUNNING: 'RUNNING',
  PAUSED: 'PAUSED',
  OVERTIME: 'OVERTIME',
});

export function normalizeReminders(reminders, durationMs) {
  if (!Array.isArray(reminders)) return [];
  const set = new Set();
  for (const val of reminders) {
    const ms = Math.round(Number(val));
    if (Number.isFinite(ms) && ms > 0 && ms < durationMs) {
      set.add(ms);
    }
  }
  // Descending order: e.g. [180000, 60000, 30000]
  return Array.from(set).sort((a, b) => b - a);
}

export class TimerCore {
  /**
   * @param {object} opts
   * @param {string} opts.id
   * @param {string} [opts.name]
   * @param {number} [opts.durationMs]
   * @param {number[]} [opts.reminders]
   * @param {boolean} [opts.isPublic]
   * @param {() => number} [opts.nowFn] Monotonic clock in ms (default: performance.now)
   * @param {() => number} [opts.wallClockFn] Wall clock in ms (default: Date.now)
   */
  constructor(opts = {}) {
    this._now = opts.nowFn || (() => performance.now());
    this._wallNow = opts.wallClockFn || (() => Date.now());

    this.id = opts.id || 'local';
    this.name = (opts.name || 'Untitled Timer').trim() || 'Untitled Timer';
    this.durationMs = Math.max(1000, Math.round(opts.durationMs ?? 5 * 60 * 1000));
    this.reminders = normalizeReminders(
      opts.reminders !== undefined ? opts.reminders : [60 * 1000],
      this.durationMs
    );
    this.isPublic = opts.isPublic !== undefined ? Boolean(opts.isPublic) : true;

    this.status = TIMER_STATUS.READY;
    this.roundId = opts.roundId || 1;
    this.version = opts.version || 1;

    this._baseElapsedMs = 0;
    this._runStartedAt = null;
    this._triggeredReminders = new Set();
    this._overtimeTriggered = false;
    this._alarmActive = false;

    this._listeners = new Map();
  }

  on(event, fn) {
    if (!this._listeners.has(event)) {
      this._listeners.set(event, new Set());
    }
    this._listeners.get(event).add(fn);
    return () => this.off(event, fn);
  }

  off(event, fn) {
    const set = this._listeners.get(event);
    if (set) set.delete(fn);
  }

  _emit(event, payload) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[TimerCore] listener error for "${event}":`, err);
      }
    }
  }

  isRunningLike() {
    return this.status === TIMER_STATUS.RUNNING || this.status === TIMER_STATUS.OVERTIME;
  }

  isAlarmActive() {
    return this._alarmActive;
  }

  getElapsedMs() {
    if (this.isRunningLike() && this._runStartedAt !== null) {
      const delta = Math.max(0, this._now() - this._runStartedAt);
      return this._baseElapsedMs + delta;
    }
    return this._baseElapsedMs;
  }

  getRemainingMs() {
    return this.durationMs - this.getElapsedMs();
  }

  /**
   * Returns visual phase: 'normal' | 'warning' | 'overtime'
   */
  getPhase() {
    const rem = this.getRemainingMs();
    if (this.status === TIMER_STATUS.OVERTIME || rem <= 0) {
      return 'overtime';
    }
    if (this.reminders.length > 0) {
      const highestReminder = this.reminders[0]; // reminders are sorted descending
      if (rem <= highestReminder) {
        return 'warning';
      }
    }
    return 'normal';
  }

  /**
   * Produces a wire-compatible snapshot (with optional clockOffsetMs to align to server clock).
   */
  getSnapshot(clockOffsetMs = 0) {
    const elapsedMs = Math.round(this.getElapsedMs());
    const remainingMs = this.durationMs - elapsedMs;
    return {
      id: this.id,
      name: this.name,
      status: this.status,
      durationMs: this.durationMs,
      remainingMs,
      elapsedMs,
      reminders: [...this.reminders],
      triggeredReminders: Array.from(this._triggeredReminders).sort((a, b) => b - a),
      roundId: this.roundId,
      version: this.version,
      sentAt: Math.round(this._wallNow() + clockOffsetMs),
      isPublic: this.isPublic,
    };
  }

  /**
   * Advances internal state based on monotonic clock, emitting reminder/overtime events
   * at most once per roundId. Safe to call at 60fps or after long background throttling.
   */
  tick() {
    if (!this.isRunningLike()) {
      this._emit('tick', this.getSnapshot());
      return;
    }

    const remainingMs = this.getRemainingMs();
    let stateChanged = false;

    // Check overtime crossing first so background catch-up doesn't fire stale reminders over alarm.
    if (remainingMs <= 0) {
      // Mark all reminders as consumed for this round so they never fire late.
      for (const threshold of this.reminders) {
        this._triggeredReminders.add(threshold);
      }
      if (this.status !== TIMER_STATUS.OVERTIME) {
        this.status = TIMER_STATUS.OVERTIME;
        this.version += 1;
        stateChanged = true;
      }
      if (!this._overtimeTriggered) {
        this._overtimeTriggered = true;
        this._alarmActive = true;
        this._emit('overtime', { roundId: this.roundId, remainingMs });
      }
    } else {
      // Check reminder thresholds (descending). Trigger at most once per round.
      let latestTriggered = null;
      for (const threshold of this.reminders) {
        if (remainingMs <= threshold && !this._triggeredReminders.has(threshold)) {
          this._triggeredReminders.add(threshold);
          latestTriggered = threshold;
        }
      }
      if (latestTriggered !== null) {
        this.version += 1;
        stateChanged = true;
        this._emit('reminder', { thresholdMs: latestTriggered, roundId: this.roundId });
      }
    }

    const snap = this.getSnapshot();
    if (stateChanged) {
      this._emit('stateChange', snap);
    }
    this._emit('tick', snap);
  }

  start() {
    if (this.status === TIMER_STATUS.PAUSED) {
      return this.resume();
    }
    if (this.status !== TIMER_STATUS.READY) {
      return false;
    }
    this.status = TIMER_STATUS.RUNNING;
    this._baseElapsedMs = 0;
    this._runStartedAt = this._now();
    this._triggeredReminders.clear();
    this._overtimeTriggered = false;
    this._alarmActive = false;
    this.version += 1;

    const snap = this.getSnapshot();
    this._emit('start', { roundId: this.roundId });
    this._emit('stateChange', snap);
    this._emit('tick', snap);
    return true;
  }

  pause() {
    if (!this.isRunningLike()) {
      return false;
    }
    this._baseElapsedMs = this.getElapsedMs();
    this._runStartedAt = null;
    this.status = TIMER_STATUS.PAUSED;
    this.version += 1;

    if (this._alarmActive) {
      this._alarmActive = false;
      this._emit('stopAlarm', { reason: 'pause' });
    }

    const snap = this.getSnapshot();
    this._emit('stateChange', snap);
    this._emit('tick', snap);
    return true;
  }

  resume() {
    if (this.status !== TIMER_STATUS.PAUSED) {
      return false;
    }
    const remainingMs = this.durationMs - this._baseElapsedMs;
    this.status = remainingMs <= 0 ? TIMER_STATUS.OVERTIME : TIMER_STATUS.RUNNING;
    this._runStartedAt = this._now();
    this.version += 1;

    const snap = this.getSnapshot();
    this._emit('stateChange', snap);
    this._emit('tick', snap);
    return true;
  }

  reset() {
    this._baseElapsedMs = 0;
    this._runStartedAt = null;
    this.status = TIMER_STATUS.READY;
    this._triggeredReminders.clear();
    this._overtimeTriggered = false;
    this.roundId += 1;
    this.version += 1;

    if (this._alarmActive) {
      this._alarmActive = false;
      this._emit('stopAlarm', { reason: 'reset' });
    }

    const snap = this.getSnapshot();
    this._emit('stateChange', snap);
    this._emit('tick', snap);
    return true;
  }

  acknowledgeOvertime() {
    if (this._alarmActive) {
      this._alarmActive = false;
      this._emit('stopAlarm', { reason: 'acknowledge' });
      return true;
    }
    return false;
  }

  configure({ name, durationMs, reminders, isPublic }) {
    let changed = false;

    if (name !== undefined) {
      const cleaned = String(name).trim().slice(0, 80) || 'Untitled Timer';
      if (cleaned !== this.name) {
        this.name = cleaned;
        changed = true;
      }
    }

    if (durationMs !== undefined && this.status === TIMER_STATUS.READY) {
      const nextDuration = Math.max(1000, Math.min(24 * 60 * 60 * 1000, Math.round(Number(durationMs))));
      if (Number.isFinite(nextDuration) && nextDuration !== this.durationMs) {
        this.durationMs = nextDuration;
        this.reminders = normalizeReminders(this.reminders, this.durationMs);
        changed = true;
      }
    }

    if (reminders !== undefined && this.status === TIMER_STATUS.READY) {
      const nextRem = normalizeReminders(reminders, this.durationMs);
      if (JSON.stringify(nextRem) !== JSON.stringify(this.reminders)) {
        this.reminders = nextRem;
        changed = true;
      }
    }

    if (isPublic !== undefined) {
      const nextPub = Boolean(isPublic);
      if (nextPub !== this.isPublic) {
        this.isPublic = nextPub;
        changed = true;
      }
    }

    if (changed) {
      this.version += 1;
      const snap = this.getSnapshot();
      this._emit('stateChange', snap);
      this._emit('tick', snap);
    }
    return changed;
  }

  /**
   * Serializes state for localStorage persistence across reloads.
   */
  toPersistedState() {
    return {
      id: this.id,
      name: this.name,
      durationMs: this.durationMs,
      reminders: [...this.reminders],
      isPublic: this.isPublic,
      status: this.status,
      roundId: this.roundId,
      version: this.version,
      elapsedMs: Math.round(this.getElapsedMs()),
      triggeredReminders: Array.from(this._triggeredReminders),
      overtimeTriggered: this._overtimeTriggered,
      savedAtWallMs: this._wallNow(),
    };
  }

  /**
   * Restores state from localStorage, accounting for wall-clock time elapsed during reload.
   */
  hydrate(data) {
    if (!data || typeof data !== 'object') return false;
    this.name = (data.name || this.name).trim() || 'Untitled Timer';
    this.durationMs = Math.max(1000, Math.round(data.durationMs || this.durationMs));
    this.reminders = normalizeReminders(data.reminders ?? this.reminders, this.durationMs);
    this.isPublic = data.isPublic !== undefined ? Boolean(data.isPublic) : this.isPublic;
    this.roundId = Math.max(1, Number(data.roundId) || 1);
    this.version = Math.max(1, Number(data.version) || 1);
    this._triggeredReminders = new Set(Array.isArray(data.triggeredReminders) ? data.triggeredReminders : []);
    this._overtimeTriggered = Boolean(data.overtimeTriggered);

    const status = Object.values(TIMER_STATUS).includes(data.status) ? data.status : TIMER_STATUS.READY;
    const savedElapsed = Math.max(0, Number(data.elapsedMs) || 0);

    if (status === TIMER_STATUS.RUNNING || status === TIMER_STATUS.OVERTIME) {
      const awayMs = data.savedAtWallMs ? Math.max(0, this._wallNow() - data.savedAtWallMs) : 0;
      this._baseElapsedMs = savedElapsed + awayMs;
      this._runStartedAt = this._now();
      this.status = this._baseElapsedMs >= this.durationMs ? TIMER_STATUS.OVERTIME : TIMER_STATUS.RUNNING;
    } else if (status === TIMER_STATUS.PAUSED) {
      this._baseElapsedMs = savedElapsed;
      this._runStartedAt = null;
      this.status = TIMER_STATUS.PAUSED;
    } else {
      this._baseElapsedMs = 0;
      this._runStartedAt = null;
      this.status = TIMER_STATUS.READY;
    }
    return true;
  }
}
