package server

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"strings"
	"time"

	"shared-timer/internal/hub"
	"shared-timer/internal/ws"
)

const (
	wsReadTimeout  = 45 * time.Second
	wsWriteTimeout = 10 * time.Second
)

// Server wraps the HTTP mux, WebSocket handler, and embedded frontend assets.
type Server struct {
	hub     *hub.Hub
	webFS   fs.FS
	handler http.Handler
}

// New constructs a Server with the given Hub and frontend filesystem (containing index.html, master.html, observer.html, static/...).
func New(h *hub.Hub, webFS fs.FS) *Server {
	s := &Server{
		hub:   h,
		webFS: webFS,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", s.handleHealth)
	mux.HandleFunc("/ws", s.handleWS)
	mux.HandleFunc("/api/timers", s.handleTimersCollection)
	mux.HandleFunc("/api/timers/", s.handleTimerItem)
	mux.HandleFunc("/sw.js", s.handleServiceWorker)
	mux.HandleFunc("/favicon.ico", s.handleFavicon)
	mux.HandleFunc("/static/", s.handleStatic)
	mux.HandleFunc("/m/", s.handleMasterPage)
	mux.HandleFunc("/o/", s.handleObserverPage)
	mux.HandleFunc("/", s.handleHomePage)

	s.handler = mux
	return s
}

// ServeHTTP implements http.Handler.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.handler.ServeHTTP(w, r)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":     "ok",
		"serverTime": s.hub.NowMs(),
	})
}

