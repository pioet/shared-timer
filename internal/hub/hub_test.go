package hub

import (
	"encoding/json"
	"sync"
	"testing"
	"time"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func drainMessage(t *testing.T, ch <-chan []byte) ServerMessage {
	t.Helper()
	select {
	case raw := <-ch:
		var msg ServerMessage
		if err := json.Unmarshal(raw, &msg); err != nil {
			t.Fatalf("failed to unmarshal server message: %v", err)
		}
		return msg
	case <-time.After(1 * time.Second):
		t.Fatal("timed out waiting for message")
		return ServerMessage{}
	}
}

func TestHeartbeatTransitionsAndIndependence(t *testing.T) {
	clk := &fakeClock{now: time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)}
	h := New(Config{
		StaleAfter:    10 * time.Second,
		OfflineAfter:  20 * time.Second,
		CheckInterval: time.Hour, // manual CheckHeartbeats in test
		Now:           clk.Now,
	})
	defer h.Close()

	master := NewClient("master", "timer001")
	obs := NewClient("observer", "timer001")

	err := h.RegisterMaster(master, "timer001", "secret-token-1234", TimerSnapshot{
		ID:          "timer001",
		Name:        "Keynote",
		Status:      StatusRunning,
		DurationMs:  300000,
		RemainingMs: 295000,
		ElapsedMs:   5000,
		RoundID:     1,
		Version:     2,
		IsPublic:    true,
	})
	if err != nil {
		t.Fatalf("RegisterMaster failed: %v", err)
	}
	_ = drainMessage(t, master.Send) // registered

	h.SubscribeObserver(obs, "timer001")
	initial := drainMessage(t, obs.Send)
	if initial.Type != "state" || initial.Timer.ConnectionStatus != ConnOnline || initial.Timer.State.Status != StatusRunning {
		t.Fatalf("unexpected initial observer message: %+v", initial)
	}

	// Advance 11s -> STALE, but timer status remains RUNNING
	clk.Advance(11 * time.Second)
	h.CheckHeartbeats()
	staleMsg := drainMessage(t, obs.Send)
	if staleMsg.Type != "presence" || staleMsg.ConnectionStatus != ConnStale {
		t.Fatalf("expected STALE presence, got %+v", staleMsg)
	}
	view, _ := h.GetTimer("timer001")
	if view.State.Status != StatusRunning || view.ConnectionStatus != ConnStale {
		t.Fatalf("timer status should remain RUNNING while STALE, got state=%s conn=%s", view.State.Status, view.ConnectionStatus)
	}

	// Advance another 10s (total 21s) -> OFFLINE, timer status STILL RUNNING
	clk.Advance(10 * time.Second)
	h.CheckHeartbeats()
	offlineMsg := drainMessage(t, obs.Send)
	if offlineMsg.Type != "presence" || offlineMsg.ConnectionStatus != ConnOffline {
		t.Fatalf("expected OFFLINE presence, got %+v", offlineMsg)
	}
	view, _ = h.GetTimer("timer001")
	if view.State.Status != StatusRunning || view.ConnectionStatus != ConnOffline {
		t.Fatalf("timer status should remain RUNNING while OFFLINE, got state=%s conn=%s", view.State.Status, view.ConnectionStatus)
	}

	// Master recovers and sends heartbeat -> ONLINE
	if err := h.UpdateMasterState(master, TimerSnapshot{
		ID:          "timer001",
		Name:        "Keynote",
		Status:      StatusRunning,
		DurationMs:  300000,
		RemainingMs: 274000,
		ElapsedMs:   26000,
		RoundID:     1,
		Version:     3,
		IsPublic:    true,
	}, true); err != nil {
		t.Fatalf("UpdateMasterState failed: %v", err)
	}
	recovered := drainMessage(t, obs.Send)
	if recovered.Type != "state" || recovered.Timer.ConnectionStatus != ConnOnline || recovered.Timer.State.RemainingMs != 274000 {
		t.Fatalf("expected recovered ONLINE state, got %+v", recovered)
	}
}

func TestVersionAndRoundMonotonicity(t *testing.T) {
	h := New(Config{CheckInterval: time.Hour})
	defer h.Close()

	master := NewClient("master", "timer002")
	if err := h.RegisterMaster(master, "timer002", "secret-token-aaaa", TimerSnapshot{
		Name:        "Demo",
		Status:      StatusRunning,
		DurationMs:  300000,
		RemainingMs: 250000,
		RoundID:     2,
		Version:     5,
		IsPublic:    true,
	}); err != nil {
		t.Fatalf("RegisterMaster: %v", err)
	}

	// Older roundId should be ignored
	_ = h.UpdateMasterState(master, TimerSnapshot{
		Name:        "Stale Round",
		Status:      StatusPaused,
		DurationMs:  300000,
		RemainingMs: 299000,
		RoundID:     1,
		Version:     99,
		IsPublic:    true,
	}, false)

	view, _ := h.GetTimer("timer002")
	if view.State.RoundID != 2 || view.State.Version != 5 || view.State.Name != "Demo" {
		t.Fatalf("older round overwrote state: %+v", view.State)
	}

	// Same roundId, older version should be ignored
	_ = h.UpdateMasterState(master, TimerSnapshot{
		Name:        "Stale Version",
		Status:      StatusPaused,
		DurationMs:  300000,
		RemainingMs: 290000,
		RoundID:     2,
		Version:     4,
		IsPublic:    true,
	}, false)

	view, _ = h.GetTimer("timer002")
	if view.State.Version != 5 || view.State.Status != StatusRunning {
		t.Fatalf("older version overwrote state: %+v", view.State)
	}

	// Newer version should be accepted
	_ = h.UpdateMasterState(master, TimerSnapshot{
		Name:        "Demo",
		Status:      StatusPaused,
		DurationMs:  300000,
		RemainingMs: 240000,
		RoundID:     2,
		Version:     6,
		IsPublic:    true,
	}, false)

	view, _ = h.GetTimer("timer002")
	if view.State.Version != 6 || view.State.Status != StatusPaused {
		t.Fatalf("newer version not accepted: %+v", view.State)
	}
}

