package hosted

import (
	"context"
	"errors"
	"testing"
	"time"

	pb "pirc.dev/relay/internal/pb/pirc/v1alpha2"
)

// fakeStores stands for Stores: it takes App Attest's kind only, and the
// store's answers are set by the test.
type fakeStores struct {
	live    bool
	lapsed  bool
	asked   int
	expires time.Time
}

func (f *fakeStores) Attest(_ context.Context, a *pb.Attestation, _ []byte) (Attested, error) {
	if a.GetAppAttest() == nil {
		return Attested{}, errors.New("not the store's")
	}
	return Attested{Kind: "app-attest", Ident: []byte("key")}, nil
}

func (f *fakeStores) Subscribed(_ context.Context, _ []byte, a *pb.Attestation) (Subscription, error) {
	f.asked++
	sub := Subscription{Kind: "app-store", Ident: []byte("txn"), Expires: f.expires, Sandbox: true}
	if !f.live {
		return sub, errors.New("expired")
	}
	return sub, nil
}

func (f *fakeStores) Recheck(_ context.Context, sub Subscription) (Subscription, error) {
	f.asked++
	if f.lapsed {
		return sub, errors.New("expired")
	}
	return sub, nil
}

var storeAttestation = &pb.Attestation{Kind: &pb.Attestation_AppAttest{AppAttest: &pb.AppAttest{}}, Subscription: "proof"}

// A sandbox relay takes both kinds: a test attestation's account counts as
// subscribed, a store attestation's is the store's to say, at sign-up and
// at each check after.
func TestTestAndStores(t *testing.T) {
	stores := &fakeStores{expires: t0.Add(time.Hour)}
	v := TestAndStores{Stores: stores}
	now := t0
	h := newHarness(t, func(c *Config) {
		c.Verifier = v
		c.Now = func() time.Time { return now }
	})

	// A test attestation: taken, and subscribed, with no store asked.
	tested, e := h.trySignUpAs(newTestAccount(newDev(1)), "", testAttestation)
	if e != nil {
		t.Fatalf("test attestation: %v", e)
	}
	if stores.asked != 0 {
		t.Fatal("the store asked of a test attestation's subscription")
	}

	// A store attestation with no live subscription: refused.
	if _, e := h.trySignUpAs(newTestAccount(newDev(2)), "", storeAttestation); e == nil {
		t.Fatal("a store attestation with no subscription taken")
	}
	// With one: taken, the store's subscription kept.
	stores.live = true
	bought, e := h.trySignUpAs(newTestAccount(newDev(3)), "", storeAttestation)
	if e != nil {
		t.Fatalf("store attestation: %v", e)
	}
	kinds := func(id []byte) (string, bool) {
		kept, err := h.cfg.Store.Subscriptions(id)
		if err != nil || len(kept) != 1 {
			t.Fatalf("subscriptions %+v, %v", kept, err)
		}
		return kept[0].Sub.Kind, kept[0].Lapsed
	}
	if k, _ := kinds(tested); k != "test" {
		t.Fatalf("test account's subscription %q", k)
	}
	if k, _ := kinds(bought); k != "app-store" {
		t.Fatalf("store account's subscription %q", k)
	}

	// A day on, the store says the purchase has ended: the store's account
	// is locked, the test account stays live.
	now = now.Add(25 * time.Hour)
	stores.lapsed = true
	h.srv.recheckDue(context.Background(), v)
	if _, lapsed := kinds(bought); !lapsed {
		t.Fatal("the store's account not lapsed")
	}
	if locked, _, _ := h.cfg.Store.Locked(bought); !locked {
		t.Fatal("the store's account not locked")
	}
	if _, lapsed := kinds(tested); lapsed {
		t.Fatal("the test account lapsed")
	}
	if locked, _, _ := h.cfg.Store.Locked(tested); locked {
		t.Fatal("the test account locked")
	}
}

// Without the stores, a store attestation is refused, as before.
func TestTestVerifierRefusesStores(t *testing.T) {
	h := newHarness(t, nil)
	if _, e := h.trySignUpAs(newTestAccount(newDev(1)), "", storeAttestation); e == nil {
		t.Fatal("a store attestation taken by the test verifier")
	}
}
