package hosted

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	pb "pirc.dev/relay/internal/pb/pirc/v1alpha2"
)

func TestAccountStats(t *testing.T) {
	now := t0
	h := newHarness(t, func(c *Config) { c.Now = func() time.Time { return now } })
	paid, trial, lapsed, none := h.signUp(newDev(1)), h.signUp(newDev(2)), h.signUp(newDev(3)), h.signUp(newDev(4))
	st := h.cfg.Store
	// A review code's account, and a launch code's.
	codes := map[InviteKind]string{InviteReview: NewInviteCode(), InviteLaunch: NewInviteCode()}
	var review, launch []byte
	for kind, code := range codes {
		if err := st.AddInviteOf(kind, code, 1, now.Add(time.Hour), now, ""); err != nil {
			t.Fatal(err)
		}
		ta := newTestAccount(newDev(10 + byte(kind)))
		pc, _ := h.login(ta.phone, nil)
		pc.send(&pb.Frame{Body: &pb.Frame_SignUp{SignUp: &pb.SignUp{RequestId: "s", Attestation: testAttestation, InviteCode: code, List: ta.signed}}})
		if f := pc.until("SignedUp", func(f *pb.Frame) bool { return f.GetSignedUp() != nil || f.GetError() != nil }); f.GetSignedUp() == nil {
			t.Fatalf("signing up with a code: %v", f)
		}
		pc.ws.Close(websocket.StatusNormalClosure, "")
		if kind == InviteReview {
			review = ta.id
		} else {
			launch = ta.id
		}
	}
	// Every test sign-up keeps a live subscription past any trial: make
	// the others what their names say.
	for _, q := range []struct {
		sql     string
		account []byte
	}{
		{`UPDATE subscriptions SET trial = 1 WHERE account = ?`, trial},
		{`UPDATE subscriptions SET lapsed = 1 WHERE account = ?`, lapsed},
		{`DELETE FROM subscriptions WHERE account = ?`, none},
	} {
		if _, err := st.db.Exec(q.sql, q.account); err != nil {
			t.Fatal(err)
		}
	}
	// A lapsed trial beside the live one leaves it paid.
	if err := st.LapseSubscription(paid, Subscription{Kind: "apple", Ident: []byte("old"), Trial: true}, now.UnixMilli(), "expired"); err != nil {
		t.Fatal(err)
	}
	got, err := st.AccountStats(now)
	if err != nil {
		t.Fatal(err)
	}
	for plan, want := range map[string][2]int{"paid": {1, 1}, "trial": {1, 0}, "lapsed": {1, 0}, "none": {1, 0}, "review": {1, 0}} {
		if got.Accounts[plan] != want {
			t.Errorf("%s: %v", plan, got.Accounts[plan])
		}
	}
	if got.CreatedToday != [2]int{5, 1} {
		t.Errorf("made today: %v", got.CreatedToday)
	}
	// Each code made one account and has no use left.
	if len(got.Invites) != 2 || got.Invites[0].Used != 1 || got.Invites[1].Used != 1 || got.Invites[0].UsesLeft != 0 {
		t.Errorf("codes: %+v", got.Invites)
	}
	// A computer connects to the paid account: joined once the counts
	// are stored. The rest, a day on, never joined.
	host := newDev(20)
	h.add(paid, host, pb.DeviceRole_DEVICE_ROLE_HOST)
	hc, _ := h.login(host, paid)
	if err := h.srv.FlushTraffic(); err != nil {
		t.Fatal(err)
	}
	hc.ws.Close(websocket.StatusNormalClosure, "")
	got, _ = st.AccountStats(now)
	if got.Joined["paid"] != [2]int{1, 0} || got.NotJoined["paid"] != [2]int{0, 0} {
		t.Errorf("joined %v, not %v", got.Joined, got.NotJoined)
	}
	got, _ = st.AccountStats(now.Add(25 * time.Hour))
	for plan, want := range map[string][2]int{"paid": {0, 1}, "trial": {1, 0}, "lapsed": {1, 0}, "none": {1, 0}, "review": {1, 0}} {
		if got.NotJoined[plan] != want {
			t.Errorf("not joined a day on, %s: %v", plan, got.NotJoined[plan])
		}
	}
	// A login makes an account active.
	c, _ := h.login(newDev(1), paid)
	defer c.ws.CloseNow()
	if got, _ := st.AccountStats(now); got.Active != [3]int{1, 1, 1} {
		t.Errorf("active: %v", got.Active)
	}
	// Tomorrow none is new; past a week it was not seen within one.
	if got, _ := st.AccountStats(now.Add(24 * time.Hour)); got.CreatedToday != [2]int{0, 0} {
		t.Errorf("made the next day: %v", got.CreatedToday)
	}
	if got, _ := st.AccountStats(now.Add(8 * 24 * time.Hour)); got.Active != [3]int{0, 0, 1} {
		t.Errorf("active a week on: %v", got.Active)
	}

	// Served with the traffic summary, naming no account.
	rec := httptest.NewRecorder()
	h.srv.MetricsHandler().ServeHTTP(rec, httptest.NewRequest("GET", "/metrics", nil))
	body := rec.Body.String()
	for _, want := range []string{
		`pirc_relay_accounts{plan="paid",launch="false"} 1` + "\n",
		`pirc_relay_accounts{plan="none",launch="true"} 0` + "\n",
		`pirc_relay_signups_today{launch="false"} 5` + "\n",
		`pirc_relay_accounts{plan="review",launch="false"} 1` + "\n",
		`pirc_relay_accounts{plan="paid",launch="true"} 1` + "\n",
		`pirc_relay_active_accounts{window="1d"} 1` + "\n",
		`pirc_relay_connections{role="client"} 1` + "\n",
		"pirc_relay_connected_accounts 1\n",
		"pirc_relay_wakes_total 0\n",
		"pirc_relay_traffic_accounts ",
		`pirc_relay_accounts_joined{plan="paid",launch="false"} 1` + "\n",
		`kind="launch",note=""} 0` + "\n",
		`pirc_relay_invite_used{id="`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("no %q in:\n%s", want, body)
		}
	}
	for _, id := range [][]byte{paid, trial, lapsed, none, review, launch} {
		if strings.Contains(body, string(id)) || strings.Contains(body, shortKey(id)) {
			t.Error("the metrics name an account")
		}
	}
}

