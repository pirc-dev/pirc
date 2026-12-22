// Read marks the computer keeps (SessionView.readAt), the same on every
// device: news from them, and what is read here sent back (SetRead):
// opening a chat, a reply arriving in a chat on screen while the app is in
// front, marking read or unread from the list. A computer that keeps none
// gets nothing, and the app keeps its own marks as before.
import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/app/model.dart';
import 'package:pirc/core/protocol.dart';
import 'package:pirc/core/view.dart';

final hostKey = List<int>.filled(32, 1);
final ref = SessionRef(hostKey: hostKey, sessionId: 's-1', instanceId: 'i1');
const shared = ['prompt', 'history_request', 'set_read'];

Timestamp ts(int ms) => Timestamp.fromDateTime(DateTime.fromMillisecondsSinceEpoch(ms, isUtc: true));

SessionEntry entry({required int last, int? readAt, bool working = false, List<String> requests = shared}) => SessionEntry(
      session: ref,
      hostLabel: 'laptop',
      payload: SessionAnnouncement(
        cwd: '/src',
        working: working,
        requests: requests,
        readAt: readAt == null ? null : ts(readAt),
        latestMessage: LatestMessage(fromUser: false, text: 'done', at: ts(last)),
      ).writeToBuffer(),
    );

(PircModel, List<SessionMessage>) model(SessionEntry e) {
  final sent = <SessionMessage>[];
  var n = 0;
  var clock = 1000000;
  final m = PircModel(
    send: (f) {
      if (f.hasRouted()) sent.add(SessionMessage.fromBuffer(f.routed.payload));
      return true;
    },
    newId: () => 'id-${++n}',
    now: () => clock += 10,
  );
  m.client.onState(const RelayView(state: 'ready'));
  m.client.onFrame(Frame(sessionList: SessionList(sessions: [e])));
  return (m, sent);
}

void update(PircModel m, SessionEntry e) => m.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: e)));

List<int> reads(List<SessionMessage> sent) => [for (final s in sent) if (s.hasSetRead()) timestampMs(s.setRead.at)];

String idOf(PircModel m) => m.sessions.single.id;

void main() {
  test('read on another device: no news here; a reply since: news', () {
    final (m, sent) = model(entry(last: 200, readAt: 200));
    expect(m.news, isEmpty);
    update(m, entry(last: 300, readAt: 200));
    expect(m.news, {idOf(m)});
    update(m, entry(last: 300, readAt: 300));
    expect(m.news, isEmpty, reason: 'read elsewhere since');
    expect(reads(sent), isEmpty, reason: 'nothing read here');
  });

  test('opening the chat sends its latest message as read, and it is read here at once', () {
    final (m, sent) = model(entry(last: 300, readAt: 200));
    final id = idOf(m);
    m.opened(id);
    expect(reads(sent), [300]);
    expect(m.news, isEmpty, reason: 'before the computer answers');
    update(m, entry(last: 300, readAt: 300));
    m.left(id);
    m.opened(id);
    expect(reads(sent), [300], reason: 'read already: not sent again');
  });

  test('a reply in a chat on screen is read while the app is in front, and once it comes back', () {
    final (m, sent) = model(entry(last: 300, readAt: 300));
    final id = idOf(m);
    m.opened(id);
    update(m, entry(last: 400, readAt: 300, working: true));
    update(m, entry(last: 500, readAt: 300));
    expect(reads(sent), [400, 500]);
    // The phone locked with the chat open: a reply then is news.
    m.inFront = false;
    update(m, entry(last: 600, readAt: 500));
    expect(reads(sent), [400, 500]);
    expect(m.news, {id});
    m.inFront = true;
    expect(reads(sent), [400, 500, 600]);
    expect(m.news, isEmpty);
  });

  test('marked unread on another device stays unread in a chat on screen until something new comes', () {
    final (m, sent) = model(entry(last: 300, readAt: 300));
    final id = idOf(m);
    m.opened(id);
    update(m, entry(last: 300, readAt: 299));
    expect(reads(sent), isEmpty);
    expect(m.news, {id});
  });

  test('read and unread from the list are sent: unread as one before the latest message', () {
    final (m, sent) = model(entry(last: 300, readAt: 300));
    final id = idOf(m);
    m.markUnread(id);
    expect(reads(sent), [299]);
    expect(m.news, {id});
    update(m, entry(last: 300, readAt: 299));
    m.markRead(id);
    expect(reads(sent), [299, 300]);
    expect(m.news, isEmpty);
  });

  test('a computer that keeps no marks is sent none, and the app keeps its own', () {
    final (m, sent) = model(entry(last: 300, requests: const ['prompt', 'history_request'], working: true));
    final id = idOf(m);
    update(m, entry(last: 400, requests: const ['prompt', 'history_request']));
    expect(m.news, {id}, reason: 'the turn ended while the chat was closed');
    m.opened(id);
    expect(m.news, isEmpty);
    expect(reads(sent), isEmpty);
  });

  test("a reply timed from its start in the chat does not take the list back from the announcement's later time", () async {
    final (m, sent) = model(entry(last: 500, readAt: 400));
    final id = idOf(m);
    m.opened(id);
    expect(reads(sent), [500]);
    // The chat's history comes: the same reply, its entry timed from its start.
    update(m, entry(last: 500, readAt: 500));
    final asked = sent.where((s) => s.hasHistoryRequest()).single.historyRequest.requestId;
    m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(history: History(requestId: asked, seq: Int64(1), items: [
      ConversationItem(entryId: 'a', at: ts(300), assistantMessage: AssistantMessage(messageId: 'a', content: [ContentBlock(text: 'done')], stopReason: StopReason.STOP_REASON_STOP)),
    ])).writeToBuffer())));
    await pumpEventQueue();
    expect(m.chat(id)?.items, isNotEmpty);
    expect(m.sessions.single.last?.at, 500);
    expect(reads(sent), [500], reason: 'no mark sent back to the start of the reply');
  });

  test('a mark the computer refuses is dropped: the session shows as it stands', () async {
    final (m, sent) = model(entry(last: 300, readAt: 200));
    final id = idOf(m);
    m.markRead(id);
    expect(m.news, isEmpty, reason: 'while on its way');
    final r = sent.lastWhere((s) => s.hasSetRead()).setRead.requestId;
    m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(error: Error(requestId: r, code: ErrorCode.ERROR_CODE_INVALID, message: 'no')).writeToBuffer())));
    await pumpEventQueue();
    expect(m.news, {id});
  });
}
