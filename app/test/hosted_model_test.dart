// A hosted account's sessions in the app (lib/hosted/sessions.dart) with
// the session protocol v2 on (HostedSessions.model), against the Go relay in
// its hosted mode and a computer whose agent pircd serves on v2
// (extension/test/hosted-model.ts). The session on screen is subscribed
// through the app's link (lib/hosted/model_link.dart) and held: the
// entries before those held page in, a prompt is answered, a request is shown and
// answered (shown as today's question on the session's view), off screen
// then back it is whole again, and a rewind moves
// what is shown back to an entry held.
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
import 'package:pirc/core/session_state.dart';
import 'package:pirc/core/view.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart' as m;
import 'package:pirc/e2e/list.dart';
import 'package:pirc/gen/pirc/v1alpha2/relay.pb.dart';
import 'package:pirc/hosted/account.dart';
import 'package:pirc/hosted/connection.dart';
import 'package:pirc/hosted/copies.dart';
import 'package:pirc/hosted/join.dart';
import 'package:pirc/hosted/keys.dart';
import 'package:pirc/hosted/link.dart';
import 'package:pirc/hosted/model_chat.dart';
import 'package:pirc/hosted/sessions.dart';

import 'support/relay.dart';
import 'support/ts_computer.dart';

// The text of the agent's message in a row of the conversation shown
// (negative: from the end).
String? text(m.SessionState s, int at) {
  final r = rows(s).rows;
  final i = at < 0 ? r.length + at : at;
  return i < 0 || i >= r.length ? null : r[i].entry.agent.blocks.firstOrNull?.text;
}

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
  final counter = MemoryCounter();

  setUpAll(() async {
    e2e = await E2e.load();
    sodium = e2e.sodium;
    dir = Directory.systemTemp.createTempSync('pirc-hosted-model-');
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
    computer = await TsComputer.start(origin, script: 'hosted-model.ts');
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
    await computer.until((l) => l == 'ready');
  });

  tearDownAll(() {
    computer.kill();
    relay?.kill();
    dir.deleteSync(recursive: true);
  });

  Future<T> until<T>(String what, T? Function() find, {Duration timeout = const Duration(seconds: 15)}) async {
    final deadline = DateTime.now().add(timeout);
    for (;;) {
      final v = find();
      if (v != null) return v;
      if (DateTime.now().isAfter(deadline)) throw TimeoutException('waiting for $what');
      await Future<void>.delayed(const Duration(milliseconds: 20));
    }
  }

  test('a v2 session on screen: held, the entries before paged in, a prompt and a request answered, back whole after off screen', () async {
    final events = <ViewEvent>[];
    late final Client client;
    late final ModelChats chats;
    late final HostedSessions sessions;
    final changed = <String?>[];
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
    sessions = HostedSessions(
      e2e: e2e,
      account: account,
      main: main,
      sendRelay: conn.send,
      toClient: (f) => client.onFrame(f),
      relayState: (r) => client.onState(r),
      model: true,
      onModel: (hostKey, link, instance, session) {
        changed.add(session);
        chats.changed(hostKey, link, instance, session);
      },
    );
    client = Client(send: sessions.fromClient, onEvent: events.add, publicKey: main.signing.publicKey);
    chats = ModelChats(client, wait: Duration.zero);
    conn.start();
    addTearDown(() {
      sessions.dispose();
      conn.stop();
    });

    // Listed by the relay, as every session is; on screen, its channel speaks v2.
    final a = await until('s-a listed', () => client.snapshot().sessions.where((s) => client.refOf(s.id)?.sessionId == 's-a').firstOrNull);
    final ref = client.refOf(a.id)!;
    sessions.view(ref, true);
    final link = await until('the link', () => sessions.modelOf(ref));
    await until('s-a whole', () => link.current('pi-a', 's-a') ? true : null);
    var s = link.state('pi-a', 's-a')!;
    expect(s.info.title, 'first');
    expect(text(s, -1), 'latest');
    expect(rows(s).rows.length, lessThan(401), reason: 'a snapshot of the latest entries');
    expect(link.hasOlder('pi-a', 's-a'), isTrue);
    // The chat the screens read: from the state, with entries before it
    // paged in up to today's history limit, and more before those.
    final chat = await until('the chat', () => (client.chat(a.id)?.items.length ?? 0) >= historyLimit ? client.chat(a.id) : null);
    expect((chat.items.last as AssistantItem).blocks.single.text, 'latest');
    expect(chat.truncated, isTrue);
    expect(chat.loading, isFalse);

    // The entries before, a page at a time, until the first.
    while (link.hasOlder('pi-a', 's-a')) {
      expect(await link.older('pi-a', 's-a'), isTrue);
    }
    s = link.state('pi-a', 's-a')!;
    expect(rows(s).rows.length, 401);
    expect(text(s, 0), 'old 0');

    // A prompt: the agent's items stream in as changes.
    final r = await link.command('pi-a', 's-a', m.SessionCommand(prompt: m.Prompt(text: 'hi')));
    expect(r.hasAccepted(), isTrue, reason: r.rejection.message);
    await computer.until((l) => l == 'prompt hi');
    await until('the echo', () => text(link.state('pi-a', 's-a')!, -1) == 'echo hi' ? true : null);
    expect(changed, contains('s-a'));

    // A prompt as the chat screen sends it, in today's protocol: carried out
    // through the link, and the chat shows it as that request's.
    final asked = await client.ask(a.id, v1.SessionMessage(prompt: v1.Prompt(requestId: 'p1', text: 'from screen')));
    expect(asked.hasAccepted(), isTrue, reason: asked.error.message);
    await computer.until((l) => l == 'prompt from screen');
    await until('the screen\'s echo', () => client.chat(a.id)!.items.whereType<AssistantItem>().lastOrNull?.blocks.firstOrNull?.text == 'echo from screen' ? true : null);
    expect(client.chat(a.id)!.items.whereType<UserItem>().last.requestId, 'p1');

    // A request, shown and answered.
    computer.say('ask Run make?');
    final q = await until('the request', () => link.state('pi-a', 's-a')!.requests.firstOrNull);
    expect(q.title, 'Run make?');
    // On the session's view as today's question, by id and revision, for
    // the chat's card and the list's line: no announcement says it.
    final shown = await until('the question on the view', () => client.snapshot().sessions.where((x) => x.id == a.id).firstOrNull?.questions?.firstOrNull);
    expect([shown.id, shown.kind, shown.title, shown.options, shown.answerable], ['${q.id}#${q.revision}', 'select', 'Run make?', ['Yes', 'No'], true]);
    final ans = await link.command('pi-a', 's-a', m.SessionCommand(answer: m.Answer(requestId: q.id, revision: q.revision, optionId: 'yes')));
    expect(ans.hasRejection(), isFalse, reason: ans.rejection.message);
    await computer.until((l) => l == 'answer Run make? yes');

    // Asked again, and answered as the screen answers: today's question id
    // and the option's place.
    computer.say('ask Run tests?');
    final q2 = await until('the second request', () => link.state('pi-a', 's-a')!.requests.where((x) => x.title == 'Run tests?').firstOrNull);
    final ans2 = await client.ask(a.id, v1.SessionMessage(answer: v1.Answer(requestId: 'a2', questionId: '${q2.id}#${q2.revision}', option: 1)));
    expect(ans2.hasAccepted(), isTrue, reason: ans2.error.message);
    await computer.until((l) => l == 'answer Run tests? no');

    // A background shell beside it, in the chat the screens read, and
    // stopped as the screen stops it.
    computer.say('shell npm test');
    final shell = await until('the shell', () => client.chat(a.id)!.children.firstOrNull);
    expect([shell.id, shell.kind, shell.title, shell.running, shell.canStop], ['sh1', 3, 'npm test', true, true]);
    expect(await client.stopChildOf(a.id, 'sh1'), isNull);
    await computer.until((l) => l == 'stop sh1');
    await until('stopped', () => client.chat(a.id)!.children.isEmpty ? true : null);

    // The computer's agents, for the New agent sheet; a launch of one it
    // does not have comes back with its reason.
    expect(client.agentsHere(a.id).map((x) => x.id), isNotEmpty);
    final no = await client.launchOn(a.id, 'nobody', '/tmp', 'x');
    expect(no.launchId, isNull);
    expect(no.error, 'no agent nobody on this computer');

    // Off screen and others looked at: still watched among the recent; then
    // unwatched, shown from its info; back on screen, whole again with what
    // came meanwhile.
    link.unwatch('pi-a', 's-a');
    expect(rows(link.state('pi-a', 's-a')!).rows, isEmpty);
    computer.say('say while away');
    await Future<void>.delayed(const Duration(milliseconds: 300));
    link.watch('pi-a', 's-a');
    await until('whole again', () => link.current('pi-a', 's-a') && text(link.state('pi-a', 's-a')!, -1) == 'while away' ? true : null);
    expect(rows(link.state('pi-a', 's-a')!).rows.where((r) => r.entry.agent.blocks.firstOrNull?.text == 'echo hi'), hasLength(1));
    expect(events.whereType<ChatDelta>(), isEmpty, reason: "nothing of it reaches today's Client");

    // A rewind: the leaf moves back to an entry held, nothing fetched.
    computer.say('move i100');
    await until('the rewind', () => text(link.state('pi-a', 's-a')!, -1) == 'old 99' ? true : null);
    expect(rows(link.state('pi-a', 's-a')!).rows, hasLength(100));
    expect(link.hasOlder('pi-a', 's-a'), isFalse);
  });

  test('after a relay restart, a session watched off screen is watched again: its question answerable without its chat opened', () async {
    if (relay == null) return markTestSkipped('restarts the relay built here');
    late final Client client;
    late final ModelChats chats;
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
    sessions = HostedSessions(
      e2e: e2e,
      account: account,
      main: main,
      sendRelay: conn.send,
      toClient: (f) => client.onFrame(f),
      relayState: (r) => client.onState(r),
      model: true,
      onModel: (hostKey, link, instance, session) => chats.changed(hostKey, link, instance, session),
    );
    client = Client(send: sessions.fromClient, onEvent: (_) {}, publicKey: main.signing.publicKey);
    chats = ModelChats(client, wait: Duration.zero);
    conn.start();
    addTearDown(() {
      sessions.dispose();
      conn.stop();
    });

    // Looked at, then left: off screen, still watched among the recent.
    final a = await until('s-a listed', () => client.snapshot().sessions.where((s) => client.refOf(s.id)?.sessionId == 's-a').firstOrNull);
    final ref = client.refOf(a.id)!;
    sessions.view(ref, true);
    final link = await until('the link', () => sessions.modelOf(ref));
    await until('s-a whole', () => link.current('pi-a', 's-a') ? true : null);
    sessions.view(ref, false);
    computer.say('ask Deploy now?');
    QuestionView? asked() => client.snapshot().sessions.where((x) => x.id == a.id).firstOrNull?.questions?.where((q) => q.title == 'Deploy now?').firstOrNull;
    await until('the question, answerable', () => asked()?.answerable == true ? true : null);

    // The relay restarts: the channel opens again on a new link, which
    // lists its sessions after the watches are sent.
    await relay!.restart();
    final again = await until('a new link', () {
      final l = sessions.modelOf(ref);
      return l != null && !identical(l, link) ? l : null;
    }, timeout: const Duration(seconds: 30));
    await until('s-a whole again, off screen', () => again.current('pi-a', 's-a') ? true : null, timeout: const Duration(seconds: 30));
    expect(asked()?.answerable, isTrue, reason: 'its row answers it without the chat opened');
    final q = again.state('pi-a', 's-a')!.requests.firstWhere((r) => r.title == 'Deploy now?');
    final ans = await again.command('pi-a', 's-a', m.SessionCommand(answer: m.Answer(requestId: q.id, revision: q.revision, optionId: 'yes')));
    expect(ans.hasRejection(), isFalse, reason: ans.rejection.message);
    await computer.until((l) => l == 'answer Deploy now? yes');
  }, timeout: const Timeout(Duration(minutes: 2)));

  test('after a relay restart, a chat on screen comes back with only what it missed: subscribed from its position, not whole, never blank', () async {
    if (relay == null) return markTestSkipped('restarts the relay built here');
    late final Client client;
    late final ModelChats chats;
    late final HostedSessions sessions;
    String? shownId;
    var blank = false;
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
    sessions = HostedSessions(
      e2e: e2e,
      account: account,
      main: main,
      sendRelay: conn.send,
      toClient: (f) => client.onFrame(f),
      relayState: (r) => client.onState(r),
      model: true,
      onModel: (hostKey, link, instance, session) => chats.changed(hostKey, link, instance, session),
    );
    client = Client(
        send: sessions.fromClient,
        onEvent: (_) {
          final id = shownId;
          if (id == null) return;
          // Once shown, the chat never goes empty while it comes back.
          if (client.chat(id)?.items.isEmpty ?? false) blank = true;
        },
        publicKey: main.signing.publicKey);
    chats = ModelChats(client, wait: Duration.zero);
    conn.start();
    addTearDown(() {
      sessions.dispose();
      conn.stop();
    });

    final a = await until('s-a listed', () => client.snapshot().sessions.where((s) => client.refOf(s.id)?.sessionId == 's-a').firstOrNull);
    final ref = client.refOf(a.id)!;
    sessions.view(ref, true);
    final link = await until('the link', () => sessions.modelOf(ref));
    await until('s-a whole', () => link.current('pi-a', 's-a') ? true : null);
    await until('its chat', () => (client.chat(a.id)?.items.isNotEmpty ?? false) ? true : null);
    shownId = a.id;

    await relay!.restart();
    final again = await until('a new link', () {
      final l = sessions.modelOf(ref);
      return l != null && !identical(l, link) ? l : null;
    }, timeout: const Duration(seconds: 30));
    await until('s-a listed again', () => again.listed && again.current('pi-a', 's-a') ? true : null, timeout: const Duration(seconds: 30));
    computer.say('ask Still there?');
    await until('what came after, applied', () => again.state('pi-a', 's-a')!.requests.any((r) => r.title == 'Still there?') ? true : null);
    expect(again.wholes, 0, reason: 'pircd kept running: only what was missed, no snapshot');
    expect(blank, isFalse, reason: 'the chat shown stayed while the channel came back');
  }, timeout: const Timeout(Duration(minutes: 2)));

  test('the app closed and opened again: a chat comes back from the copy kept on the phone, with only what it missed', () async {
    final copies = MemoryKeptCopies();
    Future<(Client, HostedSessions, HostedConnection)> open() async {
      late final Client client;
      late final ModelChats chats;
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
      sessions = HostedSessions(
        e2e: e2e,
        account: account,
        main: main,
        sendRelay: conn.send,
        toClient: (f) => client.onFrame(f),
        relayState: (r) => client.onState(r),
        model: true,
        copies: copies,
        onModel: (hostKey, link, instance, session) => chats.changed(hostKey, link, instance, session),
      );
      client = Client(send: sessions.fromClient, onEvent: (_) {}, publicKey: main.signing.publicKey);
      chats = ModelChats(client, wait: Duration.zero);
      conn.start();
      return (client, sessions, conn);
    }

    final (client, sessions, conn) = await open();
    final a = await until('s-a listed', () => client.snapshot().sessions.where((s) => client.refOf(s.id)?.sessionId == 's-a').firstOrNull);
    final ref = client.refOf(a.id)!;
    sessions.view(ref, true);
    final link = await until('the link', () => sessions.modelOf(ref));
    await until('s-a whole', () => link.current('pi-a', 's-a') ? true : null);
    // Sent away: the connection stops, and the copies are written.
    conn.stop();
    await until('the copies kept', () => copies.kept.isNotEmpty ? true : null);
    sessions.dispose();

    final (client2, sessions2, conn2) = await open();
    addTearDown(() {
      sessions2.dispose();
      conn2.stop();
    });
    final a2 = await until('s-a listed again', () => client2.snapshot().sessions.where((s) => client2.refOf(s.id)?.sessionId == 's-a').firstOrNull);
    final ref2 = client2.refOf(a2.id)!;
    sessions2.view(ref2, true);
    final again = await until('a new link', () => sessions2.modelOf(ref2));
    await until('s-a shown', () => again.listed && again.current('pi-a', 's-a') ? true : null, timeout: const Duration(seconds: 30));
    computer.say('ask Back again?');
    await until('what came after, applied', () => again.state('pi-a', 's-a')!.requests.any((r) => r.title == 'Back again?') ? true : null);
    expect(again.wholes, 0, reason: 'pircd kept running: only what was missed, no snapshot');
  }, timeout: const Timeout(Duration(minutes: 2)));

  test('after pircd restarts and the agent comes back to it later, a session watched off screen is watched again', () async {
    late final Client client;
    late final ModelChats chats;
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
    sessions = HostedSessions(
      e2e: e2e,
      account: account,
      main: main,
      sendRelay: conn.send,
      toClient: (f) => client.onFrame(f),
      relayState: (r) => client.onState(r),
      model: true,
      onModel: (hostKey, link, instance, session) => chats.changed(hostKey, link, instance, session),
    );
    client = Client(send: sessions.fromClient, onEvent: (_) {}, publicKey: main.signing.publicKey);
    chats = ModelChats(client, wait: Duration.zero);
    conn.start();
    addTearDown(() {
      sessions.dispose();
      conn.stop();
    });

    final a = await until('s-a listed', () => client.snapshot().sessions.where((s) => client.refOf(s.id)?.sessionId == 's-a').firstOrNull);
    final ref = client.refOf(a.id)!;
    sessions.view(ref, true);
    final link = await until('the link', () => sessions.modelOf(ref));
    await until('s-a whole', () => link.current('pi-a', 's-a') ? true : null);
    sessions.view(ref, false);

    // pircd hands over: the new one lists its sessions before the agent
    // is back with s-a.
    computer.say('restart 3000');
    await computer.until((l) => l == 'reconnected', timeout: const Duration(seconds: 30));
    final again = await until('s-a whole again, off screen', () {
      final l = sessions.modelOf(ref);
      return l != null && l.current('pi-a', 's-a') ? l : null;
    }, timeout: const Duration(seconds: 30));
    computer.say('ask Ship it?');
    QuestionView? asked() => client.snapshot().sessions.where((x) => x.id == a.id).firstOrNull?.questions?.where((q) => q.title == 'Ship it?').firstOrNull;
    await until('the question, answerable from its row', () => asked()?.answerable == true ? true : null);
    final q = again.state('pi-a', 's-a')!.requests.firstWhere((r) => r.title == 'Ship it?');
    final ans = await again.command('pi-a', 's-a', m.SessionCommand(answer: m.Answer(requestId: q.id, revision: q.revision, optionId: 'yes')));
    expect(ans.hasRejection(), isFalse, reason: ans.rejection.message);
    await computer.until((l) => l == 'answer Ship it? yes');

    // A message sent to it off screen: pi's copy comes back with its
    // request ID, which settles it, never "Not sent".
    await client.ask(a.id, v1.SessionMessage(prompt: v1.Prompt(requestId: 'after', text: 'after the restart')));
    await computer.until((l) => l == 'prompt after the restart');
    await until('pi\'s copy, in the chat off screen', () => client.chat(a.id)?.items.whereType<UserItem>().where((u) => u.requestId == 'after').firstOrNull);
  }, timeout: const Timeout(Duration(minutes: 2)));

  test('after pircd restarts and the agent comes back to it later, a session on screen is watched again: a message sent to it shows pi\'s copy and its reply', () async {
    late final Client client;
    late final ModelChats chats;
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
    sessions = HostedSessions(
      e2e: e2e,
      account: account,
      main: main,
      sendRelay: conn.send,
      toClient: (f) => client.onFrame(f),
      relayState: (r) => client.onState(r),
      model: true,
      onModel: (hostKey, link, instance, session) => chats.changed(hostKey, link, instance, session),
    );
    client = Client(send: sessions.fromClient, onEvent: (_) {}, publicKey: main.signing.publicKey);
    chats = ModelChats(client, wait: Duration.zero);
    conn.start();
    addTearDown(() {
      sessions.dispose();
      conn.stop();
    });

    final a = await until('s-a listed', () => client.snapshot().sessions.where((s) => client.refOf(s.id)?.sessionId == 's-a').firstOrNull);
    final ref = client.refOf(a.id)!;
    sessions.view(ref, true);
    final link = await until('the link', () => sessions.modelOf(ref));
    await until('s-a whole', () => link.current('pi-a', 's-a') ? true : null);

    // pircd hands over: the new one lists its sessions before the agent
    // is back with s-a.
    computer.say('restart 3000');
    await computer.until((l) => l == 'reconnected', timeout: const Duration(seconds: 30));
    await until('s-a whole again, on screen', () {
      final l = sessions.modelOf(ref);
      return l != null && l.current('pi-a', 's-a') ? l : null;
    }, timeout: const Duration(seconds: 30));
    // A message sent to it: pi's copy comes back with its
    // request ID, which settles it, never "Not sent".
    await client.ask(a.id, v1.SessionMessage(prompt: v1.Prompt(requestId: 'after', text: 'after the restart')));
    await computer.until((l) => l == 'prompt after the restart');
    await until('pi\'s copy, in the chat', () => client.chat(a.id)?.items.whereType<UserItem>().where((u) => u.requestId == 'after').firstOrNull);
    await until('its reply', () => client.chat(a.id)?.items.whereType<AssistantItem>().where((x) => x.blocks.any((b) => b.text.contains('echo after the restart'))).firstOrNull);
  }, timeout: const Timeout(Duration(minutes: 2)));

  test('a request sent before the channel opens: held, then carried over v2 once its session is listed', () async {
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
    sessions = HostedSessions(
      e2e: e2e,
      account: account,
      main: main,
      sendRelay: conn.send,
      toClient: (f) => client.onFrame(f),
      relayState: (r) => client.onState(r),
      model: true,
    );
    client = Client(send: sessions.fromClient, onEvent: (_) {}, publicKey: main.signing.publicKey);
    conn.start();
    addTearDown(() {
      sessions.dispose();
      conn.stop();
    });

    // Listed by the relay, no channel open: the prompt is held, opens the
    // channel, which speaks v2, and goes once the link lists its session.
    final a = await until('s-a listed', () => client.snapshot().sessions.where((s) => client.refOf(s.id)?.sessionId == 's-a').firstOrNull);
    final asked = await client.ask(a.id, v1.SessionMessage(prompt: v1.Prompt(requestId: 'h1', text: 'held')));
    expect(asked.hasAccepted(), isTrue, reason: asked.error.message);
    await computer.until((l) => l == 'prompt held');
    expect(sessions.modelOf(client.refOf(a.id)!), isNotNull, reason: 'carried over v2');
  });

  test('a typed folder asked of the computer\'s own entry, which the link never lists as a session, is answered', () async {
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
    sessions = HostedSessions(
      e2e: e2e,
      account: account,
      main: main,
      sendRelay: conn.send,
      toClient: (f) => client.onFrame(f),
      relayState: (r) => client.onState(r),
      model: true,
    );
    client = Client(send: sessions.fromClient, onEvent: (_) {}, publicKey: main.signing.publicKey);
    conn.start();
    addTearDown(() {
      sessions.dispose();
      conn.stop();
    });

    final c = await until('computer listed', () => client.snapshot().sessions.where((s) => s.startsAgents == true).firstOrNull);
    final home = Platform.environment['HOME']!;
    final ok = await client.ask(c.id, v1.SessionMessage(checkFolder: v1.CheckFolder(requestId: 'f1', path: home))).timeout(const Duration(seconds: 10));
    expect(ok.hasAccepted(), isTrue, reason: ok.error.message);
    final no = await client.ask(c.id, v1.SessionMessage(checkFolder: v1.CheckFolder(requestId: 'f2', path: '$home/no-such-folder-here'))).timeout(const Duration(seconds: 10));
    expect(no.hasError(), isTrue);
  });

  test('the list shows each session\'s agent before any chat is opened: the computer\'s channel opens to learn it', () async {
    late final Client client;
    late final ModelChats chats;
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
    sessions = HostedSessions(
      e2e: e2e,
      account: account,
      main: main,
      sendRelay: conn.send,
      toClient: (f) => client.onFrame(f),
      relayState: (r) => client.onState(r),
      model: true,
      onModel: (hostKey, link, instance, session) => chats.changed(hostKey, link, instance, session),
    );
    client = Client(send: sessions.fromClient, onEvent: (_) {}, publicKey: main.signing.publicKey);
    chats = ModelChats(client, wait: Duration.zero);
    conn.start();
    addTearDown(() {
      chats.dispose();
      sessions.dispose();
      conn.stop();
    });

    // Nothing viewed, nothing asked: the row has its agent all the same.
    final a = await until('s-a listed with its agent', () => client.snapshot().sessions.where((s) => client.refOf(s.id)?.sessionId == 's-a' && s.agent != null).firstOrNull);
    expect(a.agent, 'stand-in');
    expect(a.agentName, 'Stand-in');
  });
}
