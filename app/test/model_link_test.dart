// The app's v2 link (lib/hosted/model_link.dart) against frames as pircd
// sends them: a session's info, a snapshot in parts, changes reduced onto
// it, a re-watch from its position keeping what it held, the entries before
// those held paged in, an expanded child's log, commands answered by
// client_seq, and a closed channel failing what waits.
import 'dart:async';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/session_state.dart';
import 'package:pirc/gen/pirc/v2alpha1/channel.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/computer.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart';
import 'package:pirc/core/attachments.dart';
import 'package:pirc/hosted/model_link.dart';

class _Channel implements V2Channel {
  final sent = <ClientFrame>[];
  String? faulted;
  var up = true;
  @override
  bool sendV2(Uint8List frame) {
    if (!up) return false;
    sent.add(ClientFrame.fromBuffer(frame));
    return true;
  }

  @override
  void fault(String why) => faulted = why;

  Send get lastSend => sent.lastWhere((f) => f.hasSend()).send;
}

final ref = SessionRef(instance: 'pi-a', session: 's1');
Entry user(String id, String parent, String text, {String childId = ''}) =>
    Entry(id: id, parent: parent.isEmpty ? null : parent, childId: childId.isEmpty ? null : childId, user: UserMessage(text: text));
Entry agent(String id, String parent, String text) => Entry(id: id, parent: parent, agent: AgentMessage(blocks: [AgentMessage_Block(kind: 1, text: text)]));
// The conversation as shown: the path from the leaf.
List<String> ids(SessionState? s, [String childId = '']) => [for (final r in s == null ? const <Row>[] : rows(s, childId).rows) r.entry.id];

