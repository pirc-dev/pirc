package hosted

import (
	"fmt"
	"io"
	"sync/atomic"
	"time"

	pb "pirc.dev/relay/internal/pb/pirc/v1alpha2"
)

// Plans an account is counted under, by what the stores last said of its
// subscriptions, a review code's apart: one live and past any free trial
// is paid; one live in its trial, trial; a review code's live, review;
// only lapsed ones, lapsed; none at all, none.
var plans = []string{"paid", "trial", "review", "lapsed", "none"}

// AccountStats are counts across accounts, naming none.
type AccountStats struct {
	// By plan, then by whether a launch code made the account.
	Accounts map[string][2]int
	// Made since the day began (UTC), by whether a launch code made it.
	CreatedToday [2]int
	// Accounts with a device that logged in within a day, a week and 30
	// days.
	Active [3]int
}

var activeWindows = []struct {
	name string
	d    time.Duration
}{{"1d", 24 * time.Hour}, {"7d", 7 * 24 * time.Hour}, {"30d", 30 * 24 * time.Hour}}

// AccountStats counts the accounts as of now. It reads every account,
// subscription and device: MetricsHandler keeps it for statsFor.
func (s *Store) AccountStats(now time.Time) (AccountStats, error) {
	out := AccountStats{Accounts: map[string][2]int{}}
	rows, err := s.db.Query(`SELECT plan, launch, COUNT(*), SUM(created_ms >= ?1) FROM (
		SELECT a.launch != 0 AS launch, a.created_ms,
		  CASE WHEN COUNT(s.account) = 0 THEN 'none'
		       WHEN SUM(s.kind != ?2 AND s.lapsed = 0 AND s.trial = 0) > 0 THEN 'paid'
		       WHEN SUM(s.kind != ?2 AND s.lapsed = 0) > 0 THEN 'trial'
		       WHEN SUM(s.kind = ?2 AND s.lapsed = 0) > 0 THEN 'review'
		       ELSE 'lapsed' END AS plan
		FROM accounts a LEFT JOIN subscriptions s ON s.account = a.id GROUP BY a.id
	) GROUP BY plan, launch`, dayOf(now)*86400*1000, reviewKind)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var plan string
		var launch bool
		var n, today int
		if err := rows.Scan(&plan, &launch, &n, &today); err != nil {
			rows.Close()
			return out, err
		}
		i := 0
		if launch {
			i = 1
		}
		c := out.Accounts[plan]
		c[i] += n
		out.Accounts[plan] = c
		out.CreatedToday[i] += today
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return out, err
	}
	err = s.db.QueryRow(`SELECT COALESCE(SUM(m >= ?), 0), COALESCE(SUM(m >= ?), 0), COALESCE(SUM(m >= ?), 0)
		FROM (SELECT MAX(last_seen_ms) AS m FROM devices GROUP BY account)`,
		now.Add(-activeWindows[0].d).UnixMilli(), now.Add(-activeWindows[1].d).UnixMilli(), now.Add(-activeWindows[2].d).UnixMilli(),
	).Scan(&out.Active[0], &out.Active[1], &out.Active[2])
	return out, err
}

// statsFor is how long MetricsHandler keeps AccountStats: the store has
// one connection, which a login under s.mu may be waiting for.
const statsFor = 30 * time.Second

// accountStats is AccountStats as of at most statsFor ago.
func (s *Server) accountStats() (AccountStats, error) {
	s.statsMu.Lock()
	defer s.statsMu.Unlock()
	now := s.cfg.Now()
	if !s.statsAt.IsZero() && now.Sub(s.statsAt) < statsFor && now.Sub(s.statsAt) >= 0 {
		return s.stats, nil
	}
	st, err := s.store.AccountStats(now)
	if err != nil {
		return st, err
	}
	s.stats, s.statsAt = st, now
	return st, nil
}

// liveStats are counted as they happen, since the relay started.
type liveStats struct {
	wakes, wakeFailures, channelOpens atomic.Int64
}

// connStats counts the logged-in connections by role, and the accounts
// with one.
func (s *Server) connStats() (byRole map[string]int, accounts int) {
	byRole = map[string]int{}
	acct := map[*account]bool{}
	s.mu.Lock()
	defer s.mu.Unlock()
	for c := range s.conns {
		switch {
		case c.acct == nil:
			byRole["none"]++
			continue
		case c.locked:
			byRole["locked"]++
		case c.role == pb.DeviceRole_DEVICE_ROLE_HOST:
			byRole["computer"]++
		case c.role == pb.DeviceRole_DEVICE_ROLE_READ_ONLY:
			byRole["read_only"]++
		default:
			byRole["client"]++
		}
		acct[c.acct] = true
	}
	return byRole, len(acct)
}

// writeStats writes the account counts, the connections and the live
// counters in Prometheus's text format: no account is named.
func (s *Server) writeStats(w io.Writer, st AccountStats) {
	launch := [2]string{"false", "true"}
	fmt.Fprint(w, "# HELP pirc_relay_accounts Accounts, by plan (paid, trial, review: a review code's, lapsed, none) and whether a launch code made them.\n# TYPE pirc_relay_accounts gauge\n")
	for _, p := range plans {
		for i, l := range launch {
			fmt.Fprintf(w, "pirc_relay_accounts{plan=%q,launch=%q} %d\n", p, l, st.Accounts[p][i])
		}
	}
	fmt.Fprint(w, "# HELP pirc_relay_signups_today Accounts made today (UTC) and not deleted, by whether a launch code made them.\n# TYPE pirc_relay_signups_today gauge\n")
	for i, l := range launch {
		fmt.Fprintf(w, "pirc_relay_signups_today{launch=%q} %d\n", l, st.CreatedToday[i])
	}
	fmt.Fprint(w, "# HELP pirc_relay_active_accounts Accounts with a device that logged in within the window.\n# TYPE pirc_relay_active_accounts gauge\n")
	for i, aw := range activeWindows {
		fmt.Fprintf(w, "pirc_relay_active_accounts{window=%q} %d\n", aw.name, st.Active[i])
	}
	byRole, accounts := s.connStats()
	fmt.Fprint(w, "# HELP pirc_relay_connections Logged-in connections, by role: computer, client (a phone or a browser), read_only (a locked phone's read-only key), locked (in a locked account), none (not in an account yet).\n# TYPE pirc_relay_connections gauge\n")
	for _, r := range []string{"computer", "client", "read_only", "locked", "none"} {
		fmt.Fprintf(w, "pirc_relay_connections{role=%q} %d\n", r, byRole[r])
	}
	fmt.Fprintf(w, "# HELP pirc_relay_connected_accounts Accounts with a logged-in connection.\n# TYPE pirc_relay_connected_accounts gauge\npirc_relay_connected_accounts %d\n", accounts)
	for _, m := range []struct {
		name, help string
		v          int64
	}{
		{"pirc_relay_wakes_total", "Pushes the push gateway took, to wake a phone, since the relay started.", s.live.wakes.Load()},
		{"pirc_relay_wake_failures_total", "Pushes that failed or the push gateway refused, since the relay started.", s.live.wakeFailures.Load()},
		{"pirc_relay_channel_opens_total", "Channels opened between a client and a computer (a session opened), since the relay started.", s.live.channelOpens.Load()},
	} {
		fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s counter\n%s %d\n", m.name, m.help, m.name, m.name, m.v)
	}
}
