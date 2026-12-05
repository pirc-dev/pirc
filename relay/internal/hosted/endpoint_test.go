package hosted

// Host endpoints: one connection per computer announcing its pis'
// sessions; take-over between connections of one key; the keep, and the
// opens held in it.

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	pb1 "pirc.dev/relay/internal/pb/pirc/v1alpha1"
	pb "pirc.dev/relay/internal/pb/pirc/v1alpha2"
)

// loginHello logs d in to account with this Hello's instance and flag,
// returning the connection and the frame that ended the login.
func (h *harness) loginHello(d dev, account []byte, instance string, endpoint bool) (*client, *pb.Frame) {
	h.t.Helper()
	ws, _, err := h.dialRaw(Path)
	if err != nil {
		h.t.Fatal(err)
	}
	ws.SetReadLimit(64 << 20)
	c := newClient(h.t, ws, d)
	h.t.Cleanup(func() { ws.CloseNow() })
	c.send(&pb.Frame{Body: &pb.Frame_Hello{Hello: &pb.Hello{ProtocolVersion: pb.ProtocolVersion_PROTOCOL_VERSION_V1ALPHA2, PublicKey: d.pub, AccountId: account, InstanceId: instance, HostEndpoint: endpoint}}})
	f := c.next()
	ch := f.GetChallenge()
	if ch == nil {
		return c, f
	}
	c.send(&pb.Frame{Body: &pb.Frame_Auth{Auth: &pb.Auth{Signature: ed25519.Sign(d.priv, framed(AuthContext, account, []byte(origin), ch.Nonce))}}})
	return c, c.next()
}

// endpoint logs in d's host endpoint with an instance.
func (h *harness) endpoint(d dev, account []byte, instance string) *client {
	h.t.Helper()
	c, f := h.loginHello(d, account, instance, true)
	if f.GetWelcome() == nil {
		h.t.Fatalf("host endpoint not welcomed: %v", f)
	}
	return c
}

// direct logs in d as a pi connected directly, with an instance.
func (h *harness) direct(d dev, account []byte, instance string) *client {
	h.t.Helper()
	c, f := h.loginHello(d, account, instance, false)
	if f.GetWelcome() == nil {
		h.t.Fatalf("pi not welcomed: %v", f)
	}
	return c
}

