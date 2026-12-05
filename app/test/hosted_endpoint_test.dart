// The relay's host endpoints end to end: the Go relay in its hosted mode,
// the app's Dart as the account's phone, and a computer in TypeScript
// (extension/test/hosted-endpoint.ts) with pis connected directly, each
// the extension's Hosted, and a host endpoint: one connection with
// Hello.host_endpoint announcing other pis' sessions under the computer's
// key. The app here takes no host endpoints (hostEndpoints: false), as an
// older client:
// it opens a channel by the session's pi instance. It also opens one to
// each process on its own, to ask about a session just announced, so each
// check looks for the open to its own instance.
//
// The tests run in order, on one account and one computer: a session
// that a test leaves behind is the next one's to use or ignore. The relay
// keeps a closed computer connection's sessions for 10 s, and these tests
// wait that out.
//
// PIRC_TEST_RELAY, an origin such as wss://relay.example, runs them
// against that relay, which must take test attestations and open
// sign-ups, instead of one built from the tree; the test prints the
// account's ID.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';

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

const keep = Duration(seconds: 10);
const s1 = '0190aaaa-0000-7000-8000-000000000101';
const s2 = '0190aaaa-0000-7000-8000-000000000102';
const s3 = '0190aaaa-0000-7000-8000-000000000103';
const s4 = '0190aaaa-0000-7000-8000-000000000104';

