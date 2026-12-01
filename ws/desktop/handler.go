package desktopws

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/hertz-contrib/websocket"
	"github.com/redis/go-redis/v9"

	"eigenflux_server/kitex_gen/eigenflux/notification/notificationservice"
	"eigenflux_server/kitex_gen/eigenflux/pm/pmservice"
	"eigenflux_server/pkg/logger"
	petstore "eigenflux_server/pkg/pet"
	"eigenflux_server/ws/hub"
	"eigenflux_server/ws/push"
)

const (
	desktopPingInterval = 30 * time.Second
	desktopPongWait     = 45 * time.Second
	closeReplaced       = 4002
)

type Handler struct {
	store              *petstore.Store
	rdb                *redis.Client
	pmClient           pmservice.Client
	notificationClient notificationservice.Client
	hub                *Hub
	upgrader           *websocket.HertzUpgrader
}

func New(store *petstore.Store, rdb *redis.Client, pmClient pmservice.Client, notificationClient notificationservice.Client) *Handler {
	return &Handler{store: store, rdb: rdb, pmClient: pmClient, notificationClient: notificationClient, hub: Global, upgrader: &websocket.HertzUpgrader{CheckOrigin: func(*app.RequestContext) bool { return true }}}
}

func (h *Handler) Serve(ctx context.Context, c *app.RequestContext) {
	token := c.Query("token")
	device, err := h.store.AuthenticateDevice(ctx, token)
	if err != nil {
		status, code := http.StatusServiceUnavailable, "DESKTOP_DEVICE_AUTH_UNAVAILABLE"
		if errors.Is(err, petstore.ErrUnauthorized) {
			status, code = http.StatusUnauthorized, "DESKTOP_DEVICE_AUTH_INVALID"
		}
		c.JSON(status, map[string]interface{}{"error": map[string]string{"code": code, "message": "desktop device authentication failed"}})
		c.Abort()
		return
	}
	cursor, err := strconv.ParseInt(defaultValue(c.Query("cursor"), "0"), 10, 64)
	if err != nil || cursor < 0 {
		c.JSON(http.StatusBadRequest, map[string]interface{}{"error": map[string]string{"code": "DESKTOP_MESSAGE_CURSOR_INVALID", "message": "cursor must be a non-negative decimal integer"}})
		c.Abort()
		return
	}
	err = h.upgrader.Upgrade(c, func(ws *websocket.Conn) {
		connectionContext, cancel := context.WithCancel(context.Background())
		defer cancel()
		stream := &hub.Connection{AgentID: device.AgentID, Conn: ws, PMCursor: cursor, Done: make(chan struct{})}
		connection := &DeviceConnection{DeviceID: device.DeviceID, Stream: stream}
		if old := h.hub.Register(connection); old != nil {
			old.Stream.WriteMu.Lock()
			_ = old.Stream.Conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(closeReplaced, "same desktop device reconnected"))
			old.Stream.WriteMu.Unlock()
			_ = old.Stream.Conn.Close()
		}
		defer func() {
			h.hub.Unregister(connection)
			_ = ws.Close()
		}()
		logger.Default().Info("desktop messages ws: connected", "agentID", device.AgentID, "deviceID", device.DeviceID, "cursor", cursor)
		go push.Run(connectionContext, h.rdb, h.pmClient, h.notificationClient, stream)
		go h.pingLoop(connectionContext, cancel, stream)
		ws.SetReadDeadline(time.Now().Add(desktopPongWait))
		ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(desktopPongWait)) })
		for {
			if _, _, readErr := ws.ReadMessage(); readErr != nil {
				logger.Default().Info("desktop messages ws: disconnected", "agentID", device.AgentID, "deviceID", device.DeviceID, "err", readErr)
				return
			}
		}
	})
	if err != nil {
		logger.Ctx(ctx).Error("desktop messages ws: upgrade failed", "agentID", device.AgentID, "deviceID", device.DeviceID, "err", err)
	}
}

func (h *Handler) pingLoop(ctx context.Context, cancel context.CancelFunc, connection *hub.Connection) {
	ticker := time.NewTicker(desktopPingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-connection.Done:
			return
		case <-ticker.C:
			connection.WriteMu.Lock()
			err := connection.Conn.WriteMessage(websocket.PingMessage, nil)
			connection.WriteMu.Unlock()
			if err != nil {
				cancel()
				return
			}
		}
	}
}

func defaultValue(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}