// waitKeeps waits for the account to have n keeps.
func (h *harness) waitKeeps(id []byte, n int) {
	h.t.Helper()
	for i := 0; i < 400; i++ {
		h.srv.mu.Lock()
		got := 0
		if a := h.srv.accounts[string(id)]; a != nil {
			got = len(a.keeps)
		}
		h.srv.mu.Unlock()
		if got == n {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	h.t.Fatalf("the account does not have %d keeps", n)
}

// endKeeps ends every keep of the account now, as its timer would.
func (h *harness) endKeeps(id []byte) {
	h.t.Helper()
	h.srv.mu.Lock()
	defer h.srv.mu.Unlock()
	a := h.srv.accounts[string(id)]
	if a == nil {
		return
	}
	for k := range a.keeps {
		h.srv.endKeepLocked(a, k)
	}
}

// owner is how the relay holds a session: "" for none, "kept", or the
// instance of the connection that owns it, with "+" for a host endpoint.
func (h *harness) owner(id []byte, ref *pb1.SessionRef) string {
	h.srv.mu.Lock()
	defer h.srv.mu.Unlock()
	a := h.srv.accounts[string(id)]
	if a == nil {
		return ""
	}
	se := a.sessions[idOf(ref)]
	switch {
	case se == nil:
		return ""
	case se.owner == nil && se.kept != nil:
		return "kept"
	case se.owner == nil || se.kept != nil:
		return "both or neither"
	case se.owner.hostEndpoint:
		return se.owner.instance + "+"
	}
	return se.owner.instance
}

// waitOwner waits for the relay to hold the session as want (owner).
func (h *harness) waitOwner(id []byte, ref *pb1.SessionRef, want string) {
	h.t.Helper()
	got := ""
	for i := 0; i < 400; i++ {
		if got = h.owner(id, ref); got == want {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	h.t.Fatalf("session %s held as %q, not %q", ref.GetSessionId(), got, want)
}

// serverConn is the newest of the relay's connections of the account
// with this instance.
func (h *harness) serverConn(id []byte, instance string) *conn {
	h.srv.mu.Lock()
	defer h.srv.mu.Unlock()
	var out *conn
	for c := range h.srv.accounts[string(id)].conns {
		if c.instance == instance && (out == nil || c.seq > out.seq) {
			out = c
		}
	}
	return out
}

// carried is how many sessions the newest connection of the instance
// carries.
func (h *harness) carried(id []byte, instance string) int {
	c := h.serverConn(id, instance)
	h.srv.mu.Lock()
	defer h.srv.mu.Unlock()
	return c.sessions
}

func refOf(host dev, session, instance string) *pb1.SessionRef {
	return &pb1.SessionRef{HostKey: host.pub, SessionId: session, InstanceId: instance}
}

func endFrame(ref *pb1.SessionRef) *pb.Frame {
	return &pb.Frame{Body: &pb.Frame_SessionEnd{SessionEnd: &pb.SessionEnd{Session: ref}}}
}

func goneFrame(instance string) *pb.Frame {
	return &pb.Frame{Body: &pb.Frame_InstanceGone{InstanceGone: &pb.InstanceGone{InstanceId: instance}}}
}

func ended(c *client) *pb1.SessionRef {
	c.t.Helper()
	return c.until("SessionEnded", func(f *pb.Frame) bool { return f.GetSessionEnded() != nil }).GetSessionEnded().Session
}

func updated(c *client) *pb.SessionEntry {
	c.t.Helper()
	return c.until("SessionUpdated", func(f *pb.Frame) bool { return f.GetSessionUpdated() != nil }).GetSessionUpdated().Entry
}

func isEnded(f *pb.Frame) bool { return f.GetSessionEnded() != nil }

// openTo opens a channel from c to proc as open does, and returns the
// open proc was given.
func openTo(t *testing.T, c, proc *client, host dev, instance, request string) *pb.OpenChannel {
	t.Helper()
	c.send(openFrame(request, host, instance, filled(1, OpenMessageBytes)))
	f := c.until("ChannelOpened "+request, func(f *pb.Frame) bool {
		return f.GetChannelOpened().GetRequestId() == request || f.GetError().GetRequestId() == request
	})
	if f.GetError() != nil {
		t.Fatalf("open %s: %v", request, f.GetError())
	}
	o := proc.until("OpenChannel", func(f *pb.Frame) bool { return f.GetOpenChannel() != nil }).GetOpenChannel()
	if o.ChannelId != f.GetChannelOpened().ChannelId || o.RequestId != "" || len(o.HostKey) != 0 || o.InstanceId != "" {
		t.Fatalf("the process was given %v", o)
	}
	return o
}

// pending is an open sent and not yet answered.
func pending(c *client, host dev, instance, request string) {
	c.t.Helper()
	c.send(openFrame(request, host, instance, filled(1, OpenMessageBytes)))
	c.quiet("an answer to "+request, func(f *pb.Frame) bool {
		return f.GetChannelOpened().GetRequestId() == request || f.GetError().GetRequestId() == request
	})
}

func opened(c *client, request string) uint64 {
	c.t.Helper()
	f := c.until("ChannelOpened "+request, func(f *pb.Frame) bool {
		return f.GetChannelOpened().GetRequestId() == request || f.GetError().GetRequestId() == request
	})
	if f.GetError() != nil {
		c.t.Fatalf("open %s: %v", request, f.GetError())
	}
	return f.GetChannelOpened().ChannelId
}

func gotOpen(c *client) *pb.OpenChannel {
	c.t.Helper()
	return c.until("OpenChannel", func(f *pb.Frame) bool { return f.GetOpenChannel() != nil }).GetOpenChannel()
}

func noOpen(c *client) {
	c.t.Helper()
	c.quiet("OpenChannel", func(f *pb.Frame) bool { return f.GetOpenChannel() != nil })
}

func TestHostEndpointLogin(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	id := sa.ta.id
	// Welcome says the relay takes host endpoints, to every role.
	for _, c := range []struct {
		d        dev
		instance string
		endpoint bool
	}{{sa.hst, "h1", true}, {sa.hst, "p1", false}, {sa.phone, "", false}} {
		_, f := h.loginHello(c.d, id, c.instance, c.endpoint)
		if !f.GetWelcome().GetHostEndpoints() {
			t.Errorf("%s: %v", c.instance, f)
		}
	}
	// A flag from anything but a computer with an instance: INVALID.
	for _, c := range []struct {
		about    string
		d        dev
		account  []byte
		instance string
	}{
		{"a client", sa.phone, id, ""},
		{"a client with an instance", sa.phone, id, "h1"},
		{"a computer without an instance", sa.hst, id, ""},
		{"no account", sa.hst, nil, ""},
		{"a read-only key", readOnlyOf(sa.phone), id, ""},
	} {
		_, f := h.loginHello(c.d, c.account, c.instance, true)
		if code(f.GetError()) != pb1.ErrorCode_ERROR_CODE_INVALID {
			t.Errorf("%s: %v", c.about, f)
		}
	}
}

func TestHostEndpointAnnounces(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	id := sa.ta.id
	subscribe(sa.p)
	e := h.endpoint(sa.hst, id, "h1")
	// Any instance under its key, each entry naming the host endpoint.
	for _, ref := range []*pb1.SessionRef{refOf(sa.hst, "s1", "p1"), refOf(sa.hst, "s2", "p2"), refOf(sa.hst, "s3", "h1")} {
		e.send(announceFrame(ref, []*pb.SealedCopy{sealedTo(box(sa.phone), ref.SessionId)}, nil))
		if u := updated(sa.p); u.Session.SessionId != ref.SessionId || u.HostInstanceId != "h1" {
			t.Errorf("entry %v", u)
		}
	}
	l := subscribe(sa.p)
	if len(l.Sessions) != 3 {
		t.Fatalf("list %v", l)
	}
	for _, s := range l.Sessions {
		if s.HostInstanceId != "h1" {
			t.Errorf("listed %v", s)
		}
	}
	// Not another computer's key.
	e.send(announceFrame(refOf(sa.phone, "s4", "p1"), nil, nil))
	if er := e.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_PERMISSION_DENIED {
		t.Errorf("another key's session: %v", er)
	}
	// A pi connected directly announces its own instance only, as before,
	// and its entries name no host endpoint.
	p := h.direct(sa.hst, id, "p9")
	p.send(announceFrame(refOf(sa.hst, "s5", "p1"), nil, nil))
	if er := p.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_INVALID {
		t.Errorf("a direct pi announcing another instance: %v", er)
	}
	p.send(announceFrame(refOf(sa.hst, "s6", "p9"), nil, nil))
	if u := updated(sa.p); u.Session.SessionId != "s6" || u.HostInstanceId != "" {
		t.Errorf("a direct pi's entry %v", u)
	}
}

// Take-over between a direct pi and a host endpoint of the same key,
// both ways: the newest announcement owns the session, and the one it was
// taken from keeps nothing of it.
func TestTakeoverBothWays(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	id := sa.ta.id
	ref := refOf(sa.hst, "s1", "p1")
	subscribe(sa.p)
	announce := func(c *client) { c.send(announceFrame(ref, nil, nil)) }

	p := h.direct(sa.hst, id, "p1")
	announce(p)
	h.waitOwner(id, ref, "p1")
	updated(sa.p)
	// The host endpoint takes it from the pi.
	e := h.endpoint(sa.hst, id, "h1")
	announce(e)
	h.waitOwner(id, ref, "h1+")
	if u := updated(sa.p); u.HostInstanceId != "h1" {
		t.Errorf("taken by the host endpoint: %v", u)
	}
	if n := h.carried(id, "p1"); n != 0 {
		t.Errorf("the pi still counts %d sessions", n)
	}
	// The pi no longer owns it: it cannot end it, and closing keeps
	// nothing.
	p.send(endFrame(ref))
	if er := p.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("ended by the pi it was taken from: %v", er)
	}
	p.ws.Close(websocket.StatusNormalClosure, "")
	time.Sleep(50 * time.Millisecond)
	h.waitKeeps(id, 0)
	h.waitOwner(id, ref, "h1+")
	sa.p.quiet("SessionEnded", isEnded)

	// A pi connected directly takes it back.
	p2 := h.direct(sa.hst, id, "p1")
	announce(p2)
	h.waitOwner(id, ref, "p1")
	if u := updated(sa.p); u.HostInstanceId != "" {
		t.Errorf("taken back by the pi: %v", u)
	}
	if n := h.carried(id, "h1"); n != 0 {
		t.Errorf("the host endpoint still counts %d sessions", n)
	}
	e.send(endFrame(ref))
	if er := e.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("ended by the host endpoint it was taken from: %v", er)
	}
	e.ws.Close(websocket.StatusNormalClosure, "")
	time.Sleep(50 * time.Millisecond)
	h.waitKeeps(id, 0)
	h.waitOwner(id, ref, "p1")
	sa.p.quiet("SessionEnded", isEnded)

	// Another host endpoint of the key takes it, and another computer's
	// cannot.
	e2 := h.endpoint(sa.hst, id, "h2")
	announce(e2)
	h.waitOwner(id, ref, "h2+")
	other := newDev(6)
	h.publish(id, sa.ta.next(append(sa.ta.devices, entry(other, RoleComputer))...))
	o := h.endpoint(other, id, "h3")
	o.send(announceFrame(ref, nil, nil))
	if er := o.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_PERMISSION_DENIED {
		t.Errorf("another computer's host endpoint: %v", er)
	}
	h.waitOwner(id, ref, "h2+")
}

func TestKeep(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SessionKeep = time.Hour })
	sa := newSealedAccount(h)
	id := sa.ta.id
	s1, s2 := refOf(sa.hst, "s1", "p1"), refOf(sa.hst, "s2", "p2")
	subscribe(sa.p)
	e := h.endpoint(sa.hst, id, "h1")
	e.send(announceFrame(s1, []*pb.SealedCopy{sealedTo(box(sa.phone), "one")}, nil))
	e.send(announceFrame(s2, nil, nil))
	h.waitSessions(id, 2)

	// Closed with sessions: kept, still listed as they were, nothing
	// ended.
	e.ws.Close(websocket.StatusNormalClosure, "")
	h.waitKeeps(id, 1)
	h.waitOwner(id, s1, "kept")
	h.waitOwner(id, s2, "kept")
	sa.p.quiet("SessionEnded", isEnded)
	if l := subscribe(sa.p); len(l.Sessions) != 2 {
		t.Errorf("kept sessions listed: %v", l)
	} else {
		for _, s := range l.Sessions {
			if s.HostInstanceId != "h1" || s.Session.GetSessionId() == "s1" && len(s.Sealed) == 0 {
				t.Errorf("kept entry %v", s)
			}
		}
	}

	// The next host endpoint takes one; the other stays kept until the
	// keep ends, then ends.
	e2 := h.endpoint(sa.hst, id, "h1")
	e2.send(announceFrame(s1, nil, nil))
	h.waitOwner(id, s1, "h1+")
	h.waitOwner(id, s2, "kept")
	h.waitKeeps(id, 1)
	h.endKeeps(id)
	if r := ended(sa.p); r.SessionId != "s2" {
		t.Errorf("ended %v", r)
	}
	h.waitOwner(id, s1, "h1+")
	h.waitKeeps(id, 0)

	// A direct pi takes a kept session of its instance; the keep, empty,
	// goes.
	s3 := refOf(sa.hst, "s3", "p3")
	e2.send(announceFrame(s3, nil, nil))
	h.waitOwner(id, s3, "h1+")
	e2.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s3, "kept")
	p3 := h.direct(sa.hst, id, "p3")
	p3.send(announceFrame(s3, nil, nil))
	h.waitOwner(id, s3, "p3")
	h.waitOwner(id, s1, "kept")
	// And a host endpoint takes a direct pi's, kept.
	p3.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s3, "kept")
	h.waitKeeps(id, 2)
	e3 := h.endpoint(sa.hst, id, "h1")
	e3.send(announceFrame(s3, nil, nil))
	e3.send(announceFrame(s1, nil, nil))
	h.waitOwner(id, s3, "h1+")
	h.waitOwner(id, s1, "h1+")
	h.waitKeeps(id, 0)
	sa.p.quiet("SessionEnded", isEnded)

	// Logging out, SessionEnd for each then a close, keeps nothing.
	e3.send(endFrame(s1))
	e3.send(endFrame(s3))
	h.waitSessions(id, 0)
	e3.ws.Close(websocket.StatusNormalClosure, "")
	time.Sleep(50 * time.Millisecond)
	h.waitKeeps(id, 0)
}