// An older store's accounts are marked joined from the traffic kept.
func TestComputerJoinedFromTraffic(t *testing.T) {
	dir := t.TempDir()
	s, err := OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`INSERT INTO accounts (id, created_ms) VALUES (x'01', 0), (x'02', 0)`,
		`INSERT INTO traffic (account, day, sent, received, max_computers, opens) VALUES (x'01', 20000, 1, 1, 0, 0), (x'01', 20001, 1, 1, 2, 0), (x'01', 20002, 1, 1, 1, 0), (x'02', 20001, 1, 1, 0, 0)`,
		// The table as it was before the column.
		`CREATE TABLE old AS SELECT id, created_ms, launch FROM accounts`,
		`DROP TABLE accounts`,
		`ALTER TABLE old RENAME TO accounts`,
	} {
		if _, err := s.db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	s.Close()
	if s, err = OpenStore(dir); err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for id, want := range map[string]int{"01": 1, "02": 0} {
		var got int
		if err := s.db.QueryRow(`SELECT computer_joined FROM accounts WHERE hex(id) = ?`, id).Scan(&got); err != nil || got != want {
			t.Errorf("%s: %v %v", id, got, err)
		}
	}
}

func TestInviteLabels(t *testing.T) {
	if got := labelValue("a\"b\\c\nd\x00e\xffé"); got != `"a\"b\\cdeé"` {
		t.Errorf("label %s", got)
	}
	inv := Invite{CodeHash: []byte{1, 2, 3, 4, 5, 6, 7}, Launch: true, UsesLeft: 1, Note: "someone"}
	if got := inviteLabels(inv); got != `id="010203040506",kind="launch",note=""` {
		t.Errorf("a code for one: %s", got)
	}
	inv.UsesLeft, inv.Used = 30, 20
	if got := inviteLabels(inv); got != `id="010203040506",kind="launch",note="someone"` {
		t.Errorf("a code for several: %s", got)
	}
}

// Codes expired over TrafficRetention ago are left out; an expired one
// has no use left.
func TestInviteStats(t *testing.T) {
	s, err := OpenStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.AddInviteOf(InviteLaunch, NewInviteCode(), 5, t0.Add(-TrafficRetention-time.Hour), t0.Add(-60*24*time.Hour), "old")
	s.AddInviteOf(InviteLaunch, NewInviteCode(), 5, t0.Add(-time.Hour), t0.Add(-24*time.Hour), "ended")
	s.AddInviteOf(InviteLaunch, NewInviteCode(), 5, t0.Add(time.Hour), t0, "live")
	st, err := s.AccountStats(t0)
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Invites) != 2 {
		t.Fatalf("codes %+v", st.Invites)
	}
	h := newHarness(t, nil)
	var b strings.Builder
	h.srv.writeStats(&b, st)
	for _, want := range []string{`note="ended"} 0` + "\n", `note="live"} 5` + "\n"} {
		if !strings.Contains(b.String(), "pirc_relay_invite_uses_left{") || !strings.Contains(b.String(), want) {
			t.Errorf("no %q in:\n%s", want, b.String())
		}
	}
	if strings.Contains(b.String(), `note="old"`) {
		t.Error("a code expired long ago is listed")
	}
}

// A flush that fails gives its counts back: a computer gone before it
// still marks its account joined at the next.
func TestJoinedAfterFailedFlush(t *testing.T) {
	h := newHarness(t, nil)
	id := h.signUp(newDev(1))
	host := newDev(2)
	h.add(id, host, pb.DeviceRole_DEVICE_ROLE_HOST)
	hc, _ := h.login(host, id)
	hc.ws.Close(websocket.StatusNormalClosure, "")
	time.Sleep(100 * time.Millisecond)
	db := h.cfg.Store.db
	if _, err := db.Exec(`CREATE TEMP TRIGGER fail BEFORE INSERT ON traffic BEGIN SELECT RAISE(ABORT, 'failing'); END`); err != nil {
		t.Fatal(err)
	}
	if err := h.srv.FlushTraffic(); err == nil {
		t.Fatal("the flush did not fail")
	}
	db.Exec(`DROP TRIGGER fail`)
	if err := h.srv.FlushTraffic(); err != nil {
		t.Fatal(err)
	}
	if st, _ := h.cfg.Store.AccountStats(t0); st.Joined["paid"] != [2]int{1, 0} {
		t.Errorf("joined %v", st.Joined)
	}
}
