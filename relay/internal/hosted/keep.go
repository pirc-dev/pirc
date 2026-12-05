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
	// Opens waiting for one of these sessions to be taken.
	held  []*heldOpen
	timer *time.Timer
}

// heldOpen is a client's open waiting in a keep.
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
	c.queueScale.Store(1)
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
// kept, and the opens it holds fail. Under s.mu.
func (s *Server) endKeepLocked(a *account, k *keep) {
	k.timer.Stop()
	delete(a.keeps, k)
	for id, se := range k.sessions {
		s.endLocked(a, id, se, true)
	}
	for _, h := range k.held {
		s.failHeldLocked(h, errNoProcess)
	}
	k.held = nil
	s.unloadLocked(a)
}

// takeLocked moves a kept session to c, which announced it, and sends c
// the opens held for it. Under s.mu.
func (s *Server) takeLocked(a *account, id sessionID, se *session, c *conn) {
	k := se.kept
	delete(k.sessions, id)
	se.kept = nil
	var rest []*heldOpen
	for _, h := range k.held {
		if sendsTo(se, k.key, h.open.GetInstanceId(), c) {
			s.sendOpenLocked(h, c)
		} else {
			rest = append(rest, h)
		}
	}
	k.held = rest
	if len(k.sessions) == 0 {
		// Nothing left to take: what still waits, for a host endpoint's
		// own instance, fails as at the keep's end.
		for _, h := range k.held {
			s.failHeldLocked(h, errNoProcess)
		}
		k.held = nil
		k.timer.Stop()
		delete(a.keeps, k)
	}
}

// sendsTo says whether c, taking se, is sent an open held for this key and
// instance: any connection for the pi's own instance; for the host
// endpoint's instance that announced it, only a connection of that
// instance, the next host endpoint.
func sendsTo(se *session, key []byte, instance string, c *conn) bool {
	if !holds(se, key, instance) {
		return false
	}
	return se.ref.GetInstanceId() == instance || c.instance == instance
}

// dropKeptLocked ends kept sessions of computers a's newest list no
// longer has, failing the opens held for them, as the sessions of a
// removed device's connections end. Under s.mu.
func (s *Server) dropKeptLocked(a *account) {
	for k := range a.keeps {
		if a.list.computerListed(k.key) {
			continue
		}
		for id, se := range k.sessions {
			s.endLocked(a, id, se, false)
		}
		k.sessions = map[sessionID]*session{}
		for _, h := range k.held {
			s.failHeldLocked(h, errNoProcess)
		}
		k.held = nil
		k.timer.Stop()
		delete(a.keeps, k)
	}
}

// dropHeldOfLocked forgets the opens client c holds, which has gone or
// was removed. Under s.mu.
func (s *Server) dropHeldOfLocked(a *account, c *conn) {
	for k := range a.keeps {
		rest := k.held[:0]
		for _, h := range k.held {
			if h.client != c {
				rest = append(rest, h)
			}
		}
		clear(k.held[len(rest):])
		k.held = rest
	}
	c.held = 0
}

// holdLocked holds an open from c in the keep that has a session it may
// be for; false when none has. Under s.mu.
func (s *Server) holdLocked(c *conn, o *pb.OpenChannel) bool {
	for k := range c.acct.keeps {
		for _, se := range k.sessions {
			if holds(se, o.GetHostKey(), o.GetInstanceId()) {
				k.held = append(k.held, &heldOpen{client: c, open: o})
				c.held++
				return true
			}
		}
	}
	return false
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
