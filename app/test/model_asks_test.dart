// What a session on the session model asks, and whether it works, as its
// v2 link says (lib/hosted/model_chat.dart asksOf, Client.modelAsks): its
// announcement on a hosted relay says neither (its sealed copy has no
// questions, and working only for status 2), so the chat's card, its
// header, Stop and the list's line come from the session's state.
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/client.dart';
import 'package:pirc/core/protocol.dart' as v1;
import 'package:pirc/core/view.dart' show SessionView;
import 'package:pirc/gen/pirc/v1alpha1/common.pb.dart' as common;
import 'package:pirc/gen/pirc/v2alpha1/channel.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart';
import 'package:pirc/hosted/model_chat.dart';
import 'package:pirc/hosted/model_link.dart';
import 'package:pirc/ui/activity.dart';
import 'package:pirc/ui/look.dart' as look;

class _Channel implements V2Channel {
  final sent = <ClientFrame>[];
  @override
  bool sendV2(Uint8List frame) {
    sent.add(ClientFrame.fromBuffer(frame));
    return true;
  }

  @override
  void fault(String why) {}
}

final hostKey = Uint8List.fromList(List.filled(32, 7));
final ref = SessionRef(instance: 'pi-a', session: 's1');

void main() {
  late _Channel ch;
  late ModelLink link;
  late Client client;
  late ModelChats chats;
  void host(HostFrame f) => link.receive(f.writeToBuffer());
  SessionView view() => client.snapshot().sessions.single;

  // The session as a hosted relay's sealed copy says it: not working, no
  // questions, whatever it is doing.
  void announce({bool working = false, List<v1.Question> questions = const []}) => client.onFrame(v1.Frame(
      sessionUpdated: v1.SessionUpdated(
          entry: v1.SessionEntry(
              session: common.SessionRef(hostKey: hostKey, instanceId: 'pi-a', sessionId: 's1'),
              hostLabel: 'laptop',
              payload: v1.SessionAnnouncement(cwd: '/work', working: working, questions: questions).writeToBuffer()))));

  void info(int status, {int waitingFor = 0, String waitingText = ''}) {
    host(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(agent: Agent(id: 'pi', name: 'pi'), state: State(status: status, waitingFor: waitingFor, waitingText: waitingText)))));
  }

  final requests = [
    Request(id: 'q1', revision: 2, title: 'Use the browser?', permission: Permission(options: [
      Option(id: 'here', label: 'At the computer', atComputer: true),
      Option(id: 'session', label: 'For this session'),
      Option(id: 'later', label: 'For 15 minutes'),
      Option(id: 'deny', label: 'Deny'),
    ])),
    Request(id: 'q2', revision: 1, title: 'Delete?', form: Form(questions: [Form_Question(id: 'f1', kind: 3, text: 'Sure?')])),
    Request(id: 'q3', revision: 1, atComputer: true, title: 'In the terminal'),
  ];

  setUp(() {
    ch = _Channel();
    link = ModelLink(ch, changed: (instance, session) => chats.changed(hostKey, link, instance, session));
    client = Client(send: (_) => true, onEvent: (_) {});
    chats = ModelChats(client, wait: Duration.zero);
    announce();
  });

  test("a session waiting on a request, not watched: the list's line says so, from the agent's words, and Stop shows", () {
    info(3, waitingFor: 1, waitingText: 'Use the browser?');
    final s = view();
    expect(s.working, isTrue);
    expect(s.questions!.single.title, 'Use the browser?');
    expect(s.questions!.single.answerable, isFalse);
    expect(look.statusOf(s, const {}), look.Status.asking);
    // Without the agent's words, as the web page says it.
    info(3, waitingFor: 1);
    expect(view().questions!.single.title, 'Asks you something');
  });

  test('a session on screen: its open requests are its questions, as derive.ts makes them, by id and revision', () {
    info(3, waitingFor: 1, waitingText: 'Use the browser?');
    link.watch('pi-a', 's1');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(1), state: SessionState(info: SessionInfo(state: State(status: 3, waitingFor: 1)), requests: requests))));
    final qs = view().questions!;
    expect([for (final q in qs) [q.id, q.kind, q.title, q.options, q.answerable]], [
      ['q1#2', 'select', 'Use the browser?', ['For this session', 'For 15 minutes', 'Deny'], true],
      ['q2#1', 'confirm', 'Delete?', null, true],
      ['q3#1', 'custom', 'In the terminal', null, false],
    ]);
    // Nothing live: asked outside any turn (a command's dialog), so there
    // is no turn to stop.
    expect(view().working, isFalse);
    expect(client.asking(view().id), isTrue);
    // A tool call live: the question is the turn's, which Stop ends.
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(1), state: SessionState(info: SessionInfo(state: State(status: 3, waitingFor: 1)), requests: requests, live: Live(tools: {'t1': LiveTool()}.entries)))));
    expect(view().working, isTrue);
    // Or the state saying a turn runs under it.
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(1), state: SessionState(info: SessionInfo(state: State(status: 3, waitingFor: 1, turn: true)), requests: requests))));
    expect(view().working, isTrue);

    // Answered: no question left, and back to work.
    host(HostFrame(changes: Changes(ref: ref, seq: Int64(2), events: [
      for (final r in requests) SessionEvent(requestClosed: RequestClosed(requestId: r.id, outcome: 1)),
      SessionEvent(info: SessionInfo(agent: Agent(id: 'pi', name: 'pi'), state: State(status: 2))),
    ])));
    expect(view().questions, isNull);
    expect(view().working, isTrue);
    expect(look.statusOf(view(), const {}), look.Status.working);
  });

  test('working and idle from the status; a later announcement keeps them', () {
    info(2);
    expect(view().working, isTrue);
    announce();
    expect(view().working, isTrue, reason: "the sealed copy's working is not the session model's");
    info(1);
    expect(view().working, isFalse);
    expect(view().questions, isNull);
  });

  test("a turn that failed: Activity's Failed, with the agent's error, else the notice's words; a later turn's notice replaces it", () {
    void state(State st, {Notice? notice}) => host(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(agent: Agent(id: 'pi', name: 'pi'), state: st, notice: notice))));
    state(State(status: 1, stopReason: 3, error: '400 invalid_request_error'), notice: Notice(number: Int64(4), kind: 2, text: 'The turn failed'));
    expect(view().notice!.kind, 'failed');
    expect(failureOf(view()), '400 invalid_request_error');
    expect(needOf(view(), true), Need.failed);
    state(State(status: 1, stopReason: 3), notice: Notice(number: Int64(4), kind: 2, text: 'The turn failed'));
    expect(failureOf(view()), 'The turn failed');
    state(State(status: 2));
    expect(needOf(view(), true), Need.working);
    state(State(status: 1, stopReason: 1), notice: Notice(number: Int64(5), kind: 1, text: 'Done'));
    expect(failureOf(view()), isNull);
    expect(needOf(view(), true), Need.done);
  });

  test("the link closed: the announcement's own again", () {
    announce(questions: [v1.Question(id: 'old', kind: v1.QuestionKind.QUESTION_KIND_CONFIRM, title: 'From today', answerable: true)]);
    info(3, waitingFor: 1, waitingText: 'Use the browser?');
    expect(view().questions!.single.title, 'Use the browser?');
    link.close();
    chats.changed(hostKey, link, null, null);
    expect(view().questions!.single.title, 'From today');
    expect(view().working, isFalse);
  });
}
