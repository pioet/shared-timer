package hub

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"sync"
	"time"
)

const (
	DefaultStaleAfter    = 10 * time.Second
	DefaultOfflineAfter  = 20 * time.Second
	DefaultExpireAfter   = 5 * time.Minute
	DefaultCheckInterval = 1 * time.Second
	DefaultSendBufSize   = 64
)

var (
	ErrUnauthorized = errors.New("hub: invalid master token")
	ErrNotFound     = errors.New("hub: timer not found")
	ErrInvalidID    = errors.New("hub: invalid timer id")
)

// Config controls heartbeat thresholds and clock source (injectable for tests).
type Config struct {
	StaleAfter    time.Duration
	OfflineAfter  time.Duration
	ExpireAfter   time.Duration
	CheckInterval time.Duration
	Now           func() time.Time
}

// Client represents a connected WebSocket subscriber (master, observer, or lobby).
type Client struct {
	Role        string // "master", "observer", "lobby"
	TimerID     string
	MasterToken string
	Send        chan []byte

	mu     sync.RWMutex
	closed bool
}

// NewClient creates a new Client with a buffered send channel.
func NewClient(role, timerID string) *Client {
	return &Client{
		Role:    role,
		TimerID: timerID,
		Send:    make(chan []byte, DefaultSendBufSize),
	}
}

// TrySend attempts a non-blocking send of raw JSON bytes to the client.
// Safe to call concurrently with Close.
func (c *Client) TrySend(data []byte) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.closed {
		return
	}
	select {
	case c.Send <- data:
	default:
		// Drop overflow message for slow consumers rather than blocking the hub.
	}
}

// Close closes the client's send channel once.
func (c *Client) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.closed = true
	close(c.Send)
}

type timerRecord struct {
	masterToken      string
	state            TimerSnapshot
	connectionStatus ConnectionStatus
	lastHeartbeatAt  time.Time
	createdAt        time.Time
	master           *Client
	observers        map[*Client]struct{}
}

// Hub manages timer state cache, presence monitoring, and pub/sub routing.
// It never executes timer logic.
type Hub struct {
	mu               sync.RWMutex
	timers           map[string]*timerRecord
	waitingObservers map[string]map[*Client]struct{}
	lobby            map[*Client]struct{}

	staleAfter    time.Duration
	offlineAfter  time.Duration
	expireAfter   time.Duration
	checkInterval time.Duration
	now           func() time.Time

	stopCh chan struct{}
	doneCh chan struct{}
}

// New creates and starts a Hub.
func New(cfg Config) *Hub {
	if cfg.StaleAfter <= 0 {
		cfg.StaleAfter = DefaultStaleAfter
	}
	if cfg.OfflineAfter <= 0 {
		cfg.OfflineAfter = DefaultOfflineAfter
	}
	if cfg.ExpireAfter <= 0 {
		cfg.ExpireAfter = DefaultExpireAfter
	}
	if cfg.CheckInterval <= 0 {
		cfg.CheckInterval = DefaultCheckInterval
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}

	h := &Hub{
		timers:           make(map[string]*timerRecord),
		waitingObservers: make(map[string]map[*Client]struct{}),
		lobby:            make(map[*Client]struct{}),
		staleAfter:       cfg.StaleAfter,
		offlineAfter:     cfg.OfflineAfter,
		expireAfter:      cfg.ExpireAfter,
		checkInterval:    cfg.CheckInterval,
		now:              cfg.Now,
		stopCh:           make(chan struct{}),
		doneCh:           make(chan struct{}),
	}

	go h.monitorLoop()
	return h
}

// Close stops the heartbeat monitor loop.
func (h *Hub) Close() {
	select {
	case <-h.stopCh:
	default:
		close(h.stopCh)
	}
	<-h.doneCh
}

// NowMs returns current server time in Unix milliseconds.
func (h *Hub) NowMs() int64 {
	return h.now().UnixMilli()
}

