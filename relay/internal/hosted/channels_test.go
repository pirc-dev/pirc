package hosted

// Channels: a client and a pi process joined through the relay.

import (
	"bytes"
	"encoding/binary"
	"google.golang.org/protobuf/proto"
	"testing"
	"time"

	"github.com/coder/websocket"

	pb1 "pirc.dev/relay/internal/pb/pirc/v1alpha1"
	pb "pirc.dev/relay/internal/pb/pirc/v1alpha2"
)

func openFrame(id string, host dev, instance string, msg []byte) *pb.Frame {
	return &pb.Frame{Body: &pb.Frame_OpenChannel{OpenChannel: &pb.OpenChannel{RequestId: id, HostKey: host.pub, InstanceId: instance, Message: msg}}}
}

func msgFrame(ch uint64, msg []byte) *pb.Frame {
	return &pb.Frame{Body: &pb.Frame_ChannelMessage{ChannelMessage: &pb.ChannelMessage{ChannelId: ch, Message: msg}}}
}

// filled is n bytes of b.
func filled(b byte, n int) []byte { return bytes.Repeat([]byte{b}, n) }

// open opens a channel from c to the process, and returns its ID as the
// client and the process were told it.
func open(t *testing.T, c, proc *client, host dev, instance string) uint64 {
	t.Helper()
	msg := filled(1, OpenMessageBytes)
	c.send(openFrame("o", host, instance, msg))
	f := c.until("ChannelOpened", func(f *pb.Frame) bool { return f.GetChannelOpened() != nil || f.GetError().GetRequestId() == "o" })
	if f.GetError() != nil {
		t.Fatalf("open: %v", f.GetError())
	}
	id := f.GetChannelOpened().ChannelId
	o := proc.until("OpenChannel", func(f *pb.Frame) bool { return f.GetOpenChannel() != nil }).GetOpenChannel()
	// The process is given the ID and the message only: who opened it
	// is Noise's to say.
	if o.ChannelId != id || !bytes.Equal(o.Message, msg) || o.RequestId != "" || len(o.HostKey) != 0 || o.InstanceId != "" || o.RequestedInstanceId != "" {
		t.Fatalf("the process was given %v", o)
	}
	return id
}

func gotMessage(c *client) *pb.ChannelMessage {
	c.t.Helper()
	return c.until("ChannelMessage", func(f *pb.Frame) bool { return f.GetChannelMessage() != nil }).GetChannelMessage()
}

func gotClose(c *client, id uint64) pb1.ErrorCode {
	c.t.Helper()
	return c.until("CloseChannel", func(f *pb.Frame) bool { return f.GetCloseChannel() != nil && f.GetCloseChannel().ChannelId == id }).GetCloseChannel().Code
}

