//go:build hosted

// serve-hosted runs the relay's hosted mode (docs/e2e.md; docs/design.md,
// step 14): many accounts, v1alpha2 only.
// Built only with the hosted tag, so that until stage 6 no release has it:
//
//	go build -tags hosted ./cmd/pirc-relay
//	pirc-relay serve-hosted --origin wss://relay.example (--tls-cert F --tls-key F | --plaintext) [--push-gateway URL] [--test-attestation] [stores' flags [--store-sandbox]]
//	pirc-relay backup-hosted [--data-dir DIR] OUT
//	pirc-relay signups-hosted [--data-dir DIR] [open|invite|closed]
//	pirc-relay invite-hosted [--data-dir DIR] [--review | --launch] [--uses N] [--days D] [--note TEXT]
//	pirc-relay invites-hosted [--data-dir DIR] [--revoke ID | --extend ID (--until YYYY-MM-DD | --days D)]
//	pirc-relay traffic-hosted [--data-dir DIR] [--day YYYY-MM-DD] [--top N]
//
// Its accounts are in hosted.db in the data directory, which a self-hosted
// relay's registry may share: the two are apart. Besides serve's network
// flags it reads PIRC_RELAY_ORIGIN, PIRC_RELAY_PUSH_GATEWAY and PIRC_RELAY_TEST_ATTESTATION, and
// for the stores' real checks (hosted.Stores) PIRC_RELAY_APPLE_APP_ID,
// PIRC_RELAY_APPLE_IAP_KEY_ID, PIRC_RELAY_APPLE_ISSUER_ID,
// PIRC_RELAY_APPLE_IAP_KEY, PIRC_RELAY_GOOGLE_CREDENTIALS and
// PIRC_RELAY_STORE_SANDBOX; the two key flags name files. The launch offer
// given for launch codes' accounts is PIRC_RELAY_LAUNCH_APPLE_OFFER_CODE
// and PIRC_RELAY_LAUNCH_PLAY_OFFER_ID, read only from the environment, so
// that --help never shows the code. PIRC_RELAY_METRICS_ADDR (or
// --metrics-addr) serves counts across accounts, naming none, at
// /metrics over plain HTTP: give it an address only monitoring reaches.

package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"time"

	"pirc.dev/relay/internal/hosted"
	"pirc.dev/relay/internal/server"
)

func init() {
	extraCommands["serve-hosted"] = serveHosted
	extraCommands["backup-hosted"] = backupHosted
	extraCommands["signups-hosted"] = signUpsHosted
	extraCommands["invite-hosted"] = inviteHosted
	extraCommands["invites-hosted"] = invitesHosted
	extraCommands["traffic-hosted"] = trafficHosted
}

// openHosted opens the data directory's hosted.db for an admin command,
// beside the running relay; it refuses a directory without one.
func openHosted(dataDir string) (*hosted.Store, error) {
	if _, err := os.Stat(dataDir + "/hosted.db"); err != nil {
		return nil, fmt.Errorf("no hosted.db in %s: give the relay's --data-dir", dataDir)
	}
	return hosted.OpenStore(dataDir)
}

// signUpsHosted shows the sign-up mode, or sets it: open, invite (an
// invite code needed) or closed. The running relay reads it at each
// sign-up.
//
//	pirc-relay signups-hosted [--data-dir DIR] [open|invite|closed]
func signUpsHosted(args []string) error {
	fs, dataDir := flags("signups-hosted")
	if err := parse(fs, dataDir, args); err != nil {
		return err
	}
	if fs.NArg() > 1 {
		return errors.New("usage: pirc-relay signups-hosted [--data-dir DIR] [open|invite|closed]")
	}
	s, err := openHosted(*dataDir)
	if err != nil {
		return err
	}
	defer s.Close()
	if fs.NArg() == 1 {
		if err := s.SetSignUps(fs.Arg(0)); err != nil {
			return err
		}
	}
	m, err := s.SignUps()
	if err != nil {
		return err
	}
	if m == "" {
		m = "not set: the relay's --signups, else " + hosted.DefaultSignUps
	}
	fmt.Println("sign-ups:", m)
	return nil
}

