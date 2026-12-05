// The keep: the sessions a computer's connection still had when it
// closed, kept as they were for Config.SessionKeep so that the next
// connection of the same key (a restarted host endpoint, a pi
// reconnecting directly) takes them without their leaving the list, and
// the opens to them held meanwhile.

package hosted

import (
	"bytes"
	"time"

	pb1 "pirc.dev/relay/internal/pb/pirc/v1alpha1"
	pb "pirc.dev/relay/internal/pb/pirc/v1alpha2"
)

// keep is one closed connection's sessions, until each is taken or the
// keep ends.
type keep struct {
	key      []byte
	sessions map[sessionID]*session
	timer    *time.Timer
}

// heldOpen is a client's open waiting while a session it may be for is
// kept.
type heldOpen struct {
	client *conn
	open   *pb.OpenChannel
}

// holds says whether an open to this key and instance waits for se: the
// session's own pi, or the host endpoint that announced it.
func holds(se *session, key []byte, instance string) bool {
	return bytes.Equal(se.ref.GetHostKey(), key) && (se.ref.GetInstanceId() == instance || se.hostInstance == instance)
}

// keepLocked keeps the sessions c owns, now that it has closed. Under
// s.mu.
func (s *Server) keepLocked(a *account, c *conn) {
	k := &keep{key: c.key, sessions: map[sessionID]*session{}}
	for id, se := range a.sessions {
		if se.owner == c {
			se.owner, se.kept = nil, k
			k.sessions[id] = se
		}
	}
	c.sessions = 0
	if len(k.sessions) == 0 {
		return
	}
	a.keeps[k] = struct{}{}
	k.timer = time.AfterFunc(s.cfg.SessionKeep, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if _, ok := a.keeps[k]; ok {
			s.endKeepLocked(a, k)
		}
	})
}

// endKeepLocked ends a keep: its sessions not taken end, their notices
// kept, and the opens that waited only for them fail. Under s.mu.
func (s *Server) endKeepLocked(a *account, k *keep) {
	k.timer.Stop()
	delete(a.keeps, k)
	for id, se := range k.sessions {
		s.endLocked(a, id, se, true)
	}
	s.pruneHeldLocked(a)
	s.unloadLocked(a)
}

// takeLocked moves a kept session out of its keep, for the connection
// that announced it; the keep goes once empty. Under s.mu.
func (s *Server) takeLocked(a *account, id sessionID, se *session) {
	k := se.kept
	delete(k.sessions, id)
	se.kept = nil
	if len(k.sessions) == 0 {
		k.timer.Stop()
		delete(a.keeps, k)
	}
}

// dropKeptLocked ends kept sessions of computers a's newest list no
// longer has, failing the opens held only for them, as the sessions of a
// removed device's connections end. Under s.mu.
func (s *Server) dropKeptLocked(a *account) {
	for k := range a.keeps {
		if a.list.computerListed(k.key) {
			continue
		}
		for id, se := range k.sessions {
			s.endLocked(a, id, se, false)
		}
		k.timer.Stop()
		delete(a.keeps, k)
	}
	s.pruneHeldLocked(a)
}

// keptFor says whether a kept session of a may be what an open to this
// key and instance is for. Under s.mu.
func keptFor(a *account, key []byte, instance string) bool {
	for k := range a.keeps {
		for _, se := range k.sessions {
			if holds(se, key, instance) {
				return true
			}
		}
	}
	return false
}

// holdLocked holds an open from c while a kept session may be what it is
// for; false when none may. Under s.mu.
func (s *Server) holdLocked(c *conn, o *pb.OpenChannel) bool {
	a := c.acct
	if !keptFor(a, o.GetHostKey(), o.GetInstanceId()) {
		return false
	}
	a.held = append(a.held, &heldOpen{client: c, open: o})
	c.held++
	return true
}

// releaseLocked sends on every held open that now routes to c, a
// computer's connection just admitted or that just announced. An open to
// a host endpoint's own instance so goes only to a connection of that
// instance, and an open to a pi's to whichever connection carries it.
// Under s.mu.
func (s *Server) releaseLocked(a *account, c *conn) {
	if len(a.held) == 0 {
		return
	}
	var rest []*heldOpen
	for _, h := range a.held {
		o := h.open
		if bytes.Equal(o.GetHostKey(), c.key) && s.routeLocked(a, o.GetHostKey(), o.GetInstanceId()) == c {
			s.sendOpenLocked(h, c)
		} else {
			rest = append(rest, h)
		}
	}
	a.held = rest
}

// pruneHeldLocked fails every held open no kept session may be for any
// more. Under s.mu.
func (s *Server) pruneHeldLocked(a *account) {
	var rest []*heldOpen
	for _, h := range a.held {
		if keptFor(a, h.open.GetHostKey(), h.open.GetInstanceId()) {
			rest = append(rest, h)
		} else {
			s.failHeldLocked(h, errNoProcess)
		}
	}
	a.held = rest
}

// dropHeldOfLocked forgets the opens client c holds, which has gone or
// was removed. Under s.mu.
func (s *Server) dropHeldOfLocked(a *account, c *conn) {
	rest := a.held[:0]
	for _, h := range a.held {
		if h.client != c {
			rest = append(rest, h)
		}
	}
	clear(a.held[len(rest):])
	a.held = rest
	c.held = 0
}

// failHeldLocked answers a held open with an error. Under s.mu.
func (s *Server) failHeldLocked(h *heldOpen, e *frameError) {
	h.client.held--
	h.client.queue(e.withID(h.open.GetRequestId()).frame())
}

// sendOpenLocked sends a held open on to proc, counting it now. Under
// s.mu.
func (s *Server) sendOpenLocked(h *heldOpen, proc *conn) {
	c := h.client
	c.held--
	if e := s.countOpenLocked(c, proc); e != nil {
		c.queue(e.withID(h.open.GetRequestId()).frame())
		return
	}
	if e := s.connectLocked(c, proc, h.open); e != nil {
		c.queue(e.withID(h.open.GetRequestId()).frame())
	}
}

var errNoProcess = &frameError{code: pb1.ErrorCode_ERROR_CODE_SESSION_NOT_FOUND, msg: "no such process connected"}
