// The app's v2 link (lib/hosted/model_link.dart) against frames as pircd
// sends them: a session's info, a snapshot in parts, changes reduced onto
// it, a re-watch from its position taken whole, older items paged in, commands answered by client_seq, and a closed channel failing what
// waits.
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/gen/pirc/v2alpha1/channel.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart';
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
Item user(String id, int order, String text) => Item(id: id, order: Int64(order), user: UserMessage(text: text));
Item agent(String id, int order, String text) => Item(id: id, order: Int64(order), agent: AgentMessage(blocks: [AgentMessage_Block(kind: 1, text: text)]));
List<String> ids(SessionState? s) => [for (final it in s?.items ?? <Item>[]) it.id];

void main() {
  late _Channel ch;
  late ModelLink link;
  late List<String?> changes;
  void host(HostFrame f) => link.receive(f.writeToBuffer());
  void reply(Reply r) => host(HostFrame(reply: r));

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
    expect(link.state('pi-a', 's1')?.items, isEmpty);

    link.watch('pi-a', 's1');
    expect(ch.lastSend.hasSubscribe(), isTrue);
    expect(ch.lastSend.subscribe.hasFrom(), isFalse, reason: 'nothing held: no position');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(3), more: true, state: SessionState(run: 'r1', items: [user('u1', 1, 'hi')]))));
    expect(link.current('pi-a', 's1'), isFalse, reason: 'not whole until its last part');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(3), state: SessionState(items: [agent('a1', 2, 'hello')]))));
    expect(link.current('pi-a', 's1'), isTrue);
    expect(ids(link.state('pi-a', 's1')), ['u1', 'a1']);
    expect(link.state('pi-a', 's1')!.run, 'r1');
  });

  test('changes are reduced onto the state; a closed request is kept with its title', () {
    link.watch('pi-a', 's1');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(1), state: SessionState(run: 'r1', items: [user('u1', 1, 'hi')], requests: [Request(id: 'q1', title: 'Run it?')]))));
    host(HostFrame(
        changes: Changes(ref: ref, seq: Int64(3), events: [
      SessionEvent(item: agent('a1', 2, 'he')),
      SessionEvent(append: ItemAppend(itemId: 'a1', block: 0, text: 'llo')),
      SessionEvent(requestClosed: RequestClosed(requestId: 'q1', outcome: 1, answeredBy: 'phone')),
    ])));
    final s = link.state('pi-a', 's1')!;
    expect(ids(s), ['u1', 'a1']);
    expect(s.items[1].agent.blocks.single.text, 'hello');
    expect(s.requests, isEmpty);
    expect(link.closings('pi-a', 's1').single.title, 'Run it?');
  });

  test('unwatched: shown from its info, its frames dropped; watched again from its position, its snapshot whole', () async {
    host(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(title: 'one'))));
    link.watch('pi-a', 's1');
    final sub = ch.lastSend.clientSeq;
    reply(Reply(clientSeq: sub, done: Done()));
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(5), state: SessionState(run: 'r1', moreBefore: true, floorOrder: Int64(1), items: [user('u1', 1, 'one'), agent('a1', 2, 'two'), user('u3', 3, 'three')]))));

    link.unwatch('pi-a', 's1');
    expect(ch.lastSend.hasUnsubscribe(), isTrue);
    final unsub = ch.lastSend.clientSeq;
    expect(link.state('pi-a', 's1')!.items, isEmpty);
    expect(link.state('pi-a', 's1')!.info.title, 'one');

    link.watch('pi-a', 's1');
    expect(ch.lastSend.subscribe.from.epoch, 'e1');
    expect(ch.lastSend.subscribe.from.seq, Int64(5));
    // A frame of the old subscription, before the unsubscribe is answered: dropped.
    host(HostFrame(changes: Changes(ref: ref, seq: Int64(6), events: [SessionEvent(item: user('late', 9, 'late'))])));
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(6), state: SessionState(run: 'r1', items: [user('stale', 4, 'x')]))));
    expect(link.current('pi-a', 's1'), isFalse);
    reply(Reply(clientSeq: unsub, done: Done()));
    await Future<void>.delayed(Duration.zero);

    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(7), state: SessionState(run: 'r1', moreBefore: true, floorOrder: Int64(3), items: [user('u3', 3, 'three'), agent('a4', 4, 'four')]))));
    final s = link.state('pi-a', 's1')!;
    expect(ids(s), ['u3', 'a4'], reason: 'whole: what it held before is not kept');
    expect(s.floorOrder, Int64(3));
    expect(link.hasOlder('pi-a', 's1'), isTrue);
  });

  test('older items are paged in before the oldest held, and the floor moves; a page that no longer fits is asked again', () async {
    link.watch('pi-a', 's1');
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(1), state: SessionState(run: 'r1', moreBefore: true, floorOrder: Int64(5), items: [user('u5', 5, 'five')]))));
    expect(link.hasOlder('pi-a', 's1'), isTrue);
    final got = link.older('pi-a', 's1');
    final ask = ch.lastSend;
    expect(ask.older.beforeOrder, Int64(5));
    expect(ask.older.run, 'r1');
    expect(await link.older('pi-a', 's1'), isFalse, reason: 'one page at a time');
    reply(Reply(clientSeq: ask.clientSeq, older: OlderPage(run: 'r1', beforeOrder: Int64(5), moreBefore: true, floorOrder: Int64(3), items: [user('u3', 3, 'three'), agent('a4', 4, 'four')])));
    expect(await got, isTrue);
    final s = link.state('pi-a', 's1')!;
    expect(ids(s), ['u3', 'a4', 'u5']);
    expect(s.floorOrder, Int64(3));

    // A snapshot comes while a page is on its way: the page is not taken,
    // and asked again from the snapshot's oldest item.
    final late = link.older('pi-a', 's1');
    final first = ch.lastSend;
    expect(first.older.beforeOrder, Int64(3));
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(2), state: SessionState(run: 'r1', moreBefore: true, floorOrder: Int64(5), items: [user('u5', 5, 'five')]))));
    reply(Reply(clientSeq: first.clientSeq, older: OlderPage(run: 'r1', beforeOrder: Int64(3), items: [user('u1', 1, 'one')])));
    await Future<void>.delayed(Duration.zero);
    final again = ch.lastSend;
    expect(again.clientSeq, isNot(first.clientSeq));
    expect(again.older.beforeOrder, Int64(5));
    // A page that does not end where the list begins: asked again too.
    reply(Reply(clientSeq: again.clientSeq, older: OlderPage(run: 'r1', beforeOrder: Int64(4), items: [user('x', 2, 'x')])));
    await Future<void>.delayed(Duration.zero);
    final third = ch.lastSend;
    expect(third.clientSeq, isNot(again.clientSeq));
    reply(Reply(clientSeq: third.clientSeq, older: OlderPage(run: 'r1', beforeOrder: Int64(5), items: [user('u1', 1, 'one'), agent('a4', 4, 'four')])));
    expect(await late, isTrue);
    expect(ids(link.state('pi-a', 's1')), ['u1', 'a4', 'u5']);
    expect(link.hasOlder('pi-a', 's1'), isFalse);

    // A page from another run is not taken, nor asked again.
    link.state('pi-a', 's1')!.moreBefore = true;
    final sent = ch.sent.length;
    final other = link.older('pi-a', 's1');
    reply(Reply(clientSeq: ch.lastSend.clientSeq, older: OlderPage(run: 'r2', beforeOrder: Int64(1), items: [user('y', 0, 'y')])));
    expect(await other, isFalse);
    expect(ch.sent.length, sent + 1);
    expect(ids(link.state('pi-a', 's1')), ['u1', 'a4', 'u5']);
  });

  test('a command gets its reply by client_seq under a key of its own; a prompt sends its files ahead in parts', () async {
    final r = link.command('pi-a', 's1', SessionCommand(prompt: Prompt(text: 'hi')));
    final cmd = ch.lastSend;
    expect(cmd.ref.session, 's1');
    expect(cmd.command.idempotencyKey, hasLength(32));
    reply(Reply(clientSeq: cmd.clientSeq, command: SessionReply(accepted: Accepted(itemId: 'u9'))));
    expect((await r).accepted.itemId, 'u9');

    final data = Uint8List(uploadPart + 10);
    final p = link.prompt('pi-a', 's1', Prompt(text: 'look'), [(name: 'a.png', mediaType: 'image/png', data: data)]);
    for (var i = 0; i < 2; i++) {
      await Future<void>.delayed(Duration.zero);
      final up = ch.lastSend.command.upload;
      expect(up.offset, Int64(i * uploadPart));
      expect(up.last, i == 1);
      reply(Reply(clientSeq: ch.lastSend.clientSeq, command: SessionReply(accepted: Accepted())));
    }
    await Future<void>.delayed(Duration.zero);
    final sent = ch.lastSend.command.prompt;
    expect(sent.attachments.single.name, 'a.png');
    expect(sent.attachments.single.size, Int64(data.length));
    reply(Reply(clientSeq: ch.lastSend.clientSeq, command: SessionReply(accepted: Accepted())));
    expect((await p).hasAccepted(), isTrue);
  });

  test('a refused subscribe leaves the session unwatched; a closed channel fails what waits; a frame that does not parse faults it', () async {
    link.watch('pi-a', 's1');
    reply(Reply(clientSeq: ch.lastSend.clientSeq, rejected: Rejection(code: 8, message: 'too many')));
    await Future<void>.delayed(Duration.zero);
    link.watch('pi-a', 's1');
    expect(ch.lastSend.hasSubscribe(), isTrue, reason: 'asked again once refused');

    final r = link.command('pi-a', 's1', SessionCommand(prompt: Prompt(text: 'hi')));
    link.close();
    expect((await r).rejection.message, 'the channel closed');
    expect(link.state('pi-a', 's1'), isNull);

    link.receive(Uint8List.fromList([0xff, 0xff, 0xff]));
    expect(ch.faulted, isNotNull);
  });
}
