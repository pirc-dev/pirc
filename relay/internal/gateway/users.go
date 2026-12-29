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

// relayAgent starts the User-Agent of every other relay (server.Software).
const relayAgent = "pirc-relay/"

// relayKinds are the counts' kinds: the publisher's hosted relays, other
// relays, and wakes from clients that do not say they are a relay.
var relayKinds = []string{"hosted", "other", "unknown"}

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
	s.relays = map[string]map[[16]byte]struct{}{}
	s.phones = map[string]map[[16]byte]struct{}{}
	for _, k := range relayKinds {
		s.relays[k] = map[[16]byte]struct{}{}
		s.phones[k] = map[[16]byte]struct{}{}
	}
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
// every other relay, by its User-Agent, and "unknown" for any other
// client: a browser, a script or a scanner.
func relayKind(r *http.Request) string {
	switch ua := r.UserAgent(); {
	case strings.HasPrefix(ua, HostedAgent):
		return "hosted"
	case strings.HasPrefix(ua, relayAgent):
		return "other"
	}
	return "unknown"
}

// sawWake notes the relay at addr having a wake sent to the phone holding
// token.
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
// and phones had a wake sent today (UTC), by kind: counts alone. Only
// wakes the push service took count, so a stale or forged handle counts
// nothing; but anyone holding a live handle can claim to be a relay, or a
// hosted one: the counts can be inflated.
func (g *Gateway) MetricsHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		counts := map[string][2]int{}
		if day := g.cfg.Now().UTC().Unix() / 86400; day == g.seen.day && g.seen.relays != nil {
			for _, k := range relayKinds {
				counts[k] = [2]int{len(g.seen.relays[k]), len(g.seen.phones[k])}
			}
		}
		g.mu.Unlock()
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		fmt.Fprint(w, "# HELP pirc_gateway_relays_today Relays, by internet address, that had a wake sent today (UTC): the publisher's hosted relays, other relays, or unknown clients. Since the gateway started, if later.\n# TYPE pirc_gateway_relays_today gauge\n")
		for _, k := range relayKinds {
			fmt.Fprintf(w, "pirc_gateway_relays_today{relay=%q} %d\n", k, counts[k][0])
		}
		fmt.Fprint(w, "# HELP pirc_gateway_phones_today Phones woken today (UTC), by the kind of relay that asked. Since the gateway started, if later.\n# TYPE pirc_gateway_phones_today gauge\n")
		for _, k := range relayKinds {
			fmt.Fprintf(w, "pirc_gateway_phones_today{relay=%q} %d\n", k, counts[k][1])
		}
	})
}