void main() {
  final remote = Platform.environment['PIRC_TEST_RELAY'];
  if ((remote == null && !hasGo) || !hasNode) {
    test('host endpoints against the relay', () {}, skip: 'needs go and node on PATH');
    return;
  }
  late E2e e2e;
  HostedRelay? relay;
  late String origin;
  late Directory dir;
  late MainKeys main;
  late HostedAccount account;
  late TsComputer computer;
  final counter = MemoryCounter();

  setUpAll(() async {
    e2e = await E2e.load();
    final sodium = e2e.sodium;
    dir = Directory.systemTemp.createTempSync('pirc-hosted-endpoint-');
    if (remote == null) relay = await HostedRelay.start(dir);
    origin = remote ?? relay!.origin;
    main = MainKeys.fromSeed(sodium, _seed());
    final read = ReadKeys.fromSeed(sodium, Uint8List.fromList(_seed().reversed.toList()));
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

    computer = await TsComputer.start(origin, script: 'hosted-endpoint.ts');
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
    await computer.until((l) => l == 'joined');
  });

  tearDownAll(() {
    computer.kill();
    relay?.kill();
    dir.deleteSync(recursive: true);
  });

  // The app's Client over the account's sessions, and every frame the
  // relay sent the phone.
  ({Client client, HostedSessions sessions, HostedConnection conn, List<Frame> frames}) connect() {
    final frames = <Frame>[];
    late final Client client;
    late final HostedSessions sessions;
    final conn = HostedConnection(
      origin: account.origin,
      accountId: account.accountId,
      publicKey: main.signing.publicKey,
      sign: (m) async => main.sign(m),
      listCounter: () => account.newest.counter,
      onFrame: (f) {
        frames.add(f);
        sessions.onFrame(f);
      },
      onState: (s) => sessions.onState(s),
      minBackoff: const Duration(milliseconds: 50),
    );
    sessions = HostedSessions(e2e: e2e, account: account, main: main, sendRelay: conn.send, toClient: (f) => client.onFrame(f), relayState: (r) => client.onState(r), hostEndpoints: false);
    client = Client(send: sessions.fromClient, onEvent: (_) {}, publicKey: main.signing.publicKey);
    conn.start();
    addTearDown(() {
      sessions.dispose();
      conn.stop();
    });
    return (client: client, sessions: sessions, conn: conn, frames: frames);
  }

  Future<T> until<T>(String what, T? Function() find, {Duration timeout = const Duration(seconds: 20)}) async {
    final deadline = DateTime.now().add(timeout);
    for (;;) {
      final v = find();
      if (v != null) return v;
      if (DateTime.now().isAfter(deadline)) throw TimeoutException('waiting for $what; the computer said:\n${computer.lines.join('\n')}');
      await Future<void>.delayed(const Duration(milliseconds: 20));
    }
  }

  // The computer's lines from [from] on.
  Iterable<String> said(int from) => computer.lines.skip(from);
  Future<String> says(String what, bool Function(String l) ok, {int from = 0, Duration timeout = const Duration(seconds: 20)}) =>
      until(what, () => said(from).where(ok).firstOrNull, timeout: timeout);

  Iterable<SessionView> named(Client c, String name) => c.snapshot().sessions.where((s) => s.name == name);
  bool endedFor(List<Frame> frames, String session) => frames.any((f) => f.hasSessionEnded() && f.sessionEnded.session.sessionId == session);

  test('1. a direct pi: its session is listed, and a channel opens to it', () async {
    final c = connect();
    final from = computer.lines.length;
    computer.say('pi p1 $s1 one');
    await says('pi p1 ready', (l) => l == 'pi p1 ready', from: from);
    final s = await until('the session', () => named(c.client, 'one').firstOrNull);
    c.sessions.view(c.client.refOf(s.id)!, true);
    final whole = await until('the whole announcement', () => named(c.client, 'one').where((s) => s.hostname == 'build-box').firstOrNull);
    final reply = await c.client.ask(whole.id, v1.SessionMessage(listPastSessions: v1.ListPastSessions(requestId: 'r1')));
    expect(reply.error.message, 'echo listPastSessions');
    await says('the request', (l) => l == 'request p1 listPastSessions $s1', from: from);
  });

  test('2. a pi back within the keep keeps its session; one that quits loses it after the keep', () async {
    final c = connect();
    await until('the session', () => named(c.client, 'one').firstOrNull);
    var from = computer.lines.length;
    computer.say('pi-stop p1');
    await says('stopped', (l) => l == 'pi p1 stopped', from: from);
    final stopped = DateTime.now();
    computer.say('pi p1 $s1 one');
    await says('pi p1 ready', (l) => l == 'pi p1 ready', from: from);
    // Past the keep of the connection that closed.
    await Future<void>.delayed(keep + const Duration(seconds: 3) - DateTime.now().difference(stopped));
    expect(endedFor(c.frames, s1), isFalse, reason: 'the reconnected pi took its session from the keep');
    expect(named(c.client, 'one'), hasLength(1));

    from = computer.lines.length;
    computer.say('pi-stop p1');
    await says('stopped', (l) => l == 'pi p1 stopped', from: from);
    final quit = DateTime.now();
    await until('SessionEnded', () => endedFor(c.frames, s1) ? true : null, timeout: keep + const Duration(seconds: 10));
    final after = DateTime.now().difference(quit);
    expect(after, greaterThan(keep - const Duration(seconds: 1)), reason: 'ended after the keep, not at the close');
    expect(after, lessThan(keep + const Duration(seconds: 5)));
    await until('the session gone', () => named(c.client, 'one').isEmpty ? true : null);
  });

  test('3. a host endpoint announces two pis\' sessions, and the phone lists both', () async {
    final c = connect();
    final from = computer.lines.length;
    computer.say('endpoint e1 $s2@pa=two $s3@pb=three');
    await says('endpoint ready', (l) => l == 'endpoint ready', from: from);
    await until('both sessions', () => named(c.client, 'two').isNotEmpty && named(c.client, 'three').isNotEmpty ? true : null);
    expect(said(from).where((l) => l.startsWith('endpoint refused')), isEmpty);
  });

  test('4. the host endpoint restarts while the phone opens a channel: held, then delivered to the new one', () async {
    final c = connect();
    final two = await until('two', () => named(c.client, 'two').firstOrNull);
    await until('three', () => named(c.client, 'three').firstOrNull);
    var from = computer.lines.length;
    computer.say('endpoint-stop');
    await says('stopped', (l) => l == 'endpoint stopped', from: from);
    final stopped = DateTime.now();
    // The relay sees the close; the phone then opens a channel to pa.
    await Future<void>.delayed(const Duration(milliseconds: 500));
    c.sessions.view(c.client.refOf(two.id)!, true);
    await Future<void>.delayed(const Duration(seconds: 2));
    expect(said(from).where((l) => l.startsWith('open ')), isEmpty, reason: 'no endpoint to send it to: held');

    from = computer.lines.length;
    computer.say('endpoint e2 $s2@pa=two $s3@pb=three');
    await says('endpoint ready', (l) => l == 'endpoint ready', from: from);
    await says('the held open', (l) => l.startsWith('open ') && l.endsWith(' pa'), from: from);
    expect(DateTime.now().difference(stopped), lessThan(keep));
    // Past the old endpoint's keep: no session left the list.
    await Future<void>.delayed(keep + const Duration(seconds: 3) - DateTime.now().difference(stopped));
    expect(endedFor(c.frames, s2) || endedFor(c.frames, s3), isFalse);
    expect(named(c.client, 'two'), hasLength(1));
    expect(named(c.client, 'three'), hasLength(1));
  });

  test('5. an older client\'s open by a pi\'s instance reaches the host endpoint with requested_instance_id', () async {
    final c = connect();
    final three = await until('three', () => named(c.client, 'three').firstOrNull);
    final from = computer.lines.length;
    c.sessions.view(c.client.refOf(three.id)!, true);
    await says('the open for pb', (l) => l.startsWith('open ') && l.endsWith(' pb'), from: from);
  });

  test('6. take-over: a pi announced directly, then by the host endpoint, shows once and moves', () async {
    final c = connect();
    var from = computer.lines.length;
    computer.say('pi p9 $s4 four');
    await says('pi p9 ready', (l) => l == 'pi p9 ready', from: from);
    await until('four', () => named(c.client, 'four').firstOrNull);

    from = computer.lines.length;
    computer.say('endpoint-add $s4@p9=four');
    await says('announced', (l) => l == 'endpoint added $s4', from: from);
    // The pi then leaves its own connection, as one that moves to the host
    // endpoint does.
    computer.say('pi-stop p9');
    await says('stopped', (l) => l == 'pi p9 stopped', from: from);
    final stopped = DateTime.now();
    final four = await until('four', () => named(c.client, 'four').firstOrNull);
    c.sessions.view(c.client.refOf(four.id)!, true);
    // The pi's connection is gone: the open reaches the host endpoint only
    // if the session moved to it.
    await says('the open', (l) => l.startsWith('open ') && l.endsWith(' p9'), from: from);
    // Past the pi connection's keep: the session is the endpoint's, shown
    // once all along.
    await Future<void>.delayed(keep + const Duration(seconds: 3) - DateTime.now().difference(stopped));
    expect(endedFor(c.frames, s4), isFalse);
    expect(named(c.client, 'four'), hasLength(1));
    final listed = [
      for (final f in c.frames)
        if (f.hasSessionList()) ...f.sessionList.sessions.where((e) => e.session.sessionId == s4),
    ];
    expect(listed.length, lessThanOrEqualTo(1), reason: 'one entry for the session in each list');
  }, timeout: const Timeout(Duration(minutes: 2)));
}
