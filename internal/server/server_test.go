package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"shared-timer/internal/hub"
	"shared-timer/internal/ws"
)

func newTestServer(t *testing.T) (*httptest.Server, *hub.Hub) {
	t.Helper()
	h := hub.New(hub.Config{
		StaleAfter:    10 * time.Second,
		OfflineAfter:  20 * time.Second,
		CheckInterval: time.Hour,
	})
	webFS := fstest.MapFS{
		"index.html":    {Data: []byte("<html>home</html>")},
		"master.html":   {Data: []byte("<html>master</html>")},
		"observer.html": {Data: []byte("<html>observer</html>")},
		"static/sw.js":  {Data: []byte("// sw")},
	}
	srv := httptest.NewServer(New(h, webFS))
	t.Cleanup(func() {
		srv.Close()
		h.Close()
	})
	return srv, h
}

func wsURL(srv *httptest.Server, path string) string {
	return "ws" + strings.TrimPrefix(srv.URL, "http") + path
}

func TestHTTPCreateAndMultiObserverSyncAndReadOnlyEnforcement(t *testing.T) {
	srv, _ := newTestServer(t)

	// 1. Create timer via HTTP API
	body := bytes.NewBufferString(`{"name":"Team Alpha","durationMs":300000,"reminders":[60000],"isPublic":true}`)
	resp, err := http.Post(srv.URL+"/api/timers", "application/json", body)
	if err != nil {
		t.Fatalf("POST /api/timers: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	var created struct {
		Timer       hub.TimerView `json:"timer"`
		MasterToken string        `json:"masterToken"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatalf("decode create response: %v", err)
	}
	id := created.Timer.State.ID
	token := created.MasterToken
	if id == "" || token == "" {
		t.Fatalf("expected non-empty id and masterToken")
	}

	// Verify GET /api/timers does not leak masterToken
	listResp, err := http.Get(srv.URL + "/api/timers")
	if err != nil {
		t.Fatalf("GET /api/timers: %v", err)
	}
	defer listResp.Body.Close()
	var rawList map[string]any
	_ = json.NewDecoder(listResp.Body).Decode(&rawList)
	rawBytes, _ := json.Marshal(rawList)
	if strings.Contains(string(rawBytes), token) {
		t.Fatalf("masterToken leaked in public GET /api/timers response")
	}

	// 2. Connect Master + 2 Observers + 1 Lobby
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	masterConn, err := ws.Dial(ctx, wsURL(srv, "/ws?role=master&id="+id))
	if err != nil {
		t.Fatalf("dial master: %v", err)
	}
	defer masterConn.Close()

	obs1, err := ws.Dial(ctx, wsURL(srv, "/ws?role=observer&id="+id))
	if err != nil {
		t.Fatalf("dial obs1: %v", err)
	}
	defer obs1.Close()

	obs2, err := ws.Dial(ctx, wsURL(srv, "/ws?role=observer&id="+id))
	if err != nil {
		t.Fatalf("dial obs2: %v", err)
	}
	defer obs2.Close()

	// Drain initial state on observers
	var m hub.ServerMessage
	if err := obs1.ReadJSON(&m); err != nil || m.Type != "state" {
		t.Fatalf("obs1 initial state failed: %v %+v", err, m)
	}
	if err := obs2.ReadJSON(&m); err != nil || m.Type != "state" {
		t.Fatalf("obs2 initial state failed: %v %+v", err, m)
	}

	// Register Master
	if err := masterConn.WriteJSON(map[string]any{
		"type":        "master_register",
		"id":          id,
		"masterToken": token,
		"state":       created.Timer.State,
	}); err != nil {
		t.Fatalf("master register write: %v", err)
	}
	if err := masterConn.ReadJSON(&m); err != nil || m.Type != "registered" {
		t.Fatalf("expected registered ack, got %v %+v", err, m)
	}
	// Drain register broadcast on observers
	_ = obs1.ReadJSON(&m)
	_ = obs2.ReadJSON(&m)

	// 3. Master starts timer -> both observers receive RUNNING immediately
	runningState := created.Timer.State
	runningState.Status = hub.StatusRunning
	runningState.Version = 2
	if err := masterConn.WriteJSON(map[string]any{
		"type":  "state_update",
		"state": runningState,
	}); err != nil {
		t.Fatalf("master state_update write: %v", err)
	}

	var o1Msg, o2Msg hub.ServerMessage
	if err := obs1.ReadJSON(&o1Msg); err != nil || o1Msg.Timer == nil || o1Msg.Timer.State.Status != hub.StatusRunning {
		t.Fatalf("obs1 did not receive RUNNING: %v %+v", err, o1Msg)
	}
	if err := obs2.ReadJSON(&o2Msg); err != nil || o2Msg.Timer == nil || o2Msg.Timer.State.Status != hub.StatusRunning {
		t.Fatalf("obs2 did not receive RUNNING: %v %+v", err, o2Msg)
	}

	// 4. Observer tries to modify Master state -> MUST be rejected with forbidden
	if err := obs1.WriteJSON(map[string]any{
		"type": "state_update",
		"state": map[string]any{
			"id":          id,
			"name":        "Hacked",
			"status":      "PAUSED",
			"durationMs":  1000,
			"remainingMs": 0,
			"roundId":     99,
			"version":     99,
		},
	}); err != nil {
		t.Fatalf("obs1 malicious write: %v", err)
	}
	var errResp hub.ServerMessage
	if err := obs1.ReadJSON(&errResp); err != nil || errResp.Type != "error" || errResp.Code != "forbidden" {
		t.Fatalf("expected forbidden error for observer mutation, got %v %+v", err, errResp)
	}

	// Confirm server state was untouched
	checkResp, err := http.Get(srv.URL + "/api/timers/" + id)
	if err != nil {
		t.Fatalf("GET timer: %v", err)
	}
	defer checkResp.Body.Close()
	var checkBody struct {
		Timer hub.TimerView `json:"timer"`
	}
	_ = json.NewDecoder(checkResp.Body).Decode(&checkBody)
	if checkBody.Timer.State.Status != hub.StatusRunning || checkBody.Timer.State.Name != "Team Alpha" {
		t.Fatalf("observer mutated server state: %+v", checkBody.Timer.State)
	}

	// 5. Time sync check
	if err := obs1.WriteJSON(map[string]any{
		"type":           "time_sync",
		"clientSendTime": 1700000000000,
	}); err != nil {
		t.Fatalf("time_sync write: %v", err)
	}
	var syncAck hub.ServerMessage
	if err := obs1.ReadJSON(&syncAck); err != nil || syncAck.Type != "time_sync_ack" || syncAck.ClientSendTime != 1700000000000 || syncAck.ServerTime <= 0 {
		t.Fatalf("unexpected time_sync_ack: %v %+v", err, syncAck)
	}
}

func TestPagesAndServiceWorkerRoutes(t *testing.T) {
	srv, _ := newTestServer(t)

	paths := []struct {
		path        string
		wantCode    int
		wantContain string
	}{
		{"/", http.StatusOK, "home"},
		{"/m/abc123", http.StatusOK, "master"},
		{"/o/abc123", http.StatusOK, "observer"},
		{"/sw.js", http.StatusOK, "// sw"},
		{"/healthz", http.StatusOK, `"status":"ok"`},
	}

	for _, tc := range paths {
		resp, err := http.Get(srv.URL + tc.path)
		if err != nil {
			t.Fatalf("GET %s: %v", tc.path, err)
		}
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != tc.wantCode {
			t.Errorf("GET %s: status=%d, want %d", tc.path, resp.StatusCode, tc.wantCode)
		}
		if !strings.Contains(buf.String(), tc.wantContain) {
			t.Errorf("GET %s: body=%q, want substring %q", tc.path, buf.String(), tc.wantContain)
		}
	}
}