func (s *Server) handleTimersCollection(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		timers := s.hub.ListPublicTimers()
		writeJSON(w, http.StatusOK, map[string]any{
			"timers":     timers,
			"serverTime": s.hub.NowMs(),
		})
	case http.MethodPost:
		var req struct {
			Name       string  `json:"name"`
			DurationMs int64   `json:"durationMs"`
			Reminders  []int64 `json:"reminders"`
			IsPublic   *bool   `json:"isPublic"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024)).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON payload"})
			return
		}
		if req.DurationMs <= 0 {
			req.DurationMs = 5 * 60 * 1000 // default 5 minutes
		}
		if req.Reminders == nil {
			req.Reminders = []int64{60 * 1000} // default 1 minute reminder
		}
		isPublic := true
		if req.IsPublic != nil {
			isPublic = *req.IsPublic
		}
		view, token, err := s.hub.CreateTimer(req.Name, req.DurationMs, req.Reminders, isPublic)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to create timer"})
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{
			"timer":       view,
			"masterToken": token,
			"serverTime":  s.hub.NowMs(),
		})
	default:
		w.Header().Set("Allow", "GET, POST")
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
	}
}

func (s *Server) handleTimerItem(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/api/timers/")
	id = strings.TrimSpace(id)
	if id == "" || strings.Contains(id, "/") {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid timer id"})
		return
	}

	switch r.Method {
	case http.MethodGet:
		view, ok := s.hub.GetTimer(id)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "timer not found"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"timer":      view,
			"serverTime": s.hub.NowMs(),
		})
	case http.MethodDelete:
		token := r.Header.Get("X-Master-Token")
		err := s.hub.DeleteTimer(id, token)
		if errors.Is(err, hub.ErrNotFound) {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "timer not found"})
			return
		}
		if errors.Is(err, hub.ErrUnauthorized) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "invalid master token"})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to delete timer"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
	default:
		w.Header().Set("Allow", "GET, DELETE")
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
	}
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	role := r.URL.Query().Get("role")
	timerID := r.URL.Query().Get("id")

	switch role {
	case "master", "observer":
		if timerID == "" {
			http.Error(w, "missing timer id", http.StatusBadRequest)
			return
		}
	case "lobby":
	default:
		http.Error(w, "invalid role", http.StatusBadRequest)
		return
	}

	conn, err := ws.Upgrade(w, r)
	if err != nil {
		return
	}

	client := hub.NewClient(role, timerID)
	defer func() {
		s.hub.Unsubscribe(client)
		_ = conn.Close()
	}()

	// Writer goroutine
	writeDone := make(chan struct{})
	go func() {
		defer close(writeDone)
		for data := range client.Send {
			_ = conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout))
			if err := conn.WriteText(data); err != nil {
				_ = conn.Close()
				return
			}
		}
	}()

	switch role {
	case "observer":
		s.hub.SubscribeObserver(client, timerID)
	case "lobby":
		s.hub.SubscribeLobby(client)
	}

	// Reader loop
	for {
		_ = conn.SetReadDeadline(time.Now().Add(wsReadTimeout))
		_, raw, err := conn.ReadMessage()
		if err != nil {
			break
		}

		var msg hub.ClientMessage
		if err := json.Unmarshal(raw, &msg); err != nil {
			s.sendError(client, "bad_json", "invalid JSON message")
			continue
		}

		switch msg.Type {
		case "time_sync":
			ack, _ := json.Marshal(hub.ServerMessage{
				Type:           "time_sync_ack",
				ClientSendTime: msg.ClientSendTime,
				ServerTime:     s.hub.NowMs(),
			})
			client.TrySend(ack)

		case "master_register":
			if role != "master" {
				s.sendError(client, "forbidden", "observer cannot register as master")
				continue
			}
			var snap hub.TimerSnapshot
			if err := json.Unmarshal(msg.State, &snap); err != nil {
				s.sendError(client, "bad_state", "invalid timer state")
				continue
			}
			id := msg.ID
			if id == "" {
				id = timerID
			}
			if err := s.hub.RegisterMaster(client, id, msg.MasterToken, snap); err != nil {
				code := "register_failed"
				if errors.Is(err, hub.ErrUnauthorized) {
					code = "forbidden"
				}
				s.sendError(client, code, err.Error())
				continue
			}

		case "state_update", "heartbeat":
			if role != "master" {
				s.sendError(client, "forbidden", "observer cannot modify timer state")
				continue
			}
			var snap hub.TimerSnapshot
			if err := json.Unmarshal(msg.State, &snap); err != nil {
				s.sendError(client, "bad_state", "invalid timer state")
				continue
			}
			if err := s.hub.UpdateMasterState(client, snap, msg.Type == "heartbeat"); err != nil {
				code := "update_failed"
				if errors.Is(err, hub.ErrUnauthorized) {
					code = "forbidden"
				} else if errors.Is(err, hub.ErrNotFound) {
					code = "not_found"
				}
				s.sendError(client, code, err.Error())
				continue
			}

		case "delete_timer":
			if role != "master" {
				s.sendError(client, "forbidden", "observer cannot delete timer")
				continue
			}
			if err := s.hub.DeleteTimer(client.TimerID, client.MasterToken); err != nil {
				s.sendError(client, "delete_failed", err.Error())
				continue
			}

		default:
			s.sendError(client, "unknown_type", "unsupported message type")
		}
	}

	s.hub.Unsubscribe(client)
	<-writeDone
}

func (s *Server) sendError(c *hub.Client, code, message string) {
	data, _ := json.Marshal(hub.ServerMessage{
		Type:       "error",
		Code:       code,
		Message:    message,
		ServerTime: s.hub.NowMs(),
	})
	c.TrySend(data)
}

func (s *Server) handleHomePage(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	s.serveHTML(w, r, "index.html")
}

func (s *Server) handleMasterPage(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/m/")
	if id == "" || strings.Contains(id, "/") {
		http.NotFound(w, r)
		return
	}
	s.serveHTML(w, r, "master.html")
}

func (s *Server) handleObserverPage(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/o/")
	if id == "" || strings.Contains(id, "/") {
		http.NotFound(w, r)
		return
	}
	s.serveHTML(w, r, "observer.html")
}

func (s *Server) handleServiceWorker(w http.ResponseWriter, r *http.Request) {
	data, err := fs.ReadFile(s.webFS, "static/sw.js")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Service-Worker-Allowed", "/")
	_, _ = w.Write(data)
}

func (s *Server) handleFavicon(w http.ResponseWriter, r *http.Request) {
	if s.webFS == nil {
		http.NotFound(w, r)
		return
	}
	data, err := fs.ReadFile(s.webFS, "static/favicon.svg")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "image/svg+xml")
	w.Header().Set("Cache-Control", "public, max-age=86400")
	_, _ = w.Write(data)
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if s.webFS == nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.FileServer(http.FS(s.webFS)).ServeHTTP(w, r)
}

func (s *Server) serveHTML(w http.ResponseWriter, r *http.Request, name string) {
	if s.webFS == nil {
		http.Error(w, "frontend assets not loaded", http.StatusInternalServerError)
		return
	}
	data, err := fs.ReadFile(s.webFS, name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(data)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