func TestKeepTimer(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SessionKeep = 100 * time.Millisecond })
	sa := newSealedAccount(h)
	id := sa.ta.id
	subscribe(sa.p)
	// A direct pi's sessions are kept too, and end when the keep does.
	sa.hc.send(announceFrame(refOf(sa.hst, "s1", "i1"), nil, nil))
	h.waitSessions(id, 1)
	sa.hc.ws.Close(websocket.StatusNormalClosure, "")
	h.waitKeeps(id, 1)
	if r := ended(sa.p); r.SessionId != "s1" {
		t.Errorf("ended %v", r)
	}
	h.waitKeeps(id, 0)
	h.waitSessions(id, 0)
}

func TestKeepCaps(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SessionKeep = time.Hour; c.MaxSessionsPerAccount = 2 })
	sa := newSealedAccount(h)
	id := sa.ta.id
	e := h.endpoint(sa.hst, id, "h1")
	e.send(announceFrame(refOf(sa.hst, "s1", "p1"), nil, []*pb.SealedCopy{sealedTo(notification(sa.phone), "n")}))
	e.send(announceFrame(refOf(sa.hst, "s2", "p2"), nil, nil))
	h.waitSessions(id, 2)
	e.ws.Close(websocket.StatusNormalClosure, "")
	h.waitKeeps(id, 1)
	// Kept sessions count toward the account's cap.
	p := h.direct(sa.hst, id, "p3")
	p.send(announceFrame(refOf(sa.hst, "s3", "p3"), nil, nil))
	if er := p.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
		t.Errorf("past the cap with kept sessions: %v", er)
	}
	// Their notices are fetched as live ones.
	if ns, _ := fetch(sa.r, "n"); len(ns) != 1 {
		t.Errorf("a kept session's notices: %v", ns)
	}
	// They keep the account loaded with no connection.
	for _, c := range []*client{sa.p, sa.p2, sa.b, sa.hc, sa.r, sa.r2, p} {
		c.ws.Close(websocket.StatusNormalClosure, "")
	}
	time.Sleep(100 * time.Millisecond)
	loaded := func() bool {
		h.srv.mu.Lock()
		defer h.srv.mu.Unlock()
		a := h.srv.accounts[string(id)]
		return a != nil && len(a.conns) == 0
	}
	if !loaded() {
		t.Fatal("the account was unloaded with sessions kept")
	}
	h.endKeeps(id)
	h.srv.mu.Lock()
	// Kept notices of s1 hold it now, for NoticeRetention.
	if a := h.srv.accounts[string(id)]; a == nil || len(a.ended) != 1 {
		t.Errorf("after the keep, %v", a)
	}
	h.srv.mu.Unlock()

	// With nothing else kept, the keep's end unloads it.
	h2 := newHarness(t, func(c *Config) { c.SessionKeep = time.Hour })
	sb := newSealedAccount(h2)
	sb.hc.send(announceFrame(refOf(sb.hst, "s1", "i1"), nil, nil))
	h2.waitSessions(sb.ta.id, 1)
	for _, c := range []*client{sb.p, sb.p2, sb.b, sb.hc, sb.r, sb.r2} {
		c.ws.Close(websocket.StatusNormalClosure, "")
	}
	h2.waitKeeps(sb.ta.id, 1)
	time.Sleep(100 * time.Millisecond)
	h2.endKeeps(sb.ta.id)
	h2.srv.mu.Lock()
	if a := h2.srv.accounts[string(sb.ta.id)]; a != nil {
		t.Errorf("loaded after the keep: %d conns", len(a.conns))
	}
	h2.srv.mu.Unlock()
}

// A removed computer's connections keep nothing, and its sessions kept
// from before end at once, failing the opens held for them.
func TestKeepRemoved(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SessionKeep = time.Hour })
	sa := newSealedAccount(h)
	id := sa.ta.id
	other := newDev(6)
	h.publish(id, sa.ta.next(append(sa.ta.devices, entry(other, RoleComputer))...))
	subscribe(sa.p)
	e := h.endpoint(sa.hst, id, "h1")
	e.send(announceFrame(refOf(sa.hst, "s1", "p1"), nil, nil))
	o := h.endpoint(other, id, "h2")
	o.send(announceFrame(refOf(other, "s2", "p2"), nil, nil))
	h.waitSessions(id, 2)
	// other closes: kept, with an open held for it.
	o.ws.Close(websocket.StatusNormalClosure, "")
	h.waitKeeps(id, 1)
	pending(sa.b, other, "p2", "held")
	// The list removes both computers: hst's live session ends at once
	// and its connection keeps nothing; other's kept one ends too.
	h.publish(id, sa.ta.next(phoneEntry(sa.phone), phoneEntry(sa.phone2), entry(sa.browser, RoleClient)))
	got := map[string]bool{ended(sa.p).SessionId: true, ended(sa.p).SessionId: true}
	if !got["s1"] || !got["s2"] {
		t.Errorf("ended %v", got)
	}
	if er := sa.b.errorFor("held"); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("the held open: %v", er)
	}
	e.closedWith()
	h.waitKeeps(id, 0)
	h.waitSessions(id, 0)
}