func TestWaitingObserverReceivesMasterReRegistration(t *testing.T) {
	h := New(Config{CheckInterval: time.Hour})
	defer h.Close()

	// Observer subscribes before Master registers (e.g., right after server restart)
	obs := NewClient("observer", "restart1")
	h.SubscribeObserver(obs, "restart1")
	notFound := drainMessage(t, obs.Send)
	if notFound.Type != "timer_not_found" {
		t.Fatalf("expected timer_not_found, got %+v", notFound)
	}

	// Master reconnects and re-registers
	master := NewClient("master", "restart1")
	if err := h.RegisterMaster(master, "restart1", "token-restart-1234", TimerSnapshot{
		Name:        "Recovered Talk",
		Status:      StatusRunning,
		DurationMs:  300000,
		RemainingMs: 120000,
		RoundID:     1,
		Version:     10,
		IsPublic:    true,
	}); err != nil {
		t.Fatalf("RegisterMaster failed: %v", err)
	}

	stateMsg := drainMessage(t, obs.Send)
	if stateMsg.Type != "state" || stateMsg.Timer.State.Name != "Recovered Talk" || stateMsg.Timer.State.RemainingMs != 120000 {
		t.Fatalf("waiting observer did not receive re-registered state: %+v", stateMsg)
	}
}

func TestMasterTokenAuthorization(t *testing.T) {
	h := New(Config{CheckInterval: time.Hour})
	defer h.Close()

	m1 := NewClient("master", "auth0001")
	if err := h.RegisterMaster(m1, "auth0001", "real-secret-token", TimerSnapshot{
		Name:       "Protected",
		DurationMs: 300000,
		IsPublic:   true,
	}); err != nil {
		t.Fatalf("RegisterMaster: %v", err)
	}

	m2 := NewClient("master", "auth0001")
	if err := h.RegisterMaster(m2, "auth0001", "wrong-secret-tok", TimerSnapshot{
		Name:       "Hijack",
		DurationMs: 60000,
	}); err != ErrUnauthorized {
		t.Fatalf("expected ErrUnauthorized for hijack attempt, got %v", err)
	}

	if err := h.DeleteTimer("auth0001", "wrong-secret-tok"); err != ErrUnauthorized {
		t.Fatalf("expected ErrUnauthorized for delete with wrong token, got %v", err)
	}

	if err := h.DeleteTimer("auth0001", "real-secret-token"); err != nil {
		t.Fatalf("expected valid delete to succeed, got %v", err)
	}
}

func TestExpiredTimerAutoEviction(t *testing.T) {
	clk := &fakeClock{now: time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)}
	h := New(Config{
		StaleAfter:    10 * time.Second,
		OfflineAfter:  20 * time.Second,
		ExpireAfter:   5 * time.Minute,
		CheckInterval: time.Hour,
		Now:           clk.Now,
	})
	defer h.Close()

	master := NewClient("master", "expire01")
	obs := NewClient("observer", "expire01")
	lobby := NewClient("lobby", "")

	if err := h.RegisterMaster(master, "expire01", "secret-token-exp1", TimerSnapshot{
		Name:       "Abandoned",
		Status:     StatusPaused,
		DurationMs: 300000,
		IsPublic:   true,
	}); err != nil {
		t.Fatalf("RegisterMaster: %v", err)
	}
	_ = drainMessage(t, master.Send)

	h.SubscribeObserver(obs, "expire01")
	_ = drainMessage(t, obs.Send) // initial state
	h.SubscribeLobby(lobby)
	_ = drainMessage(t, lobby.Send) // lobby_snapshot

	// At 4m59s: should still exist (OFFLINE), not evicted yet
	clk.Advance(4*time.Minute + 59*time.Second)
	h.CheckHeartbeats()
	_ = drainMessage(t, obs.Send)   // presence OFFLINE
	_ = drainMessage(t, lobby.Send) // presence OFFLINE
	if _, ok := h.GetTimer("expire01"); !ok {
		t.Fatal("timer should not be evicted before 5 minutes")
	}

	// Past 5m: auto-evicted and timer_deleted broadcast to observer & lobby
	clk.Advance(2 * time.Second)
	h.CheckHeartbeats()
	obsDel := drainMessage(t, obs.Send)
	lobbyDel := drainMessage(t, lobby.Send)
	if obsDel.Type != "timer_deleted" || obsDel.ID != "expire01" {
		t.Fatalf("expected observer timer_deleted, got %+v", obsDel)
	}
	if lobbyDel.Type != "timer_deleted" || lobbyDel.ID != "expire01" {
		t.Fatalf("expected lobby timer_deleted, got %+v", lobbyDel)
	}
	if _, ok := h.GetTimer("expire01"); ok {
		t.Fatal("timer should be evicted from memory after 5 minutes")
	}
}
