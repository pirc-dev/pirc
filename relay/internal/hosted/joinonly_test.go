package hosted

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	pb "pirc.dev/relay/internal/pb/pirc/v1alpha2"
)

// An app that only joins: its attestation is taken, marked JoinOnly; the
// store app's is not marked; an unlisted app's is refused.
func TestJoinOnlyAppAttest(t *testing.T) {
	root := issue(t, nil, nil, true)
	defer func(p *x509.CertPool) { appAttestRoots = p }(appAttestRoots)
	appAttestRoots = pool(root)
	data := []byte("login data")
	s, err := NewStores(StoresConfig{AppleAppID: "4PC6T9727Y.dev.pirc.app", JoinAppleAppIDs: []string{"4PC6T9727Y.dev.pirc.app.test"}, Now: func() time.Time { return storesNow }})
	if err != nil {
		t.Fatal(err)
	}
	att := func(app string) *pb.Attestation {
		return &pb.Attestation{Kind: &pb.Attestation_AppAttest{AppAttest: makeAttestation(t, root, attestCase{appID: app, aaguid: aaguidProduction, data: data})}}
	}
	ctx := context.Background()
	if a, err := s.Attest(ctx, att("4PC6T9727Y.dev.pirc.app"), data); err != nil || a.JoinOnly {
		t.Errorf("the store app: %+v %v", a, err)
	}
	if a, err := s.Attest(ctx, att("4PC6T9727Y.dev.pirc.app.test"), data); err != nil || !a.JoinOnly {
		t.Errorf("the test app: %+v %v", a, err)
	}
	if _, err := s.Attest(ctx, att("X.other"), data); err == nil || !strings.Contains(err.Error(), "another app") {
		t.Errorf("an unlisted app: %v", err)
	}
}

func TestJoinOnlyPlayIntegrity(t *testing.T) {
	rk, _ := rsa.GenerateKey(rand.Reader, 2048)
	der, _ := x509.MarshalPKCS8PrivateKey(rk)
	data := []byte("login data")
	// Play decodes a token only under its own app's package.
	mux := http.NewServeMux()
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"access_token": "tok", "expires_in": 3600})
	})
	mux.HandleFunc("POST /v1/{pkg}", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ IntegrityToken string }
		json.NewDecoder(r.Body).Decode(&body)
		pkg := strings.TrimSuffix(r.PathValue("pkg"), ":decodeIntegrityToken")
		if body.IntegrityToken != pkg {
			http.Error(w, "not this app's token", http.StatusBadRequest)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"tokenPayloadExternal": map[string]any{
			"requestDetails":  map[string]any{"requestPackageName": pkg, "nonce": PlayNonce(data), "timestampMillis": fmt.Sprint(storesNow.Add(-time.Minute).UnixMilli())},
			"appIntegrity":    map[string]any{"appRecognitionVerdict": "PLAY_RECOGNIZED", "packageName": pkg},
			"deviceIntegrity": map[string]any{"deviceRecognitionVerdict": []string{"MEETS_DEVICE_INTEGRITY"}},
		}})
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	defer func(a string) { playIntegrityAPI = a }(playIntegrityAPI)
	playIntegrityAPI = srv.URL + "/v1/"
	creds, _ := json.Marshal(map[string]string{"client_email": "sa@example.iam", "token_uri": srv.URL + "/token", "private_key": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))})
	s, err := NewStores(StoresConfig{AndroidPackage: "dev.pirc.app", JoinAndroidPackages: []string{"dev.pirc.app.test"}, GoogleCredentials: creds, Now: func() time.Time { return storesNow }})
	if err != nil {
		t.Fatal(err)
	}
	att := func(token string) *pb.Attestation {
		return &pb.Attestation{Kind: &pb.Attestation_PlayIntegrity{PlayIntegrity: &pb.PlayIntegrity{Token: token}}}
	}
	ctx := context.Background()
	if a, err := s.Attest(ctx, att("dev.pirc.app"), data); err != nil || a.JoinOnly {
		t.Errorf("the store app: %+v %v", a, err)
	}
	if a, err := s.Attest(ctx, att("dev.pirc.app.test"), data); err != nil || !a.JoinOnly {
		t.Errorf("the test app: %+v %v", a, err)
	}
	if _, err := s.Attest(ctx, att("other"), data); err == nil {
		t.Error("an unlisted app taken")
	}
}

// joinOnlyVerifier takes every attestation as an app that only joins.
type joinOnlyVerifier struct{ TestVerifier }

func (v joinOnlyVerifier) Attest(ctx context.Context, a *pb.Attestation, data []byte) (Attested, error) {
	att, err := v.TestVerifier.Attest(ctx, a, data)
	att.JoinOnly = true
	return att, err
}

func TestJoinOnlyCannotSignUp(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.Verifier = joinOnlyVerifier{} })
	phone := newDev(1)
	ta := newTestAccount(phone)
	c, _ := h.login(phone, nil)
	c.send(&pb.Frame{Body: &pb.Frame_SignUp{SignUp: &pb.SignUp{RequestId: "s", Attestation: testAttestation, List: ta.signed}}})
	f := c.until("an answer", func(f *pb.Frame) bool { return f.GetSignedUp() != nil || f.GetError() != nil })
	if f.GetError() == nil || !strings.Contains(f.GetError().GetMessage(), "cannot make one") {
		t.Fatalf("a join-only app signing up: %v", f)
	}
}
