// A hosted account's sessions in the app (lib/hosted/sessions.dart) against
// the Go relay in its hosted mode, with a computer whose pis pircd carries
// (extension/test/hosted-pircd.ts): two pis, a session each, behind one
// host endpoint. The app opens one channel to pircd for both, watches the
// session on screen, which streams, while the other streams only once
// watched; a request reaches the pi that runs its session.
//
// PIRC_TEST_RELAY, an origin such as wss://relay.example, runs it against
// that relay, which must take test attestations and open sign-ups, instead
// of one built from the tree; the test prints the account's ID.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sodium/sodium_sumo.dart';

import 'package:pirc/core/client.dart';
import 'package:pirc/core/protocol.dart' as v1;
import 'package:pirc/core/view.dart';
import 'package:pirc/e2e/list.dart';
import 'package:pirc/gen/pirc/v1alpha2/relay.pb.dart';
import 'package:pirc/hosted/account.dart';
import 'package:pirc/hosted/connection.dart';
import 'package:pirc/hosted/join.dart';
import 'package:pirc/hosted/keys.dart';
import 'package:pirc/hosted/link.dart';
import 'package:pirc/hosted/sessions.dart';

import 'support/relay.dart';
import 'support/ts_computer.dart';

Uint8List _seed() => Uint8List.fromList(List.generate(32, (i) => (i * 7 + DateTime.now().microsecond) & 0xff));

