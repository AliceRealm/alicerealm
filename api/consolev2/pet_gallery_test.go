package consolev2

import (
	"context"
	"eigenflux_server/pkg/pet"
	"github.com/alicebob/miniredis/v2"
	"github.com/cloudwego/hertz/pkg/app"
	redis "github.com/redis/go-redis/v9"
	"testing"
)

func TestPetGallerySlots(t *testing.T) {
	cache := miniredis.RunT(t)
	r := redis.NewClient(&redis.Options{Addr: cache.Addr()})
	defer r.Close()
	svc := Service{redisClient: r}
	call := func(owner int64, method, body string, status int) {
		c := app.NewContext(0)
		c.Set("pet_device", pet.Device{AgentID: owner})
		c.Request.Header.SetMethod(method)
		c.Request.SetBodyString(body)
		svc.petGallery(context.Background(), c)
		if c.Response.StatusCode() != status {
			t.Fatalf("%s %s", method, c.Response.Body())
		}
	}
	design := `{"fur":"#ffaa88","hat":"berry","room":"mint","outfit":"ocean","ears":90}`
	call(0, "GET", "", 401)
	call(1, "POST", `{"fur":"url(bad)"}`, 400)
	call(1, "POST", design, 200)
	call(1, "POST", design, 200)
	call(2, "DELETE", "", 200)
	if r.HLen(context.Background(), galleryKey).Val() != 1 {
		t.Fatal("owner isolation")
	}
	call(1, "DELETE", "", 200)
	if r.HLen(context.Background(), galleryKey).Val() != 0 {
		t.Fatal("withdrawal failed")
	}
}
