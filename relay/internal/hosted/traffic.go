package hosted

// Traffic per account per day, to spot abuse: the bytes the account's
// devices sent the relay and the bytes it sent them, the most computers
// it had connected at once, and the channels its clients opened. Totals
// only, never what was sent, kept for TrafficRetention and with the
// account. Counted in memory and added to the store every
// TrafficFlushEvery, under the day (UTC) of the adding.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"sync/atomic"
	"time"

	pb "pirc.dev/relay/internal/pb/pirc/v1alpha2"
)

// TrafficRetention is how long a day's counts are kept.
const TrafficRetention = 30 * 24 * time.Hour

// TrafficFlushEvery is how often the counts in memory are stored.
const TrafficFlushEvery = time.Minute

// usage is an account's counts not yet stored. The byte counts are added
// to by connections' read and write loops; the rest under Server.mu.
type usage struct {
	sent, received atomic.Int64
	// The most computers connected at once since the last flush, and
	// channels opened since; under Server.mu.
	maxComputers int
	opens        int64
}

// Traffic is one account's counts for one day.
type Traffic struct {
	Account      []byte
	Day          time.Time
	Sent         int64
	Received     int64
	MaxComputers int
	Opens        int64
}

// dayOf is t's day, UTC, as days since 1970.
func dayOf(t time.Time) int64 { return t.UTC().Unix() / 86400 }

// AddTraffic adds counts to an account's day: the bytes and opens added,
// the computers the larger.
func (s *Store) AddTraffic(account []byte, day int64, sent, received int64, maxComputers int, opens int64) error {
	_, err := s.db.Exec(`INSERT INTO traffic (account, day, sent, received, max_computers, opens) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (account, day) DO UPDATE SET sent = sent + excluded.sent, received = received + excluded.received,
		max_computers = max(max_computers, excluded.max_computers), opens = opens + excluded.opens`,
		account, day, sent, received, maxComputers, opens)
	return err
}

// ForgetTrafficBefore deletes the days before day.
func (s *Store) ForgetTrafficBefore(day int64) error {
	_, err := s.db.Exec(`DELETE FROM traffic WHERE day < ?`, day)
	return err
}

