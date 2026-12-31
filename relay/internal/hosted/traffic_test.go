package hosted

import (
	"bytes"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	pb "pirc.dev/relay/internal/pb/pirc/v1alpha2"
)

func TestTrafficCounts(t *testing.T) {
	now := t0
	h := newHarness(t, func(c *Config) { c.Now = func() time.Time { return now } })
	sa := newSealedAccount(h)
	id := sa.ta.id
	ch := open(t, sa.b, sa.hc, sa.hst, "i1")
	sa.b.send(msgFrame(ch, filled(1, 10000)))
	gotMessage(sa.hc)
	sa.hc.send(msgFrame(ch, filled(2, 20000)))
	gotMessage(sa.b)
	// A second account, quieter.
	other := h.signUp(newDev(9))
	c, _ := h.login(newDev(9), other)
	c.ws.Close(websocket.StatusNormalClosure, "")
	// Its frames may still be in flight: wait for the close.
	time.Sleep(100 * time.Millisecond)
	if err := h.srv.FlushTraffic(); err != nil {
		t.Fatal(err)
	}
	ts, err := h.cfg.Store.TrafficOn(now)
	if err != nil {
		t.Fatal(err)
	}
	if len(ts) != 2 || !bytes.Equal(ts[0].Account, id) {
		t.Fatalf("traffic %+v", ts)
	}
	busy := ts[0]
	if busy.Sent < 30000 || busy.Received < 30000 || busy.MaxComputers != 1 || busy.Opens != 1 {
		t.Errorf("the busy account: %+v", busy)
	}
	rec := httptest.NewRecorder()
	h.srv.MetricsHandler().ServeHTTP(rec, httptest.NewRequest("GET", "/metrics", nil))
	body := rec.Body.String()
	if !strings.Contains(body, "pirc_relay_traffic_accounts 2\n") || !strings.Contains(body, "pirc_relay_traffic_largest_bytes ") ||
		!strings.Contains(body, "pirc_relay_channel_opens_total 1\n") {
		t.Errorf("metrics:\n%s", body)
	}
	if strings.Contains(body, string(id)) || strings.Contains(body, shortKey(id)) {
		t.Error("the metrics name an account")
	}
	// Added to, the day's computers the most seen.
	sa.b.send(msgFrame(ch, filled(1, 5000)))
	gotMessage(sa.hc)
	if err := h.srv.FlushTraffic(); err != nil {
		t.Fatal(err)
	}
	ts, _ = h.cfg.Store.TrafficOn(now)
	if ts[0].Sent < busy.Sent+5000 || ts[0].MaxComputers != 1 || ts[0].Opens != 1 {
		t.Errorf("after more: %+v, before %+v", ts[0], busy)
	}
	// The next day starts afresh with the computers connected; past
	// TrafficRetention a day is forgotten.
	now = now.Add(24 * time.Hour)
	h.srv.FlushTraffic()
	if ts, _ := h.cfg.Store.TrafficOn(now); len(ts) != 1 || ts[0].MaxComputers != 1 || ts[0].Sent != 0 {
		t.Errorf("the next day: %+v", ts)
	}
	// Kept for 30 days, today's included.
	now = t0.Add(TrafficRetention - 24*time.Hour)
	h.srv.FlushTraffic()
	if ts, _ := h.cfg.Store.TrafficOn(t0); len(ts) != 2 {
		t.Errorf("forgotten on the 30th day: %+v", ts)
	}
	now = t0.Add(TrafficRetention)
	h.srv.FlushTraffic()
	if ts, _ := h.cfg.Store.TrafficOn(t0); len(ts) != 0 {
		t.Errorf("kept past the retention: %+v", ts)
	}
	// The summary names no account.
	sum := Summarise([]Traffic{{Sent: 10, Received: 0}, {Sent: 100, Received: 900}, {Sent: 30}})
	if sum.Accounts != 3 || sum.Largest != 1000 || sum.Median != 30 || sum.Total != 1040 {
		t.Errorf("summary %+v", sum)
	}
}

// Counts of an account deleted before they are stored make no row.
func TestTrafficOfDeletedAccount(t *testing.T) {
	h := newHarness(t, nil)
	id := h.signUp(newDev(1))
	if err := h.cfg.Store.DeleteAccount(id); err != nil {
		t.Fatal(err)
	}
	if err := h.cfg.Store.AddTraffic(id, dayOf(t0), 10, 10, 1, 1); err != nil {
		t.Fatal(err)
	}
	if ts, _ := h.cfg.Store.TrafficOn(t0); len(ts) != 0 {
		t.Errorf("a row for a deleted account: %+v", ts)
	}
}