// inviteHosted makes an invite code and prints it, once: only its hash is
// kept. A review code is for the stores' reviewers: its accounts need no
// subscription and are deleted after hosted.ReviewFor.
//
//	pirc-relay invite-hosted [--data-dir DIR] [--review | --launch] [--uses N] [--days D] [--note TEXT]
func inviteHosted(args []string) error {
	fs, dataDir := flags("invite-hosted")
	review := fs.Bool("review", false, "a review code, for the stores' reviewers: its accounts need no subscription")
	launch := fs.Bool("launch", false, "a launch code: the app offers its accounts the stores' launch offer, the subscription still bought")
	uses := fs.Int("uses", 1, "how many accounts it may make")
	days := fs.Int("days", 30, "days until it expires")
	note := fs.String("note", "", "who or what it is for, shown by invites-hosted; for a code of several uses also in the relay's metrics, so name no person there")
	if err := parse(fs, dataDir, args); err != nil {
		return err
	}
	if fs.NArg() != 0 || *days < 1 || (*review && *launch) {
		return errors.New("usage: pirc-relay invite-hosted [--data-dir DIR] [--review | --launch] [--uses N] [--days D] [--note TEXT]")
	}
	kind := hosted.InvitePlain
	switch {
	case *review:
		kind = hosted.InviteReview
	case *launch:
		kind = hosted.InviteLaunch
	}
	s, err := openHosted(*dataDir)
	if err != nil {
		return err
	}
	defer s.Close()
	code := hosted.NewInviteCode()
	now := time.Now()
	if err := s.AddInviteOf(kind, code, *uses, now.Add(time.Duration(*days)*24*time.Hour), now, *note); err != nil {
		return err
	}
	fmt.Println(code)
	return nil
}

// invitesHosted lists the invite codes kept, by an ID (the start of the
// code's hash), revokes those whose ID starts with --revoke, or gives
// those whose ID starts with --extend a new expiry: the end of the --until
// day (UTC), or --days from now.
//
//	pirc-relay invites-hosted [--data-dir DIR] [--revoke ID | --extend ID (--until YYYY-MM-DD | --days D)]
func invitesHosted(args []string) error {
	const usage = "usage: pirc-relay invites-hosted [--data-dir DIR] [--revoke ID | --extend ID (--until YYYY-MM-DD | --days D)]"
	fs, dataDir := flags("invites-hosted")
	revoke := fs.String("revoke", "", "end the codes whose ID starts with this")
	extend := fs.String("extend", "", "give the codes whose ID starts with this a new expiry, by --until or --days")
	until := fs.String("until", "", "with --extend: the last day the codes work, UTC, to its end")
	days := fs.Int("days", 0, "with --extend: days from now until the codes expire")
	if err := parse(fs, dataDir, args); err != nil {
		return err
	}
	if fs.NArg() != 0 || (*revoke != "" && *extend != "") || (*extend == "") != (*until == "" && *days == 0) || (*until != "" && *days != 0) || *days < 0 {
		return errors.New(usage)
	}
	var expires time.Time
	switch {
	case *until != "":
		d, err := time.Parse("2006-01-02", *until)
		if err != nil {
			return fmt.Errorf("--until %q: YYYY-MM-DD", *until)
		}
		expires = d.Add(24*time.Hour - time.Millisecond)
	case *days != 0:
		expires = time.Now().Add(time.Duration(*days) * 24 * time.Hour)
	}
	if *extend != "" && !expires.After(time.Now()) {
		return fmt.Errorf("the new expiry, %s, has passed", expires.UTC().Format(time.RFC3339))
	}
	s, err := openHosted(*dataDir)
	if err != nil {
		return err
	}
	defer s.Close()
	if *extend != "" {
		n, err := s.ExtendInvites(*extend, expires)
		if err != nil {
			return err
		}
		fmt.Printf("%d extended to %s\n", n, expires.UTC().Format(time.RFC3339))
		return nil
	}
	if *revoke != "" {
		n, err := s.RevokeInvites(*revoke)
		if err != nil {
			return err
		}
		fmt.Printf("%d revoked\n", n)
		return nil
	}
	is, err := s.Invites()
	if err != nil {
		return err
	}
	for _, i := range is {
		kind := "invite"
		switch {
		case i.Review:
			kind = "review"
		case i.Launch:
			kind = "launch"
		}
		fmt.Printf("%x  %-6s  %d used  %d left  expires %s  %s\n", i.CodeHash[:6], kind, i.Used, i.UsesLeft, i.Expires.UTC().Format("2006-01-02"), i.Note)
	}
	return nil
}

