/**
 * AudioEngine — Web Audio API synthesizer for Shared Timer.
 *
 * Synthesizes crisp, zero-dependency tones for:
 *   - Start: ascending harmonic chime
 *   - Reminder: clear, musical 3-chime bell alert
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

  _playTone(freq, startOffset, duration, type = 'sine', gainScale = 1.0, sustain = 0) {
    const ctx = this._ctx;
    if (!ctx) return;

    const now = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    const peak = Math.min(0.95, this._volume * gainScale);
    const attack = 0.012;
    const sustainEnd = Math.min(duration - 0.01, attack + Math.max(0, sustain));

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), now + attack);
    if (sustain > 0 && sustainEnd > attack) {
      gain.gain.setValueAtTime(Math.max(0.0002, peak), now + sustainEnd);
    }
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
   * Clear, musical reminder chime (3 resonant bell-like chimes).
   */
  playReminder() {
    return this._withRunningContext(() => {
      const repeats = 5;
      const step = 0.26;
      for (let i = 0; i < repeats; i++) {
        const offset = i * step;
        const isLast = i === repeats - 1;
        const dur = isLast ? 0.38 : 0.22;
        // Warm triangle fundamental + bright octave sine harmonic for clear, pleasant bell timbre
        this._playTone(1046.5, offset, dur, 'triangle', 0.65, 0.045); // C6
        this._playTone(2093.0, offset, dur * 0.85, 'sine', 0.28, 0.03); // C7
      }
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