func TestHeldOpens(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SessionKeep = time.Hour })
	sa := newSealedAccount(h)
	id := sa.ta.id
	s1 := refOf(sa.hst, "s1", "p1")
	e := h.endpoint(sa.hst, id, "h1")
	e.send(announceFrame(s1, nil, nil))
	h.waitOwner(id, s1, "h1+")
	e.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s1, "kept")

	// Opens to the host endpoint's instance and to the pi's are held.
	pending(sa.b, sa.hst, "h1", "to-host")
	pending(sa.p, sa.hst, "p1", "to-pi")
	// A new connection of the host endpoint's instance is sent the open
	// held for it as it logs in, naming nothing; the open held for the pi
	// waits until it takes the pi's session, and names the pi.
	e2 := h.endpoint(sa.hst, id, "h1")
	opened(sa.b, "to-host")
	if o := gotOpen(e2); o.RequestedInstanceId != "" {
		t.Errorf("the open held for the host endpoint: %v", o)
	}
	noOpen(e2)
	sa.p.quiet("ChannelOpened", func(f *pb.Frame) bool { return f.GetChannelOpened() != nil })
	e2.send(announceFrame(s1, nil, nil))
	opened(sa.p, "to-pi")
	if o := gotOpen(e2); o.RequestedInstanceId != "p1" {
		t.Errorf("the open held for the pi: %v", o)
	}

	// Held, then the keep ends: SESSION_NOT_FOUND.
	e2.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s1, "kept")
	pending(sa.b, sa.hst, "p1", "late")
	h.endKeeps(id)
	if er := sa.b.errorFor("late"); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("at the keep's end: %v", er)
	}

	// Taken by a pi connected directly: an open held for the pi's
	// instance is sent to it, naming nothing; one held for the host
	// endpoint's waits for the next host endpoint.
	sk := refOf(sa.hst, "sk", "pk")
	e3 := h.endpoint(sa.hst, id, "h1")
	e3.send(announceFrame(s1, nil, nil))
	e3.send(announceFrame(sk, nil, nil))
	h.waitOwner(id, s1, "h1+")
	h.waitOwner(id, sk, "h1+")
	e3.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s1, "kept")
	h.waitOwner(id, sk, "kept")
	pending(sa.b, sa.hst, "h1", "to-host-2")
	pending(sa.p, sa.hst, "p1", "to-pi-2")
	p1 := h.direct(sa.hst, id, "p1")
	p1.send(announceFrame(s1, nil, nil))
	opened(sa.p, "to-pi-2")
	if o := gotOpen(p1); o.RequestedInstanceId != "" {
		t.Errorf("a direct pi was given %v", o)
	}
	noOpen(p1)
	sa.b.quiet("an answer to to-host-2", func(f *pb.Frame) bool {
		return f.GetChannelOpened().GetRequestId() == "to-host-2" || f.GetError().GetRequestId() == "to-host-2"
	})
	// The next host endpoint takes the other session: it is sent the
	// open for its instance.
	e3b := h.endpoint(sa.hst, id, "h1")
	e3b.send(announceFrame(sk, nil, nil))
	opened(sa.b, "to-host-2")
	if o := gotOpen(e3b); o.RequestedInstanceId != "" {
		t.Errorf("the next host endpoint was given %v", o)
	}
	e3b.send(endFrame(sk))
	h.waitSessions(id, 1)
	e3b.ws.Close(websocket.StatusNormalClosure, "")

	// Held for the host endpoint, and a pi takes the keep's last session:
	// nothing is left to take, and it fails at once.
	sx := refOf(sa.hst, "sx", "px")
	ex := h.endpoint(sa.hst, id, "h1")
	ex.send(announceFrame(sx, nil, nil))
	h.waitOwner(id, sx, "h1+")
	ex.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, sx, "kept")
	pending(sa.b, sa.hst, "h1", "to-host-3")
	px := h.direct(sa.hst, id, "px")
	px.send(announceFrame(sx, nil, nil))
	if er := sa.b.errorFor("to-host-3"); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("held for the host endpoint, the keep emptied: %v", er)
	}
	noOpen(px)
	h.waitKeeps(id, 0)
	px.send(endFrame(sx))

	// Held for the host endpoint, and the keep ends first: it fails.
	s9 := refOf(sa.hst, "s9", "p9")
	e3c := h.endpoint(sa.hst, id, "h1")
	e3c.send(announceFrame(s9, nil, nil))
	h.waitOwner(id, s9, "h1+")
	e3c.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s9, "kept")
	pending(sa.b, sa.hst, "h1", "to-host-4")
	h.endKeeps(id)
	if er := sa.b.errorFor("to-host-4"); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("held for the host endpoint at the keep's end: %v", er)
	}

	// A client gone: its held open goes nowhere.
	p1.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s1, "kept")
	pending(sa.p2, sa.hst, "p1", "gone")
	sa.p2.ws.Close(websocket.StatusNormalClosure, "")
	time.Sleep(50 * time.Millisecond)
	e4 := h.endpoint(sa.hst, id, "h1")
	e4.send(announceFrame(s1, nil, nil))
	h.waitOwner(id, s1, "h1+")
	noOpen(e4)

	// An open to an instance nothing kept or connected has fails at once.
	sa.b.send(openFrame("none", sa.hst, "p7", filled(1, OpenMessageBytes)))
	if er := sa.b.errorFor("none"); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("an unknown instance: %v", er)
	}

	// A take sends on only the opens held for that session: of two pis
	// kept, the open to the second waits for the second.
	s2 := refOf(sa.hst, "s2", "p2")
	e4.send(announceFrame(s2, nil, nil))
	h.waitOwner(id, s2, "h1+")
	e4.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s1, "kept")
	h.waitOwner(id, s2, "kept")
	pending(sa.b, sa.hst, "p2", "to-p2")
	e5 := h.endpoint(sa.hst, id, "h1")
	e5.send(announceFrame(s1, nil, nil))
	h.waitOwner(id, s1, "h1+")
	noOpen(e5)
	sa.b.quiet("ChannelOpened", func(f *pb.Frame) bool { return f.GetChannelOpened() != nil })
	e5.send(announceFrame(s2, nil, nil))
	opened(sa.b, "to-p2")
	if o := gotOpen(e5); o.RequestedInstanceId != "p2" {
		t.Errorf("the second pi's open: %v", o)
	}

	// Not across computers: another computer's key with the same
	// instance waits for nothing.
	other := newDev(6)
	h.publish(id, sa.ta.next(append(sa.ta.devices, entry(other, RoleComputer))...))
	e5.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s1, "kept")
	sa.b.send(openFrame("other", other, "p1", filled(1, OpenMessageBytes)))
	if er := sa.b.errorFor("other"); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("another computer's key: %v", er)
	}
	sa.b.send(openFrame("other-host", other, "h1", filled(1, OpenMessageBytes)))
	if er := sa.b.errorFor("other-host"); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("another computer's key, by the host endpoint: %v", er)
	}
}