void main() {
  late _Channel ch;
  late ModelLink link;
  late List<String?> changes;
  void host(HostFrame f) => link.receive(f.writeToBuffer());
  void reply(Reply r) => host(HostFrame(reply: r));

  // Each Upload sent from now on, answered Accepted, in order, until none
  // has come for a while.
  Future<List<Upload>> answerUploads() async {
    final ups = <Upload>[];
    var seen = ch.sent.length;
    for (var quiet = 0; quiet < 20; quiet++) {
      await Future<void>.delayed(Duration.zero);
      for (; seen < ch.sent.length; seen++) {
        final f = ch.sent[seen];
        if (!f.hasSend() || !f.send.command.hasUpload()) continue;
        quiet = 0;
        ups.add(f.send.command.upload);
        reply(Reply(clientSeq: f.send.clientSeq, command: SessionReply(accepted: Accepted())));
      }
    }
    return ups;
  }

  setUp(() {
    ch = _Channel();
    changes = [];
    link = ModelLink(ch, changed: (_, s) => changes.add(s));
  });

  test('hello, then a session listed by its info, and whole once its snapshot comes in parts', () {
    expect(link.start(), isTrue);
    expect(ch.sent.single.hello.models, [model]);
    host(HostFrame(welcome: HostWelcome(epoch: 'e1', client: 'c1')));
    expect(link.client, 'c1');
    host(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(title: 'one'))));
    expect(link.sessions().single.info?.title, 'one');
    expect(link.state('pi-a', 's1')?.info.title, 'one');
    expect(ids(link.state('pi-a', 's1')), isEmpty);

    link.watch('pi-a', 's1');
    expect(ch.lastSend.hasSubscribe(), isTrue);
    expect(ch.lastSend.subscribe.hasFrom(), isFalse, reason: 'nothing held: no position');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(3), more: true, state: SessionState(leaf: 'a1', entries: [user('u1', '', 'hi')]))));
    expect(link.current('pi-a', 's1'), isFalse, reason: 'not whole until its last part');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(3), state: SessionState(entries: [agent('a1', 'u1', 'hello')]))));
    expect(link.current('pi-a', 's1'), isTrue);
    expect(ids(link.state('pi-a', 's1')), ['u1', 'a1']);
    expect(link.hasOlder('pi-a', 's1'), isFalse);
  });

  test('changes are reduced onto the state; a closed request is kept with its title', () {
    link.watch('pi-a', 's1');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(1), state: SessionState(leaf: 'u1', entries: [user('u1', '', 'hi')], requests: [Request(id: 'q1', title: 'Run it?')]))));
    host(HostFrame(
        changes: Changes(ref: ref, seq: Int64(3), events: [
      SessionEvent(live: Live(replies: [Entry(id: 'r1', agent: AgentMessage(blocks: [AgentMessage_Block(kind: 1, text: 'he')]))])),
      SessionEvent(replyText: ReplyText(replyId: 'r1', block: 0, text: 'llo')),
      SessionEvent(requestClosed: RequestClosed(requestId: 'q1', outcome: 1, answeredBy: 'phone')),
    ])));
    final s = link.state('pi-a', 's1')!;
    expect(ids(s), ['u1', 'r1']);
    expect(rows(s).rows.last.entry.agent.blocks.single.text, 'hello');
    expect(rows(s).rows.last.running, isTrue);
    expect(s.requests, isEmpty);
    expect(link.closings('pi-a', 's1').single.title, 'Run it?');

    host(HostFrame(changes: Changes(ref: ref, seq: Int64(4), events: [SessionEvent(appended: Appended(entries: [agent('a1', 'u1', 'hello')], live: Live()))])));
    expect(ids(s), ['u1', 'a1'], reason: 'the reply left Live as it entered the log');
  });

  test("a new channel's link carries the last one's copy: subscribed from its position, shown at once, only what it missed applied", () {
    host(HostFrame(welcome: HostWelcome(epoch: 'e1')));
    host(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(title: 'one'))));
    host(HostFrame(session: SessionEntry(ref: SessionRef(instance: 'pi-a', session: 's2'))));
    link.watch('pi-a', 's1');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(5), state: SessionState(leaf: 'a2', entries: [user('u1', '', 'one'), agent('a2', 'u1', 'two')]))));
    link.watch('pi-a', 's2');
    host(HostFrame(snapshot: Snapshot(ref: SessionRef(instance: 'pi-a', session: 's2'), epoch: 'e1', seq: Int64(2), state: SessionState())));
    link.close();

    final ch2 = _Channel();
    final next = ModelLink(ch2, from: link.carry());
    void host2(HostFrame f) => next.receive(f.writeToBuffer());
    expect(next.sessions(), isEmpty, reason: 'not listed until pircd lists it again');
    host2(HostFrame(welcome: HostWelcome(epoch: 'e1')));
    host2(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(title: 'one'))));
    host2(HostFrame(listed: Listed()));
    expect([for (final x in next.sessions()) x.session], ['s1'], reason: 's2 ended while the channel was down');

    next.watch('pi-a', 's1');
    final sub = ch2.lastSend.subscribe;
    expect(sub.from.epoch, 'e1');
    expect(sub.from.seq, Int64(5));
    expect(next.current('pi-a', 's1'), isTrue, reason: 'its copy shown as it stands, no snapshot waited for');
    expect(ids(next.state('pi-a', 's1')), ['u1', 'a2']);

    host2(HostFrame(changes: Changes(ref: ref, seq: Int64(6), events: [SessionEvent(appended: Appended(entries: [user('u3', 'a2', 'three')]))])));
    expect(ids(next.state('pi-a', 's1')), ['u1', 'a2', 'u3']);

    // pircd could not resume it (restarted): the session whole, its entries kept.
    next.unwatch('pi-a', 's1');
    final third = ModelLink(_Channel(), from: next.carry());
    third.receive(HostFrame(session: SessionEntry(ref: ref)).writeToBuffer());
    third.watch('pi-a', 's1');
    third.receive(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e2', seq: Int64(1), state: SessionState(leaf: 'a4', entries: [user('u3', 'a2', 'three'), agent('a4', 'u3', 'four')]))).writeToBuffer());
    expect(ids(third.state('pi-a', 's1')), ['u1', 'a2', 'u3', 'a4']);
  });

  test('unwatched: shown from its info, its frames dropped; watched again from its position, its entries kept across the snapshot', () async {
    host(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(title: 'one'))));
    link.watch('pi-a', 's1');
    final sub = ch.lastSend.clientSeq;
    reply(Reply(clientSeq: sub, done: Done()));
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(5), state: SessionState(leaf: 'u3', entries: [user('u1', '', 'one'), agent('a2', 'u1', 'two'), user('u3', 'a2', 'three')]))));

    link.unwatch('pi-a', 's1');
    expect(ch.lastSend.hasUnsubscribe(), isTrue);
    final unsub = ch.lastSend.clientSeq;
    expect(ids(link.state('pi-a', 's1')), isEmpty, reason: 'not shown while unwatched');
    expect(link.state('pi-a', 's1')!.info.title, 'one');

    link.watch('pi-a', 's1');
    expect(ch.lastSend.subscribe.from.epoch, 'e1');
    expect(ch.lastSend.subscribe.from.seq, Int64(5));
    // Frames of the old subscription, before the unsubscribe is answered: dropped.
    host(HostFrame(changes: Changes(ref: ref, seq: Int64(6), events: [SessionEvent(appended: Appended(entries: [user('late', 'u3', 'late')]))])));
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(6), state: SessionState(leaf: 'stale', entries: [user('stale', 'u3', 'x')]))));
    expect(link.current('pi-a', 's1'), isFalse);
    reply(Reply(clientSeq: unsub, done: Done()));
    await Future<void>.delayed(Duration.zero);

    // pircd holds only the latest entries: those held before stay, so the
    // path is whole with nothing fetched.
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(7), state: SessionState(leaf: 'a4', entries: [user('u3', 'a2', 'three'), agent('a4', 'u3', 'four')]))));
    final s = link.state('pi-a', 's1')!;
    expect(ids(s), ['u1', 'a2', 'u3', 'a4']);
    expect(s.entries.map((e) => e.id), isNot(contains('late')));
    expect(link.hasOlder('pi-a', 's1'), isFalse);
  });

  test('the entries before those held are paged in, up to the one missing, one page at a time; a page is taken whenever it comes', () async {
    link.watch('pi-a', 's1');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(1), state: SessionState(leaf: 'u5', entries: [user('u5', 'a4', 'five')]))));
    expect(link.hasOlder('pi-a', 's1'), isTrue);
    final got = link.older('pi-a', 's1');
    final ask = ch.lastSend;
    expect(ask.older.upto, 'a4');
    expect(ask.older.limit, olderPage);
    expect(await link.older('pi-a', 's1'), isFalse, reason: 'one page at a time');

    // The agent moves to a branch the client never had before the page comes:
    // the page is still right, and kept; the next ask is for the new leaf.
    host(HostFrame(changes: Changes(ref: ref, seq: Int64(2), events: [SessionEvent(moved: Moved(leaf: 'b4'))])));
    expect(ids(link.state('pi-a', 's1')), isEmpty);
    reply(Reply(clientSeq: ask.clientSeq, older: Page(upto: 'a4', entries: [user('u3', 'a2', 'three'), agent('a4', 'u3', 'four')], more: true)));
    expect(await got, isTrue);
    expect(link.state('pi-a', 's1')!.entries.map((e) => e.id), ['u5', 'u3', 'a4']);

    final next = link.older('pi-a', 's1');
    expect(ch.lastSend.older.upto, 'b4');
    reply(Reply(clientSeq: ch.lastSend.clientSeq, older: Page(upto: 'b4', entries: [user('u1', '', 'one'), agent('a2', 'u1', 'two'), user('b4', 'a2', 'other')])));
    expect(await next, isTrue);
    expect(ids(link.state('pi-a', 's1')), ['u1', 'a2', 'b4']);
    expect(link.hasOlder('pi-a', 's1'), isFalse);
    expect(await link.older('pi-a', 's1'), isFalse, reason: 'nothing to ask for');

    // Back to the first branch: held whole, nothing fetched.
    host(HostFrame(changes: Changes(ref: ref, seq: Int64(3), events: [SessionEvent(moved: Moved(leaf: 'u5'))])));
    expect(ids(link.state('pi-a', 's1')), ['u1', 'a2', 'u3', 'a4', 'u5']);
  });

  test('an expanded child\'s log comes as ChildLog and is paged like the session\'s; Expand off drops it at once, and what of it is on its way', () async {
    link.watch('pi-a', 's1');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(1), state: SessionState(leaf: 'u1', entries: [user('u1', '', 'go')], children: [Child(id: 'k1', hasEntries: true)]))));
    expect(link.hasOlder('pi-a', 's1', childId: 'k1'), isFalse, reason: 'not expanded');
    final on = link.expand('pi-a', 's1', 'k1', true);
    expect(ch.lastSend.expand.childId, 'k1');
    reply(Reply(clientSeq: ch.lastSend.clientSeq, done: Done()));
    expect(await on, isTrue);
    host(HostFrame(childLog: ChildLog(ref: ref, childId: 'k1', seq: Int64(1), leaf: 'k3', entries: [user('k3', 'k2', 'three', childId: 'k1')])));
    expect(ids(link.state('pi-a', 's1'), 'k1'), ['k3']);
    expect(link.hasOlder('pi-a', 's1', childId: 'k1'), isTrue);
    final page = link.older('pi-a', 's1', childId: 'k1');
    expect(ch.lastSend.older.upto, 'k2');
    reply(Reply(clientSeq: ch.lastSend.clientSeq, older: Page(upto: 'k2', entries: [user('k2', '', 'two', childId: 'k1')])));
    expect(await page, isTrue);
    expect(ids(link.state('pi-a', 's1'), 'k1'), ['k2', 'k3']);
    expect(ids(link.state('pi-a', 's1')), ['u1'], reason: 'the session\'s own path is apart');

    // Off: dropped as it is sent; what of it was on its way before pircd
    // took the Off is ignored (a ChildLog, its part of a Snapshot).
    final off = link.expand('pi-a', 's1', 'k1', false);
    final offAsk = ch.lastSend.clientSeq;
    expect(link.state('pi-a', 's1')!.entries.map((e) => e.id), ['u1']);
    host(HostFrame(childLog: ChildLog(ref: ref, childId: 'k1', seq: Int64(2), leaf: 'k3', entries: [user('k3', 'k2', 'three', childId: 'k1')])));
    expect(link.state('pi-a', 's1')!.childLeaves, isEmpty, reason: 'a ChildLog on its way is ignored');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(2), state: SessionState(leaf: 'u1', childLeaves: {'k1': 'k3'}.entries, entries: [user('u1', '', 'go'), user('k3', 'k2', 'three', childId: 'k1')]))));
    final held = link.state('pi-a', 's1')!;
    expect(held.entries.map((e) => e.id), ['u1']);
    expect(held.childLeaves, isEmpty);
    reply(Reply(clientSeq: offAsk, done: Done()));
    expect(await off, isTrue);

    // Once pircd answered, a ChildLog is taken again (an Expand on since).
    host(HostFrame(childLog: ChildLog(ref: ref, childId: 'k1', seq: Int64(3), leaf: 'k3', entries: [user('k3', 'k2', 'three', childId: 'k1')])));
    expect(ids(link.state('pi-a', 's1'), 'k1'), ['k3']);
  });

  test('a command gets its reply by client_seq under a key of its own; a prompt sends its files ahead in parts', () async {
    final r = link.command('pi-a', 's1', SessionCommand(prompt: Prompt(text: 'hi')));
    final cmd = ch.lastSend;
    expect(cmd.ref.session, 's1');
    expect(cmd.command.idempotencyKey, hasLength(32));
    reply(Reply(clientSeq: cmd.clientSeq, command: SessionReply(accepted: Accepted(entryId: 'u9'))));
    expect((await r).accepted.entryId, 'u9');

    final data = Uint8List(uploadPart + 10);
    final p = link.prompt('pi-a', 's1', Prompt(text: 'look'), [FileUpload(OutgoingFile(name: 'a.png', mimeType: 'image/png', data: data))]);
    final ups = await answerUploads();
    expect([for (final up in ups) (up.offset.toInt(), up.last)], [(0, false), (uploadPart, true)]);
    await Future<void>.delayed(Duration.zero);
    final sent = ch.lastSend.command.prompt;
    expect(sent.attachments.single.name, 'a.png');
    expect(sent.attachments.single.size, Int64(data.length));
    reply(Reply(clientSeq: ch.lastSend.clientSeq, command: SessionReply(accepted: Accepted())));
    expect((await p).hasAccepted(), isTrue);
  });

  test('a request to the computer with nothing to give back (a folder checked) is answered Done: a reply, not a lost connection', () async {
    final r = link.computerRequest(ComputerRequest(checkFolder: CheckFolder(folder: '~/src')));
    reply(Reply(clientSeq: ch.lastSend.clientSeq, done: Done()));
    final out = await r;
    expect(out.rejection, isNull);
    expect(out.reply, isNotNull);

    final no = link.computerRequest(ComputerRequest(checkFolder: CheckFolder(folder: '~/nope')));
    reply(Reply(clientSeq: ch.lastSend.clientSeq, rejected: Rejection(code: 1, message: 'no such folder')));
    expect((await no).rejection?.message, 'no such folder');
  });

  test('images given inline go ahead as uploads too, so a prompt with pictures past a frame still goes; a Send past a frame is refused, not sent', () async {
    // Two pictures at pi's cap, 2 MiB each: inline, twice a frame.
    final a = Uint8List(2 << 20), b = Uint8List(2 << 20)..[0] = 7;
    final p = link.prompt('pi-a', 's1', Prompt(text: 'what is this', attachments: [
      Attachment(name: 'image-1', mediaType: 'image/jpeg', size: Int64(a.length), inline: a),
      Attachment(name: 'image-2', mediaType: 'image/jpeg', size: Int64(b.length), inline: b),
    ]), const []);
    final refs = <String>{};
    final got = <int>[];
    final parts = 2 * ((2 << 20) ~/ uploadPart);
    expect(uploadPart, 256 * 1024, reason: "session.proto's cap on a part, which pircd refuses past");
    final ups = await answerUploads();
    expect(ups, hasLength(parts));
    for (final up in ups) {
      refs.add(up.ref);
      got.addAll(up.data);
    }
    expect(ch.sent.every((f) => f.writeToBuffer().length <= sendMax), isTrue);
    expect(refs, hasLength(2));
    expect(got.length, a.length + b.length);
    expect(got[a.length], 7, reason: 'the second picture after the first, whole');
    await Future<void>.delayed(Duration.zero);
    final sent = ch.lastSend.command.prompt;
    expect([for (final x in sent.attachments) x.name], ['image-1', 'image-2']);
    expect([for (final x in sent.attachments) x.ref], refs.toList());
    expect(sent.attachments.every((x) => x.inline.isEmpty), isTrue);
    expect(sent.attachments.first.mediaType, 'image/jpeg');
    reply(Reply(clientSeq: ch.lastSend.clientSeq, command: SessionReply(accepted: Accepted())));
    expect((await p).hasAccepted(), isTrue);

    final n = ch.sent.length;
    final big = await link.command('pi-a', 's1', SessionCommand(prompt: Prompt(text: 'x' * (sendMax + 1))));
    expect(big.rejection.message, tooLarge);
    expect(ch.sent, hasLength(n), reason: 'nothing the computer would end the channel for');
  });

  test('a refused subscribe leaves the session unwatched; a closed channel fails what waits; a frame that does not parse faults it', () async {
    link.watch('pi-a', 's1');
    reply(Reply(clientSeq: ch.lastSend.clientSeq, rejected: Rejection(code: 8, message: 'too many')));
    await Future<void>.delayed(Duration.zero);
    link.watch('pi-a', 's1');
    expect(ch.lastSend.hasSubscribe(), isTrue, reason: 'asked again once refused');

    final r = link.command('pi-a', 's1', SessionCommand(prompt: Prompt(text: 'hi')));
    link.close();
    expect((await r).rejection.message, dropped);
    expect(link.state('pi-a', 's1'), isNull);

    link.receive(Uint8List.fromList([0xff, 0xff, 0xff]));
    expect(ch.faulted, isNotNull);
  });

  test('a watch refused because the computer does not have the session yet (pircd just started, its agent not back) is sent again once the session comes', () async {
    link.start();
    link.watch('pi-a', 's1');
    int subscribes() => ch.sent.where((f) => f.hasSend() && f.send.hasSubscribe()).length;
    reply(Reply(clientSeq: ch.lastSend.clientSeq, rejected: Rejection(code: 4, message: 'no such session')));
    await Future<void>.delayed(Duration.zero);
    expect(subscribes(), 1);
    // The agent comes back: pircd announces the session.
    host(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(title: 'one'))));
    expect(subscribes(), 2, reason: 'watched again');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e2', seq: Int64(1), state: SessionState(leaf: 'u1', entries: [user('u1', '', 'hi')]))));
    expect(ids(link.state('pi-a', 's1')), ['u1'], reason: 'its events come');
    // Refused for another reason, it is not sent again.
    link.unwatch('pi-a', 's1');
    link.watch('pi-a', 's1');
    reply(Reply(clientSeq: ch.lastSend.clientSeq, rejected: Rejection(code: 1, message: 'invalid')));
    await Future<void>.delayed(Duration.zero);
    final n = subscribes();
    host(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(title: 'one'))));
    expect(subscribes(), n);
  });

  test('unwatched and watched again: the snapshot right behind the unsubscribe\'s reply is taken; a refusal of the first subscribe does not undo the second', () {
    link.start();
    host(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(title: 'one'))));
    link.watch('pi-a', 's1');
    final sub1 = ch.lastSend.clientSeq;
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(1), state: SessionState(leaf: 'u1', entries: [user('u1', '', 'hi')]))));
    expect(ids(link.state('pi-a', 's1')), ['u1']);

    link.unwatch('pi-a', 's1');
    final unsub = ch.lastSend.clientSeq;
    link.watch('pi-a', 's1');
    // In one go, no microtask between: the first subscribe refused late, the
    // unsubscribe's reply, then the new subscribe's snapshot.
    reply(Reply(clientSeq: sub1, rejected: Rejection(code: 4, message: 'late')));
    reply(Reply(clientSeq: unsub, done: Done()));
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e2', seq: Int64(1), state: SessionState(leaf: 'a1', entries: [user('u1', '', 'hi'), agent('a1', 'u1', 'hello')]))));
    expect(link.current('pi-a', 's1'), isTrue);
    expect(ids(link.state('pi-a', 's1')), ['u1', 'a1']);
  });

  group('a file upload', () {
    var parts0 = 0;
    setUp(() => parts0 = 0);
    OutgoingFile file(int size, List<int> reads) => OutgoingFile(name: 'clip.mov', mimeType: 'video/quicktime', size: size, read: (o, n) async {
          reads.add(n);
          return Uint8List(n);
        });

    // The parts sent, each answered with what answer gives it, until the
    // upload is done.
    Future<List<Upload>> run(Future<Rejection?> going, SessionReply Function(Upload) answer, {int? from}) async {
      final parts = <Upload>[];
      var over = false;
      unawaited(going.whenComplete(() => over = true));
      var seen = from ?? ch.sent.length;
      for (var i = 0; i < 200 && !over; i++) {
        await Future<void>.delayed(Duration.zero);
        for (; seen < ch.sent.length; seen++) {
          final f = ch.sent[seen];
          if (!f.hasSend() || !f.send.command.hasUpload()) continue;
          parts.add(f.send.command.upload);
          reply(Reply(clientSeq: f.send.clientSeq, command: answer(f.send.command.upload)));
        }
      }
      return parts;
    }

    test('read a part at a time, each sent once the one before is taken; progress told by each', () async {
      final reads = <int>[];
      var told = 0;
      final u = FileUpload(file(2 * uploadPart + 5, reads))..onPart = () => told++;
      final going = link.upload('pi-a', 's1', u);
      final parts = await run(going, (_) => SessionReply(accepted: Accepted()));
      expect(await going, isNull);
      expect([for (final p in parts) (p.offset.toInt(), p.data.length, p.last)], [(0, uploadPart, false), (uploadPart, uploadPart, false), (2 * uploadPart, 5, true)]);
      expect(parts.first.size.toInt(), 2 * uploadPart + 5);
      expect(reads, everyElement(lessThanOrEqualTo(uploadPart)));
      expect((u.acked, u.complete, told), (2 * uploadPart + 5, true, 3));
    });

    test('the connection gone: cut, what was taken kept; carried on under the same ref from there', () async {
      final u = FileUpload(file(3 * uploadPart, []));
      var n = 0;
      final first = link.upload('pi-a', 's1', u);
      await run(first, (_) => ++n == 2 ? SessionReply(rejection: Rejection(code: 4, message: dropped)) : SessionReply(accepted: Accepted()));
      expect((await first)?.message, dropped);
      expect((u.cut, u.acked), (true, uploadPart));
      final ref = u.ref;
      final again = link.upload('pi-a', 's1', u);
      final parts = await run(again, (_) => SessionReply(accepted: Accepted()));
      expect(await again, isNull);
      expect([for (final p in parts) (p.ref, p.offset.toInt())], [(ref, uploadPart), (ref, 2 * uploadPart)]);
    });

    test('a carrying on the computer refuses: the file again from 0 under a new ref', () async {
      final u = FileUpload(file(2 * uploadPart, []))
        ..ref = 'old'
        ..acked = uploadPart;
      final going = link.upload('pi-a', 's1', u);
      final parts = await run(going, (p) => p.ref == 'old' ? SessionReply(rejection: Rejection(code: 1, message: 'no such upload')) : SessionReply(accepted: Accepted()));
      expect(await going, isNull);
      expect([for (final p in parts) (p.ref == 'old', p.offset.toInt())], [(true, uploadPart), (false, 0), (false, uploadPart)]);
    });

    test('parts in flight, uploadWindow at most, before any is taken', () async {
      final u = FileUpload(file(10 * uploadPart, []));
      final before = ch.sent.length;
      final going = link.upload('pi-a', 's1', u);
      for (var i = 0; i < 20; i++) {
        await Future<void>.delayed(Duration.zero);
      }
      expect(ch.sent.skip(before).where((f) => f.hasSend() && f.send.command.hasUpload()).length, uploadWindow);
      final parts = await run(going, (_) => SessionReply(accepted: Accepted()), from: before);
      expect(await going, isNull);
      expect(parts.length, 10);
      expect(u.acked, 10 * uploadPart);
    });

    test('the computer says how much it has: carried on from there, same ref', () async {
      final u = FileUpload(file(4 * uploadPart, []))
        ..ref = 'r1'
        ..acked = 3 * uploadPart;
      final going = link.upload('pi-a', 's1', u);
      final parts = await run(going, (p) => p.offset.toInt() == 3 * uploadPart && parts0++ == 0
          ? SessionReply(rejection: Rejection(code: 1, message: 'the upload has $uploadPart bytes: its next part starts there'))
          : SessionReply(accepted: Accepted()));
      expect(await going, isNull);
      expect([for (final p in parts) (p.ref, p.offset.toInt())], [('r1', 3 * uploadPart), ('r1', uploadPart), ('r1', 2 * uploadPart), ('r1', 3 * uploadPart)]);
    });

    test("the computer's disk too small: failed with its words, not started again", () async {
      final u = FileUpload(file(2 * uploadPart, []))
        ..ref = 'r1'
        ..acked = uploadPart;
      final going = link.upload('pi-a', 's1', u);
      final parts = await run(going, (_) => SessionReply(rejection: Rejection(code: 1, message: "the computer's disk is full")));
      expect((await going)?.message, "the computer's disk is full");
      expect(parts.length, 1);
    });

    test('busy with it (2): not started again under a new ref', () async {
      final u = FileUpload(file(2 * uploadPart, []))
        ..ref = 'r1'
        ..acked = uploadPart;
      final going = link.upload('pi-a', 's1', u);
      final parts = await run(going, (_) => SessionReply(rejection: Rejection(code: 2, message: 'busy')));
      expect((await going)?.code, 2);
      expect((parts.length, u.ref), (1, 'r1'));
    });

    test('stopped: no more parts go', () async {
      final u = FileUpload(file(8 * uploadPart, []));
      final before = ch.sent.length;
      final going = link.upload('pi-a', 's1', u);
      for (var i = 0; i < 20; i++) {
        await Future<void>.delayed(Duration.zero);
      }
      u.cancelled = true;
      final first = ch.sent.skip(before).firstWhere((f) => f.hasSend() && f.send.command.hasUpload());
      reply(Reply(clientSeq: first.send.clientSeq, command: SessionReply(accepted: Accepted())));
      expect((await going)?.message, 'stopped');
      expect(u.acked, uploadPart);
    });
  });
}