// CreateTimer registers a brand-new timer via HTTP API and returns its view and secret token.
func (h *Hub) CreateTimer(name string, durationMs int64, reminders []int64, isPublic bool) (TimerView, string, error) {
	id, err := GenerateID()
	if err != nil {
		return TimerView{}, "", err
	}
	token, err := GenerateToken()
	if err != nil {
		return TimerView{}, "", err
	}

	now := h.now()
	snap := TimerSnapshot{
		ID:                 id,
		Name:               name,
		Status:             StatusReady,
		DurationMs:         durationMs,
		RemainingMs:        durationMs,
		ElapsedMs:          0,
		Reminders:          reminders,
		TriggeredReminders: []int64{},
		RoundID:            1,
		Version:            1,
		SentAt:             now.UnixMilli(),
		IsPublic:           isPublic,
	}
	snap.Sanitize()

	rec := &timerRecord{
		masterToken:      token,
		state:            snap,
		connectionStatus: ConnOnline,
		lastHeartbeatAt:  now,
		createdAt:        now,
		observers:        make(map[*Client]struct{}),
	}

	h.mu.Lock()
	h.timers[id] = rec
	view := h.recordToViewLocked(rec)
	lobbyTargets := h.copyClientSetLocked(h.lobby)
	h.mu.Unlock()

	if snap.IsPublic {
		h.sendToClients(lobbyTargets, ServerMessage{
			Type:       "state",
			ServerTime: now.UnixMilli(),
			Timer:      &view,
		})
	}

	return view, token, nil
}

// ListPublicTimers returns snapshots of all public timers sorted by creation time (newest first).
func (h *Hub) ListPublicTimers() []TimerView {
	h.mu.RLock()
	defer h.mu.RUnlock()

	out := make([]TimerView, 0, len(h.timers))
	for _, rec := range h.timers {
		if rec.state.IsPublic {
			out = append(out, h.recordToViewLocked(rec))
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt == out[j].CreatedAt {
			return out[i].State.ID < out[j].State.ID
		}
		return out[i].CreatedAt > out[j].CreatedAt
	})
	return out
}

// GetTimer returns the public view of a timer by ID.
func (h *Hub) GetTimer(id string) (TimerView, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	rec, ok := h.timers[id]
	if !ok {
		return TimerView{}, false
	}
	return h.recordToViewLocked(rec), true
}

// DeleteTimer removes a timer if masterToken matches.
func (h *Hub) DeleteTimer(id, masterToken string) error {
	h.mu.Lock()
	rec, ok := h.timers[id]
	if !ok {
		h.mu.Unlock()
		return ErrNotFound
	}
	if !tokensMatch(rec.masterToken, masterToken) {
		h.mu.Unlock()
		return ErrUnauthorized
	}

	observers := h.copyClientSetLocked(rec.observers)
	lobbyTargets := h.copyClientSetLocked(h.lobby)
	wasPublic := rec.state.IsPublic
	delete(h.timers, id)
	h.mu.Unlock()

	msg := ServerMessage{
		Type:       "timer_deleted",
		ID:         id,
		ServerTime: h.NowMs(),
	}
	h.sendToClients(observers, msg)
	if wasPublic {
		h.sendToClients(lobbyTargets, msg)
	}
	return nil
}

