package hub

import (
	"encoding/json"
	"strings"
)

// TimerStatus represents the timer's execution state (authoritative from Master).
type TimerStatus string

const (
	StatusReady    TimerStatus = "READY"
	StatusRunning  TimerStatus = "RUNNING"
	StatusPaused   TimerStatus = "PAUSED"
	StatusOvertime TimerStatus = "OVERTIME"
)

// ConnectionStatus represents the Master's connectivity state (independent of TimerStatus).
type ConnectionStatus string

const (
	ConnOnline  ConnectionStatus = "ONLINE"
	ConnStale   ConnectionStatus = "STALE"
	ConnOffline ConnectionStatus = "OFFLINE"
)

// TimerSnapshot is the complete timer state authored by Master.
// Server treats this as opaque timing data and never runs timer logic.
type TimerSnapshot struct {
	ID                 string      `json:"id"`
	Name               string      `json:"name"`
	Status             TimerStatus `json:"status"`
	DurationMs         int64       `json:"durationMs"`
	RemainingMs        int64       `json:"remainingMs"`
	ElapsedMs          int64       `json:"elapsedMs"`
	Reminders          []int64     `json:"reminders"`
	TriggeredReminders []int64     `json:"triggeredReminders"`
	RoundID            int64       `json:"roundId"`
	Version            int64       `json:"version"`
	SentAt             int64       `json:"sentAt"`
	IsPublic           bool        `json:"isPublic"`
}

// Sanitize clamps and normalizes untrusted fields from client input.
func (s *TimerSnapshot) Sanitize() {
	s.Name = strings.TrimSpace(s.Name)
	if len(s.Name) > 80 {
		s.Name = s.Name[:80]
	}
	if s.Name == "" {
		s.Name = "Untitled Timer"
	}
	switch s.Status {
	case StatusReady, StatusRunning, StatusPaused, StatusOvertime:
	default:
		s.Status = StatusReady
	}
	if s.DurationMs < 1000 {
		s.DurationMs = 1000
	}
	if s.DurationMs > 24*60*60*1000 {
		s.DurationMs = 24 * 60 * 60 * 1000
	}
	if s.Reminders == nil {
		s.Reminders = []int64{}
	}
	if len(s.Reminders) > 20 {
		s.Reminders = s.Reminders[:20]
	}
	if s.TriggeredReminders == nil {
		s.TriggeredReminders = []int64{}
	}
	if s.RoundID < 1 {
		s.RoundID = 1
	}
	if s.Version < 1 {
		s.Version = 1
	}
}

// IsNewerOrEqual reports whether incoming snapshot s is at least as fresh as cur.
func (s TimerSnapshot) IsNewerOrEqual(cur TimerSnapshot) bool {
	if s.RoundID > cur.RoundID {
		return true
	}
	if s.RoundID < cur.RoundID {
		return false
	}
	return s.Version >= cur.Version
}

// TimerView is the public view of a timer sent to Observers and Lobby clients.
// It never includes the masterToken.
type TimerView struct {
	State            TimerSnapshot    `json:"state"`
	ConnectionStatus ConnectionStatus `json:"connectionStatus"`
	LastHeartbeatAt  int64            `json:"lastHeartbeatAt"`
	ObserverCount    int              `json:"observerCount"`
	CreatedAt        int64            `json:"createdAt"`
}

// ClientMessage is an incoming WebSocket message from a client.
type ClientMessage struct {
	Type           string          `json:"type"`
	ID             string          `json:"id,omitempty"`
	MasterToken    string          `json:"masterToken,omitempty"`
	ClientSendTime int64           `json:"clientSendTime,omitempty"`
	State          json.RawMessage `json:"state,omitempty"`
}

// ServerMessage is an outgoing WebSocket message to a client.
type ServerMessage struct {
	Type             string           `json:"type"`
	ID               string           `json:"id,omitempty"`
	Code             string           `json:"code,omitempty"`
	Message          string           `json:"message,omitempty"`
	ClientSendTime   int64            `json:"clientSendTime,omitempty"`
	ServerTime       int64            `json:"serverTime"`
	Timer            *TimerView       `json:"timer,omitempty"`
	Timers           []TimerView      `json:"timers,omitempty"`
	ConnectionStatus ConnectionStatus `json:"connectionStatus,omitempty"`
	LastHeartbeatAt  int64            `json:"lastHeartbeatAt,omitempty"`
	ObserverCount    *int             `json:"observerCount,omitempty"`
}
