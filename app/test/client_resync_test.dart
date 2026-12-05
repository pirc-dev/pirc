// A host endpoint's Resync (channel.proto): some of a session's events
// were dropped, so the Client asks for its history again, even with one in
// flight, whose answer it then ignores; events from then on wait for the
// new history and apply after it by their seq.
import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/client.dart';
import 'package:pirc/core/protocol.dart';
import 'package:pirc/core/view.dart';

void main() {
  test('a Resync asks for the history again, ignores the one in flight, and applies the events after it', () async {
    final ref = SessionRef(hostKey: List.filled(32, 1), sessionId: 's-a', instanceId: 'pi-a');
    var n = 0;
    final sent = <Frame>[];
    final events = <ViewEvent>[];
    final client = Client(send: (f) {
      sent.add(f);
      return true;
    }, onEvent: events.add, newId: () => 'id-${++n}');
    client.onState(const RelayView(state: 'ready'));
    client.onFrame(Frame(sessionList: SessionList(sessions: [SessionEntry(session: ref, hostLabel: 'h', payload: SessionAnnouncement(cwd: '/w').writeToBuffer())])));
    await Future<void>.delayed(Duration.zero);

    List<String> asked() => [
          for (final f in sent)
            if (f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasHistoryRequest()) SessionMessage.fromBuffer(f.routed.payload).historyRequest.requestId,
        ];
    Frame routed(SessionMessage m) => Frame(routed: Routed(session: ref, payload: m.writeToBuffer()));
    Frame history(String id, int seq) => routed(SessionMessage(history: History(requestId: id, seq: Int64(seq))));
    Frame delta(int seq, String text) => routed(SessionMessage(event: SessionEvent(seq: Int64(seq), assistantDelta: AssistantDelta(text: text))));
    String texts() => events.whereType<ChatDelta>().map((e) => e.text).join('|');

    final first = asked().single;
    client.onFrame(history(first, 2));
    await Future<void>.delayed(Duration.zero);
    client.onFrame(delta(3, 'three'));
    expect(texts(), 'three');

    // A history in flight, after a gap; then the host endpoint's Resync.
    client.onFrame(delta(5, 'five'));
    final second = asked().last;
    expect(second, isNot(first));
    client.resync(ref);
    final third = asked().last;
    expect(third, isNot(second), reason: 'asked again, with one in flight');
    // The answer in flight comes: it may lack what was dropped, and is ignored.
    client.onFrame(history(second, 4));
    await Future<void>.delayed(Duration.zero);
    client.onFrame(delta(8, 'eight'));
    expect(texts(), 'three', reason: 'events wait for the new history');
    // The new history, up to 7: the event after it applies, by its seq.
    client.onFrame(history(third, 7));
    await Future<void>.delayed(Duration.zero);
    expect(texts(), 'three|eight');
    client.onFrame(delta(9, 'nine'));
    expect(texts(), 'three|eight|nine');
    expect(asked(), hasLength(3));
  });
}