// RegisterMaster authenticates and attaches a Master WebSocket client, creating or
// updating the timer record (supporting automatic re-registration after server restart).
func (h *Hub) RegisterMaster(c *Client, id, masterToken string, snap TimerSnapshot) error {
	if !isValidID(id) || len(masterToken) < 8 {
		return ErrInvalidID
	}

	now := h.now()
	snap.ID = id
	snap.Sanitize()
	if snap.SentAt <= 0 {
		snap.SentAt = now.UnixMilli()
	}

	h.mu.Lock()
	rec, exists := h.timers[id]
	if exists {
		if !tokensMatch(rec.masterToken, masterToken) {
			h.mu.Unlock()
			return ErrUnauthorized
		}
		if snap.IsNewerOrEqual(rec.state) {
			rec.state = snap
		}
		rec.master = c
		rec.lastHeartbeatAt = now
		rec.connectionStatus = ConnOnline
	} else {
		rec = &timerRecord{
			masterToken:      masterToken,
			state:            snap,
			connectionStatus: ConnOnline,
			lastHeartbeatAt:  now,
			createdAt:        now,
			master:           c,
			observers:        make(map[*Client]struct{}),
		}
		// Attach any observers that were waiting for this timer ID (e.g. after server restart).
		if waiting, ok := h.waitingObservers[id]; ok {
			for obs := range waiting {
				rec.observers[obs] = struct{}{}
			}
			delete(h.waitingObservers, id)
		}
		h.timers[id] = rec
	}

	c.TimerID = id
	c.MasterToken = masterToken

	view := h.recordToViewLocked(rec)
	observers := h.copyClientSetLocked(rec.observers)
	lobbyTargets := h.copyClientSetLocked(h.lobby)
	isPublic := rec.state.IsPublic
	h.mu.Unlock()

	h.sendToClient(c, ServerMessage{
		Type:          "registered",
		ID:            id,
		ServerTime:    now.UnixMilli(),
		ObserverCount: intPtr(view.ObserverCount),
	})

	stateMsg := ServerMessage{
		Type:       "state",
		ServerTime: now.UnixMilli(),
		Timer:      &view,
	}
	h.sendToClients(observers, stateMsg)
	if isPublic {
		h.sendToClients(lobbyTargets, stateMsg)
	}
	return nil
}

// UpdateMasterState processes an immediate state_update or periodic heartbeat from an authenticated Master.
func (h *Hub) UpdateMasterState(c *Client, snap TimerSnapshot, isHeartbeat bool) error {
	if c.Role != "master" || c.TimerID == "" || c.MasterToken == "" {
		return ErrUnauthorized
	}

	now := h.now()
	snap.ID = c.TimerID
	snap.Sanitize()
	if snap.SentAt <= 0 {
		snap.SentAt = now.UnixMilli()
	}

	h.mu.Lock()
	rec, ok := h.timers[c.TimerID]
	if !ok {
		h.mu.Unlock()
		return ErrNotFound
	}
	if !tokensMatch(rec.masterToken, c.MasterToken) {
		h.mu.Unlock()
		return ErrUnauthorized
	}

	wasPublic := rec.state.IsPublic
	prevConn := rec.connectionStatus
	rec.lastHeartbeatAt = now
	rec.connectionStatus = ConnOnline

	accepted := snap.IsNewerOrEqual(rec.state)
	if accepted {
		rec.state = snap
	}

	view := h.recordToViewLocked(rec)
	observers := h.copyClientSetLocked(rec.observers)
	lobbyTargets := h.copyClientSetLocked(h.lobby)
	isPublic := rec.state.IsPublic
	h.mu.Unlock()

	if !accepted && prevConn == ConnOnline && isHeartbeat {
		// Stale snapshot received, still refreshed heartbeat.
		return nil
	}

	stateMsg := ServerMessage{
		Type:       "state",
		ServerTime: now.UnixMilli(),
		Timer:      &view,
	}
	h.sendToClients(observers, stateMsg)

	if isPublic {
		h.sendToClients(lobbyTargets, stateMsg)
	} else if wasPublic && !isPublic {
		h.sendToClients(lobbyTargets, ServerMessage{
			Type:       "timer_deleted",
			ID:         c.TimerID,
			ServerTime: now.UnixMilli(),
		})
	}
	return nil
}

