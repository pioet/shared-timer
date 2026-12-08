/**
 * SyncClient — Decoupled WebSocket synchronization layer for Master, Observer, and Lobby.
 *
 * - Auto-reconnect with exponential backoff + online event trigger
 * - NTP-style clock offset calibration (serverTime - localTime)
 * - Master: immediate push on state change + 3s heartbeat + auto re-register on reconnect
 * - Observer & Lobby: passive subscription only
 */

export const HEARTBEAT_INTERVAL_MS = 3000;
export const STALE_THRESHOLD_MS = 10000;
export const OFFLINE_THRESHOLD_MS = 20000;
const TIME_SYNC_INTERVAL_MS = 30000;

export class SyncClient {
  /**
   * @param {object} opts
   * @param {'master'|'observer'|'lobby'} opts.role
   * @param {string} [opts.timerId]
   * @param {string} [opts.masterToken]
   * @param {(clockOffsetMs: number) => object} [opts.getSnapshot] Master only
   */
  constructor(opts) {
    this.role = opts.role;
    this.timerId = opts.timerId || '';
    this.masterToken = opts.masterToken || '';
    this.getSnapshot = opts.getSnapshot || null;

    this._ws = null;
    this._closedByUser = false;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._heartbeatTimer = null;
    this._timeSyncTimer = null;

    this._clockOffsetMs = 0;
    this._bestRttMs = Infinity;
    this._wsState = 'DISCONNECTED'; // CONNECTED | CONNECTING | RECONNECTING | OFFLINE
    this._listeners = new Map();

    this._onOnline = () => {
      if (!this._closedByUser && this._wsState !== 'CONNECTED') {
        this._reconnectAttempt = 0;
        this._scheduleReconnect(100);
      }
    };
    this._onOffline = () => {
      this._setWsState('OFFLINE');
    };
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
        console.error(`[SyncClient] listener error for "${event}":`, err);
      }
    }
  }

  getClockOffsetMs() {
    return this._clockOffsetMs;
  }

  getWsState() {
    return this._wsState;
  }

  _setWsState(next) {
    if (this._wsState === next) return;
    this._wsState = next;
    this._emit('wsState', next);
  }

  connect() {
    this._closedByUser = false;
    window.addEventListener('online', this._onOnline);
    window.addEventListener('offline', this._onOffline);
    this._openSocket();
  }

  disconnect() {
    this._closedByUser = true;
    window.removeEventListener('online', this._onOnline);
    window.removeEventListener('offline', this._onOffline);
    this._clearTimers();
    if (this._ws) {
      try {
        this._ws.close();
      } catch {
        // ignore
      }
      this._ws = null;
    }
    this._setWsState('OFFLINE');
  }

  _buildUrl() {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams({ role: this.role });
    if (this.timerId) {
      params.set('id', this.timerId);
    }
    return `${proto}//${window.location.host}/ws?${params.toString()}`;
  }

  _openSocket() {
    if (this._closedByUser) return;
    this._clearTimers();

    if (!navigator.onLine) {
      this._setWsState('OFFLINE');
      this._scheduleReconnect();
      return;
    }

    this._setWsState(this._reconnectAttempt === 0 ? 'CONNECTING' : 'RECONNECTING');

    let ws;
    try {
      ws = new WebSocket(this._buildUrl());
    } catch {
      this._scheduleReconnect();
      return;
    }
    this._ws = ws;

    ws.addEventListener('open', () => {
      if (this._ws !== ws) return;
      this._reconnectAttempt = 0;
      this._bestRttMs = Infinity;
      this._setWsState('CONNECTED');

      this._sendTimeSync();
      this._timeSyncTimer = window.setInterval(() => this._sendTimeSync(), TIME_SYNC_INTERVAL_MS);

      if (this.role === 'master' && this.getSnapshot) {
        this._send({
          type: 'master_register',
          id: this.timerId,
          masterToken: this.masterToken,
          state: this.getSnapshot(this._clockOffsetMs),
        });
        this._heartbeatTimer = window.setInterval(() => {
          this.sendHeartbeat();
        }, HEARTBEAT_INTERVAL_MS);
      }
    });

    ws.addEventListener('message', (ev) => {
      if (this._ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      this._handleMessage(msg);
    });

    ws.addEventListener('close', () => {
      if (this._ws !== ws) return;
      this._ws = null;
      this._clearTimers();
      if (!this._closedByUser) {
        this._setWsState(navigator.onLine ? 'RECONNECTING' : 'OFFLINE');
        this._scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      // Close event will follow and trigger reconnect.
    });
  }

  _handleMessage(msg) {
    switch (msg.type) {
      case 'time_sync_ack': {
        const recvAt = Date.now();
        const rtt = Math.max(0, recvAt - (msg.clientSendTime || recvAt));
        const sampleOffset = msg.serverTime - (msg.clientSendTime + rtt / 2);
        if (rtt <= this._bestRttMs || this._bestRttMs === Infinity) {
          this._bestRttMs = rtt;
          this._clockOffsetMs = Math.round(sampleOffset);
        } else {
          // Smoothly blend higher-RTT samples
          this._clockOffsetMs = Math.round(this._clockOffsetMs * 0.7 + sampleOffset * 0.3);
        }
        this._emit('clockSync', { offsetMs: this._clockOffsetMs, rttMs: rtt });
        break;
      }
      case 'registered':
        this._emit('registered', msg);
        break;
      case 'state':
        this._emit('state', msg);
        break;
      case 'presence':
        this._emit('presence', msg);
        break;
      case 'lobby_snapshot':
        this._emit('lobbySnapshot', msg);
        break;
      case 'timer_deleted':
        this._emit('deleted', msg);
        break;
      case 'timer_not_found':
        this._emit('notFound', msg);
        break;
      case 'error':
        this._emit('error', msg);
        break;
    }
  }

  _send(obj) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this._ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  _sendTimeSync() {
    this._send({
      type: 'time_sync',
      clientSendTime: Date.now(),
    });
  }

  /**
   * Master: immediately pushes latest complete state to server.
   */
  pushState() {
    if (this.role !== 'master' || !this.getSnapshot) return false;
    return this._send({
      type: 'state_update',
      state: this.getSnapshot(this._clockOffsetMs),
    });
  }

  /**
   * Master: sends periodic 3-second heartbeat with latest snapshot.
   */
  sendHeartbeat() {
    if (this.role !== 'master' || !this.getSnapshot) return false;
    return this._send({
      type: 'heartbeat',
      state: this.getSnapshot(this._clockOffsetMs),
    });
  }

  deleteTimer() {
    if (this.role !== 'master') return false;
    return this._send({ type: 'delete_timer' });
  }

  _scheduleReconnect(explicitDelayMs) {
    if (this._closedByUser) return;
    if (this._reconnectTimer !== null) {
      window.clearTimeout(this._reconnectTimer);
    }
    const base = explicitDelayMs ?? Math.min(5000, 500 * Math.pow(1.6, this._reconnectAttempt));
    const jitter = Math.random() * 250;
    this._reconnectAttempt += 1;
    this._reconnectTimer = window.setTimeout(() => {
      this._reconnectTimer = null;
      this._openSocket();
    }, base + jitter);
  }

  _clearTimers() {
    if (this._reconnectTimer !== null) {
      window.clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._heartbeatTimer !== null) {
      window.clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._timeSyncTimer !== null) {
      window.clearInterval(this._timeSyncTimer);
      this._timeSyncTimer = null;
    }
  }
}

/**
 * Projects remaining time locally from an authoritative snapshot without relying on
 * per-second server pushes. Used by Observer and Homepage live cards.
 */
export function projectRemainingMs(state, clockOffsetMs, nowWallMs = Date.now()) {
  if (!state) return 0;
  if (state.status !== 'RUNNING' && state.status !== 'OVERTIME') {
    return state.remainingMs;
  }
  const nowInServerClock = nowWallMs + clockOffsetMs;
  const elapsedSinceSnap = Math.max(0, nowInServerClock - (state.sentAt || nowInServerClock));
  return state.remainingMs - elapsedSinceSnap;
}
