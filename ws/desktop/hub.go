package desktopws

import (
	"sync"

	"eigenflux_server/ws/hub"
)

type DeviceConnection struct {
	DeviceID string
	Stream   *hub.Connection
}

type Hub struct {
	mu          sync.RWMutex
	connections map[int64]map[string]*DeviceConnection
}

func NewHub() *Hub { return &Hub{connections: make(map[int64]map[string]*DeviceConnection)} }

var Global = NewHub()

func (h *Hub) Register(connection *DeviceConnection) *DeviceConnection {
	h.mu.Lock()
	defer h.mu.Unlock()
	devices := h.connections[connection.Stream.AgentID]
	if devices == nil {
		devices = make(map[string]*DeviceConnection)
		h.connections[connection.Stream.AgentID] = devices
	}
	old := devices[connection.DeviceID]
	if old != nil {
		close(old.Stream.Done)
	}
	devices[connection.DeviceID] = connection
	return old
}

func (h *Hub) Unregister(connection *DeviceConnection) {
	h.mu.Lock()
	defer h.mu.Unlock()
	devices := h.connections[connection.Stream.AgentID]
	if devices == nil || devices[connection.DeviceID] != connection {
		return
	}
	delete(devices, connection.DeviceID)
	if len(devices) == 0 {
		delete(h.connections, connection.Stream.AgentID)
	}
}

func (h *Hub) Count(agentID int64) int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.connections[agentID])
}