// SubscribeObserver registers an Observer client for a timer ID and sends the current snapshot.
func (h *Hub) SubscribeObserver(c *Client, timerID string) {
	now := h.now()

	h.mu.Lock()
	c.TimerID = timerID
	rec, exists := h.timers[timerID]
	if exists {
		rec.observers[c] = struct{}{}
		view := h.recordToViewLocked(rec)
		master := rec.master
		obsCount := view.ObserverCount
		lobbyTargets := h.copyClientSetLocked(h.lobby)
		isPublic := rec.state.IsPublic
		h.mu.Unlock()

		h.sendToClient(c, ServerMessage{
			Type:       "state",
			ServerTime: now.UnixMilli(),
			Timer:      &view,
		})
		if master != nil {
			h.sendToClient(master, ServerMessage{
				Type:          "presence",
				ID:            timerID,
				ObserverCount: intPtr(obsCount),
				ServerTime:    now.UnixMilli(),
			})
		}
		if isPublic {
			h.sendToClients(lobbyTargets, ServerMessage{
				Type:             "presence",
				ID:               timerID,
				ConnectionStatus: view.ConnectionStatus,
				LastHeartbeatAt:  view.LastHeartbeatAt,
				ObserverCount:    intPtr(obsCount),
				ServerTime:       now.UnixMilli(),
			})
		}
		return
	}

	if h.waitingObservers[timerID] == nil {
		h.waitingObservers[timerID] = make(map[*Client]struct{})
	}
	h.waitingObservers[timerID][c] = struct{}{}
	h.mu.Unlock()

	h.sendToClient(c, ServerMessage{
		Type:       "timer_not_found",
		ID:         timerID,
		ServerTime: now.UnixMilli(),
	})
}

// SubscribeLobby registers a Homepage client and immediately sends all public timers.
func (h *Hub) SubscribeLobby(c *Client) {
	now := h.now()
	h.mu.Lock()
	h.lobby[c] = struct{}{}
	timers := make([]TimerView, 0, len(h.timers))
	for _, rec := range h.timers {
		if rec.state.IsPublic {
			timers = append(timers, h.recordToViewLocked(rec))
		}
	}
	h.mu.Unlock()

	sort.Slice(timers, func(i, j int) bool {
		if timers[i].CreatedAt == timers[j].CreatedAt {
			return timers[i].State.ID < timers[j].State.ID
		}
		return timers[i].CreatedAt > timers[j].CreatedAt
	})

	h.sendToClient(c, ServerMessage{
		Type:       "lobby_snapshot",
		Timers:     timers,
		ServerTime: now.UnixMilli(),
	})
}

// Unsubscribe cleans up a disconnected client from all registries.
func (h *Hub) Unsubscribe(c *Client) {
	now := h.now()
	var notifyMaster *Client
	var lobbyTargets []*Client
	var obsCount int
	var connStatus ConnectionStatus
	var lastHB int64
	var isPublic bool
	var timerID string

	h.mu.Lock()
	switch c.Role {
	case "lobby":
		delete(h.lobby, c)
	case "observer":
		timerID = c.TimerID
		if rec, ok := h.timers[timerID]; ok {
			delete(rec.observers, c)
			notifyMaster = rec.master
			obsCount = len(rec.observers)
			connStatus = rec.connectionStatus
			lastHB = rec.lastHeartbeatAt.UnixMilli()
			isPublic = rec.state.IsPublic
			if isPublic {
				lobbyTargets = h.copyClientSetLocked(h.lobby)
			}
		}
		if waiting, ok := h.waitingObservers[timerID]; ok {
			delete(waiting, c)
			if len(waiting) == 0 {
				delete(h.waitingObservers, timerID)
			}
		}
	case "master":
		if rec, ok := h.timers[c.TimerID]; ok && rec.master == c {
			rec.master = nil
		}
	}
	h.mu.Unlock()

	c.Close()

	if notifyMaster != nil {
		h.sendToClient(notifyMaster, ServerMessage{
			Type:          "presence",
			ID:            timerID,
			ObserverCount: intPtr(obsCount),
			ServerTime:    now.UnixMilli(),
		})
	}
	if isPublic && len(lobbyTargets) > 0 {
		h.sendToClients(lobbyTargets, ServerMessage{
			Type:             "presence",
			ID:               timerID,
			ConnectionStatus: connStatus,
			LastHeartbeatAt:  lastHB,
			ObserverCount:    intPtr(obsCount),
			ServerTime:       now.UnixMilli(),
		})
	}
}

func (h *Hub) monitorLoop() {
	defer close(h.doneCh)
	ticker := time.NewTicker(h.checkInterval)
	defer ticker.Stop()

	for {
		select {
		case <-h.stopCh:
			return
		case <-ticker.C:
			h.CheckHeartbeats()
		}
	}
}