// trafficHosted lists a day's traffic (UTC), the accounts with most bytes
// first, and the day's summary as monitoring has it.
//
//	pirc-relay traffic-hosted [--data-dir DIR] [--day YYYY-MM-DD] [--top N]
func trafficHosted(args []string) error {
	fs, dataDir := flags("traffic-hosted")
	dayFlag := fs.String("day", "", "the day, UTC; today when empty")
	top := fs.Int("top", 20, "how many accounts to list")
	if err := parse(fs, dataDir, args); err != nil {
		return err
	}
	day := time.Now().UTC()
	if *dayFlag != "" {
		d, err := time.Parse("2006-01-02", *dayFlag)
		if err != nil {
			return fmt.Errorf("--day %q: YYYY-MM-DD", *dayFlag)
		}
		day = d
	}
	if fs.NArg() != 0 || *top < 1 {
		return errors.New("usage: pirc-relay traffic-hosted [--data-dir DIR] [--day YYYY-MM-DD] [--top N]")
	}
	s, err := openHosted(*dataDir)
	if err != nil {
		return err
	}
	defer s.Close()
	ts, err := s.TrafficOn(day)
	if err != nil {
		return err
	}
	sum := hosted.Summarise(ts)
	fmt.Printf("%s: %d accounts, %s in all, median %s, largest %s\n", day.Format("2006-01-02"), sum.Accounts, mb(sum.Total), mb(sum.Median), mb(sum.Largest))
	for i, t := range ts {
		if i == *top {
			break
		}
		fmt.Printf("%x  sent %10s  received %10s  computers %3d  channels %6d\n", t.Account[:6], mb(t.Sent), mb(t.Received), t.MaxComputers, t.Opens)
	}
	return nil
}

// mb is a byte count in megabytes.
func mb(n int64) string { return fmt.Sprintf("%.1f MB", float64(n)/1e6) }

// backupHosted writes a consistent, checked copy of the data directory's
// hosted.db to OUT while the relay runs (hosted.Backup): the hosted
// mode's only state on disk.
//
//	pirc-relay backup-hosted [--data-dir DIR] OUT
func backupHosted(args []string) error {
	fs, dataDir := flags("backup-hosted")
	if err := parse(fs, dataDir, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: pirc-relay backup-hosted [--data-dir DIR] OUT")
	}
	return hosted.Backup(*dataDir, fs.Arg(0))
}

// checkAttestation refuses test attestations beside the stores' checks
// unless the relay takes the stores' sandbox too: a relay that takes real
// purchases never takes a test attestation.
func checkAttestation(stores, test, sandbox bool) error {
	if stores && test && !sandbox {
		return errors.New("--test-attestation beside the stores' checks needs --store-sandbox")
	}
	return nil
}