func TestChannels(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	id := open(t, sa.b, sa.hc, sa.hst, "i1")

	// Both ways, at each bound, in order.
	for _, n := range []int{MinChannelMessageBytes, MaxChannelMessageBytes} {
		sa.hc.send(msgFrame(id, filled(2, n)))
		if m := gotMessage(sa.b); m.ChannelId != id || len(m.Message) != n {
			t.Errorf("to the client: %d bytes", len(m.Message))
		}
		sa.b.send(msgFrame(id, filled(3, n)))
		if m := gotMessage(sa.hc); m.ChannelId != id || len(m.Message) != n {
			t.Errorf("to the process: %d bytes", len(m.Message))
		}
	}
	// In order, in batches of half the channel's cap of queued frames: a
	// burst past it closes the channel when the process reads slower than
	// the client writes, as on a loaded machine (TestChannelQueueCapSmallMessages).
	batch := h.srv.cfg.MaxChannelQueuedFrames / 2
	for i := 0; i < 300; i += batch {
		for j := i; j < min(i+batch, 300); j++ {
			sa.b.send(msgFrame(id, binary.BigEndian.AppendUint64(filled(0, 16), uint64(j))))
		}
		for j := i; j < min(i+batch, 300); j++ {
			if m := gotMessage(sa.hc); binary.BigEndian.Uint64(m.Message[16:]) != uint64(j) {
				t.Fatalf("message %d came as %d", j, binary.BigEndian.Uint64(m.Message[16:]))
			}
		}
	}
	// Past each bound, refused; the channel stays.
	for _, n := range []int{MinChannelMessageBytes - 1, MaxChannelMessageBytes + 1} {
		sa.b.send(msgFrame(id, filled(4, n)))
		if e := sa.b.anError(); e.Code != pb1.ErrorCode_ERROR_CODE_INVALID {
			t.Errorf("%d bytes: %v", n, e)
		}
	}
	sa.hc.quiet("a message past a bound", func(f *pb.Frame) bool { return f.GetChannelMessage() != nil })
	// Another client cannot write to it.
	sa.p.send(msgFrame(id, filled(5, 20)))
	if e := sa.p.anError(); e.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("another client's message: %v", e)
	}
	sa.hc.quiet("another client's message", func(f *pb.Frame) bool { return f.GetChannelMessage() != nil })

	// Closed by the client: the process is told its code.
	sa.b.send(&pb.Frame{Body: &pb.Frame_CloseChannel{CloseChannel: &pb.CloseChannel{ChannelId: id, Code: pb1.ErrorCode_ERROR_CODE_INVALID}}})
	if c := gotClose(sa.hc, id); c != pb1.ErrorCode_ERROR_CODE_INVALID {
		t.Errorf("closed by the client: %v", c)
	}
	sa.b.send(msgFrame(id, filled(6, 20)))
	if e := sa.b.anError(); e.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("after the close: %v", e)
	}
	// Closed by the process.
	id2 := open(t, sa.p, sa.hc, sa.hst, "i1")
	if id2 <= id {
		t.Errorf("IDs %d then %d", id, id2)
	}
	sa.hc.send(&pb.Frame{Body: &pb.Frame_CloseChannel{CloseChannel: &pb.CloseChannel{ChannelId: id2}}})
	gotClose(sa.p, id2)
}

func TestChannelRefusals(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	other := newDev(8)
	otherID := h.signUp(other)
	oc, _ := h.login(other, otherID)

	for _, c := range []struct {
		about string
		from  *client
		f     *pb.Frame
		code  pb1.ErrorCode
	}{
		{"95 bytes", sa.b, openFrame("a", sa.hst, "i1", filled(1, OpenMessageBytes-1)), pb1.ErrorCode_ERROR_CODE_INVALID},
		{"97 bytes", sa.b, openFrame("a", sa.hst, "i1", filled(1, OpenMessageBytes+1)), pb1.ErrorCode_ERROR_CODE_INVALID},
		{"no instance", sa.b, openFrame("a", sa.hst, "", filled(1, OpenMessageBytes)), pb1.ErrorCode_ERROR_CODE_INVALID},
		{"another instance", sa.b, openFrame("a", sa.hst, "i2", filled(1, OpenMessageBytes)), pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND},
		{"a client's key", sa.b, openFrame("a", sa.phone, "i1", filled(1, OpenMessageBytes)), pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND},
		{"from another account", oc, openFrame("a", sa.hst, "i1", filled(1, OpenMessageBytes)), pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND},
		{"from a computer", sa.hc, openFrame("a", sa.hst, "i1", filled(1, OpenMessageBytes)), pb1.ErrorCode_ERROR_CODE_PERMISSION_DENIED},
	} {
		c.from.send(c.f)
		if e := c.from.errorFor("a"); e.Code != c.code {
			t.Errorf("%s: %v", c.about, e)
		}
	}
	sa.hc.quiet("an open channel", func(f *pb.Frame) bool { return f.GetOpenChannel() != nil })

	// The instance ID at login: required from a computer, 1 to 128
	// bytes, and from nothing else.
	for _, c := range []struct {
		d        dev
		instance string
	}{{sa.hst, ""}, {sa.hst, string(filled('i', MaxIDBytes+1))}, {sa.browser, "i1"}, {newDev(7), "i1"}} {
		acct := sa.ta.id
		if c.d.pub.Equal(newDev(7).pub) {
			acct = nil
		}
		if _, f := h.loginWith(c.d, acct, origin, pb.ProtocolVersion_PROTOCOL_VERSION_V1ALPHA2, 0, c.instance); f.GetError().GetCode() != pb1.ErrorCode_ERROR_CODE_INVALID {
			t.Errorf("logging in with instance %q: %v", c.instance, f)
		}
	}
	if _, f := h.loginWith(sa.hst, sa.ta.id, origin, pb.ProtocolVersion_PROTOCOL_VERSION_V1ALPHA2, 0, string(filled('i', MaxIDBytes))); f.GetWelcome() == nil {
		t.Errorf("a 128-byte instance ID: %v", f)
	}
}