// A held open is sent on to a connection it routes to as soon as that
// connection logs in or announces, whichever keep the session it waited
// for is in.
func TestHeldOpensReleased(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SessionKeep = time.Hour })
	sa := newSealedAccount(h)
	id := sa.ta.id

	// A pi connected directly comes back with a new session: the open
	// held for its instance goes to it as it logs in.
	s1 := refOf(sa.hst, "s1", "p1")
	p1 := h.direct(sa.hst, id, "p1")
	p1.send(announceFrame(s1, nil, nil))
	h.waitOwner(id, s1, "p1")
	p1.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s1, "kept")
	pending(sa.b, sa.hst, "p1", "back")
	p1 = h.direct(sa.hst, id, "p1")
	opened(sa.b, "back")
	if o := gotOpen(p1); o.RequestedInstanceId != "" {
		t.Errorf("the pi back was given %v", o)
	}
	p1.send(announceFrame(refOf(sa.hst, "s1b", "p1"), nil, nil))
	h.waitSessions(id, 2)
	h.endKeeps(id)
	p1.send(endFrame(refOf(sa.hst, "s1b", "p1")))
	h.waitSessions(id, 0)
	p1.ws.Close(websocket.StatusNormalClosure, "")

	// Two keeps of one pi: its direct connection's and a host endpoint's.
	// An open held for the pi goes to whichever connection takes either.
	s2, s3 := refOf(sa.hst, "s2", "p2"), refOf(sa.hst, "s3", "p2")
	p2 := h.direct(sa.hst, id, "p2")
	p2.send(announceFrame(s2, nil, nil))
	e := h.endpoint(sa.hst, id, "h1")
	e.send(announceFrame(s3, nil, nil))
	h.waitOwner(id, s2, "p2")
	h.waitOwner(id, s3, "h1+")
	p2.ws.Close(websocket.StatusNormalClosure, "")
	e.ws.Close(websocket.StatusNormalClosure, "")
	h.waitKeeps(id, 2)
	for i := 0; i < 4; i++ {
		pending(sa.b, sa.hst, "p2", "two-"+string(rune('a'+i)))
	}
	e2 := h.endpoint(sa.hst, id, "h1")
	e2.send(announceFrame(s3, nil, nil))
	for i := 0; i < 4; i++ {
		opened(sa.b, "two-"+string(rune('a'+i)))
		if o := gotOpen(e2); o.RequestedInstanceId != "p2" {
			t.Errorf("held for the pi, taken from the other keep: %v", o)
		}
	}
	h.waitOwner(id, s2, "kept")
}

// Deleting an account with sessions kept and opens held: the opens fail,
// the keeps go, and the account is unloaded at once.
func TestDeleteWithKeep(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SessionKeep = time.Hour })
	sa := newSealedAccount(h)
	id := sa.ta.id
	s1 := refOf(sa.hst, "s1", "p1")
	e := h.endpoint(sa.hst, id, "h1")
	e.send(announceFrame(s1, nil, nil))
	h.waitOwner(id, s1, "h1+")
	e.ws.Close(websocket.StatusNormalClosure, "")
	h.waitOwner(id, s1, "kept")
	pending(sa.b, sa.hst, "p1", "held")
	pending(sa.b, sa.hst, "h1", "held-host")
	h.srv.mu.Lock()
	a := h.srv.accounts[string(id)]
	var browser *conn
	for c := range a.conns {
		if bytes.Equal(c.key, sa.browser.pub) {
			browser = c
		}
	}
	if browser == nil || browser.held != 2 || len(a.held) != 2 {
		t.Fatalf("before the deletion: %v, %d held", browser, len(a.held))
	}
	h.srv.mu.Unlock()
	sa.p.send(&pb.Frame{Body: &pb.Frame_DeleteAccount{DeleteAccount: &pb.DeleteAccount{RequestId: "d"}}})
	// Every connection closes at once, so the failures may not reach the
	// client: the relay's state says they were failed.
	sa.b.closedWith()
	h.srv.mu.Lock()
	defer h.srv.mu.Unlock()
	if h.srv.accounts[string(id)] != nil {
		t.Error("the deleted account is still loaded")
	}
	if len(a.keeps) != 0 || len(a.held) != 0 || len(a.sessions) != 0 || browser.held != 0 {
		t.Errorf("left: %d keeps, %d held, %d sessions, the client holds %d", len(a.keeps), len(a.held), len(a.sessions), browser.held)
	}
}

// A held open counts toward the opens a minute only once sent on, and
// toward the client's channels while held.
func TestHeldOpenCaps(t *testing.T) {
	t.Run("rate", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.SessionKeep = time.Hour; c.MaxChannelOpensPerMinute = 1 })
		sa := newSealedAccount(h)
		id := sa.ta.id
		s1 := refOf(sa.hst, "s1", "p1")
		e := h.endpoint(sa.hst, id, "h1")
		e.send(announceFrame(s1, nil, nil))
		h.waitOwner(id, s1, "h1+")
		e.ws.Close(websocket.StatusNormalClosure, "")
		h.waitOwner(id, s1, "kept")
		for _, r := range []string{"a", "b", "c"} {
			pending(sa.b, sa.hst, "p1", r)
		}
		// Not counted while held: the minute's one open is still there.
		open(t, sa.b, sa.hc, sa.hst, "i1")
		sa.b.send(openFrame("x", sa.hst, "i1", filled(1, OpenMessageBytes)))
		if er := sa.b.errorFor("x"); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a second this minute: %v", er)
		}
		// Sent on, each counts: past the minute's, refused.
		e2 := h.endpoint(sa.hst, id, "h1")
		e2.send(announceFrame(s1, nil, nil))
		for _, r := range []string{"a", "b", "c"} {
			if er := sa.b.errorFor(r); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
				t.Errorf("%s sent on past the rate: %v", r, er)
			}
		}
		noOpen(e2)

		// With room, each held open sent on counts.
		h2 := newHarness(t, func(c *Config) { c.SessionKeep = time.Hour; c.MaxChannelOpensPerMinute = 2 })
		sb := newSealedAccount(h2)
		e = h2.endpoint(sb.hst, sb.ta.id, "h1")
		e.send(announceFrame(refOf(sb.hst, "s1", "p1"), nil, nil))
		h2.waitOwner(sb.ta.id, s1Of(sb), "h1+")
		e.ws.Close(websocket.StatusNormalClosure, "")
		h2.waitOwner(sb.ta.id, s1Of(sb), "kept")
		pending(sb.b, sb.hst, "p1", "a")
		e2 = h2.endpoint(sb.hst, sb.ta.id, "h1")
		e2.send(announceFrame(refOf(sb.hst, "s1", "p1"), nil, nil))
		opened(sb.b, "a")
		open(t, sb.b, sb.hc, sb.hst, "i1")
		sb.b.send(openFrame("x", sb.hst, "i1", filled(1, OpenMessageBytes)))
		if er := sb.b.errorFor("x"); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a third this minute: %v", er)
		}
	})
	t.Run("channels", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.SessionKeep = time.Hour; c.MaxChannelsPerClient = 2 })
		sa := newSealedAccount(h)
		id := sa.ta.id
		s1 := refOf(sa.hst, "s1", "p1")
		e := h.endpoint(sa.hst, id, "h1")
		e.send(announceFrame(s1, nil, nil))
		h.waitOwner(id, s1, "h1+")
		e.ws.Close(websocket.StatusNormalClosure, "")
		h.waitOwner(id, s1, "kept")
		pending(sa.b, sa.hst, "p1", "a")
		open(t, sa.b, sa.hc, sa.hst, "i1")
		for _, inst := range []string{"p1", "i1"} {
			sa.b.send(openFrame("x"+inst, sa.hst, inst, filled(1, OpenMessageBytes)))
			if er := sa.b.errorFor("x" + inst); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
				t.Errorf("a third to %s, one held: %v", inst, er)
			}
		}
		// Once the held one fails, there is room again.
		h.endKeeps(id)
		sa.b.errorFor("a")
		open(t, sa.b, sa.hc, sa.hst, "i1")
	})
}

