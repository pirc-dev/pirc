// Joining: the relay pairs the device that shows a code with the account's
// phone that types it, by the code's eight lookup characters, and passes
// their steps along unread. Each lookup pairs once; a wait ends after the
// code's ten minutes, and the join with it. A side whose connection goes
// mid-join (a phone that switches apps) is held for RejoinTimeout: the
// steps meant for it wait, and it takes its place again when it comes back
// with the same key, the device by waiting under the same lookup, the
// phone by logging in to the account.

package hosted

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"regexp"
	"time"

	"github.com/coder/websocket"
	pb1 "pirc.dev/relay/internal/pb/pirc/v1alpha1"
	pb "pirc.dev/relay/internal/pb/pirc/v1alpha2"
)

// Eight Crockford base32 characters, upper case.
var lookupPattern = regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{8}$`)

type joinWait struct {
	lookup  string
	conn    *conn
	att     *Attested
	started time.Time
	timer   *time.Timer
}

// A join holds no step. Its attestation is the joining phone's, kept
// until the account's phone publishes a list that has the device (see
// storeAttestationsLocked), so that a join that fails stores nothing.
type join struct {
	id     string
	lookup string
	// The sides, nil while one is away; their keys, and the phone's
	// account, stay.
	device, client       *conn
	deviceKey, clientKey []byte
	// The phone's account, by ID: an account with no connection is
	// unloaded, and loaded again as another value.
	acctID []byte
	// Steps sent toward each side that it has not answered yet: the
	// steps alternate, so a side's next step says it has the ones before.
	// A side that comes back is sent them again, since one written to a
	// connection that was going may never have arrived.
	unansweredDevice, unansweredClient []*pb.Frame
	// Each side's last step, to drop one it sends again on coming back.
	lastFromDevice, lastFromClient []byte
	// The end of a side's absence.
	away  *time.Timer
	steps int
	timer *time.Timer
	att   *Attested
}

// counter counts lookups in the hour since `since`.
type counter struct {
	n     int
	since time.Time
}

type joins struct {
	waits  map[string]*joinWait
	active map[string]*join
	// Joins ended while their device was away, by lookup, for a while: a
	// device coming back is told, rather than waiting again.
	endedAway map[string]*join
	// Waits by address, and lookups this hour by account and by address.
	waitsByAddr     map[string]int
	lookupsByAcct   map[string]*counter
	lookupsByAddr   map[string]*counter
	lastCounterTrim time.Time
}

func newJoins() joins {
	return joins{
		waits:         map[string]*joinWait{},
		active:        map[string]*join{},
		endedAway:     map[string]*join{},
		waitsByAddr:   map[string]int{},
		lookupsByAcct: map[string]*counter{},
		lookupsByAddr: map[string]*counter{},
	}
}

// count adds one to key's count this hour; false when that would pass max.
func count(m map[string]*counter, key string, max int, now time.Time) bool {
	c := m[key]
	if c == nil || now.Sub(c.since) >= time.Hour {
		c = &counter{since: now}
		m[key] = c
	}
	if c.n >= max {
		return false
	}
	c.n++
	return true
}

func (j *joins) trimCounters(now time.Time) {
	if now.Sub(j.lastCounterTrim) < time.Hour {
		return
	}
	j.lastCounterTrim = now
	for _, m := range []map[string]*counter{j.lookupsByAcct, j.lookupsByAddr} {
		for k, c := range m {
			if now.Sub(c.since) >= time.Hour {
				delete(m, k)
			}
		}
	}
}

func (s *Server) joinWait(ctx context.Context, c *conn, w *pb.JoinWait) *frameError {
	if !lookupPattern.MatchString(w.GetLookup()) {
		return invalid("a lookup is eight Crockford base32 characters, upper case")
	}
	var att *Attested
	if w.GetAttestation() != nil {
		if s.cfg.Verifier == nil {
			return denied("this relay takes no attestations")
		}
		a, err := s.cfg.Verifier.Attest(ctx, w.GetAttestation(), s.attestData(c))
		if err != nil {
			return denied("attestation refused: " + err.Error())
		}
		att = &a
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	j := &s.joins
	if c.wait == nil && c.joinID == "" {
		if jn := j.endedAway[w.GetLookup()]; jn != nil && bytes.Equal(jn.deviceKey, c.key) {
			delete(j.endedAway, w.GetLookup())
			s.log.Info("join side back, but its join had ended", "key", shortKey(c.key), "lookup", shortLookup(jn.lookup))
			c.queue(&pb.Frame{Body: &pb.Frame_JoinEnded{JoinEnded: &pb.JoinEnded{JoinId: jn.id}}})
			return nil
		}
		for _, jn := range j.active {
			if jn.device == nil && jn.lookup == w.GetLookup() && bytes.Equal(jn.deviceKey, c.key) {
				s.rejoinLocked(jn, c, true)
				return nil
			}
		}
	}
	if c.wait != nil || c.joinID != "" {
		return invalid("already waiting for a join")
	}
	if j.waitsByAddr[c.addr] >= s.addrCap(c.addr, s.cfg.MaxWaitsPerAddr) || len(j.waits) >= s.cfg.MaxWaits {
		return rateLimited("too many joins waiting")
	}
	if j.waits[w.GetLookup()] != nil {
		return invalid("a join with this lookup is waiting")
	}
	wait := &joinWait{lookup: w.GetLookup(), conn: c, att: att, started: s.cfg.Now()}
	wait.timer = time.AfterFunc(s.cfg.JoinTimeout, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if j.waits[wait.lookup] == wait {
			s.unwaitLocked(wait)
			c.queue(errorFrame(pb1.ErrorCode_ERROR_CODE_TIMEOUT, "the join code expired", ""))
		}
	})
	j.waits[wait.lookup] = wait
	j.waitsByAddr[c.addr]++
	c.wait = wait
	s.log.Info("join waits", "key", shortKey(c.key), "lookup", shortLookup(wait.lookup))
	return nil
}

// unwaitLocked ends a wait. Under s.mu.
func (s *Server) unwaitLocked(w *joinWait) {
	j := &s.joins
	w.timer.Stop()
	delete(j.waits, w.lookup)
	if j.waitsByAddr[w.conn.addr]--; j.waitsByAddr[w.conn.addr] <= 0 {
		delete(j.waitsByAddr, w.conn.addr)
	}
	w.conn.wait = nil
}

func (s *Server) joinLookup(c *conn, l *pb.JoinLookup) *frameError {
	j := &s.joins
	now := s.cfg.Now()
	j.trimCounters(now)
	// Only the account's phone signs a device on; a refused lookup spends
	// nothing and leaves the wait.
	if c.role != pb.DeviceRole_DEVICE_ROLE_CLIENT || !bytes.Equal(c.key, c.acct.list.phoneKey) {
		return denied("only the account's phone looks up a join")
	}
	// A new lookup from the phone gives up a join it was put back in.
	if old := j.active[c.joinID]; old != nil {
		s.log.Info("join given up for a new lookup", "account", c.accountName(), "lookup", shortLookup(old.lookup))
		s.endJoinLocked(old, c)
	}
	if !count(j.lookupsByAcct, string(c.acct.id), s.cfg.MaxLookupsPerAccount, now) || !count(j.lookupsByAddr, c.addr, s.addrCap(c.addr, s.cfg.MaxLookupsPerAddr), now) {
		return rateLimited("too many join lookups; try again in an hour")
	}
	w := j.waits[l.GetLookup()]
	if w == nil || w.conn == c {
		s.log.Info("join lookup found no wait", "account", c.accountName(), "lookup", shortLookup(l.GetLookup()))
		return &frameError{code: pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND, msg: "no device waits with that code"}
	}
	s.unwaitLocked(w)
	idb := make([]byte, 16)
	rand.Read(idb)
	jn := &join{id: hex.EncodeToString(idb), lookup: w.lookup, device: w.conn, client: c, deviceKey: w.conn.key, clientKey: c.key, acctID: c.acct.id, att: w.att}
	left := s.cfg.JoinTimeout - now.Sub(w.started)
	jn.timer = time.AfterFunc(max(left, 0), func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if j.active[jn.id] == jn {
			s.endJoinLocked(jn, nil)
		}
	})
	j.active[jn.id] = jn
	s.log.Info("join paired", "account", c.accountName(), "lookup", shortLookup(jn.lookup))
	w.conn.joinID, c.joinID = jn.id, jn.id
	c.queue(&pb.Frame{Body: &pb.Frame_JoinPaired{JoinPaired: &pb.JoinPaired{RequestId: l.GetRequestId(), JoinId: jn.id}}})
	w.conn.queue(&pb.Frame{Body: &pb.Frame_JoinPaired{JoinPaired: &pb.JoinPaired{JoinId: jn.id}}})
	return nil
}

// storeAttestationsLocked writes the attestation of each live join of a
// whose device the list a now has lists, and forgets it. Under s.mu.
func (s *Server) storeAttestationsLocked(a *account) {
	for _, jn := range s.joins.active {
		if jn.att == nil || !bytes.Equal(jn.acctID, a.id) {
			continue
		}
		if _, role := a.list.deviceFor(jn.deviceKey); role != pb.DeviceRole_DEVICE_ROLE_CLIENT {
			continue
		}
		if err := s.store.AddAttestation(a.id, jn.deviceKey, jn.att.Kind, jn.att.Ident); err != nil {
			s.log.Error("cannot store an attestation", "err", err)
			continue
		}
		jn.att = nil
	}
}

// armIdleLocked closes c when it has been logged in without an account
// and in no wait or join for NoAccountIdle. Under s.mu.
func (s *Server) armIdleLocked(c *conn) {
	c.idle = time.AfterFunc(s.cfg.NoAccountIdle, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if _, ok := s.conns[c]; !ok || c.acct != nil {
			return
		}
		if c.wait == nil && c.joinID == "" {
			c.close(websocket.StatusPolicyViolation, "idle")
			return
		}
		s.armIdleLocked(c)
	})
}

// in says whether c is a side of jn.
func (jn *join) in(c *conn) bool {
	return c != nil && (c == jn.device || c == jn.client)
}

// stepLocked passes c's step to the other side of jn, now or when it
// comes back, and keeps it until that side answers. Under s.mu.
func (s *Server) stepLocked(jn *join, c *conn, step []byte) {
	f := &pb.Frame{Body: &pb.Frame_JoinMessage{JoinMessage: &pb.JoinMessage{JoinId: jn.id, Step: step}}}
	if c == jn.device {
		jn.lastFromDevice, jn.unansweredDevice = step, nil
		jn.unansweredClient = append(jn.unansweredClient, f)
		if jn.client != nil {
			jn.client.queue(f)
		}
		return
	}
	jn.lastFromClient, jn.unansweredClient = step, nil
	jn.unansweredDevice = append(jn.unansweredDevice, f)
	if jn.device != nil {
		jn.device.queue(f)
	}
}

// leaveLocked holds jn for its side c, whose connection went, until
// RejoinTimeout ends it unless every side is back. Both sides may be away
// at once: on one phone, the app switched to has not reconnected yet when
// the one switched from drops. Under s.mu.
func (s *Server) leaveLocked(jn *join, c *conn) {
	c.joinID = ""
	if c == jn.device {
		jn.device = nil
	} else {
		jn.client = nil
	}
	if jn.away == nil {
		jn.away = time.AfterFunc(s.cfg.RejoinTimeout, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.joins.active[jn.id] == jn && (jn.device == nil || jn.client == nil) {
				s.log.Info("join ended: a side did not come back", "lookup", shortLookup(jn.lookup))
				s.endJoinLocked(jn, nil)
			}
		})
	}
}

// rejoinLocked puts c back as a side of jn, with the steps kept for it.
// The device is told the join's ID again. Under s.mu.
func (s *Server) rejoinLocked(jn *join, c *conn, device bool) {
	c.joinID = jn.id
	var pending []*pb.Frame
	if device {
		jn.device, pending = c, jn.unansweredDevice
		c.queue(&pb.Frame{Body: &pb.Frame_JoinPaired{JoinPaired: &pb.JoinPaired{JoinId: jn.id}}})
	} else {
		jn.client, pending = c, jn.unansweredClient
	}
	for _, f := range pending {
		c.queue(f)
	}
	if jn.device != nil && jn.client != nil && jn.away != nil {
		jn.away.Stop()
		jn.away = nil
	}
	s.log.Info("join side back", "key", shortKey(c.key), "lookup", shortLookup(jn.lookup), "steps", len(pending))
}

// rejoinClientLocked puts c, the account's phone logged in again, back in
// a join it left. Under s.mu.
func (s *Server) rejoinClientLocked(c *conn) {
	for _, jn := range s.joins.active {
		if jn.client == nil && bytes.Equal(jn.acctID, c.acct.id) && bytes.Equal(jn.clientKey, c.key) && c.joinID == "" {
			s.rejoinLocked(jn, c, false)
		}
	}
}

// endJoinLocked ends a join and tells its sides, but for `by`, which
// ended it. Under s.mu.
func (s *Server) endJoinLocked(jn *join, by *conn) {
	jn.timer.Stop()
	if jn.away != nil {
		jn.away.Stop()
	}
	delete(s.joins.active, jn.id)
	if jn.device == nil {
		j := &s.joins
		j.endedAway[jn.lookup] = jn
		time.AfterFunc(s.cfg.RejoinTimeout, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			if j.endedAway[jn.lookup] == jn {
				delete(j.endedAway, jn.lookup)
			}
		})
	}
	for _, side := range []*conn{jn.device, jn.client} {
		if side == nil {
			continue
		}
		side.joinID = ""
		if side != by {
			side.queue(&pb.Frame{Body: &pb.Frame_JoinEnded{JoinEnded: &pb.JoinEnded{JoinId: jn.id}}})
		}
	}
}

func (s *Server) joinMessage(c *conn, m *pb.JoinMessage) *frameError {
	jn := s.joins.active[m.GetJoinId()]
	if jn == nil || !jn.in(c) {
		return &frameError{code: pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND, msg: "no such join"}
	}
	if len(m.GetStep()) > maxJoinStepBytes {
		return &frameError{code: pb1.ErrorCode_ERROR_CODE_TOO_LARGE, msg: "join step too large"}
	}
	if c == jn.device && bytes.Equal(jn.lastFromDevice, m.GetStep()) || c == jn.client && bytes.Equal(jn.lastFromClient, m.GetStep()) {
		return nil // the same step again, from a side back
	}
	if jn.steps++; jn.steps > maxJoinSteps {
		s.endJoinLocked(jn, nil)
		return invalid("too many join steps")
	}
	s.stepLocked(jn, c, m.GetStep())
	return nil
}

func (s *Server) joinEnded(c *conn, id string) {
	jn := s.joins.active[id]
	if jn == nil {
		return
	}
	// A side away ends it from its new connection too.
	away := jn.device == nil && bytes.Equal(jn.deviceKey, c.key) || jn.client == nil && bytes.Equal(jn.clientKey, c.key)
	if jn.in(c) || away {
		s.endJoinLocked(jn, c)
	}
}

// dropLocked ends c's wait or join, when it goes. Under s.mu.
func (j *joins) dropLocked(s *Server, c *conn) {
	if c.wait != nil {
		s.log.Info("join wait ended: its connection closed", "key", shortKey(c.key), "lookup", shortLookup(c.wait.lookup), "after", s.cfg.Now().Sub(c.wait.started).Round(time.Second), "why", c.endedWhy())
		s.unwaitLocked(c.wait)
	}
	if jn := j.active[c.joinID]; jn != nil {
		s.log.Info("join side away: its connection closed", "account", c.accountName(), "key", shortKey(c.key), "lookup", shortLookup(jn.lookup), "why", c.endedWhy())
		s.leaveLocked(jn, c)
	}
}

// shortLookup is enough of a join's lookup to match its wait to a phone's
// lookup in the log.
func shortLookup(l string) string {
	if len(l) > 6 {
		return l[:6]
	}
	return l
}