// A newer connection of the process takes new channels; the older keeps
// its own until it closes.
func TestChannelTakeover(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	old := open(t, sa.b, sa.hc, sa.hst, "i1")
	hc2, _ := h.login(sa.hst, sa.ta.id)
	open(t, sa.b, hc2, sa.hst, "i1")
	sa.hc.quiet("a new channel on the older connection", func(f *pb.Frame) bool { return f.GetOpenChannel() != nil })
	sa.b.send(msgFrame(old, filled(1, 20)))
	if m := gotMessage(sa.hc); m.ChannelId != old {
		t.Errorf("the older channel: %v", m)
	}
	// The older connection goes: its channel closes, SESSION_GONE.
	sa.hc.ws.Close(websocket.StatusNormalClosure, "")
	if c := gotClose(sa.b, old); c != pb1.ErrorCode_ERROR_CODE_SESSION_GONE {
		t.Errorf("the process gone: %v", c)
	}
	// A client gone closes its channels on the process.
	id := open(t, sa.p, hc2, sa.hst, "i1")
	sa.p.ws.Close(websocket.StatusNormalClosure, "")
	if c := gotClose(hc2, id); c != pb1.ErrorCode_ERROR_CODE_SESSION_GONE {
		t.Errorf("the client gone: %v", c)
	}
}

// A process that sends nothing within ChannelReplyTimeout: the channel
// closes, TIMEOUT, at both ends; one that answers keeps it.
func TestChannelFirstReply(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.ChannelReplyTimeout = 200 * time.Millisecond })
	sa := newSealedAccount(h)
	silent := open(t, sa.b, sa.hc, sa.hst, "i1")
	answered := open(t, sa.p, sa.hc, sa.hst, "i1")
	// The client's messages are not the process's reply.
	sa.b.send(msgFrame(silent, filled(3, 20)))
	gotMessage(sa.hc)
	sa.hc.send(msgFrame(answered, filled(1, 48)))
	gotMessage(sa.p)
	for _, c := range []*client{sa.b, sa.hc} {
		if code := gotClose(c, silent); code != pb1.ErrorCode_ERROR_CODE_TIMEOUT {
			t.Errorf("unanswered: %v", code)
		}
	}
	time.Sleep(300 * time.Millisecond)
	sa.p.send(msgFrame(answered, filled(2, 20)))
	if m := gotMessage(sa.hc); m.ChannelId != answered {
		t.Errorf("the answered channel: %v", m)
	}
}