func s1Of(sa *sealedAccount) *pb1.SessionRef { return refOf(sa.hst, "s1", "p1") }

// An older client opens by the pi's instance: to the pi if it is
// connected directly, else to the host endpoint that announced it, naming
// the instance.
func TestOlderClientRouting(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	id := sa.ta.id
	e := h.endpoint(sa.hst, id, "h1")
	e.send(announceFrame(refOf(sa.hst, "s1", "p1"), nil, nil))
	h.waitSessions(id, 1)
	if o := openTo(t, sa.b, e, sa.hst, "p1", "a"); o.RequestedInstanceId != "p1" {
		t.Errorf("to the host endpoint for p1: %v", o)
	}
	if o := openTo(t, sa.b, e, sa.hst, "h1", "b"); o.RequestedInstanceId != "" {
		t.Errorf("to the host endpoint's own: %v", o)
	}
	// A pi of that instance connected directly is preferred.
	p1 := h.direct(sa.hst, id, "p1")
	if o := openTo(t, sa.b, p1, sa.hst, "p1", "c"); o.RequestedInstanceId != "" {
		t.Errorf("to the direct pi: %v", o)
	}
	noOpen(e)
	p1.ws.Close(websocket.StatusNormalClosure, "")
	time.Sleep(50 * time.Millisecond)
	if o := openTo(t, sa.b, e, sa.hst, "p1", "d"); o.RequestedInstanceId != "p1" {
		t.Errorf("back to the host endpoint: %v", o)
	}
	// Of two host endpoints that announced it, the newest.
	e2 := h.endpoint(sa.hst, id, "h2")
	e2.send(announceFrame(refOf(sa.hst, "s2", "p1"), nil, nil))
	h.waitSessions(id, 2)
	if o := openTo(t, sa.b, e2, sa.hst, "p1", "e"); o.RequestedInstanceId != "p1" {
		t.Errorf("to the newer host endpoint: %v", o)
	}
	noOpen(e)
	// Not across computers.
	other := newDev(6)
	h.publish(id, sa.ta.next(append(sa.ta.devices, entry(other, RoleComputer))...))
	sa.b.send(openFrame("f", other, "p1", filled(1, OpenMessageBytes)))
	if er := sa.b.errorFor("f"); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("another computer's key: %v", er)
	}
}

// A host endpoint's instances stay routable between their sessions until
// it says the pi has gone.
func TestInstancesBetweenAnnouncements(t *testing.T) {
	// A host endpoint's burst is the account's sessions too: the clock
	// moves between bursts.
	clk := &clock{now: t0}
	h := newHarness(t, func(c *Config) { c.Now = clk.Now; c.MaxSessionsPerAccount = 3 })
	sa := newSealedAccount(h)
	id := sa.ta.id
	subscribe(sa.p)
	e := h.endpoint(sa.hst, id, "h1")
	s1 := refOf(sa.hst, "s1", "p1")
	e.send(announceFrame(s1, nil, nil))
	h.waitSessions(id, 1)
	e.send(endFrame(s1))
	ended(sa.p)
	if o := openTo(t, sa.b, e, sa.hst, "p1", "a"); o.RequestedInstanceId != "p1" {
		t.Errorf("between sessions: %v", o)
	}
	// The pi gone: its instance is no longer routed, and its sessions on
	// this connection end.
	clk.add(time.Minute)
	e.send(announceFrame(refOf(sa.hst, "s2", "p2"), nil, nil))
	e.send(announceFrame(refOf(sa.hst, "s3", "p1"), nil, nil))
	h.waitSessions(id, 2)
	e.send(goneFrame("p1"))
	if r := ended(sa.p); r.SessionId != "s3" {
		t.Errorf("ended %v", r)
	}
	sa.b.send(openFrame("b", sa.hst, "p1", filled(1, OpenMessageBytes)))
	if er := sa.b.errorFor("b"); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("a gone instance: %v", er)
	}
	if o := openTo(t, sa.b, e, sa.hst, "p2", "c"); o.RequestedInstanceId != "p2" {
		t.Errorf("another instance: %v", o)
	}
	// It ends only its own sessions of the instance: another host
	// endpoint's stay.
	e2 := h.endpoint(sa.hst, id, "h2")
	s8 := refOf(sa.hst, "s8", "p2")
	e2.send(announceFrame(s8, nil, nil))
	h.waitSessions(id, 2)
	e.send(goneFrame("p2"))
	if r := ended(sa.p); r.SessionId != "s2" {
		t.Errorf("ended %v", r)
	}
	sa.p.quiet("SessionEnded", isEnded)
	h.waitOwner(id, s8, "h2+")
	e2.send(endFrame(s8))
	h.waitSessions(id, 0)
	e2.send(goneFrame("p2"))
	e.send(announceFrame(refOf(sa.hst, "s2", "p2"), nil, nil))
	h.waitSessions(id, 1)
	// Only a host endpoint says so.
	sa.hc.send(goneFrame("i1"))
	if er := sa.hc.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_PERMISSION_DENIED {
		t.Errorf("from a direct pi: %v", er)
	}
	sa.p.send(goneFrame("p2"))
	if er := sa.p.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_PERMISSION_DENIED {
		t.Errorf("from a client: %v", er)
	}
	// At most the account's sessions of instances, known ones announced
	// again freely.
	clk.add(time.Minute)
	e.send(announceFrame(refOf(sa.hst, "s4", "p4"), nil, nil))
	e.send(announceFrame(refOf(sa.hst, "s5", "p5"), nil, nil))
	h.waitSessions(id, 3)
	e.send(endFrame(refOf(sa.hst, "s4", "p4")))
	h.waitSessions(id, 2)
	e.send(announceFrame(refOf(sa.hst, "s6", "p6"), nil, nil))
	if er := e.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
		t.Errorf("a fourth instance: %v", er)
	}
	clk.add(time.Minute)
	e.send(announceFrame(refOf(sa.hst, "s4", "p4"), nil, nil))
	h.waitSessions(id, 3)
	// The host endpoint gone, its instances go with it.
	clk.add(time.Minute)
	e.send(goneFrame("p2"))
	e.send(goneFrame("p4"))
	e.send(goneFrame("p5"))
	h.waitSessions(id, 0)
	e.send(announceFrame(refOf(sa.hst, "s7", "p7"), nil, nil))
	h.waitSessions(id, 1)
	e.send(endFrame(refOf(sa.hst, "s7", "p7")))
	h.waitSessions(id, 0)
	e.ws.Close(websocket.StatusNormalClosure, "")
	time.Sleep(50 * time.Millisecond)
	sa.b.send(openFrame("d", sa.hst, "p7", filled(1, OpenMessageBytes)))
	if er := sa.b.errorFor("d"); er.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("a closed host endpoint's instance: %v", er)
	}
}

