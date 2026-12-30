// A session's conversation: its computer and the agent's own session ID,
// which a quit and a resume (claude --resume, pi --session) keep, while the
// process, and with it the chat's ID (viewId), is new. A port of
// web/core/conversation.ts.
import 'view.dart';

// The conversation a session holds; null where its agent gave no ID.
String? conversationOf(SessionView s) {
  if (s.sessionId.isEmpty) return null;
  final at = s.id.indexOf('-');
  return '${at < 0 ? s.id : s.id.substring(0, at)} ${s.sessionId}';
}

// What a session's read mark and draft are kept by: its conversation, so
// that a resumed one keeps them; its chat ID where its agent gave no ID.
String markKey(SessionView s) => conversationOf(s) ?? s.id;

// Of two processes running the same conversation, the one started later;
// the later in the list where neither says.
bool _newer(SessionView a, SessionView than) => (a.startedAt ?? 0) >= (than.startedAt ?? 0);

// One session per conversation, the newest, in the list's order.
List<SessionView> onePerConversation(List<SessionView> sessions) {
  final newest = <String, SessionView>{};
  for (final s in sessions) {
    final c = conversationOf(s);
    if (c == null) continue;
    final had = newest[c];
    if (had == null || _newer(s, had)) newest[c] = s;
  }
  return [
    for (final s in sessions)
      if (conversationOf(s) == null || identical(newest[conversationOf(s)], s)) s,
  ];
}

// The session a chat of [was] should show now: the newest running its
// conversation, where that is another process; else the one that took its
// place (a clear that started another process); else null.
SessionView? followed(SessionView was, List<SessionView> sessions) {
  final c = conversationOf(was);
  SessionView? best;
  if (c != null) {
    for (final s in sessions) {
      if (conversationOf(s) == c && (best == null || _newer(s, best))) best = s;
    }
  }
  if (best != null && best.id != was.id) return best;
  for (final s in sessions) {
    if (s.replaces == was.id) return s;
  }
  return null;
}
