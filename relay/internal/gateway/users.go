package gateway

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"fmt"
	"hash"
	"io"
	"net/http"
	"strings"
)

// HostedAgent starts the User-Agent of the publisher's hosted relays, so
// that the gateway can count relays run by others apart from them.
const HostedAgent = "pirc-relay-hosted"

// maxSeen bounds each day's set of relays or phones seen: past it a day's
// count stops growing.
const maxSeen = 1 << 20

// seen is the relays and phones that asked for a wake today (UTC), kept
// only as HMACs under a key made each day and never stored, so that
// neither can be told from the counts nor matched across days.
type seen struct {
	day            int64
	mac            hash.Hash
	relays, phones map[string]map[[16]byte]struct{}
}

func (s *seen) reset(day int64) {
	s.day = day
	// The day before's sets go, and its key with the HMAC holding it.
	for _, m := range []map[string]map[[16]byte]struct{}{s.relays, s.phones} {
		for _, set := range m {
			clear(set)
		}
	}
	var key [32]byte
	if _, err := io.ReadFull(rand.Reader, key[:]); err != nil {
		panic(err)
	}
	s.mac = hmac.New(sha256.New, key[:])
	clear(key[:])
	s.relays = map[string]map[[16]byte]struct{}{"hosted": {}, "other": {}}
	s.phones = map[string]map[[16]byte]struct{}{"hosted": {}, "other": {}}
}

func (s *seen) mark(set map[[16]byte]struct{}, v string) {
	if len(set) >= maxSeen {
		return
	}
	s.mac.Reset()
	s.mac.Write([]byte(v))
	var k [16]byte
	copy(k[:], s.mac.Sum(nil))
	set[k] = struct{}{}
}

// relayKind is "hosted" for the publisher's hosted relays, "other" for
// every other relay.
func relayKind(r *http.Request) string {
	if strings.HasPrefix(r.UserAgent(), HostedAgent) {
		return "hosted"
	}
	return "other"
}

// sawWake notes the relay at addr asking to wake the phone holding token.
func (g *Gateway) sawWake(kind, addr, platform, token string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if day := g.cfg.Now().UTC().Unix() / 86400; day != g.seen.day || g.seen.relays == nil {
		g.seen.reset(day)
	}
	g.seen.mark(g.seen.relays[kind], addr)
	g.seen.mark(g.seen.phones[kind], platform+" "+token)
}

// MetricsHandler serves, in Prometheus's text format, how many relays
// and phones asked for a wake today (UTC), hosted and other: counts alone.
// Only wakes past the limits and for a handle served count, but anyone
// can claim to be a relay, or a hosted one: the counts can be inflated.
func (g *Gateway) MetricsHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		counts := map[string][2]int{}
		if day := g.cfg.Now().UTC().Unix() / 86400; day == g.seen.day && g.seen.relays != nil {
			for _, k := range []string{"hosted", "other"} {
				counts[k] = [2]int{len(g.seen.relays[k]), len(g.seen.phones[k])}
			}
		}
		g.mu.Unlock()
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		fmt.Fprint(w, "# HELP pirc_gateway_relays_today Relays, by internet address, that asked for a wake today (UTC): the publisher's hosted relays, or others. Since the gateway started, if later.\n# TYPE pirc_gateway_relays_today gauge\n")
		for _, k := range []string{"hosted", "other"} {
			fmt.Fprintf(w, "pirc_gateway_relays_today{relay=%q} %d\n", k, counts[k][0])
		}
		fmt.Fprint(w, "# HELP pirc_gateway_phones_today Phones a relay asked to wake today (UTC), by the relay's kind. Since the gateway started, if later.\n# TYPE pirc_gateway_phones_today gauge\n")
		for _, k := range []string{"hosted", "other"} {
			fmt.Fprintf(w, "pirc_gateway_phones_today{relay=%q} %d\n", k, counts[k][1])
		}
	})
}