func serveHosted(args []string) error {
	fs, dataDir := flags("serve-hosted")
	nf, err := addNetFlags(fs, hosted.DefaultMaxFrameBytes)
	if err != nil {
		return err
	}
	origin := fs.String("origin", envString("PIRC_RELAY_ORIGIN", ""), "the relay's origin as devices reach it, such as wss://relay.example, which every login signs (PIRC_RELAY_ORIGIN)")
	testDefault, err := envBool("PIRC_RELAY_TEST_ATTESTATION")
	if err != nil {
		return err
	}
	testAtt := fs.Bool("test-attestation", testDefault, "take test attestations and count their accounts' subscriptions live, so that anyone can sign up: for local runs, or beside the stores' checks on a relay with --store-sandbox (PIRC_RELAY_TEST_ATTESTATION)")
	appleApp := fs.String("apple-app-id", envString("PIRC_RELAY_APPLE_APP_ID", ""), "TEAMID.bundle-id: take App Attest and App Store subscriptions of this app; more, after commas, are apps that only add devices to accounts (PIRC_RELAY_APPLE_APP_ID)")
	appleKeyID := fs.String("apple-iap-key-id", envString("PIRC_RELAY_APPLE_IAP_KEY_ID", ""), "the App Store Server API's In-App Purchase key ID (PIRC_RELAY_APPLE_IAP_KEY_ID)")
	appleIssuer := fs.String("apple-issuer-id", envString("PIRC_RELAY_APPLE_ISSUER_ID", ""), "the App Store Connect issuer ID (PIRC_RELAY_APPLE_ISSUER_ID)")
	appleKey := fs.String("apple-iap-key", envString("PIRC_RELAY_APPLE_IAP_KEY", ""), "a file with the In-App Purchase key, PKCS #8 PEM (PIRC_RELAY_APPLE_IAP_KEY)")
	android := fs.String("android-package", envString("PIRC_RELAY_ANDROID_PACKAGE", ""), "take Play Integrity and Google Play subscriptions of this package; more, after commas, are apps that only add devices to accounts (PIRC_RELAY_ANDROID_PACKAGE)")
	google := fs.String("google-credentials", envString("PIRC_RELAY_GOOGLE_CREDENTIALS", ""), "a file with a Google service account's JSON key, for Play Integrity and the Play Developer API (PIRC_RELAY_GOOGLE_CREDENTIALS)")
	product := fs.String("product", envString("PIRC_RELAY_PRODUCT", "dev.pirc.app.yearly"), "the subscription's product ID on both stores (PIRC_RELAY_PRODUCT)")
	sandboxDefault, err := envBool("PIRC_RELAY_STORE_SANDBOX")
	if err != nil {
		return err
	}
	gatewayFlag := fs.String("push-gateway", envString("PIRC_RELAY_PUSH_GATEWAY", ""), "push gateway to wake the account's phones through when a computer announces a session with push; none when empty (PIRC_RELAY_PUSH_GATEWAY)")
	recheck := fs.Duration("recheck-every", 10*time.Minute, "how often to look for subscriptions due to be asked about again")
	shared := fs.String("shared-addresses", envString("PIRC_RELAY_SHARED_ADDRESSES", ""), "comma-separated IPv4 addresses many people's devices share (the app stores' reviewers' demo computers): their per-address caps are 8 times the others' (PIRC_RELAY_SHARED_ADDRESSES)")
	signUps := fs.String("signups", envString("PIRC_RELAY_SIGNUPS", ""), "sign-ups while the store has none set (signups-hosted): open, invite or closed; open with --test-attestation, else invite, when empty (PIRC_RELAY_SIGNUPS)")
	metricsAddr := fs.String("metrics-addr", envString("PIRC_RELAY_METRICS_ADDR", ""), "host:port to serve counts across accounts at /metrics, plain HTTP, naming no account; none when empty (PIRC_RELAY_METRICS_ADDR)")
	sandbox := fs.Bool("store-sandbox", sandboxDefault, "take App Attest's development environment and the stores' sandbox and test purchases: for a relay of test builds (PIRC_RELAY_STORE_SANDBOX)")
	if err := parse(fs, dataDir, args); err != nil {
		return err
	}
	sharedAddrs, err := parseSharedAddrs(*shared)
	if err != nil {
		return err
	}
	switch *signUps {
	case "", hosted.SignUpsOpen, hosted.SignUpsInvite, hosted.SignUpsClosed:
	default:
		return fmt.Errorf("--signups is open, invite or closed, not %q", *signUps)
	}
	stores := *appleApp != "" || *android != ""
	if err := checkAttestation(stores, *testAtt, *sandbox); err != nil {
		return err
	}
	useTLS, proxies, err := nf.check()
	if err != nil {
		return err
	}
	if err := checkOrigin(*origin); err != nil {
		return err
	}
	gateway, err := server.ParseGateway(*gatewayFlag)
	if err != nil {
		return err
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	warnProxies(log, proxies)
	if gateway == "" {
		log.Info("no push gateway: phones registered for push are not woken (--push-gateway)")
	}
	for _, a := range sharedAddrs {
		// The demo's deploy reads this line (pirc-setup's setup/pirc-demo-gra1.sh).
		log.Info("shared address", "addr", a)
	}
	var verifier hosted.Verifier
	switch {
	case *testAtt && !stores:
		verifier = hosted.TestVerifier{}
		log.Warn("test attestations taken: anyone can sign up (--test-attestation)")
	case stores:
		apple, joinApple := appList(*appleApp)
		android, joinAndroid := appList(*android)
		cfg := hosted.StoresConfig{AppleAppID: apple, JoinAppleAppIDs: joinApple, AppleKeyID: *appleKeyID, AppleIssuerID: *appleIssuer, AndroidPackage: android, JoinAndroidPackages: joinAndroid, Product: *product, Sandbox: *sandbox}
		for i, id := range append([]string{apple}, joinApple...) {
			if id == "" && i == 0 {
				continue
			}
			_, bundle, ok := strings.Cut(id, ".")
			if !ok || bundle == "" {
				return fmt.Errorf("--apple-app-id %q: TEAMID.bundle-id is needed", id)
			}
			if i == 0 {
				cfg.AppleBundleID = bundle
			}
		}
		for _, f := range []struct {
			path string
			into *[]byte
		}{{*appleKey, &cfg.AppleKey}, {*google, &cfg.GoogleCredentials}} {
			if f.path == "" {
				continue
			}
			b, err := os.ReadFile(f.path)
			if err != nil {
				return err
			}
			*f.into = b
		}
		v, err := hosted.NewStores(cfg)
		if err != nil {
			return err
		}
		verifier = v
		if *testAtt {
			verifier = hosted.TestAndStores{Stores: v}
			log.Warn("test attestations taken beside the stores': anyone can sign up (--test-attestation)")
		}
		log.Info("the stores' checks", "apple_app", apple, "apple_join_only", joinApple, "android_join_only", joinAndroid, "app_store_api", len(cfg.AppleKey) > 0, "android_package", android, "google", len(cfg.GoogleCredentials) > 0, "sandbox", *sandbox)
		if *sandbox {
			log.Warn("sandbox purchases and App Attest's development environment taken (--store-sandbox)")
		}
	default:
		log.Info("no attestation verifier: sign-ups refused")
	}
	store, err := hosted.OpenStore(*dataDir)
	if err != nil {
		return err
	}
	defer store.Close()
	srv, err := hosted.New(hosted.Config{
		Store:          store,
		Origin:         *origin,
		Verifier:       verifier,
		SignUps:        defaultSignUps(*signUps, *testAtt),
		SharedAddrs:    sharedAddrs,
		MaxFrameBytes:  *nf.maxFrame,
		PushGateway:    gateway,
		TrustedProxies: proxies,
		Logger:         log,
		// From the environment only: --help shows flags' defaults.
		LaunchAppleOfferCode: os.Getenv("PIRC_RELAY_LAUNCH_APPLE_OFFER_CODE"),
		LaunchPlayOfferID:    os.Getenv("PIRC_RELAY_LAUNCH_PLAY_OFFER_ID"),
	})
	if err != nil {
		return err
	}
	log.Info("launch offer", "apple", os.Getenv("PIRC_RELAY_LAUNCH_APPLE_OFFER_CODE") != "", "play", os.Getenv("PIRC_RELAY_LAUNCH_PLAY_OFFER_ID"))
	tctx, stopTraffic := context.WithCancel(context.Background())
	trafficDone := make(chan struct{})
	go srv.CountTraffic(tctx, trafficDone)
	// Before the store closes, once a flush under way has ended: the
	// counts since the last flush.
	defer func() {
		stopTraffic()
		<-trafficDone
		if err := srv.FlushTraffic(); err != nil {
			log.Error("cannot store traffic counts", "err", err)
		}
	}()
	if *metricsAddr != "" {
		mux := http.NewServeMux()
		mux.Handle("GET /metrics", srv.MetricsHandler())
		ms := &http.Server{Addr: *metricsAddr, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
		go func() {
			if err := ms.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Error("metrics", "addr", *metricsAddr, "err", err)
			}
		}()
		defer ms.Close()
		log.Info("metrics", "addr", *metricsAddr)
	}
	if r, ok := verifier.(hosted.Rechecker); ok {
		ctx, stop := context.WithCancel(context.Background())
		defer stop()
		go srv.RecheckSubscriptions(ctx, r, *recheck)
	}
	return run(log, nf, useTLS, srv.Handler(), srv.Shutdown, hosted.Path, "origin", *origin, "data_dir", *dataDir, "version", version)
}

// checkOrigin requires a ws(s) origin: a scheme and a host, nothing more.
func checkOrigin(s string) error {
	if s == "" {
		return errors.New("--origin is needed: the relay's origin as devices reach it, such as wss://relay.example")
	}
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "wss" && u.Scheme != "ws") || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || s[len(s)-1] == '/' {
		return fmt.Errorf("--origin %q: a ws:// or wss:// origin is needed, with no path", s)
	}
	return nil
}

// defaultSignUps is the --signups flag, or open on a relay that takes
// test attestations, which anyone can sign up to anyway.
func defaultSignUps(flag string, test bool) string {
	if flag == "" && test {
		return hosted.SignUpsOpen
	}
	return flag
}

// parseSharedAddrs reads --shared-addresses: IPv4 addresses, as the
// relay's caps key them.
func parseSharedAddrs(s string) ([]string, error) {
	var out []string
	for _, f := range strings.Split(s, ",") {
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		a, err := netip.ParseAddr(f)
		if err != nil || !a.Is4() {
			return nil, fmt.Errorf("--shared-addresses takes IPv4 addresses, not %q", f)
		}
		out = append(out, a.String())
	}
	return out, nil
}

// appList splits a comma list of apps: the first is the store app, the
// rest apps that only add devices.
func appList(s string) (string, []string) {
	var all []string
	for _, a := range strings.Split(s, ",") {
		if a = strings.TrimSpace(a); a != "" {
			all = append(all, a)
		}
	}
	if len(all) == 0 {
		return "", nil
	}
	return all[0], all[1:]
}