// TrafficOn is every account's counts for the day, most bytes first.
func (s *Store) TrafficOn(day time.Time) ([]Traffic, error) {
	rows, err := s.db.Query(`SELECT account, sent, received, max_computers, opens FROM traffic WHERE day = ? ORDER BY sent + received DESC`, dayOf(day))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Traffic
	d := time.Unix(dayOf(day)*86400, 0).UTC()
	for rows.Next() {
		t := Traffic{Day: d}
		if err := rows.Scan(&t.Account, &t.Sent, &t.Received, &t.MaxComputers, &t.Opens); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// usageLocked is the account's counts in memory, made if need be. Under
// s.mu.
func (s *Server) usageLocked(id []byte) *usage {
	u := s.usage[string(id)]
	if u == nil {
		u = &usage{}
		s.usage[string(id)] = u
	}
	return u
}

// computersLocked is how many computers have a connection to a. Under
// s.mu.
func computersLocked(a *account) int {
	keys := map[string]struct{}{}
	for c := range a.conns {
		if c.role == pb.DeviceRole_DEVICE_ROLE_HOST && !c.removed {
			keys[string(c.key)] = struct{}{}
		}
	}
	return len(keys)
}

// countComputersLocked notes a's computers connected now. Under s.mu.
func (s *Server) countComputersLocked(a *account) {
	u := s.usageLocked(a.id)
	u.maxComputers = max(u.maxComputers, computersLocked(a))
}

// FlushTraffic stores the counts in memory, and forgets the days past
// TrafficRetention.
func (s *Server) FlushTraffic() error {
	type row struct {
		id                    []byte
		sent, received, opens int64
		computers             int
	}
	s.mu.Lock()
	var rows []row
	for id, u := range s.usage {
		r := row{id: []byte(id), sent: u.sent.Swap(0), received: u.received.Swap(0), opens: u.opens, computers: u.maxComputers}
		u.opens = 0
		// The computers connected now count for the next flush's day too.
		u.maxComputers = 0
		if a := s.accounts[id]; a != nil && !a.deleted {
			u.maxComputers = computersLocked(a)
			r.computers = max(r.computers, u.maxComputers)
		} else {
			delete(s.usage, id)
		}
		if r.sent != 0 || r.received != 0 || r.opens != 0 || r.computers != 0 {
			rows = append(rows, r)
		}
	}
	s.mu.Unlock()
	now := s.cfg.Now()
	day := dayOf(now)
	var errs []error
	for _, r := range rows {
		if has, err := s.store.HasAccount(r.id); err != nil || !has {
			// Deleted meanwhile: its counts go with it.
			errs = append(errs, err)
			continue
		}
		errs = append(errs, s.store.AddTraffic(r.id, day, r.sent, r.received, r.computers, r.opens))
	}
	errs = append(errs, s.store.ForgetTrafficBefore(dayOf(now.Add(-TrafficRetention))))
	return errors.Join(errs...)
}

// CountTraffic stores the counts every TrafficFlushEvery until ctx ends;
// the caller flushes once more after.
func (s *Server) CountTraffic(ctx context.Context) {
	t := time.NewTicker(TrafficFlushEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := s.FlushTraffic(); err != nil {
				s.log.Error("cannot store traffic counts", "err", err)
			}
		}
	}
}

// TrafficSummary is a day's counts across accounts, naming none.
type TrafficSummary struct {
	Accounts int
	// Of each account's bytes both ways.
	Largest, Median, Total int64
	MostComputers          int
	MostOpens              int64
}

// Summarise sums up a day's counts.
func Summarise(ts []Traffic) TrafficSummary {
	var out TrafficSummary
	out.Accounts = len(ts)
	if len(ts) == 0 {
		return out
	}
	bytes := make([]int64, len(ts))
	for i, t := range ts {
		bytes[i] = t.Sent + t.Received
		out.Total += bytes[i]
		out.MostComputers = max(out.MostComputers, t.MaxComputers)
		out.MostOpens = max(out.MostOpens, t.Opens)
	}
	sort.Slice(bytes, func(i, j int) bool { return bytes[i] < bytes[j] })
	out.Largest = bytes[len(bytes)-1]
	if n := len(bytes); n%2 == 1 {
		out.Median = bytes[n/2]
	} else {
		out.Median = (bytes[n/2-1] + bytes[n/2]) / 2
	}
	return out
}

// WriteMetrics writes today's summary in Prometheus's text format: no
// account is named.
func WriteMetrics(w io.Writer, sum TrafficSummary) {
	for _, m := range []struct {
		name, help string
		v          int64
	}{
		{"pirc_relay_traffic_accounts", "Accounts with traffic today (UTC).", int64(sum.Accounts)},
		{"pirc_relay_traffic_largest_bytes", "The most bytes one account sent and received today.", sum.Largest},
		{"pirc_relay_traffic_median_bytes", "The median of the bytes each account with traffic sent and received today.", sum.Median},
		{"pirc_relay_traffic_bytes", "Bytes all accounts sent and received today.", sum.Total},
		{"pirc_relay_traffic_most_computers", "The most computers one account had connected at once today.", int64(sum.MostComputers)},
		{"pirc_relay_traffic_most_channel_opens", "The most channels one account's clients opened today.", sum.MostOpens},
	} {
		fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s gauge\n%s %d\n", m.name, m.help, m.name, m.name, m.v)
	}
}

// MetricsHandler serves today's summary from the store, as last flushed.
func (s *Server) MetricsHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ts, err := s.store.TrafficOn(s.cfg.Now())
		if err != nil {
			http.Error(w, "cannot read the counts", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		WriteMetrics(w, Summarise(ts))
	})
}