// CheckHeartbeats evaluates all timers against stale/offline/expire thresholds,
// evicting timers whose Master has been gone longer than expireAfter and broadcasting transitions.
func (h *Hub) CheckHeartbeats() {
	now := h.now()
	type notification struct {
		targets []*Client
		msg     ServerMessage
	}
	var notifications []notification

	h.mu.Lock()
	lobbyTargets := h.copyClientSetLocked(h.lobby)
	for id, rec := range h.timers {
		age := now.Sub(rec.lastHeartbeatAt)

		// Auto-evict timers with no heartbeat for longer than expireAfter (default 5 minutes).
		if age > h.expireAfter {
			observers := h.copyClientSetLocked(rec.observers)
			wasPublic := rec.state.IsPublic
			delete(h.timers, id)

			delMsg := ServerMessage{
				Type:       "timer_deleted",
				ID:         id,
				ServerTime: now.UnixMilli(),
			}
			if len(observers) > 0 {
				notifications = append(notifications, notification{targets: observers, msg: delMsg})
			}
			if wasPublic && len(lobbyTargets) > 0 {
				notifications = append(notifications, notification{targets: lobbyTargets, msg: delMsg})
			}
			continue
		}

		nextStatus := ConnOnline
		if age > h.offlineAfter {
			nextStatus = ConnOffline
		} else if age > h.staleAfter {
			nextStatus = ConnStale
		}

		if nextStatus != rec.connectionStatus {
			rec.connectionStatus = nextStatus
			obsCount := len(rec.observers)
			msg := ServerMessage{
				Type:             "presence",
				ID:               id,
				ConnectionStatus: nextStatus,
				LastHeartbeatAt:  rec.lastHeartbeatAt.UnixMilli(),
				ObserverCount:    intPtr(obsCount),
				ServerTime:       now.UnixMilli(),
			}
			observers := h.copyClientSetLocked(rec.observers)
			if len(observers) > 0 {
				notifications = append(notifications, notification{targets: observers, msg: msg})
			}
			if rec.state.IsPublic && len(lobbyTargets) > 0 {
				notifications = append(notifications, notification{targets: lobbyTargets, msg: msg})
			}
		}
	}
	h.mu.Unlock()

	for _, n := range notifications {
		h.sendToClients(n.targets, n.msg)
	}
}

func (h *Hub) recordToViewLocked(rec *timerRecord) TimerView {
	// Defensive copy of slices to avoid data races after releasing lock.
	snap := rec.state
	snap.Reminders = append([]int64(nil), rec.state.Reminders...)
	snap.TriggeredReminders = append([]int64(nil), rec.state.TriggeredReminders...)

	return TimerView{
		State:            snap,
		ConnectionStatus: rec.connectionStatus,
		LastHeartbeatAt:  rec.lastHeartbeatAt.UnixMilli(),
		ObserverCount:    len(rec.observers),
		CreatedAt:        rec.createdAt.UnixMilli(),
	}
}

func (h *Hub) copyClientSetLocked(set map[*Client]struct{}) []*Client {
	if len(set) == 0 {
		return nil
	}
	out := make([]*Client, 0, len(set))
	for c := range set {
		out = append(out, c)
	}
	return out
}

func (h *Hub) sendToClient(c *Client, msg ServerMessage) {
	data, err := json.Marshal(msg)
	if err != nil {
		return
	}
	c.TrySend(data)
}

func (h *Hub) sendToClients(clients []*Client, msg ServerMessage) {
	if len(clients) == 0 {
		return
	}
	data, err := json.Marshal(msg)
	if err != nil {
		return
	}
	for _, c := range clients {
		c.TrySend(data)
	}
}

func tokensMatch(a, b string) bool {
	if len(a) == 0 || len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func isValidID(id string) bool {
	if len(id) < 4 || len(id) > 32 {
		return false
	}
	for _, ch := range id {
		if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_') {
			return false
		}
	}
	return true
}

func intPtr(v int) *int {
	return &v
}

// GenerateID creates a URL-safe random 10-character hex ID.
func GenerateID() (string, error) {
	b := make([]byte, 5)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// GenerateToken creates a 32-character hex secret token for Master authorization.
func GenerateToken() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
