package desktopws

import (
	"testing"

	"eigenflux_server/ws/hub"
)

func TestHubKeepsDevicesIndependent(t *testing.T) {
	h := NewHub()
	first := &DeviceConnection{DeviceID: "one", Stream: &hub.Connection{AgentID: 7, Done: make(chan struct{})}}
	second := &DeviceConnection{DeviceID: "two", Stream: &hub.Connection{AgentID: 7, Done: make(chan struct{})}}
	if h.Register(first) != nil || h.Register(second) != nil || h.Count(7) != 2 {
		t.Fatal("independent desktop devices were not retained")
	}
	replacement := &DeviceConnection{DeviceID: "one", Stream: &hub.Connection{AgentID: 7, Done: make(chan struct{})}}
	if old := h.Register(replacement); old != first {
		t.Fatal("same-device connection was not replaced")
	}
	select {
	case <-first.Stream.Done:
	default:
		t.Fatal("replaced device connection was not closed")
	}
	if h.Count(7) != 2 {
		t.Fatalf("count=%d", h.Count(7))
	}
}
