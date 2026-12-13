// A computer that does not speak the session model tells a bridge's agent
// by the name the bridge says in pi's version's place: the session's agent
// and its name; a pi says a version, and stays pi.
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/client.dart';
import 'package:pirc/core/protocol.dart';
import 'package:pirc/core/view.dart';

void main() {
  test("a bridge's agent, by the name it says in pi's version's place", () async {
    final events = <ViewEvent>[];
    final client = Client(send: (_) => true, onEvent: events.add, unsaidAgent: 'pi');
    client.onState(const RelayView(state: 'ready'));
    SessionEntry entry(String id, String version) =>
        SessionEntry(session: SessionRef(hostKey: List.filled(32, 1), sessionId: id, instanceId: 'i-$id'), hostLabel: 'h', payload: SessionAnnouncement(cwd: '/w', piVersion: version).writeToBuffer());
    client.onFrame(Frame(sessionList: SessionList(sessions: [entry('c', 'Claude Code'), entry('x', 'Codex'), entry('p', '0.70.0')])));
    await Future<void>.delayed(Duration.zero);
    final views = {for (final e in events.whereType<SessionChanged>()) e.session.sessionId: e.session};
    expect([views['c']!.agent, views['c']!.agentName], ['claude-code', 'Claude Code']);
    expect([views['x']!.agent, views['x']!.agentName], ['codex', 'Codex']);
    expect([views['p']!.agent, views['p']!.agentName], ['pi', null]);
  });
}