// Past the bytes queued toward one end of a channel, the channel
// closes, RATE_LIMITED, and the connection stays.
func TestChannelQueueCap(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	id := open(t, sa.b, sa.hc, sa.hst, "i1")
	sa.hc.send(msgFrame(id, filled(1, 48)))
	gotMessage(sa.b)
	sa.hc.hold.Lock()
	closed := false
	for i := 0; i < 160 && !closed; i++ {
		sa.b.send(msgFrame(id, filled(2, MaxChannelMessageBytes)))
		for {
			f, err := sa.b.read(time.Millisecond)
			if err != nil {
				break
			}
			if f.GetCloseChannel().GetChannelId() == id {
				if f.GetCloseChannel().Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
					t.Errorf("closed %v", f.GetCloseChannel())
				}
				closed = true
			}
		}
	}
	sa.hc.hold.Unlock()
	if !closed {
		t.Fatal("the channel was not closed")
	}
	// The process's connection is still up: it is told of the close, and
	// takes a new channel.
	if c := gotClose(sa.hc, id); c != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
		t.Errorf("the process was told %v", c)
	}
	open(t, sa.b, sa.hc, sa.hst, "i1")
}

func TestChannelCaps(t *testing.T) {
	t.Run("per client", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.MaxChannelsPerClient = 2 })
		sa := newSealedAccount(h)
		open(t, sa.b, sa.hc, sa.hst, "i1")
		open(t, sa.b, sa.hc, sa.hst, "i1")
		sa.b.send(openFrame("x", sa.hst, "i1", filled(1, OpenMessageBytes)))
		if e := sa.b.errorFor("x"); e.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a third: %v", e)
		}
		open(t, sa.p, sa.hc, sa.hst, "i1")
	})
	t.Run("per process", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.MaxChannelsPerProcess = 2 })
		sa := newSealedAccount(h)
		open(t, sa.b, sa.hc, sa.hst, "i1")
		open(t, sa.p, sa.hc, sa.hst, "i1")
		sa.p2.send(openFrame("x", sa.hst, "i1", filled(1, OpenMessageBytes)))
		if e := sa.p2.errorFor("x"); e.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a third: %v", e)
		}
	})
	t.Run("opens a minute", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.MaxChannelOpensPerMinute = 2 })
		sa := newSealedAccount(h)
		for i := 0; i < 2; i++ {
			id := open(t, sa.b, sa.hc, sa.hst, "i1")
			sa.b.send(&pb.Frame{Body: &pb.Frame_CloseChannel{CloseChannel: &pb.CloseChannel{ChannelId: id}}})
			gotClose(sa.hc, id)
		}
		sa.b.send(openFrame("x", sa.hst, "i1", filled(1, OpenMessageBytes)))
		if e := sa.b.errorFor("x"); e.Code != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("a third this minute: %v", e)
		}
	})
}

// A closed channel is gone from both ends: the end that closed it is not
// told of its own close, the other end can no longer send on it, and
// channels closed one after another never fill the process's cap.
func TestChannelClosedAtBothEnds(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxChannelsPerProcess = 2; c.MaxChannelOpensPerMinute = 100 })
	sa := newSealedAccount(h)
	closeFrom := func(c *client, id uint64) {
		c.send(&pb.Frame{Body: &pb.Frame_CloseChannel{CloseChannel: &pb.CloseChannel{ChannelId: id}}})
	}
	isClose := func(id uint64) func(*pb.Frame) bool {
		return func(f *pb.Frame) bool { return f.GetCloseChannel() != nil && f.GetCloseChannel().ChannelId == id }
	}

	// Closed by the client: the process, told, can no longer send on it.
	id := open(t, sa.b, sa.hc, sa.hst, "i1")
	closeFrom(sa.b, id)
	gotClose(sa.hc, id)
	sa.b.quiet("a close of its own close", isClose(id))
	sa.hc.send(msgFrame(id, filled(7, 20)))
	if e := sa.hc.anError(); e.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("the process after the client's close: %v", e)
	}
	sa.b.quiet("a message on a closed channel", func(f *pb.Frame) bool { return f.GetChannelMessage() != nil })

	// Closed by the process: the client, told, can no longer send on it.
	id = open(t, sa.b, sa.hc, sa.hst, "i1")
	closeFrom(sa.hc, id)
	gotClose(sa.b, id)
	sa.hc.quiet("a close of its own close", isClose(id))
	sa.b.send(msgFrame(id, filled(8, 20)))
	if e := sa.b.anError(); e.Code != pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND {
		t.Errorf("the client after the process's close: %v", e)
	}
	sa.hc.quiet("a message on a closed channel", func(f *pb.Frame) bool { return f.GetChannelMessage() != nil })

	// Past the cap of two, one at a time, from either end's close.
	for i := 0; i < 6; i++ {
		id := open(t, sa.b, sa.hc, sa.hst, "i1")
		if i%2 == 0 {
			closeFrom(sa.b, id)
			gotClose(sa.hc, id)
		} else {
			closeFrom(sa.hc, id)
			gotClose(sa.b, id)
		}
	}
}