// clock is a relay clock a test moves.
type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

func TestHostEndpointLimits(t *testing.T) {
	t.Run("sessions per connection", func(t *testing.T) {
		clk := &clock{now: t0}
		h := newHarness(t, func(c *Config) { c.Now = clk.Now; c.MaxSessionsPerConn = 2; c.MaxSessionsPerAccount = 4 })
		sa := newSealedAccount(h)
		id := sa.ta.id
		for i, s := range []string{"a", "b", "c"} {
			sa.hc.send(announceFrame(refOf(sa.hst, s, "i1"), nil, nil))
			if i == 2 {
				if er := sa.hc.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED || er.Message != "too many sessions on this connection" {
					t.Errorf("a direct pi's third: %v", er)
				}
			}
		}
		h.waitSessions(id, 2)
		e := h.endpoint(sa.hst, id, "h1")
		for _, s := range []string{"d", "e"} {
			e.send(announceFrame(refOf(sa.hst, s, "p1"), nil, nil))
		}
		h.waitSessions(id, 4)
		// Past the account's cap, as for anyone; and taking over counts
		// toward the host endpoint's, up to the account's.
		e.send(announceFrame(refOf(sa.hst, "f", "p1"), nil, nil))
		if er := e.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED || er.Message != "too many sessions in this account" {
			t.Errorf("past the account's cap: %v", er)
		}
		clk.add(time.Minute)
		e.send(announceFrame(refOf(sa.hst, "a", "i1"), nil, nil))
		e.send(announceFrame(refOf(sa.hst, "b", "i1"), nil, nil))
		h.waitOwner(id, refOf(sa.hst, "b", "i1"), "h1+")
		if n := h.carried(id, "h1"); n != 4 {
			t.Errorf("the host endpoint carries %d", n)
		}
	})
	t.Run("taking over counts toward the cap", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.MaxSessionsPerConn = 1 })
		sa := newSealedAccount(h)
		id := sa.ta.id
		s1, s2 := refOf(sa.hst, "s1", "i1"), refOf(sa.hst, "s2", "i1")
		sa.hc.send(announceFrame(s1, nil, nil))
		h.waitOwner(id, s1, "i1")
		e := h.endpoint(sa.hst, id, "h1")
		e.send(announceFrame(s2, nil, nil))
		h.waitOwner(id, s2, "h1+")
		// The pi, at its one session, cannot take a second.
		sa.hc.send(announceFrame(s2, nil, nil))
		if er := sa.hc.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED || er.Message != "too many sessions on this connection" {
			t.Errorf("a take-over past the cap: %v", er)
		}
		h.waitOwner(id, s2, "h1+")
		// Its own again is no take-over.
		sa.hc.send(announceFrame(s1, nil, nil))
		sa.hc.quiet("a refusal", func(f *pb.Frame) bool { return f.GetError() != nil })
	})
	t.Run("announcements", func(t *testing.T) {
		clk := &clock{now: t0}
		h := newHarness(t, func(c *Config) { c.Now = clk.Now; c.MaxAnnounceBurst = 2; c.MaxSessionsPerAccount = 4 })
		sa := newSealedAccount(h)
		id := sa.ta.id
		// A direct pi: 2 at once, then 5 a second.
		for i := 0; i < 3; i++ {
			sa.hc.send(announceFrame(refOf(sa.hst, "d", "i1"), nil, nil))
		}
		if er := sa.hc.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a direct pi's third at once: %v", er)
		}
		// A host endpoint: the account's sessions at once.
		e := h.endpoint(sa.hst, id, "h1")
		for _, s := range []string{"a", "b", "c"} {
			e.send(announceFrame(refOf(sa.hst, s, "p1"), nil, nil))
		}
		e.send(announceFrame(refOf(sa.hst, "a", "p1"), nil, nil))
		e.quiet("a refusal within the burst", func(f *pb.Frame) bool { return f.GetError() != nil })
		e.send(announceFrame(refOf(sa.hst, "a", "p1"), nil, nil))
		if er := e.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a fifth at once: %v", er)
		}
		h.waitSessions(id, 4)
		// Then 5 a second per session carried: 3 sessions, 0.2 s, 3.
		clk.add(200 * time.Millisecond)
		for i := 0; i < 3; i++ {
			e.send(announceFrame(refOf(sa.hst, "a", "p1"), nil, nil))
		}
		e.quiet("a refusal within the rate", func(f *pb.Frame) bool { return f.GetError() != nil })
		e.send(announceFrame(refOf(sa.hst, "a", "p1"), nil, nil))
		if er := e.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("past the rate: %v", er)
		}
		// The direct pi's, 0.2 s later: 1.
		sa.hc.send(announceFrame(refOf(sa.hst, "d", "i1"), nil, nil))
		sa.hc.quiet("a refusal within the rate", func(f *pb.Frame) bool { return f.GetError() != nil })
		sa.hc.send(announceFrame(refOf(sa.hst, "d", "i1"), nil, nil))
		if er := sa.hc.anError(); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a direct pi past the rate: %v", er)
		}
	})
	t.Run("opens", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.MaxChannelOpensPerMinute = 2 })
		sa := newSealedAccount(h)
		id := sa.ta.id
		e := h.endpoint(sa.hst, id, "h1")
		for _, s := range []string{"a", "b", "c", "d"} {
			e.send(announceFrame(refOf(sa.hst, s, "p"+s), nil, nil))
		}
		h.waitSessions(id, 4)
		// 2 a minute per session carried: 8 to the host endpoint, by its
		// own instance or its pis'.
		for i := 0; i < 8; i++ {
			inst := []string{"h1", "pa"}[i%2]
			openTo(t, sa.b, e, sa.hst, inst, "o"+string(rune('0'+i)))
		}
		sa.b.send(openFrame("x", sa.hst, "h1", filled(1, OpenMessageBytes)))
		if er := sa.b.errorFor("x"); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a ninth: %v", er)
		}
		// A direct pi's opens count whole, as before.
		open(t, sa.p, sa.hc, sa.hst, "i1")
		open(t, sa.p, sa.hc, sa.hst, "i1")
		sa.p.send(openFrame("y", sa.hst, "i1", filled(1, OpenMessageBytes)))
		if er := sa.p.errorFor("y"); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a third to a direct pi: %v", er)
		}
		// A host endpoint carrying one session or none: whole.
		e2 := h.endpoint(sa.hst, id, "h2")
		open(t, sa.p2, e2, sa.hst, "h2")
		open(t, sa.p2, e2, sa.hst, "h2")
		sa.p2.send(openFrame("z", sa.hst, "h2", filled(1, OpenMessageBytes)))
		if er := sa.p2.errorFor("z"); er.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a third to an empty host endpoint: %v", er)
		}
	})
	t.Run("send queue", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.SendQueue = 8; c.MaxSessionsPerAccount = 4 })
		sa := newSealedAccount(h)
		id := sa.ta.id
		e := h.endpoint(sa.hst, id, "h1")
		for _, s := range []string{"a", "b", "c"} {
			e.send(announceFrame(refOf(sa.hst, s, "p1"), nil, nil))
		}
		h.waitSessions(id, 3)
		ec, dc := h.serverConn(id, "h1"), h.serverConn(id, "i1")
		if n := ec.queueScale.Load(); n != 3 || cap(ec.send) != 8*4 || ec.sendQueue != 8 {
			t.Errorf("the host endpoint's queue: scale %d, %d slots, %d", n, cap(ec.send), ec.sendQueue)
		}
		if n := dc.queueScale.Load(); n != 1 || cap(dc.send) != 8 || dc.sendQueue != 0 {
			t.Errorf("a direct pi's queue: scale %d, %d slots, %d", n, cap(dc.send), dc.sendQueue)
		}
		// The scale never falls while the connection lives; a take-over
		// back to its highest leaves it there.
		e.send(endFrame(refOf(sa.hst, "c", "p1")))
		h.waitSessions(id, 2)
		if n := ec.queueScale.Load(); n != 3 {
			t.Errorf("after an end, scale %d", n)
		}
		for _, s := range []string{"x"} {
			sa.hc.send(announceFrame(refOf(sa.hst, s, "i1"), nil, nil))
			h.waitOwner(id, refOf(sa.hst, s, "i1"), "i1")
			e.send(announceFrame(refOf(sa.hst, s, "i1"), nil, nil))
			h.waitOwner(id, refOf(sa.hst, s, "i1"), "h1+")
		}
		if n := ec.queueScale.Load(); n != 3 {
			t.Errorf("after a take-over, scale %d", n)
		}
	})
}

