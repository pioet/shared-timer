/**
 * AudioEngine — Web Audio API synthesizer for Shared Timer.
 *
 * Synthesizes crisp, zero-dependency tones for:
 *   - Start: ascending harmonic chime
 *   - Reminder: short crisp double-pip
 *   - Overtime: continuous rhythmic alarm until explicitly stopped
 *
 * Only reports blocked=true when an actual playback attempt fails to resume
 * AudioContext (avoiding false-positive banners when the page can play audio).
 */

export class AudioEngine {
  constructor(opts = {}) {
    this._ctx = null;
    this._volume = typeof opts.volume === 'number' ? clamp(opts.volume, 0, 1) : 0.75;
    this._muted = Boolean(opts.muted);
    this._blocked = false;
    this._alarmTimer = null;
    this._alarmPlaying = false;
    this._stateListeners = new Set();
  }

  onStateChange(fn) {
    this._stateListeners.add(fn);
    return () => this._stateListeners.delete(fn);
  }

  _notifyState() {
    const info = this.getStatus();
    for (const fn of this._stateListeners) {
      try {
        fn(info);
      } catch (err) {
        console.error('[AudioEngine] listener error:', err);
      }
    }
  }

  _ensureContext() {
    if (this._ctx) return this._ctx;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    this._ctx = new AudioCtx();
    this._ctx.addEventListener('statechange', () => {
      if (this._ctx && this._ctx.state === 'running' && this._blocked) {
        this._blocked = false;
      }
      this._notifyState();
    });
    return this._ctx;
  }

  /**
   * Call inside a user gesture (click/keydown) to unlock AudioContext.
   */
  async unlock() {
    const ctx = this._ensureContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        // Ignore; only mark blocked when an actual alert fails to play.
      }
    }
    if (ctx.state === 'running') {
      this._blocked = false;
    }
    this._notifyState();
    return ctx.state === 'running';
  }

  getStatus() {
    return {
      supported: Boolean(window.AudioContext || window.webkitAudioContext),
      state: this._ctx ? this._ctx.state : 'uninitialized',
      muted: this._muted,
      volume: this._volume,
      blocked: this.isBlocked(),
      alarmPlaying: this._alarmPlaying,
    };
  }

  isBlocked() {
    return Boolean(this._blocked && !this._muted && this._ctx && this._ctx.state !== 'running');
  }

  setVolume(val) {
    this._volume = clamp(Number(val) || 0, 0, 1);
    this._notifyState();
  }

  getVolume() {
    return this._volume;
  }

  setMuted(muted) {
    this._muted = Boolean(muted);
    if (this._muted) this._blocked = false;
    this._notifyState();
  }

  isMuted() {
    return this._muted;
  }

  /**
   * Runs playFn with a running AudioContext; if suspended, attempts resume() first
   * and only marks blocked if resume fails to transition to 'running'.
   */
  _withRunningContext(playFn) {
    if (this._muted || this._volume <= 0) return false;
    const ctx = this._ensureContext();
    if (!ctx) return false;

    if (ctx.state === 'running') {
      if (this._blocked) {
        this._blocked = false;
        this._notifyState();
      }
      playFn();
      return true;
    }

    ctx
      .resume()
      .then(() => {
        if (ctx.state === 'running') {
          this._blocked = false;
          playFn();
        } else {
          this._blocked = true;
        }
        this._notifyState();
      })
      .catch(() => {
        this._blocked = true;
        this._notifyState();
      });
    return true;
  }

  _playTone(freq, startOffset, duration, type = 'sine', gainScale = 1.0) {
    const ctx = this._ctx;
    if (!ctx) return;

    const now = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    const peak = Math.min(0.85, this._volume * gainScale);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  /**
   * Clear ascending start chime.
   */
  playStart() {
    return this._withRunningContext(() => {
      this._playTone(523.25, 0.0, 0.16, 'triangle', 0.65); // C5
      this._playTone(659.25, 0.11, 0.22, 'triangle', 0.75); // E5
    });
  }

  /**
   * Short crisp reminder notification (double pip).
   */
  playReminder() {
    return this._withRunningContext(() => {
      this._playTone(880, 0.0, 0.11, 'sine', 0.7); // A5
      this._playTone(880, 0.16, 0.14, 'sine', 0.7); // A5
    });
  }

  /**
   * Single cycle of the overtime alarm.
   */
  _playOvertimePulse() {
    return this._withRunningContext(() => {
      this._playTone(783.99, 0.0, 0.14, 'square', 0.35); // G5
      this._playTone(1046.5, 0.16, 0.16, 'square', 0.38); // C6
      this._playTone(783.99, 0.34, 0.14, 'square', 0.35); // G5
    });
  }

  /**
   * Starts continuous overtime alarm until stopOvertimeAlarm() is called.
   */
  startOvertimeAlarm() {
    if (this._alarmPlaying) return;
    this._alarmPlaying = true;
    this._playOvertimePulse();
    this._alarmTimer = window.setInterval(() => {
      if (!this._alarmPlaying) return;
      this._playOvertimePulse();
    }, 1250);
    this._notifyState();
  }

  stopOvertimeAlarm() {
    if (!this._alarmPlaying && this._alarmTimer === null) return;
    this._alarmPlaying = false;
    if (this._alarmTimer !== null) {
      window.clearInterval(this._alarmTimer);
      this._alarmTimer = null;
    }
    this._notifyState();
  }
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}