// A device removed: its channels close, PERMISSION_DENIED, on the other
// end.
func TestChannelRemoval(t *testing.T) {
	h := newHarness(t, nil)
	sa := newSealedAccount(h)
	id := open(t, sa.b, sa.hc, sa.hst, "i1")
	keep := open(t, sa.p2, sa.hc, sa.hst, "i1")
	h.publish(sa.ta.id, sa.ta.next(phoneEntry(sa.phone), phoneEntry(sa.phone2), entry(sa.hst, RoleComputer)))
	if c := gotClose(sa.hc, id); c != pb1.ErrorCode_ERROR_CODE_PERMISSION_DENIED {
		t.Errorf("the browser removed: %v", c)
	}
	h.publish(sa.ta.id, sa.ta.next(phoneEntry(sa.phone), phoneEntry(sa.phone2)))
	if c := gotClose(sa.p2, keep); c != pb1.ErrorCode_ERROR_CODE_PERMISSION_DENIED {
		t.Errorf("the computer removed: %v", c)
	}
}

// Small messages reach the frames queued toward one end of a channel
// long before its bytes: the channel closes, RATE_LIMITED, and neither
// connection does. Run on connections whose writers are stopped, so
// that nothing drains their queues.
func TestChannelQueueCapSmallMessages(t *testing.T) {
	h := newHarness(t, nil)
	stopped := func() *conn {
		return &conn{send: make(chan outFrame, h.srv.cfg.SendQueue), maxQueued: int64(h.srv.cfg.SendQueueBytes),
			channels: map[uint64]*channel{}, done: make(chan struct{}), closed: make(chan struct{})}
	}
	client, proc := stopped(), stopped()
	h.srv.mu.Lock()
	defer h.srv.mu.Unlock()
	ch := &channel{id: 1, client: client, proc: proc, timer: time.NewTimer(time.Hour)}
	client.channels[1], proc.channels[1] = ch, ch
	sent := 0
	for client.channels[1] != nil && sent <= h.srv.cfg.MaxChannelQueuedFrames {
		if e := h.srv.channelMessage(client, &pb.ChannelMessage{ChannelId: 1, Message: filled(2, MinChannelMessageBytes)}); e != nil {
			t.Fatal(e)
		}
		sent++
	}
	if client.channels[1] != nil || sent != h.srv.cfg.MaxChannelQueuedFrames+1 {
		t.Fatalf("the channel is open after %d messages", sent)
	}
	select {
	case <-client.done:
		t.Fatal("the client's connection closed")
	case <-proc.done:
		t.Fatal("the process's connection closed")
	default:
	}
	last := func(c *conn) *pb.Frame {
		var o outFrame
		for len(c.send) > 0 {
			o = <-c.send
		}
		f := &pb.Frame{}
		if err := proto.Unmarshal(o.b, f); err != nil {
			t.Fatal(err)
		}
		return f
	}
	for name, c := range map[string]*conn{"client": client, "process": proc} {
		if cl := last(c).GetCloseChannel(); cl.GetChannelId() != 1 || cl.GetCode() != pb1.ErrorCode_ERROR_CODE_RATE_LIMITED {
			t.Errorf("the %s was told %v", name, cl)
		}
	}
}