void main() {
  final remote = Platform.environment['PIRC_TEST_RELAY'];
  if ((remote == null && !hasGo) || !hasNode) {
    test('host endpoints against the relay', () {}, skip: 'needs go and node on PATH');
    return;
  }
  late E2e e2e;
  late SodiumSumo sodium;
  HostedRelay? relay;
  late String origin;
  late Directory dir;
  late MainKeys main;
  late ReadKeys read;
  late HostedAccount account;
  late TsComputer computer;
  // pircd's instance, the computer's host endpoint.
  late String host;
  final counter = MemoryCounter();

  setUpAll(() async {
    e2e = await E2e.load();
    sodium = e2e.sodium;
    dir = Directory.systemTemp.createTempSync('pirc-hosted-pircd-');
    if (remote == null) relay = await HostedRelay.start(dir);
    origin = remote ?? relay!.origin;
    main = MainKeys.fromSeed(sodium, _seed());
    read = ReadKeys.fromSeed(sodium, Uint8List.fromList(_seed().reversed.toList()));
    final self = phoneDevice(main, read);
    final v1List = e2e.makeList(phone: main.signing, devices: [self], counter: Int64.ONE);
    final signup = await HostedLink.connect(origin: origin, publicKey: main.signing.publicKey, sign: (m) async => main.sign(m));
    signup.send(Frame(signUp: SignUp(requestId: 's', attestation: Attestation(test: [1]), list: v1List)));
    final up = await signup.frames.firstWhere((f) => f.hasSignedUp() || f.hasError()).timeout(const Duration(seconds: 10));
    expect(up.hasSignedUp(), isTrue, reason: up.error.message);
    await signup.close();
    // ignore: avoid_print
    print('account ${base64Url.encode(up.signedUp.accountId)} on $origin');
    account = await HostedAccount.create(e2e, MemoryValues(),
        origin: origin, accountId: Uint8List.fromList(up.signedUp.accountId), phoneKey: main.signing.publicKey, self: self, first: v1List, newest: v1List);

    // The computer joins: its code added by this phone, as part 7's screen does.
    computer = await TsComputer.start(origin, script: 'hosted-pircd.ts');
    final text = await computer.until((l) => l.startsWith('PIRC1'));
    final link = await HostedLink.connect(origin: origin, publicKey: main.signing.publicKey, sign: (m) async => main.sign(m), accountId: account.accountId);
    final frames = link.frames.asBroadcastStream();
    final phone = PhoneAccount(
      accountId: account.accountId,
      phone: self,
      signing: main.signing,
      channel: main.channel.secretKey,
      first: account.first,
      newest: account.newest.bytes,
      name: 'Pixel 9',
      counter: counter.next,
    );
    for (var i = 0;; i++) {
      final a = AddDevice(e2e: e2e, account: phone, frames: frames, send: link.send);
      try {
        await a.start(text);
        expect(await account.take(await a.confirm()), isA<TakenNewer>());
        break;
      } on JoinFailed catch (e) {
        if (!e.message.startsWith('no device shows') || i > 20) rethrow;
        await Future<void>.delayed(const Duration(milliseconds: 150));
      }
    }
    await link.close();
    host = (await computer.until((l) => l.startsWith('carried '))).substring('carried '.length);
  });

  tearDownAll(() {
    computer.kill();
    relay?.kill();
    dir.deleteSync(recursive: true);
  });

  // The app's Client over the account's sessions and a live connection.
  // With publish false, the phone gives the relay no version of the list.
  ({Client client, HostedSessions sessions, HostedConnection conn, List<ViewEvent> events}) connect({bool publish = true}) {
    final events = <ViewEvent>[];
    late final Client client;
    late final HostedSessions sessions;
    final conn = HostedConnection(
      origin: account.origin,
      accountId: account.accountId,
      publicKey: main.signing.publicKey,
      sign: (m) async => main.sign(m),
      listCounter: () => account.newest.counter,
      onFrame: (f) => sessions.onFrame(f),
      onState: (s) => sessions.onState(s),
      minBackoff: const Duration(milliseconds: 50),
    );
    sessions = HostedSessions(e2e: e2e, account: account, main: main, sendRelay: (f) => (publish || !f.hasPublishList()) && conn.send(f), toClient: (f) => client.onFrame(f), relayState: (r) => client.onState(r), onReady: (ref) => client.catchUp(ref), onResync: (ref) => client.resync(ref));
    client = Client(send: sessions.fromClient, onEvent: events.add, publicKey: main.signing.publicKey);
    conn.start();
    return (client: client, sessions: sessions, conn: conn, events: events);
  }

  Future<T> until<T>(String what, T? Function() find, {Duration timeout = const Duration(seconds: 15)}) async {
    final deadline = DateTime.now().add(timeout);
    for (;;) {
      final v = find();
      if (v != null) return v;
      if (DateTime.now().isAfter(deadline)) throw TimeoutException('waiting for $what');
      await Future<void>.delayed(const Duration(milliseconds: 20));
    }
  }

  String texts(List<ViewEvent> events, String id) => events.whereType<ChatDelta>().where((e) => e.id == id).map((e) => e.text).join('|');

  test('one channel to pircd: both pis\' sessions, the one on screen streams, the other once watched', () async {
    final c = connect();
    addTearDown(() {
      c.sessions.dispose();
      c.conn.stop();
    });
    final a = await until('s-a', () => c.client.snapshot().sessions.where((s) => s.name == 'first').firstOrNull);
    final b = await until('s-b', () => c.client.snapshot().sessions.where((s) => s.name == 'second').firstOrNull);
    expect(c.client.refOf(a.id)!.instanceId, 'pi-a');
    expect(c.client.refOf(b.id)!.instanceId, 'pi-b');
    expect(c.client.refOf(a.id)!.hostKey, c.client.refOf(b.id)!.hostKey);

    // On screen: one channel, to pircd, which watches s-a and asks its history.
    c.sessions.view(c.client.refOf(a.id)!, true);
    await computer.until((l) => l == 'request pi-a s-a historyRequest');
    await until('both whole announcements', () => c.client.snapshot().sessions.where((s) => s.hostname == 'build-box').length == 2 ? true : null);
    computer.say('broadcast pi-a s-a hello');
    computer.say('broadcast pi-b s-b unseen');
    await until('s-a streams', () => texts(c.events, a.id) == 'hello' ? true : null);
    await Future<void>.delayed(const Duration(milliseconds: 500));
    expect(texts(c.events, b.id), isEmpty, reason: 's-b is not watched');
    expect(computer.lines.where((l) => l.startsWith('request pi-b')), isEmpty, reason: "s-b's history waits for a watch");
    // Its latest message for the list all the same: the host announced it.
    final listed = c.client.snapshot().sessions.firstWhere((s) => s.id == b.id);
    expect([listed.last?.who, listed.last?.text, listed.last?.at], ['assistant', 'It builds.', 1800000000000]);
    expect(c.client.snapshot().sessions.firstWhere((s) => s.id == a.id).last, isNull, reason: 'a host that says none: none until its history comes');

    // s-b on screen: watched on the same channel, its history asked, and it streams.
    c.sessions.view(c.client.refOf(b.id)!, true);
    await computer.until((l) => l == 'request pi-b s-b historyRequest');
    computer.say('broadcast pi-b s-b now');
    await until('s-b streams', () => texts(c.events, b.id).endsWith('now') ? true : null);

    // A request names its pi, and that pi answers it.
    final reply = await c.client.ask(b.id, v1.SessionMessage(listPastSessions: v1.ListPastSessions(requestId: 'r1')));
    expect(reply.error.message, 'echo listPastSessions');
    expect(computer.lines.where((l) => l == 'request pi-b s-b listPastSessions'), hasLength(1));
    expect(computer.lines.where((l) => l.startsWith('request pi-a') && l.endsWith('listPastSessions')), isEmpty);
    expect(host, isNotEmpty);

    // pircd's own launcher, under its instance: a launch reaches pircd,
    // which answers it itself (the stand-in pis never said how pi runs).
    final l = await until('the launcher', () => c.client.snapshot().sessions.where((s) => s.startsAgents == true).firstOrNull);
    expect(c.client.refOf(l.id)!.instanceId, host);
    expect(c.client.refOf(l.id)!.sessionId, 'pircd-$host');
    final launched = await c.client.ask(l.id, v1.SessionMessage(launch: v1.Launch(requestId: 'l1', cwd: '/tmp')));
    expect(launched.error.message, contains('no pi has run here since pircd started'));

    // The connection goes and comes again: the chats still on screen are
    // watched on the new channel, and stream.
    c.conn.stop();
    await until('stopped', () => c.client.snapshot().relay.state == 'stopped' ? true : null);
    final from = computer.lines.length;
    c.conn.start();
    await until('watched again', () => computer.lines.skip(from).where((l) => l == 'request pi-a s-a historyRequest').firstOrNull);
    await Future<void>.delayed(const Duration(milliseconds: 300));
    computer.say('broadcast pi-a s-a again');
    await until('s-a streams again', () => texts(c.events, a.id).endsWith('again') ? true : null);
  });
}