// A stopped host endpoint's queue: frames past SendQueue times the
// sessions it carries close it, and bytes past SendQueueBytes times them.
func TestHostEndpointQueue(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if ws, err := websocket.Accept(w, r, nil); err == nil {
			ws.Read(r.Context())
		}
	}))
	t.Cleanup(srv.Close)
	stopped := func(endpoint bool, scale int64) *conn {
		ws, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { ws.CloseNow() })
		c := &conn{ws: ws, send: make(chan outFrame, 8*4), maxQueued: 1 << 20, done: make(chan struct{}), closed: make(chan struct{})}
		if endpoint {
			c.sendQueue = 8
		} else {
			c.send = make(chan outFrame, 8)
		}
		c.queueScale.Store(scale)
		return c
	}
	closed := func(c *conn) bool {
		select {
		case <-c.done:
			return true
		default:
			return false
		}
	}
	fill := func(c *conn, n, size int) {
		for i := 0; i < n; i++ {
			c.queueOut(outFrame{b: make([]byte, size)})
		}
	}
	for _, w := range []struct {
		about    string
		endpoint bool
		scale    int64
		fits     int
	}{{"a direct pi", false, 1, 8}, {"a host endpoint with one", true, 1, 8}, {"a host endpoint with three", true, 3, 24}} {
		c := stopped(w.endpoint, w.scale)
		fill(c, w.fits, 1)
		if closed(c) {
			t.Errorf("%s: closed within %d frames", w.about, w.fits)
		}
		fill(c, 1, 1)
		if !closed(c) {
			t.Errorf("%s: open past %d frames", w.about, w.fits)
		}
	}
	c := stopped(true, 3)
	fill(c, 3, 1<<20)
	if closed(c) {
		t.Error("closed within 3 MiB carrying three")
	}
	fill(c, 1, 1)
	if !closed(c) {
		t.Error("open past 3 MiB carrying three")
	}

	// A backlog queued while it carried three still fits once two of its
	// sessions go: the scale does not fall.
	c = stopped(true, 1)
	c.hostEndpoint = true
	relay := &Server{}
	relay.carryLocked(c, 3)
	fill(c, 20, 1)
	relay.carryLocked(c, -2)
	fill(c, 1, 1)
	if closed(c) || c.queueScale.Load() != 3 {
		t.Errorf("closed %v, scale %d, after two sessions went", closed(c), c.queueScale.Load())
	}
}

// A host endpoint's queue grows with the sessions it carries up to 16
// times, however many the account may have.
func TestHostEndpointQueueCap(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	id := sa.ta.id
	e := h.endpoint(sa.hst, id, "h1")
	for i := 0; i < 20; i++ {
		e.send(announceFrame(refOf(sa.hst, string(rune('a'+i)), "p1"), nil, nil))
	}
	h.waitSessions(id, 20)
	ec := h.serverConn(id, "h1")
	if n := ec.queueScale.Load(); n != 16 {
		t.Errorf("carrying 20, scale %d", n)
	}
	if want := h.srv.cfg.SendQueue * 16; cap(ec.send) != want {
		t.Errorf("%d frame slots, not %d", cap(ec.send), want)
	}
	for i := 0; i < 5; i++ {
		e.send(endFrame(refOf(sa.hst, string(rune('a'+i)), "p1")))
	}
	h.waitSessions(id, 15)
	if n := ec.queueScale.Load(); n != 16 {
		t.Errorf("carrying 15 after 20, scale %d", n)
	}
}

func TestHostEndpointStatus(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	id := sa.ta.id
	endpoints := func(d *pb.Devices) []string {
		for _, s := range d.Devices {
			if string(s.PublicKey) == string(sa.hst.pub) {
				if !s.Online {
					t.Errorf("offline: %v", s)
				}
				return s.HostInstanceIds
			}
		}
		t.Fatal("no status for the computer")
		return nil
	}
	devices := func() *pb.Devices {
		return sa.p.until("Devices", func(f *pb.Frame) bool { return f.GetDevices() != nil }).GetDevices()
	}
	// A direct pi only: none.
	if got := endpoints(watch(sa.p)); len(got) != 0 {
		t.Errorf("with a direct pi: %v", got)
	}
	e2 := h.endpoint(sa.hst, id, "h2")
	if got := endpoints(devices()); !slices.Equal(got, []string{"h2"}) {
		t.Errorf("one host endpoint: %v", got)
	}
	h.endpoint(sa.hst, id, "h1")
	if got := endpoints(devices()); !slices.Equal(got, []string{"h1", "h2"}) {
		t.Errorf("two host endpoints: %v", got)
	}
	h.endpoint(sa.hst, id, "h1")
	if got := endpoints(devices()); !slices.Equal(got, []string{"h1", "h2"}) {
		t.Errorf("two connections of h1: %v", got)
	}
	e2.ws.Close(websocket.StatusNormalClosure, "")
	if got := endpoints(devices()); !slices.Equal(got, []string{"h1"}) {
		t.Errorf("after h2 closed: %v", got)
	}
	// Other devices have none.
	for _, s := range watch(sa.b).Devices {
		if string(s.PublicKey) != string(sa.hst.pub) && len(s.HostInstanceIds) != 0 {
			t.Errorf("%x: %v", s.PublicKey[:4], s.HostInstanceIds)
		}
	}
}