// Deleting an account deletes its counts.
func TestTrafficDeleted(t *testing.T) {
	h := newHarness(t, nil)
	id := h.signUp(newDev(1))
	c, _ := h.login(newDev(1), id)
	// The relay counts a frame once its write returns, which may be after
	// the client has read it: flushed until the count is stored.
	var ts []Traffic
	for deadline := time.Now().Add(5 * time.Second); len(ts) != 1 && time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		h.srv.FlushTraffic()
		ts, _ = h.cfg.Store.TrafficOn(t0)
	}
	if len(ts) != 1 {
		t.Fatalf("traffic %+v", ts)
	}
	c.send(&pb.Frame{Body: &pb.Frame_DeleteAccount{DeleteAccount: &pb.DeleteAccount{RequestId: "d"}}})
	c.until("deleted", func(f *pb.Frame) bool { return f.GetDone() != nil || f.GetError() != nil })
	h.srv.FlushTraffic()
	if ts, _ := h.cfg.Store.TrafficOn(t0); len(ts) != 0 {
		t.Errorf("kept after deletion: %+v", ts)
	}
}

func TestLaunchCodes(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.SignUps = SignUpsInvite
		c.LaunchAppleOfferCode, c.LaunchPlayOfferID = "APPLECODE", "launch"
	})
	s := h.cfg.Store
	launch, plain := NewInviteCode(), NewInviteCode()
	if err := s.AddInviteOf(InviteLaunch, launch, 2, t0.Add(time.Hour), t0, "launch"); err != nil {
		t.Fatal(err)
	}
	s.AddInvite(plain, false, 2, t0.Add(time.Hour), t0, "")
	c, _ := h.login(newDev(1), nil)
	for _, q := range []struct {
		code   string
		launch bool
	}{{launch, true}, {plain, false}} {
		c.send(&pb.Frame{Body: &pb.Frame_CheckInvite{CheckInvite: &pb.CheckInvite{RequestId: "q", InviteCode: q.code}}})
		got := c.until("InviteChecked", func(f *pb.Frame) bool { return f.GetInviteChecked() != nil }).GetInviteChecked()
		want := q.launch && got.GetAppleOfferCode() == "APPLECODE" && got.GetPlayOfferId() == "launch"
		if !got.GetValid() || got.GetReview() || got.GetLaunchOffer() != q.launch || (q.launch && !want) || (!q.launch && (got.GetAppleOfferCode() != "" || got.GetPlayOfferId() != "")) {
			t.Errorf("launch %v: %v", q.launch, got)
		}
	}
	c.ws.Close(websocket.StatusNormalClosure, "")
	// Signed up: the answer, and the same again, carry the offer; a plain
	// code's do not.
	ta := newTestAccount(newDev(2))
	for i := 0; i < 2; i++ {
		pc, _ := h.login(ta.phone, nil)
		pc.send(&pb.Frame{Body: &pb.Frame_SignUp{SignUp: &pb.SignUp{RequestId: "s", Attestation: testAttestation, InviteCode: launch, List: ta.signed}}})
		got := pc.until("SignedUp", func(f *pb.Frame) bool { return f.GetSignedUp() != nil || f.GetError() != nil })
		if su := got.GetSignedUp(); su == nil || !su.GetLaunchOffer() || su.GetAppleOfferCode() != "APPLECODE" || su.GetPlayOfferId() != "launch" {
			t.Errorf("sign-up %d: %v", i, got)
		}
		pc.ws.Close(websocket.StatusNormalClosure, "")
	}
	if l, err := s.Launch(ta.id); err != nil || !l {
		t.Errorf("launch kept: %v %v", l, err)
	}
	ta2 := newTestAccount(newDev(3))
	pc, _ := h.login(ta2.phone, nil)
	pc.send(&pb.Frame{Body: &pb.Frame_SignUp{SignUp: &pb.SignUp{RequestId: "s", Attestation: testAttestation, InviteCode: plain, List: ta2.signed}}})
	got := pc.until("SignedUp", func(f *pb.Frame) bool { return f.GetSignedUp() != nil || f.GetError() != nil }).GetSignedUp()
	if got == nil || got.GetLaunchOffer() || got.GetAppleOfferCode() != "" {
		t.Errorf("a plain code's sign-up: %v", got)
	}
	is, _ := s.Invites()
	for _, i := range is {
		if i.Launch != (i.Note == "launch") || i.UsesLeft != 1 {
			t.Errorf("invite %+v", i)
		}
	}
}
