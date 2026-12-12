// The app on a computer whose sessions pircd serves on the session protocol
// v2 (PircApp.model), against the Go relay in its hosted mode and the
// stand-in computer of extension/test/hosted-model.ts: the session opened
// from the list shows its chat from the link's state (hosted/model_chat.dart),
// and a prompt typed in the composer reaches the agent, whose reply shows.
import 'dart:io';

import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/app/app.dart';
import 'package:pirc/app/model.dart';
import 'package:pirc/core/view.dart';
import 'package:pirc/e2e/list.dart';
import 'package:pirc/gen/pirc/v1alpha2/relay.pb.dart';
import 'package:pirc/hosted/account.dart';
import 'package:pirc/hosted/join.dart';
import 'package:pirc/hosted/link.dart';
import 'package:pirc/hosted/setup.dart';
import 'package:pirc/keys/key_store.dart';
import 'package:pirc/ui/chat_screen.dart';
import 'package:pirc/ui/hosted_start_screen.dart';
import 'package:pirc/ui/sessions_screen.dart';

import 'support/relay.dart';
import 'support/ts_computer.dart';

Future<Attestation> testAttest(String origin, Uint8List nonce, Uint8List key) async => Attestation(test: [1]);

void main() {
  late Directory dir;
  late HostedRelay relay;
  late E2e e2e;
  final ready = hasGo && hasNode;

  setUpAll(() async {
    if (!ready) return;
    e2e = await E2e.load();
    dir = await Directory.systemTemp.createTemp('pirc-hosted-app-');
    relay = await HostedRelay.start(dir);
  });
  tearDownAll(() async {
    if (!ready) return;
    relay.kill();
    await dir.delete(recursive: true);
  });

  Future<void> until(WidgetTester tester, bool Function() done, {int tries = 150}) async {
    for (var i = 0; i < tries && !done(); i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  String shown(WidgetTester tester) => tester.widgetList<Text>(find.byType(Text)).map((t) => t.data ?? t.textSpan?.toPlainText() ?? '').join(' | ');

  PircModel model(WidgetTester tester) => tester.widget<SessionsScreen>(find.byType(SessionsScreen)).model;

  // Adds the computer to the account, as the account's phone, from its
  // keys kept in store.
  Future<void> addComputer(KeyStore store, MemoryPrefs prefs, TsComputer computer) async {
    final text = await computer.until((l) => l.startsWith('PIRC1'));
    final relayKey = (await prefs.relay())!;
    final open = (await openAccount(e2e: e2e, store: store, values: prefs, relay: relayKey))!;
    final a = open.account;
    final link = await HostedLink.connect(origin: a.origin, publicKey: open.main.signing.publicKey, sign: (m) async => open.main.sign(m), accountId: a.accountId);
    final frames = link.frames.asBroadcastStream();
    final phone = PhoneAccount(
      accountId: a.accountId,
      phone: a.self,
      signing: open.main.signing,
      channel: open.main.channel.secretKey,
      first: a.first,
      newest: a.newest.bytes,
      name: 'Pixel 9',
      counter: MemoryCounter().next,
    );
    try {
      for (var i = 0;; i++) {
        final add = AddDevice(e2e: e2e, account: phone, frames: frames, send: link.send);
        try {
          await add.start(text);
          await a.take(await add.confirm());
          return;
        } on JoinFailed catch (e) {
          if (!e.message.startsWith('no device shows') || i > 20) rethrow;
          await Future<void>.delayed(const Duration(milliseconds: 150));
        }
      }
    } finally {
      await link.close();
      open.dispose();
    }
  }

  testWidgets('a v2 session opened from the list: its chat from the state, a prompt from the composer answered', (tester) async {
    final store = MemoryKeyStore();
    final prefs = MemoryPrefs();
    await tester.pumpWidget(PircApp(store: store, prefs: prefs, protect: false, hosted: relay.origin, attest: testAttest, model: true));
    await tester.pump();
    expect(find.byType(HostedStartScreen), findsOneWidget);
    await tester.tap(find.text('Sign up'));
    await until(tester, () => find.byType(SessionsScreen).evaluate().isNotEmpty && model(tester).relay.state == 'ready');
    expect(model(tester).relay.state, 'ready', reason: shown(tester));

    final computer = (await tester.runAsync(() => TsComputer.start(relay.origin, script: 'hosted-model.ts')))!;
    addTearDown(computer.kill);
    await tester.runAsync(() => addComputer(store, prefs, computer));
    await tester.runAsync(() => computer.until((l) => l == 'ready'));
    String? id() => model(tester).sessions.where((s) => model(tester).client.refOf(s.id)?.sessionId == 's-a').firstOrNull?.id;
    await until(tester, () => id() != null);
    expect(id(), isNotNull, reason: shown(tester));

    // Opened from the list: its chat, from the state the link holds.
    await tester.tap(find.byKey(ValueKey('swipe ${id()}')));
    await until(tester, () => find.textContaining('latest', findRichText: true).evaluate().isNotEmpty);
    expect(find.byType(ChatScreen), findsOneWidget);
    expect(model(tester).client.isModel(id()!), isTrue, reason: 'from the link, not today\'s protocol');
    expect(find.textContaining('latest', findRichText: true), findsWidgets, reason: shown(tester));

    // A prompt from the composer: the agent has it, and its reply shows.
    await tester.enterText(find.descendant(of: find.byType(ChatScreen), matching: find.byType(CupertinoTextField)), 'hello there');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('send')));
    await tester.pump();
    await tester.runAsync(() => computer.until((l) => l == 'prompt hello there'));
    await until(tester, () => find.textContaining('echo hello there', findRichText: true).evaluate().isNotEmpty);
    expect(find.textContaining('echo hello there', findRichText: true), findsWidgets, reason: shown(tester));

    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  }, skip: !ready);

  // Needs tmux and pi on PATH too.
  final hasPi = Process.runSync('sh', ['-c', 'command -v pi && command -v tmux']).exitCode == 0;

  testWidgets('a real pi on v2: a prompt from the composer streams its reply, a tool call shows with its result', (tester) async {
    final store = MemoryKeyStore();
    final prefs = MemoryPrefs();
    await tester.pumpWidget(PircApp(store: store, prefs: prefs, protect: false, hosted: relay.origin, attest: testAttest, model: true));
    await tester.pump();
    await tester.tap(find.text('Sign up'));
    await until(tester, () => find.byType(SessionsScreen).evaluate().isNotEmpty && model(tester).relay.state == 'ready');

    final computer = (await tester.runAsync(() => TsComputer.start(relay.origin, script: 'hosted-pi-model.ts')))!;
    addTearDown(computer.close);
    await tester.runAsync(() => addComputer(store, prefs, computer));
    await tester.runAsync(() => computer.until((l) => l == 'ready', timeout: const Duration(seconds: 60)));
    String? id() => model(tester).sessions.where((s) => s.cwd.isNotEmpty).firstOrNull?.id;
    await until(tester, () => id() != null, tries: 300);
    expect(id(), isNotNull, reason: shown(tester));

    await tester.tap(find.byKey(ValueKey('swipe ${id()}')));
    await until(tester, () => find.byType(ChatScreen).evaluate().isNotEmpty && model(tester).client.isModel(id()!));
    expect(model(tester).client.isModel(id()!), isTrue, reason: 'from the link, not today\'s protocol');
    // Its agent, from the link, for its row's and header's mark.
    expect(model(tester).sessions.firstWhere((s) => s.id == id()).agent, 'pi');

    Future<void> say(String text) async {
      await tester.enterText(find.descendant(of: find.byType(ChatScreen), matching: find.byType(CupertinoTextField)), text);
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('send')));
      await tester.pump();
    }

    await say('hello');
    await until(tester, () => find.textContaining('from the fake model', findRichText: true).evaluate().isNotEmpty, tries: 300);
    expect(find.textContaining('from the fake model', findRichText: true), findsWidgets, reason: shown(tester));

    await say('run a tool');
    await until(tester, () => find.textContaining('done with the tool', findRichText: true).evaluate().isNotEmpty, tries: 300);
    expect(find.textContaining('done with the tool', findRichText: true), findsWidgets, reason: shown(tester));
    final chat = model(tester).client.chat(id()!)!;
    final tool = chat.items.whereType<ToolItem>().last;
    expect(tool.name, 'bash');
    expect(tool.result?.text, contains('pirc-tool-output'));

    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  }, skip: !ready || !hasPi);
}
