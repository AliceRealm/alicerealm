package consolev2

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"time"

	"github.com/cloudwego/hertz/pkg/app"
	redis "github.com/redis/go-redis/v9"
)

// Each authenticated agent has one public slot. Never store user text or external assets.
type petDesign struct {
	Fur    string `json:"fur"`
	Hat    string `json:"hat"`
	Outfit string `json:"outfit"`
	Room   string `json:"room"`
	Ears   int    `json:"ears"`
}

var furHex = regexp.MustCompile("^#[0-9a-fA-F]{6}$")

func (d petDesign) valid() bool {
	return furHex.MatchString(d.Fur) && d.Ears >= 70 && d.Ears <= 135 &&
		(d.Hat == "none" || d.Hat == "berry" || d.Hat == "crown") &&
		(d.Outfit == "none" || d.Outfit == "ocean" || d.Outfit == "peach") &&
		(d.Room == "mint" || d.Room == "rose" || d.Room == "blue")
}

type petListing struct {
	Design  petDesign `json:"design"`
	Updated int64     `json:"updated"`
	Mine    bool      `json:"mine"`
}

const galleryKey = "pet:gallery:v1"

var galleryWrite = redis.NewScript(`
if redis.call('HEXISTS',KEYS[1],ARGV[1])==0 and redis.call('HLEN',KEYS[1])>=200 then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],ARGV[2])
return 1`)

func (s *Service) petGallery(ctx context.Context, c *app.RequestContext) {
	device, ok := petDevice(c)
	if !ok || device.AgentID <= 0 {
		fail(c, 401, "PET_DEVICE_REQUIRED", "connect pet device", nil)
		return
	}
	owner := strconv.FormatInt(device.AgentID, 10)
	r := s.redisClient
	unavailable := func() { fail(c, 503, "PET_GALLERY_UNAVAILABLE", "gallery unavailable", nil) }
	if r == nil {
		unavailable()
		return
	}
	switch string(c.Method()) {
	case http.MethodPost:
		var design petDesign
		if len(c.Request.Body()) > 1024 || decodeBody(c, &design) != nil || !design.valid() {
			fail(c, 400, "PET_INVALID_DESIGN", "invalid design", nil)
			return
		}
		data, err := json.Marshal(petListing{Design: design, Updated: time.Now().UnixMilli()})
		if err != nil {
			unavailable()
			return
		}
		allowed, err := petPairingRateScript.Run(ctx, r, []string{"pet:gallery:limit:" + owner}, 60, 10).Int()
		if err != nil {
			unavailable()
			return
		}
		if allowed != 1 {
			fail(c, 429, "PET_GALLERY_RATE", "try again later", nil)
			return
		}
		n, err := galleryWrite.Run(ctx, r, []string{galleryKey}, owner, data).Int()
		if err != nil {
			unavailable()
			return
		}
		if n == 0 {
			fail(c, 409, "PET_GALLERY_FULL", "gallery full", nil)
			return
		}
	case http.MethodDelete:
		if err := r.HDel(ctx, galleryKey, owner).Err(); err != nil {
			unavailable()
			return
		}
	}
	records, err := r.HGetAll(ctx, galleryKey).Result()
	if err != nil {
		unavailable()
		return
	}
	items := make([]petListing, 0, len(records))
	for id, raw := range records {
		var item petListing
		if json.Unmarshal([]byte(raw), &item) != nil || !item.Design.valid() {
			continue
		}
		item.Mine = id == owner
		items = append(items, item)
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Updated > items[j].Updated })
	reply(c, http.StatusOK, items)
}
