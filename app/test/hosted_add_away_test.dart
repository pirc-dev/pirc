// The account's phone adds a second phone while it leaves the app for a
// moment, as it does on one phone with both apps: before it confirms, the
// connection stops and logs in again, and the publish sent meanwhile is
// sent again; while it confirms, the connection is kept. Either way the
// device is added, and the phone still away stops once the add is done.
import 'dart:io';
import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/app/app.dart';
import 'package:pirc/app/awake.dart';
import 'package:pirc/app/model.dart';
import 'package:pirc/e2e/list.dart';
import 'package:pirc/gen/pirc/v1alpha2/relay.pb.dart' as v2;
import 'package:pirc/hosted/setup.dart';
import 'package:pirc/keys/key_store.dart';
import 'package:pirc/ui/hosted_join_screens.dart';
import 'package:pirc/ui/sessions_screen.dart';
import 'support/relay.dart';
import 'support/ts_computer.dart';

Future<v2.Attestation> testAttest(String origin, Uint8List nonce, Uint8List key) async => v2.Attestation(test: [1]);

void main() {
  final ready = hasGo && hasNode;
  late Directory dir;
  late HostedRelay relay;
  setUpAll(() async {
    if (!ready) return;
    dir = await Directory.systemTemp.createTemp('pirc-add-away-');
    relay = await HostedRelay.start(dir);
  });
  tearDownAll(() async {
    if (!ready) return;
    relay.kill();
    await dir.delete(recursive: true);
  });
  PircModel model(WidgetTester tester) => tester.widget<SessionsScreen>(find.byType(SessionsScreen, skipOffstage: false)).model;

  testWidgets('a phone added while the app is left, before it is confirmed and while: added', (tester) async {
    tester.view.physicalSize = const Size(1170, 4000);
    addTearDown(tester.view.reset);
    final states = <String>[];
    var last = '';
    var stoppedAwake = false;
    Future<void> until(bool Function() done, {int tries = 150}) async {
      for (var i = 0; i < tries && !done(); i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
        await tester.pump(const Duration(milliseconds: 100));
        if (find.byType(SessionsScreen, skipOffstage: false).evaluate().isNotEmpty) {
          final s = model(tester).relay.state;
          if (s != last) states.add(last = s);
          if (s == 'stopped' && awake.value > 0) stoppedAwake = true;
        }
      }
    }

    void leave() {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    }

    void back() {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    }

    String shown() => tester.widgetList<Text>(find.byType(Text)).map((t) => t.data ?? '').join(' | ');

    await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: MemoryPrefs(), protect: false, hosted: relay.origin, attest: testAttest));
    await until(() => find.text('Sign up').evaluate().isNotEmpty);
    await tester.tap(find.text('Sign up'));
    await until(() => find.byType(SessionsScreen).evaluate().isNotEmpty && model(tester).relay.state == 'ready');
    await tester.tap(find.bySemanticsLabel('Settings'));
    await until(() => find.text('Add a phone or browser').evaluate().isNotEmpty);

    Future<void> asked() async {
      final joining = (await tester.runAsync(() async {
        final e2e = await E2e.load();
        return JoiningPhone.start(e2e: e2e, store: MemoryKeyStore(), values: MemoryPrefs(), origin: relay.origin, attest: testAttest, protect: false);
      }))!;
      addTearDown(() => joining.done.then((o) => o.dispose(), onError: (Object _) {}));
      await tester.tap(find.text('Add a phone or browser').first);
      await until(() => find.byType(AddDeviceScreen).evaluate().isNotEmpty);
      await tester.enterText(find.byType(CupertinoTextField), joining.text);
      await tester.tap(find.text('Use the text'));
      await until(() => find.text('It is mine: add it').evaluate().isNotEmpty);
    }

    Future<void> added() async {
      await until(() => find.text('Done').evaluate().isNotEmpty, tries: 300);
      expect(find.text('Added'), findsOneWidget, reason: shown());
      await tester.tap(find.text('Done'));
      await until(() => find.byType(AddDeviceScreen).evaluate().isEmpty);
    }

    // Left before confirming: the connection stops, and logs in again on
    // the way back. Confirmed at once, the publish goes before that login
    // is done, and is sent again once it is.
    await asked();
    leave();
    await until(() => false, tries: 5);
    expect(model(tester).relay.state, 'stopped');
    back();
    await tester.tap(find.text('It is mine: add it'));
    await added();

    // Left while confirming: the connection is kept until the add is done
    // (frames stop while away: it is watched through its keeping awake),
    // and only then stops.
    await asked();
    await tester.tap(find.text('It is mine: add it'));
    await until(() => awake.value > 0, tries: 20);
    expect(awake.value, 1, reason: 'the add is under way');
    leave();
    await until(() => awake.value == 0, tries: 300);
    expect(stoppedAwake, isFalse, reason: 'stopped during the add: $states');
    await until(() => model(tester).relay.state == 'stopped', tries: 20);
    expect(model(tester).relay.state, 'stopped', reason: 'away, once the add is done');
    back();
    await added();

    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  }, skip: !ready);
}
