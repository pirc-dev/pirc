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
