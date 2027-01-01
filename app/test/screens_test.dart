// The screens, drawn from a model fed real relay frames, in light and dark,
// compared with saved images (test/goldens). The images are drawn on macOS
// with the Roboto Flutter ships; elsewhere text draws differently, so they
// are skipped there, and in CI, saying so. TZ=UTC flutter test --update-goldens
// draws them again.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:fixnum/fixnum.dart';
import 'package:flutter/cupertino.dart' hide Image;
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart' show Icons, LicensePage;
import 'package:flutter/semantics.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart' as widgets show Image;
import 'package:flutter_test/flutter_test.dart';
import 'package:image/image.dart' as img;
import 'package:image_picker_platform_interface/image_picker_platform_interface.dart';

import 'package:pirc/app/app.dart';
import 'package:pirc/hosted/account.dart' show MemoryValues;
import 'package:pirc/app/drafts.dart';
import 'package:pirc/app/files.dart';
import 'package:pirc/app/model.dart';
import 'package:pirc/app/outside.dart';
import 'package:pirc/app/settings.dart';
import 'package:pirc/app/store.dart';
import 'package:pirc/core/client.dart' show endGraceMs;
import 'package:pirc/core/names.dart' show title;
import 'package:pirc/core/protocol.dart';
import 'package:pirc/gen/pirc/v1alpha1/session.pb.dart' as pb show Status, Widget;
import 'package:pirc/gen/pirc/v1alpha1/session.pb.dart' as pb show Notification;
import 'package:pirc/core/images.dart' show StoredImage;
import 'package:pirc/core/view.dart';
import 'package:pirc/ui/activity.dart';
import 'package:pirc/ui/fresh.dart';
import 'package:pirc/ui/running.dart';
import 'package:pirc/join.dart';
import 'package:pirc/keys/key_holder.dart';
import 'package:pirc/app/links.dart';
import 'package:pirc/keys/key_store.dart';
import 'package:pirc/push/push.dart';
import 'package:pirc/ui/waiting.dart';
import 'package:pirc/ui/actions.dart' show recentModels;
import 'package:pirc/ui/chat_screen.dart';
import 'package:pirc/ui/join_screen.dart';
import 'package:pirc/ui/lock_screen.dart';
import 'package:pirc/ui/scan_screen.dart';
import 'package:pirc/ui/selectable.dart';
import 'package:pirc/ui/spend_shown.dart';
import 'package:pirc/ui/thinking_open.dart';
import 'package:pirc/ui/usage.dart' show ContextMeter, ContextRing, Spend, SpendButton, showUsage;
import 'package:pirc/ui/devices.dart';
import 'package:pirc/ui/hosts.dart';
import 'package:pirc/ui/files.dart';
import 'package:pirc/ui/find.dart';
import 'package:pirc/ui/images.dart';
import 'package:pirc/ui/invite.dart';
import 'package:pirc/ui/launch.dart';
import 'package:pirc/ui/look.dart';
import 'package:pirc/ui/markdown.dart';
import 'package:pirc/ui/wide.dart' show FullScreen;
import 'package:pirc/ui/paywall_screen.dart';
import 'package:pirc/ui/relay_address.dart';
import 'package:pirc/ui/pending_launch.dart' show pendingQuietMs;
import 'package:pirc/ui/sessions_screen.dart';
import 'package:pirc/ui/settings_screen.dart';
import 'package:pirc/ui/sheet.dart';
import 'package:pirc/ui/side.dart';
import 'package:pirc/ui/adaptive.dart';
import 'package:pirc/ui/line_icons.dart';
import 'package:pirc/ui/tools.dart';

const font = 'Roboto';
// Code and tool output: SF Mono, the web page's ui-monospace on Apple's,
// from macOS, where the goldens are drawn.
const mono = 'Mono';
// Without it (off macOS) code draws in the test font, every letter as wide
// as it is high.
final sfMono = File('/System/Library/Fonts/SFNSMono.ttf');
// Not in CI either: GitHub's Macs draw them differently (on macOS 15
// runners, about 3% of each image's pixels).
const goldensSkip = 'skipped: golden images are drawn on macOS, outside CI';
final drawsGoldens = Platform.isMacOS && Platform.environment['CI'] != 'true';

// macOS draws the edges of text a little differently from one release to the
// next, so a pixel counts as changed only when a channel moves by more than
// [slack] of 255: what the screen shows still has to match.
class EdgeTolerant extends LocalFileComparator {
  EdgeTolerant(super.testFile);

  static const slack = 24;

  @override
  Future<bool> compare(Uint8List imageBytes, Uri golden) async {
    final saved = await getGoldenBytes(golden);
    final (a, b) = (await rgba(imageBytes), await rgba(saved));
    if (a.width == b.width && a.height == b.height && a.bytes.length == b.bytes.length) {
      var same = true;
      for (var i = 0; i < a.bytes.length && same; i++) {
        same = (a.bytes[i] - b.bytes[i]).abs() <= slack;
      }
      if (same) return true;
    }
    final result = await GoldenFileComparator.compareLists(imageBytes, saved);
    if (result.passed) return true;
    throw FlutterError(await generateFailureOutput(result, golden, basedir));
  }

  static Future<({int width, int height, Uint8List bytes})> rgba(List<int> png) async {
    final frame = await (await ui.instantiateImageCodec(Uint8List.fromList(png))).getNextFrame();
    final data = await frame.image.toByteData(format: ui.ImageByteFormat.rawStraightRgba);
    return (width: frame.image.width, height: frame.image.height, bytes: data!.buffer.asUint8List());
  }
}

// Roboto from Flutter's own cache, and the fonts the app bundles
// (CupertinoIcons, Material's icons), so that text and icons draw as they
// will.
Future<void> loadFonts() async {
  final cache = File(Platform.resolvedExecutable).parent.parent.parent.parent.path; // .../bin/cache
  final roboto = FontLoader(font);
  for (final w in ['Regular', 'Medium', 'Bold', 'Italic']) {
    final f = File('$cache/artifacts/material_fonts/Roboto-$w.ttf');
    if (f.existsSync()) roboto.addFont(Future.value(ByteData.sublistView(f.readAsBytesSync())));
  }
  await roboto.load();
  if (sfMono.existsSync()) await (FontLoader(mono)..addFont(Future.value(ByteData.sublistView(sfMono.readAsBytesSync())))).load();
  // Material's icons, Android's back arrow among them.
  final material = File('$cache/artifacts/material_fonts/MaterialIcons-Regular.otf');
  if (material.existsSync()) await (FontLoader('MaterialIcons')..addFont(Future.value(ByteData.sublistView(material.readAsBytesSync())))).load();
  final icons = FontLoader('packages/cupertino_icons/CupertinoIcons');
  icons.addFont(rootBundle.load('packages/cupertino_icons/assets/CupertinoIcons.ttf'));
  await icons.load();
}

const now = 1793700000000;
final hostKey = List<int>.filled(32, 1);
Timestamp ts(int ms) => Timestamp(seconds: Int64(ms ~/ 1000), nanos: (ms % 1000) * 1000000);

SessionEntry entry(String instance, String host, SessionAnnouncement a) => SessionEntry(
      session: SessionRef(hostKey: host == 'server' ? List.filled(32, 2) : hostKey, sessionId: 's-$instance', instanceId: instance),
      hostLabel: host,
      payload: a.writeToBuffer(),
    );

ConversationItem user(String text, int at, {String entry = ''}) =>
    ConversationItem(entryId: entry, turnId: 't', at: ts(at), userMessage: UserMessage(text: text));
ConversationItem reply(String id, List<ContentBlock> blocks, int at) =>
    ConversationItem(turnId: 't', at: ts(at), assistantMessage: AssistantMessage(messageId: id, content: blocks, stopReason: StopReason.STOP_REASON_STOP));
ConversationItem call(String id, String name, String args, int at) =>
    ConversationItem(turnId: 't', at: ts(at), toolCall: ToolCall(toolCallId: id, toolName: name, argumentsJson: args));
ConversationItem result(String id, int at, {bool error = false, String text = ''}) =>
    ConversationItem(turnId: 't', at: ts(at), toolResult: ToolResult(toolCallId: id, isError: error, text: text, durationMs: 1200));

// A reply with most of what Markdown has, as pi's replies use it.
const markdownReply = '''## Done: the docs say 0.2

The **install page** and the *changelog* now name `0.2`; see [the release](https://example.com).

1. bumped the version in `package.json`;
2. regenerated the API pages.

```ts src/version.ts
// the one place it is written
export const version = "0.2.0";
export const major = () => Number(version.split(".")[0]);
```

| Page | Before | After |
|---|---|---|
| install | 0.1.4 | 0.2.0 |
| changelog | — | 0.2 entry |

> The README still says 0.1 in one example.''';

// A model with four sessions on two hosts, the first with a chat.
// The frames the model sent, from the last fixture.
var sent = <Frame>[];
// The stats answer says nothing yet: no cost counted, no reply's context.
var statsSayNothing = false;
// What docs (i3) was asked, in place of its usual message.
String? docsAsked;

Future<PircModel> fixture(WidgetTester tester) async {
  sent = [];
  var n = 0;
  late final PircModel model;
  model = PircModel(
    send: (f) {
      // pi's figures, as the gallery's, answered at once and not kept.
      final req = f.hasRouted() ? SessionMessage.fromBuffer(f.routed.payload) : null;
      if (req != null && req.hasStatsRequest()) {
        final answer = statsSayNothing ? SessionMessage(stats: Stats(requestId: req.statsRequest.requestId, contextWindow: Int64(200000))) : SessionMessage(stats: Stats(
          requestId: req.statsRequest.requestId,
          total: Usage(cost: 1.84, inputTokens: Int64(48210), outputTokens: Int64(9302), cacheReadTokens: Int64(310455)),
          contextTokens: Int64(122000),
          contextWindow: Int64(200000),
        ));
        scheduleMicrotask(() => model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: answer.writeToBuffer()))));
        return true;
      }
      if (req != null && req.hasListCommands()) {
        final answer = SessionMessage(commands: Commands(requestId: req.listCommands.requestId, commands: [
          CommandInfo(name: 'review', description: 'Review the changes', argumentHint: '<focus>'),
          CommandInfo(name: 'reload', description: 'Reload extensions', action: 'pi/reload'),
          CommandInfo(name: 'compact', description: 'Compact the conversation', argumentHint: '<instructions>', action: 'compact', takes: [2]),
          CommandInfo(name: 'resume', description: 'Resume a saved session', action: 'resume', takes: [3]),
          CommandInfo(name: 'login', description: 'Sign in', atComputer: true),
        ]));
        scheduleMicrotask(() => model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: answer.writeToBuffer()))));
        return true;
      }
      if (req != null && req.hasListModels()) {
        ModelInfo info(String provider, String id, String name, int window, {bool reasoning = true, bool images = false}) =>
            ModelInfo(model: Model(provider: provider, id: id, name: name), reasoning: reasoning, contextWindow: Int64(window), images: images);
        final answer = SessionMessage(models: Models(requestId: req.listModels.requestId, models: [
          info('anthropic', 'claude-sonnet-5-5', 'Sonnet 5.5', 1000000, images: true),
          info('anthropic', 'claude-opus-5-5', 'Opus 5.5', 1000000, images: true),
          info('openai', 'gpt-6', 'GPT-6', 400000),
          info('anthropic', 'claude-haiku-5-5', 'Haiku 5.5', 200000, reasoning: false),
        ]));
        scheduleMicrotask(() => model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: answer.writeToBuffer()))));
        return true;
      }
      sent.add(f);
      return true;
    },
    newId: () => 'id-${++n}',
    now: () => now,
  );
  final c = model.client;
  c.onState(const RelayView(state: 'ready'));
  final m = 60 * 1000;
  c.onFrame(Frame(sessionList: SessionList(sessions: [
    entry('i1', 'laptop', SessionAnnouncement(name: 'release', cwd: '/home/me/src/pirc', hostname: 'laptop.local', working: true, launcher: 'tmux',
        place: Place(kind: 'tmux', group: 'work', window: 'pirc'), cost: 1.84, contextTokens: Int64(122000), contextWindow: Int64(200000))),
    entry('i2', 'laptop', SessionAnnouncement(cwd: '/home/me/src/api', firstPrompt: 'fix the flaky tests', hostname: 'laptop.local', questions: [
      Question(id: 'q1', kind: QuestionKind.QUESTION_KIND_CONFIRM, title: 'Overwrite tests/fixtures.json?', message: 'It has changes not yet committed.', answerable: true, askedAt: ts(now - 2 * m)),
    ], cost: 0.004, contextTokens: Int64(150000), contextWindow: Int64(200000))),
    entry('i3', 'laptop', SessionAnnouncement(name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local', working: true)),
    entry('i4', 'server', SessionAnnouncement(cwd: '/srv/relay', hostname: 'server', startedAt: ts(now - 3 * 24 * 60 * m))),
  ])));
  // Each session asked for its history: answer them.
  final histories = <String, List<ConversationItem>>{
    'i1': [
      user('Release 0.2: bump the version, run the checks, tag it.', now - 9 * m, entry: 'e1'),
      reply('a1', [ContentBlock(thinking: 'The version lives in package.json and the Go module.'), ContentBlock(text: "I'll bump the version first, then run the checks.")], now - 9 * m),
      call('c1', 'read', '{"path":"package.json"}', now - 8 * m),
      result('c1', now - 8 * m),
      call('c2', 'edit', '{"path":"package.json"}', now - 8 * m),
      result('c2', now - 8 * m),
      call('c3', 'bash', '{"command":"sh/check.sh","description":"Run every check"}', now - 7 * m),
    ],
    'i2': [user('fix the flaky tests', now - 30 * m, entry: 'e2'), reply('a2', [ContentBlock(text: 'The fixture is rewritten by each run. I can regenerate it.')], now - 3 * m)],
    'i3': [user(docsAsked ?? 'update the docs for 0.2', now - 60 * m, entry: 'e3'), reply('a3', [ContentBlock(text: markdownReply)], now - 40 * m)],
    'i4': [],
  };
  for (final f in sent.where((f) => f.hasRouted())) {
    final req = SessionMessage.fromBuffer(f.routed.payload);
    if (!req.hasHistoryRequest()) continue;
    final items = histories[f.routed.session.instanceId]!;
    final h = SessionMessage(history: History(requestId: req.historyRequest.requestId, items: items, seq: Int64(1)));
    c.onFrame(Frame(routed: Routed(session: f.routed.session, payload: h.writeToBuffer())));
  }
  // docs finishes: news.
  c.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', SessionAnnouncement(name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local', cost: 12.5, contextTokens: Int64(190000), contextWindow: Int64(200000))))));
  // The running check's output so far.
  c.onFrame(Frame(routed: Routed(
    session: SessionRef(hostKey: hostKey, sessionId: 's-i1', instanceId: 'i1'),
    payload: SessionMessage(event: SessionEvent(seq: Int64(2), at: ts(now), toolProgress: ToolProgress(toolCallId: 'c3', text: 'go vet, test\nok  pirc.dev/relay  2.1s\nunit tests'))).writeToBuffer(),
  )));
  await tester.pump();
  return model;
}

// [keyboard]: the height of one open over the screen; [text], the text
// size as a scale (the phone's Larger Text); [padding], the status bar's,
// the home bar's and a notch's.
Widget frame(Widget child, {Brightness brightness = Brightness.light, double keyboard = 0, bool still = false, double text = 1, Size size = const Size(390, 844), EdgeInsets padding = const EdgeInsets.only(top: 47, bottom: 34)}) {
  final look = (brightness == Brightness.dark ? Look.dark : Look.light).withFont(font, mono: mono);
  return MediaQuery(
    data: MediaQueryData(
        size: size,
        platformBrightness: brightness,
        padding: padding,
        viewInsets: EdgeInsets.only(bottom: keyboard),
        disableAnimations: still,
        textScaler: TextScaler.linear(text)),
    child: LookScope(
      look: look,
      child: CupertinoApp(
        debugShowCheckedModeBanner: false,
        theme: CupertinoThemeData(brightness: brightness, primaryColor: look.accent, textTheme: CupertinoTextThemeData(textStyle: look.text())),
        localizationsDelegates: appLocalizations,
        builder: (context, child) => LookScope(look: look, child: platformControls(look, brightness, child!)),
        home: child,
      ),
    ),
  );
}

// Context and cost turned on in Settings, for this test.
void showSpend() {
  spendShown.value = true;
  addTearDown(() => spendShown.value = false);
}

Future<void> phone(WidgetTester tester) async {
  tester.view.physicalSize = const Size(390 * 3, 844 * 3);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
}

// Drawn as on an iPhone; some as on Android too, where the controls are
// Material's (lib/ui/adaptive.dart), into goldens/android.
final ios = TargetPlatformVariant.only(TargetPlatform.iOS);
final both = TargetPlatformVariant({TargetPlatform.iOS, TargetPlatform.android});
String golden(String name) => 'goldens/${onAndroid ? 'android/' : ''}$name';

// A host's line over its sessions: in capitals on iOS, as written on
// Android (sessions_screen.dart, _hostName).
String hostLine(String host) => host;

void main() {
  _agentsKept();
  setUpAll(() async {
    goldenFileComparator = EdgeTolerant((goldenFileComparator as LocalFileComparator).basedir.resolve('screens_test.dart'));
    await loadFonts();
  });

  testWidgets("the list's end clears the foot's controls, as the web page's bar comes after the list, even with large text", (tester) async {
    tester.view.physicalSize = const Size(390 * 3, 520 * 3);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, settings: () {}), text: 1.6, size: const Size(390, 520), still: true));
    await tester.pump();
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -3000));
    await tester.pumpAndSettle();
    // The last card's bottom, and the top of the New agent button.
    final last = tester.getRect(find.ancestor(of: find.text('relay'), matching: find.byWidgetPredicate((w) => w is Container && w.decoration is BoxDecoration && (w.decoration as BoxDecoration).borderRadius == BorderRadius.circular(22))).first).bottom;
    final foot = tester.getRect(find.ancestor(of: find.text('New agent'), matching: find.byType(Container)).first).top;
    expect(last, lessThanOrEqualTo(foot - 24), reason: "the last card above the controls, 24 between, as the web's pt-6");
  });

  for (final b in Brightness.values) {
    testWidgets('the session list, ${b.name}', (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, settings: () {}), brightness: b));
      await tester.pump();
      expect(find.text('release'), findsOneWidget);
      expect(find.text('fix the flaky tests'), findsOneWidget, reason: 'no name: its first message');
      expect(find.text(hostLine('laptop')), findsOneWidget);
      expect(find.text(hostLine('server')), findsOneWidget);
      expect(find.text('work'), findsOneWidget, reason: 'the tmux session, as a group above the sessions in none');
      await expectLater(find.byType(SessionsScreen), matchesGoldenFile(golden('sessions_${b.name}.png')));
    }, skip: !drawsGoldens, variant: both);

    testWidgets('a session list row says what pi asks or its latest message, not its folder, cost or context use, ${b.name}', (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, settings: () {}), brightness: b));
      await tester.pump();
      expect(find.text('Overwrite tests/fixtures.json?', findRichText: true), findsOneWidget, reason: 'what pi asks, under its name');
      expect(find.textContaining('~/src/pirc', findRichText: true), findsNothing, reason: 'its folder is in the chat');
      expect(find.textContaining('/srv/relay', findRichText: true), findsNothing);
      expect(find.text('\$1.84'), findsNothing);
      expect(find.bySemanticsLabel(RegExp('so far')), findsNothing);
    });

    testWidgets('a session list row shows its cost and context only while turned on in Settings, ${b.name}', (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      addTearDown(() => spendShown.value = false);
      final semantics = tester.ensureSemantics();
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, settings: () {}), brightness: b));
      await tester.pump();
      expect(find.text('\$1.84'), findsNothing, reason: 'off, the default');
      expect(find.byType(ContextMeter), findsNothing);
      spendShown.value = true;
      await tester.pump();
      final cost = find.text('\$1.84');
      expect(cost, findsOneWidget);
      expect(find.byType(ContextMeter), findsWidgets);
      final last = find.textContaining('bump the version', findRichText: true);
      expect((tester.getRect(cost).center.dy - tester.getRect(last).center.dy).abs(), lessThan(3), reason: 'at the end of the second line');
      expect(tester.getRect(cost).left, greaterThan(tester.getRect(last).right), reason: 'after the latest message');
      expect(find.bySemanticsLabel(RegExp(r'\$1\.84 so far')), findsOneWidget, reason: 'and a screen reader hears it');
      spendShown.value = false;
      await tester.pump();
      expect(find.text('\$1.84'), findsNothing, reason: 'turned off again');
      semantics.dispose();
    });

    testWidgets('a screen reader hears a row title first, and a fold its counts, ${b.name}', (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      final semantics = tester.ensureSemantics();
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, settings: () {}), brightness: b));
      await tester.pump();
      expect(find.bySemanticsLabel('release, Working, 9 minutes ago, ~/src/pirc'), findsOneWidget);
      expect(find.bySemanticsLabel('fix the flaky tests, Asks a question, 3 minutes ago, Overwrite tests/fixtures.json?, ~/src/api'), findsOneWidget);
      expect(find.bySemanticsLabel('laptop, 1 asking, 1 new, 1 working, 3 sessions'), findsOneWidget);
      expect(find.bySemanticsLabel('server, 1 session'), findsOneWidget);
      expect(find.bySemanticsLabel('Fold laptop'), findsNothing, reason: 'its chevron: the line says it once');
      semantics.dispose();
    });

    testWidgets('a chat while pi works, ${b.name}', (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), brightness: b));
      await tester.pump();
      expect(find.text('Calling 3 tools'), findsOneWidget, reason: 'the run of tools, one line');
      expect(find.bySemanticsLabel('Stop turn'), findsOneWidget);
      expect(find.text('Steer'), findsNothing, reason: 'no switch: Send steers, and held offers to queue');
      expect(find.text('Message pi now'), findsOneWidget);
      await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('chat_${b.name}.png')));
    }, skip: !drawsGoldens, variant: both);

    testWidgets('a chat while Claude Code works names it, ${b.name}', (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      model.client.modelAgent(model.client.refOf('0101010101010101-i1')!, 'claude-code', 'Claude Code');
      await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), brightness: b));
      await tester.pump();
      expect(find.text('Message Claude Code now'), findsOneWidget);
      expect(find.text('Message pi now'), findsNothing);
    }, variant: both);
  }

  for (final b in Brightness.values) {
    testWidgets("a host's page and a group's, ${b.name}", (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      final here = <String>[], top = <String>[];
      final reveal = ValueNotifier<(String, String?)?>(null);
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: top.add, openHere: here.add, folded: const {'h:server'}, settings: () {}, reveal: reveal), brightness: b, still: true));
      await tester.pump();
      // A host's page from Activity's options.
      await tester.longPress(find.bySemanticsLabel(RegExp('^Activity')));
      await tester.pumpAndSettle();
      await tester.tap(find.descendant(of: find.byType(Sheet), matching: find.text('laptop')));
      await tester.pumpAndSettle();
      expect(find.text('laptop'), findsOneWidget, reason: 'its title');
      expect(find.bySemanticsLabel('Settings'), findsNothing, reason: 'only on the whole list');
      expect(find.text(hostLine('server')), findsNothing);
      await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('host_${b.name}.png')));
      // A group's page, from a chat's path.
      reveal.value = ('laptop', 'work');
      await tester.pumpAndSettle();
      expect(find.text('work'), findsOneWidget, reason: 'its title');
      expect(find.bySemanticsLabel('New agent'), findsOneWidget, reason: 'its pi has a launcher');
      expect(find.text('fix the flaky tests'), findsNothing, reason: 'in no group');
      await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('group_${b.name}.png')));
      await tester.tap(find.text('release'));
      expect(here, ['0101010101010101-i1'], reason: 'over this page');
      expect(top, isEmpty);
      await tester.tap(find.byType(BackLink));
      await tester.pumpAndSettle();
      expect(find.text('laptop'), findsOneWidget, reason: 'back to the host');
      await tester.tap(find.byType(BackLink));
      await tester.pumpAndSettle();
      expect(find.text(hostLine('server')), findsOneWidget, reason: 'back to every session');
    }, skip: !drawsGoldens, variant: both);
  }

  testWidgets("a host's line folds where tapped; held, its menu opens its page, and a group's its own", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final semantics = tester.ensureSemantics();
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, settings: () {}), still: true));
    await tester.pump();
    await tester.tap(find.text(hostLine('laptop')));
    await tester.pumpAndSettle();
    expect(find.text('release'), findsNothing, reason: 'folded, and still the whole list');
    expect(find.text(hostLine('server')), findsOneWidget);
    await tester.tap(find.text(hostLine('laptop')));
    await tester.pumpAndSettle();
    expect(find.text('release'), findsOneWidget);
    // To a screen reader, the menu's items are the line's actions.
    final actions = tester.getSemantics(find.bySemanticsLabel(RegExp(r'^laptop, '))).getSemanticsData().customSemanticsActionIds!.map((id) => CustomSemanticsAction.getAction(id)!.label);
    expect(actions, containsAll(['Show only laptop', 'Fold']));
    await tester.longPress(find.text(hostLine('laptop')));
    await tester.pumpAndSettle();
    expect(find.text('Unfold'), findsNothing);
    await tester.tap(find.text('Show only laptop'));
    await tester.pumpAndSettle();
    expect(find.text(hostLine('server')), findsNothing, reason: "the host's page");
    expect(find.bySemanticsLabel('Settings'), findsNothing, reason: 'only on the whole list');
    await tester.tap(find.text('work'));
    await tester.pumpAndSettle();
    expect(find.text('release'), findsNothing, reason: "a group's line folds too");
    await tester.longPress(find.text('work'));
    await tester.pumpAndSettle();
    expect(find.text('Unfold'), findsOneWidget);
    await tester.tap(find.text('Show only work'));
    await tester.pumpAndSettle();
    expect(find.text('fix the flaky tests'), findsNothing, reason: "the group's page: in no group");
    expect(find.text('release'), findsOneWidget);
    await tester.tap(find.byType(BackLink));
    await tester.pumpAndSettle();
    expect(find.text('fix the flaky tests'), findsOneWidget, reason: "back to the host's page");
    semantics.dispose();
  }, variant: TargetPlatformVariant({TargetPlatform.iOS, TargetPlatform.android}));

  testWidgets("a group's page: a new agent from its pill, and its last session gone", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, host: 'laptop', group: 'work'), still: true));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('New agent'));
    await tester.pumpAndSettle();
    expect(find.byType(LaunchSheet), findsOneWidget);
    expect(find.text('Opens in laptop › work'), findsOneWidget);
    expect(find.text('A new window in tmux session work'), findsOneWidget);
    Navigator.of(tester.element(find.byType(LaunchSheet))).pop();
    await tester.pumpAndSettle();
    model.client.onFrame(Frame(sessionEnded: SessionEnded(session: SessionRef(hostKey: hostKey, sessionId: 's-i1', instanceId: 'i1'))));
    // Gone once the client has waited for it to come back.
    await tester.pump(const Duration(seconds: 10));
    await tester.pumpAndSettle();
    expect(find.text('No sessions in work now.'), findsOneWidget);
    expect(find.textContaining('with PiRC on any of your machines'), findsNothing);
  });

  testWidgets('an ended session keeps its name and what was loaded, and resumes in a new agent in one step', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final opened = <String>[];
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i2', open: opened.add)));
    await tester.pump();
    expect(find.text('fix the flaky tests'), findsWidgets);
    model.client.onFrame(Frame(sessionEnded: SessionEnded(session: SessionRef(hostKey: hostKey, sessionId: 's-i2', instanceId: 'i2'))));
    await tester.pump(const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('Session ended'), findsNothing, reason: 'its name kept');
    expect(find.text('Ended'), findsOneWidget);
    expect(find.text('fix the flaky tests'), findsWidgets);
    expect(find.text('This session has ended'), findsOneWidget);
    expect(find.text('laptop · /home/me/src/api'), findsOneWidget);
    expect(find.textContaining('Resume (in its actions)'), findsNothing);
    // Beside release, the one on laptop that can open a pi.
    await tester.tap(find.text('Resume in a new agent'));
    await tester.pumpAndSettle();
    expect(find.byType(LaunchSheet), findsOneWidget);
    expect(find.text('A new pi opens in /home/me/src/api and picks up this conversation.'), findsOneWidget);
    expect(find.text('Other folder…'), findsNothing, reason: "the ended session's folder is the one");
    sent.clear();
    await tester.tap(find.text('Resume'));
    await tester.pump();
    final launchFrame = sent.lastWhere((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasLaunch());
    final launch = SessionMessage.fromBuffer(launchFrame.routed.payload).launch;
    expect(launch.cwd, '/home/me/src/api');
    model.client.onFrame(Frame(routed: Routed(session: launchFrame.routed.session, payload: SessionMessage(accepted: Accepted(requestId: launch.requestId)).writeToBuffer())));
    await tester.pump();
    // The new pi connects: the conversation found among its saved sessions
    // by pi's ID for it, and resumed there before its chat opens.
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i5', 'laptop', SessionAnnouncement(cwd: '/home/me/src/api', hostname: 'laptop.local', launchId: launch.requestId)))));
    await tester.pump();
    expect(find.text('Resuming the conversation…'), findsOneWidget);
    expect(opened, isEmpty, reason: 'not before it has resumed');
    final pastFrame = sent.lastWhere((f) => f.hasRouted() && f.routed.session.instanceId == 'i5' && SessionMessage.fromBuffer(f.routed.payload).hasListPastSessions());
    final past = SessionMessage.fromBuffer(pastFrame.routed.payload).listPastSessions;
    model.client.onFrame(Frame(routed: Routed(session: pastFrame.routed.session, payload: SessionMessage(pastSessions: PastSessions(requestId: past.requestId, sessions: [
      PastSession(path: '/p/other.jsonl', sessionId: 's-other', cwd: '/home/me/src/api'),
      PastSession(path: '/p/api.jsonl', sessionId: 's-i2', cwd: '/home/me/src/api'),
    ])).writeToBuffer())));
    await tester.pump();
    final resumeFrame = sent.lastWhere((f) => f.hasRouted() && f.routed.session.instanceId == 'i5' && SessionMessage.fromBuffer(f.routed.payload).hasResume());
    final resume = SessionMessage.fromBuffer(resumeFrame.routed.payload).resume;
    expect(resume.path, '/p/api.jsonl');
    model.client.onFrame(Frame(routed: Routed(session: resumeFrame.routed.session, payload: SessionMessage(accepted: Accepted(requestId: resume.requestId)).writeToBuffer())));
    await tester.pumpAndSettle();
    expect(find.byType(LaunchSheet), findsNothing, reason: 'the sheet closed');
    expect(opened, ['0101010101010101-i5']);
    await tester.pump(const Duration(minutes: 1));
  });

  testWidgets('an ended session where no pi can open another says how to start one', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0202020202020202-i4', open: (_) {})));
    await tester.pump();
    model.client.onFrame(Frame(sessionEnded: SessionEnded(session: SessionRef(hostKey: List.filled(32, 2), sessionId: 's-i4', instanceId: 'i4'))));
    await tester.pump(const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('Resume in a new agent'), findsNothing);
    expect(find.text('To go on, start pi again on server, in /srv/relay, and use /resume.'), findsOneWidget);
  });

  testWidgets('an ended Claude Code session, which PiRC cannot resume, says how to start Claude Code again', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    // Beside the pis on laptop that could open another.
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('c1', 'laptop', SessionAnnouncement(name: 'notes', cwd: '/home/me/notes', hostname: 'laptop.local', piVersion: 'Claude Code')))));
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-c1', open: (_) {})));
    await tester.pump();
    model.client.onFrame(Frame(sessionEnded: SessionEnded(session: SessionRef(hostKey: hostKey, sessionId: 's-c1', instanceId: 'c1'))));
    await tester.pump(const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('Resume in a new agent'), findsNothing);
    expect(find.text('To go on, start Claude Code again on laptop, in /home/me/notes, and use /resume.'), findsOneWidget);
  });

  testWidgets('a session with no messages says where its agent runs, resumes the latest conversation in its folder in a tap, and opens the rest', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0202020202020202-i4')));
    await tester.pump();
    expect(find.byType(Fresh), findsOneWidget);
    expect(find.text('pi on server'), findsOneWidget);
    expect(find.text('/srv/relay', findRichText: true), findsOneWidget);
    expect(find.text('Type / for pi’s commands'), findsOneWidget);
    final pastFrame = sent.lastWhere((f) => f.hasRouted() && f.routed.session.instanceId == 'i4' && SessionMessage.fromBuffer(f.routed.payload).hasListPastSessions());
    final past = SessionMessage.fromBuffer(pastFrame.routed.payload).listPastSessions;
    expect(past.allFolders, isFalse);
    final m = 60 * 1000;
    model.client.onFrame(Frame(routed: Routed(session: pastFrame.routed.session, payload: SessionMessage(pastSessions: PastSessions(requestId: past.requestId, sessions: [
      PastSession(path: '/p/old.jsonl', sessionId: 's-old', cwd: '/srv/relay', firstPrompt: 'rotate the logs', modifiedAt: ts(now - 50 * 60 * m)),
      PastSession(path: '/p/new.jsonl', sessionId: 's-new', cwd: '/srv/relay', firstPrompt: 'why does the socket drop after sleep?', modifiedAt: ts(now - 120 * m)),
    ])).writeToBuffer())));
    await tester.pump();
    expect(find.text('why does the socket drop after sleep?'), findsOneWidget, reason: 'the latest first');
    expect(find.text('Latest in this folder · 2h'), findsOneWidget);
    expect(find.text('pi has 2 in this folder'), findsOneWidget);
    await tester.tap(find.text('Resume an earlier conversation'));
    await tester.pumpAndSettle();
    expect(find.text('This folder'), findsOneWidget, reason: 'the resume sheet');
    await tester.tapAt(const Offset(195, 60));
    await tester.pumpAndSettle();
    sent.clear();
    await tester.tap(find.text('why does the socket drop after sleep?'));
    await tester.pump();
    final resumeFrame = sent.lastWhere((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasResume());
    final resume = SessionMessage.fromBuffer(resumeFrame.routed.payload).resume;
    expect(resume.path, '/p/new.jsonl');
    model.client.onFrame(Frame(routed: Routed(session: resumeFrame.routed.session, payload: SessionMessage(accepted: Accepted(requestId: resume.requestId)).writeToBuffer())));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.textContaining('Resumed why does the socket drop after sleep?'), findsWidgets);
    await tester.pump(const Duration(minutes: 1));
  });

  testWidgets('a session with messages has no new session\'s lines', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i2')));
    await tester.pump();
    expect(find.byType(Fresh), findsNothing);
    expect(sent.where((f) => f.hasRouted() && f.routed.session.instanceId == 'i2' && SessionMessage.fromBuffer(f.routed.payload).hasListPastSessions()), isEmpty);
    await tester.pump(const Duration(minutes: 1));
  });

  testWidgets('a session that ends before its conversation came stops loading', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    // A new one, whose history is never answered.
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i9', 'laptop', SessionAnnouncement(name: 'tally', cwd: '/home/me', hostname: 'laptop.local')))));
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i9')));
    await tester.pump();
    expect(find.text('Loading the conversation'), findsOneWidget);
    model.client.onFrame(Frame(sessionEnded: SessionEnded(session: SessionRef(hostKey: hostKey, sessionId: 's-i9', instanceId: 'i9'))));
    await tester.pump(const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('Loading the conversation'), findsNothing);
    expect(find.text('This session ended before its conversation came'), findsOneWidget);
  });

  // An iPad's screen, 13-inch, in landscape or portrait.
  Future<void> tablet(WidgetTester tester, {bool landscape = true}) async {
    tester.view.physicalSize = landscape ? const Size(1366 * 2, 1024 * 2) : const Size(1024 * 2, 1366 * 2);
    tester.view.devicePixelRatio = 2;
    addTearDown(tester.view.reset);
  }

  for (final b in Brightness.values) {
    testWidgets('a wide screen: the list beside the chat, its row marked, ${b.name}', (tester) async {
      await tablet(tester);
      final model = await fixture(tester);
      final selected = ValueNotifier<String?>('0101010101010101-i1');
      final look = b == Brightness.dark ? Look.dark : Look.light;
      final side = ValueNotifier(const Side());
      addTearDown(side.dispose);
      await tester.pumpWidget(frame(
        SideScope(
          side: side,
          child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            SizedBox(width: 380, child: SessionsScreen(model: model, open: (_) {}, settings: () {}, selected: selected)),
            Container(width: 0.5, color: look.rule),
            Expanded(child: ChatScreen(model: model, id: '0101010101010101-i1', wide: true)),
          ]),
        ),
        brightness: b,
      ));
      await tester.pump();
      expect(find.bySemanticsLabel('Activity, 1 asking'), findsOneWidget, reason: 'the list beside the chat');
      final marked = <String>[];
      void visit(SemanticsNode n) {
        final d = n.getSemanticsData();
        if (d.flagsCollection.isButton && d.flagsCollection.isSelected == ui.Tristate.isTrue) marked.add(d.label);
        n.visitChildren((c) {
          visit(c);
          return true;
        });
      }

      final handle = tester.ensureSemantics();
      await tester.pump();
      visit(tester.binding.renderViews.first.owner!.semanticsOwner!.rootSemanticsNode!);
      handle.dispose();
      expect(marked.where((l) => l.contains('release')), hasLength(1), reason: "the chat's row, marked as selected");
      // The header in the messages' column: 640 in the middle of the pane,
      // as the box under them.
      final pane = tester.getRect(find.byType(ChatScreen));
      final column = pane.left + (pane.width - 640) / 2;
      expect(tester.getRect(find.descendant(of: find.byType(ChatScreen), matching: find.byType(StatusBadge)).first).left, closeTo(column, 0.5));
      expect(tester.getRect(find.descendant(of: find.byType(ChatScreen), matching: find.byType(CupertinoTextField))).right, lessThanOrEqualTo(column + 640));
      await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('wide_${b.name}.png')));
    }, skip: !drawsGoldens, variant: ios);
  }

  testWidgets('beside the list with nothing open: the sessions waiting, asking first, each opening its chat', (tester) async {
    final model = await fixture(tester);
    final waiting = waitingList(model.sessions, model.news);
    expect(waiting, isNotEmpty);
    expect(waiting.first.questions, isNotEmpty, reason: 'asking first');
    final opened = <String>[];
    await tester.pumpWidget(frame(WaitingPane(model: model, open: opened.add), size: const Size(700, 600)));
    await tester.pump();
    expect(find.text(waitingSaid(waiting.length)), findsOneWidget);
    expect(find.text('Asks you something · laptop'), findsWidgets);
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('waiting_light.png')));
    await tester.tap(find.text(title(waiting.first)));
    expect(opened, [waiting.first.id]);
  });

  testWidgets('a wide screen in the app: Settings beside the list, and over it when the screen narrows', (tester) async {
    await tablet(tester);
    const relay = 'ws://127.0.0.1:9';
    final store = MemoryKeyStore();
    await tester.runAsync(() => KeyHolder.create(store, relay, protect: false));
    await tester.pumpWidget(PircApp(store: store, prefs: MemoryPrefs(relay), fontFamily: font, protect: false));
    for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await tester.pump();
    }
    expect(find.text('Choose a session to see its chat.'), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('Settings'));
    await tester.pumpAndSettle();
    expect(find.byType(SettingsScreen), findsOneWidget);
    expect(find.byType(SessionsScreen), findsOneWidget, reason: 'beside it');
    expect(find.descendant(of: find.byType(SettingsScreen), matching: find.byType(BackLink)), findsNothing, reason: 'no way back beside the list');
    expect(find.text('Keyboard shortcuts'), findsOneWidget, reason: "a tablet's keyboard's keys");
    // Narrowed (Split View, a window): Settings over the list, with a way back.
    tester.view.physicalSize = const Size(600 * 2, 1024 * 2);
    await tester.pumpAndSettle();
    expect(find.descendant(of: find.byType(SettingsScreen), matching: find.byType(BackLink)), findsOneWidget);
    expect(find.text('Keyboard shortcuts'), findsNothing);
    // Wide again: beside it once more.
    tester.view.physicalSize = const Size(1366 * 2, 1024 * 2);
    await tester.pumpAndSettle();
    expect(find.byType(SettingsScreen), findsOneWidget);
    expect(find.descendant(of: find.byType(SettingsScreen), matching: find.byType(BackLink)), findsNothing);
    expect(find.text('Choose a session to see its chat.'), findsNothing);
    // Closed on the narrow screen, nothing is open when it widens.
    tester.view.physicalSize = const Size(600 * 2, 1024 * 2);
    await tester.pumpAndSettle();
    await tester.tap(find.descendant(of: find.byType(SettingsScreen), matching: find.byType(BackLink)));
    await tester.pumpAndSettle();
    tester.view.physicalSize = const Size(1366 * 2, 1024 * 2);
    await tester.pumpAndSettle();
    expect(find.text('Choose a session to see its chat.'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  });

  // The app joined, with no sessions listed, on a screen size given.
  Future<void> joinedApp(WidgetTester tester) async {
    const relay = 'ws://127.0.0.1:9';
    final store = MemoryKeyStore();
    await tester.runAsync(() => KeyHolder.create(store, relay, protect: false));
    await tester.pumpWidget(PircApp(store: store, prefs: MemoryPrefs(relay), fontFamily: font, protect: false));
    for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await tester.pump();
    }
  }

  void width(WidgetTester tester, double w) => tester.view.physicalSize = Size(w * 2, 1024 * 2);

  testWidgets("a chat's path, tapped: on a phone the group's list in its place, the host's under it; wide, beside it, the list shown", (tester) async {
    tester.view.devicePixelRatio = 2;
    width(tester, 600);
    addTearDown(tester.view.reset);
    await joinedApp(tester);
    tester.widget<SessionsScreen>(find.byType(SessionsScreen)).open('0101010101010101-i1');
    await tester.pumpAndSettle();
    tester.widget<ChatScreen>(find.byType(ChatScreen)).show!('laptop', 'work');
    await tester.pumpAndSettle();
    expect(find.byType(ChatScreen), findsNothing, reason: 'the list in its place');
    SessionsScreen top() => tester.widget<SessionsScreen>(find.byType(SessionsScreen).last);
    expect((top().host, top().group), ('laptop', 'work'));
    await tester.tap(find.byType(BackLink));
    await tester.pumpAndSettle();
    expect((top().host, top().group), ('laptop', null), reason: 'the host under it');
    await tester.tap(find.byType(BackLink));
    await tester.pumpAndSettle();
    expect(find.byType(BackLink), findsNothing, reason: 'then the whole list');
    // Wide: beside the chat, which stays; the list shown if hidden.
    width(tester, 1366);
    await tester.pumpAndSettle();
    tester.widget<SessionsScreen>(find.byType(SessionsScreen).first).open('0101010101010101-i1');
    await tester.pumpAndSettle();
    await tester.tap(find.bySemanticsLabel('Hide the list'));
    await tester.pumpAndSettle();
    tester.widget<ChatScreen>(find.byType(ChatScreen)).show!('laptop', null);
    await tester.pumpAndSettle();
    expect(find.byType(ChatScreen), findsOneWidget);
    expect((top().host, top().group), ('laptop', null), reason: 'beside it');
    expect(find.bySemanticsLabel('Show the list'), findsNothing, reason: 'shown');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  });

  testWidgets('crossing the width: a chat opened twice stays open; a sheet over the list stays; back in the column', (tester) async {
    tester.view.devicePixelRatio = 2;
    width(tester, 600);
    addTearDown(tester.view.reset);
    await joinedApp(tester);
    final list = tester.widget<SessionsScreen>(find.byType(SessionsScreen));
    // Opened, and opened again (its notification tapped): still open.
    list.open('0101010101010101-i1');
    await tester.pumpAndSettle();
    list.open('0101010101010101-i1');
    await tester.pumpAndSettle();
    expect(find.byType(ChatScreen), findsOneWidget);
    width(tester, 1133);
    await tester.pumpAndSettle();
    expect(find.byType(ChatScreen), findsOneWidget, reason: 'beside the list now');
    expect(find.text('Choose a session to see its chat.'), findsNothing);
    // Narrow again with a sheet open over it: the sheet stays, and the
    // chat comes over the list once it has gone.
    showSheet<void>(tester.element(find.byType(SessionsScreen)), (_) => const Sheet(title: 'A sheet', children: []));
    await tester.pumpAndSettle();
    width(tester, 600);
    await tester.pumpAndSettle();
    expect(find.text('A sheet'), findsOneWidget, reason: 'not buried, not closed');
    Navigator.of(tester.element(find.text('A sheet'))).pop();
    await tester.pumpAndSettle();
    expect(find.byType(ChatScreen), findsOneWidget, reason: 'over the list once the sheet went');
    // Widened with the chat's sheet open: the sheet goes with the chat,
    // which is beside the list now.
    showSheet<void>(tester.element(find.byType(ChatScreen)), (_) => const Sheet(title: "The chat's", children: []));
    await tester.pumpAndSettle();
    width(tester, 1133);
    await tester.pumpAndSettle();
    expect(find.text("The chat's"), findsNothing);
    expect(find.byType(ChatScreen), findsOneWidget);
    // Narrow with nothing open, then widened with the list's sheet open: it
    // stays.
    width(tester, 600);
    await tester.pumpAndSettle();
    Navigator.of(tester.element(find.byType(ChatScreen))).pop();
    await tester.pumpAndSettle();
    showSheet<void>(tester.element(find.byType(SessionsScreen)), (_) => const Sheet(title: "The list's", children: []));
    await tester.pumpAndSettle();
    width(tester, 1133);
    await tester.pumpAndSettle();
    expect(find.text("The list's"), findsOneWidget);
    expect(find.text('Choose a session to see its chat.'), findsOneWidget, reason: 'closed while narrow: nothing open');
    Navigator.of(tester.element(find.text("The list's"))).pop();
    await tester.pumpAndSettle();
    // Android's back on a page in the list's column closes that page.
    final column = Navigator.of(tester.element(find.byType(SessionsScreen)));
    column.push(CupertinoPageRoute<void>(builder: (_) => const CupertinoPageScaffold(child: Text('a host'))));
    await tester.pumpAndSettle();
    expect(find.text('a host'), findsOneWidget);
    expect(await tester.binding.handlePopRoute(), isTrue);
    await tester.pumpAndSettle();
    expect(find.text('a host'), findsNothing);
    expect(find.byType(SessionsScreen), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  });

  testWidgets("a tablet's list: beside the chat from an iPad mini upright, hidden and shown, made wider, kept; a phone on its side is not wide", (tester) async {
    tester.view.devicePixelRatio = 2;
    tester.view.physicalSize = const Size(744 * 2, 1133 * 2);
    addTearDown(tester.view.reset);
    const relay = 'ws://127.0.0.1:9';
    final store = MemoryKeyStore();
    final prefs = MemoryPrefs(relay);
    await tester.runAsync(() => KeyHolder.create(store, relay, protect: false));
    await tester.pumpWidget(PircApp(store: store, prefs: prefs, fontFamily: font, protect: false));
    for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await tester.pump();
    }
    expect(find.text('Choose a session to see its chat.'), findsOneWidget, reason: 'wide upright');
    // As wide as leaves the chat its 400.
    expect(tester.getSize(find.byType(SessionsScreen)).width, 344);
    // Hidden: the chat's side has all of it, and the list keeps its place.
    await tester.tap(find.bySemanticsLabel('Hide the list'));
    await tester.pumpAndSettle();
    expect(find.byType(SessionsScreen), findsNothing);
    expect(find.bySemanticsLabel('Show the list'), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('Show the list'));
    await tester.pumpAndSettle();
    expect(find.byType(SessionsScreen), findsOneWidget);
    // Its edge dragged: narrower, as far as its least.
    final edge = find.byType(SideEdge);
    await tester.drag(edge, const Offset(-30, 0));
    await tester.pumpAndSettle();
    expect(tester.getSize(find.byType(SessionsScreen)).width, closeTo(314, 1));
    await tester.drag(edge, const Offset(-300, 0));
    await tester.pumpAndSettle();
    expect(tester.getSize(find.byType(SessionsScreen)).width, sideMin);
    // Wider on a wider screen, up to its most.
    tester.view.physicalSize = const Size(1366 * 2, 1024 * 2);
    await tester.pumpAndSettle();
    await tester.drag(find.byType(SideEdge), const Offset(500, 0));
    await tester.pumpAndSettle();
    expect(tester.getSize(find.byType(SessionsScreen)).width, sideMax);
    await tester.pump(const Duration(seconds: 1));
    expect((await prefs.side()).width, sideMax, reason: 'kept');
    // A sheet on a tablet: no wider than the web page's, in the middle.
    showSheet<void>(tester.element(find.byType(SessionsScreen)), (_) => const Sheet(title: 'A sheet', children: []));
    await tester.pumpAndSettle();
    final sheet = tester.getRect(find.byType(Sheet));
    expect(sheet.width, sheetMaxWidth);
    expect(sheet.center.dx, 683);
    Navigator.of(tester.element(find.text('A sheet'))).pop();
    await tester.pumpAndSettle();
    // A big phone on its side: the list or the chat, not both.
    tester.view.physicalSize = const Size(932 * 3, 430 * 3);
    tester.view.devicePixelRatio = 3;
    await tester.pumpAndSettle();
    expect(find.byType(SideEdge), findsNothing);
    expect(find.text('Choose a session to see its chat.'), findsNothing);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  });

  testWidgets('the session list searched, its matches marked', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:laptop', 'h:server', 'h:box'})));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('Search'));
    await tester.pump();
    await tester.enterText(find.byType(SearchField), 'rel');
    await tester.pump();
    expect(find.textContaining('release'), findsWidgets);
    await expectLater(find.byType(SessionsScreen), matchesGoldenFile(golden('sessions_search_light.png')));
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("a host's and a group's + at the line's end, a new agent there, a whole 44 points", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    // A host whose sessions are all in one group: its + on its own line.
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i5', 'box', SessionAnnouncement(name: 'deploy', cwd: '/srv', hostname: 'box', launcher: 'tmux', place: Place(kind: 'tmux', group: 'ops', window: 'deploy'))))));
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {})));
    await tester.pump();
    final ends = <double>{};
    for (final where in ['ops', 'work']) {
      final add = find.bySemanticsLabel('New agent in $where');
      expect(add, findsOneWidget);
      expect(tester.getSize(add).height, greaterThanOrEqualTo(44));
      expect(tester.getSize(add).width, greaterThanOrEqualTo(44));
      ends.add(tester.getRect(add).right.roundToDouble());
    }
    expect(ends, hasLength(1), reason: 'at the same end');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  });

  testWidgets("a new agent on a computer with more than one: chosen in the sheet, started over the session model, its chat opened once it connects", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    model.client.modelAgents(hostKey, [
      (id: 'pi', name: 'pi', launch: true, why: ''),
      (id: 'claude-code', name: 'Claude Code', launch: true, why: ''),
      (id: 'codex', name: 'Codex', launch: false, why: 'not installed'),
    ]);
    final asked = <String>[];
    model.client.launchAgent = (ref, agent, folder, name, {beside = false}) async {
      asked.add('$agent $folder $name ${beside ? ref.instanceId : 'anywhere'}');
      return (launchId: 'L1', error: null);
    };
    final opened = <String>[];
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: opened.add), still: true));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('New agent in work'));
    await tester.pumpAndSettle();
    expect(find.text('AGENT'), findsOneWidget);
    expect(find.text('Cannot start here: not installed'), findsOneWidget);
    expect(find.text('Start pi'), findsOneWidget, reason: "the one beside's");
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('launch_agents_light.png')));
    await tester.tap(find.text('Codex'));
    await tester.pumpAndSettle();
    expect(find.text('Start pi'), findsOneWidget, reason: 'one it cannot start is not chosen');
    await tester.tap(find.text('Claude Code'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('Start Claude Code'));
    await tester.pumpAndSettle();
    sent.clear();
    await tester.tap(find.text('Start Claude Code'));
    await tester.pump();
    expect(asked, ['claude-code /home/me/src/pirc pirc i1'], reason: 'beside the session it opens in, release');
    expect(sent.where((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasLaunch()), isEmpty, reason: "not today's launch");
    expect(find.text('Opening Claude Code in /home/me/src/pirc…'), findsOneWidget);
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i5', 'laptop', SessionAnnouncement(cwd: '/home/me/src/pirc', hostname: 'laptop.local', launchId: 'L1')))));
    await tester.pumpAndSettle();
    expect(find.byType(LaunchSheet), findsNothing, reason: 'the sheet closed');
    expect(opened, ['0101010101010101-i5']);
    await tester.pump(const Duration(minutes: 1));
  });

  testWidgets("a new agent the computer refuses says why", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    model.client.modelAgents(hostKey, [(id: 'pi', name: 'pi', launch: true, why: '')]);
    model.client.launchAgent = (ref, agent, folder, name, {beside = false}) async => (launchId: null, error: 'no launcher tmux on this computer');
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}), still: true));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('New agent in work'));
    await tester.pumpAndSettle();
    expect(find.text('AGENT'), findsNothing, reason: 'one agent: no choice');
    await tester.ensureVisible(find.text('Start pi'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start pi'));
    await tester.pumpAndSettle();
    expect(find.text('no launcher tmux on this computer'), findsOneWidget);
    expect(find.byType(LaunchSheet), findsOneWidget);
   await tester.pump(const Duration(minutes: 1));
  });

  testWidgets("a new agent from a group's +, in a folder chosen, its chat opened once the new pi connects", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final opened = <String>[];
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: opened.add), still: true));
    await tester.pump();
    expect(find.bySemanticsLabel('New agent in work'), findsOneWidget, reason: 'release can open one');
    sent.clear();
    await tester.tap(find.bySemanticsLabel('New agent in work'));
    await tester.pumpAndSettle();
    expect(find.text('Opens in laptop › work'), findsOneWidget);
    expect(find.text('Name'), findsOneWidget);
    expect(find.text('/home/me/src/pirc'), findsOneWidget, reason: "pirc's folder, chosen");
    // The folders of the host's saved sessions, after its live ones'.
    final past = SessionMessage.fromBuffer(sent.lastWhere((f) => f.hasRouted()).routed.payload).listPastSessions;
    expect(past.allFolders, isTrue);
    final f = sent.lastWhere((f) => f.hasRouted());
    model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: SessionMessage(pastSessions: PastSessions(requestId: past.requestId, sessions: [
      PastSession(path: '/p/1.jsonl', cwd: '/home/me/src/site'),
      PastSession(path: '/p/2.jsonl', cwd: '/home/me/src/blog'),
    ])).writeToBuffer())));
    await tester.pumpAndSettle();
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('launch_light.png')));
    // Change: the folders it used last, once each though live and saved.
    await tester.tap(find.text('Folder'));
    await tester.pumpAndSettle();
    expect(find.text('RECENT ON LAPTOP'), findsOneWidget);
    expect(find.text('/home/me/src/blog'), findsOneWidget);
    expect(find.text('/home/me/src/site'), findsOneWidget, reason: 'once, though live and saved');
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('launch_folders_light.png')));
    // Searched: what matches.
    await tester.enterText(find.descendant(of: find.byType(LaunchSheet), matching: find.byType(CupertinoTextField)), 'blo');
    await tester.pump();
    expect(find.text('/home/me/src/site'), findsNothing);
    // A folder tapped is only chosen; Start opens pi there.
    sent.clear();
    await tester.tap(find.text('/home/me/src/blog'));
    await tester.pumpAndSettle();
    expect(sent.where((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasLaunch()), isEmpty);
    expect(find.text('/home/me/src/blog'), findsOneWidget, reason: 'the folder line');
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('launch_chosen_light.png')));
    await tester.ensureVisible(find.text('Start agent'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start agent'));
    await tester.pump();
    final launch = SessionMessage.fromBuffer(sent.lastWhere((f) => f.hasRouted()).routed.payload).launch;
    expect(launch.cwd, '/home/me/src/blog');
    expect(launch.name, 'blog', reason: "the folder's");
    expect(find.text('Opening pi in /home/me/src/blog…'), findsOneWidget);
    model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: SessionMessage(accepted: Accepted(requestId: launch.requestId)).writeToBuffer())));
    await tester.pump();
    expect(opened, isEmpty, reason: 'not until the new pi connects');
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i5', 'laptop', SessionAnnouncement(cwd: '/home/me/src/blog', hostname: 'laptop.local', launchId: launch.requestId)))));
    await tester.pumpAndSettle();
    expect(find.byType(LaunchSheet), findsNothing, reason: 'the sheet closed');
    expect(opened, ['0101010101010101-i5']);
    // Its history, which the client asks for as it connects.
    final h = sent.lastWhere((f) => f.hasRouted() && f.routed.session.instanceId == 'i5');
    final asked = SessionMessage.fromBuffer(h.routed.payload).historyRequest;
    model.client.onFrame(Frame(routed: Routed(session: h.routed.session, payload: SessionMessage(history: History(requestId: asked.requestId, seq: Int64(1))).writeToBuffer())));
    await tester.pump();
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("a new agent from the whole list: the place it opens in, changed, and the machines where none can", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i6', 'box', SessionAnnouncement(name: 'deploy', cwd: '/srv/deploy', hostname: 'box', launcher: 'tmux', startedAt: ts(DateTime.now().millisecondsSinceEpoch), place: Place(kind: 'tmux', group: 'ops', window: 'deploy'))))));
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:server'}), still: true));
    await tester.pump();
    sent.clear();
    await tester.tap(find.bySemanticsLabel('New agent'));
    await tester.pumpAndSettle();
    expect(find.text('Opens in box › ops'), findsOneWidget, reason: 'the most recent');
    expect(find.text('A new window in tmux session ops'), findsOneWidget);
    expect(find.descendant(of: find.byType(LaunchSheet), matching: find.text('/srv/deploy')), findsOneWidget, reason: "deploy's folder");
    expect(sent.where((f) => f.hasRouted()).last.routed.session.instanceId, 'i6', reason: 'its folders asked of it');
    // Change: the places by computer, and those where none can, saying why.
    await tester.tap(find.text('Change').last);
    await tester.pumpAndSettle();
    expect(find.descendant(of: find.byType(LaunchSheet), matching: find.text('BOX')), findsOneWidget);
    expect(find.descendant(of: find.byType(LaunchSheet), matching: find.text('ops')), findsOneWidget);
    expect(find.descendant(of: find.byType(LaunchSheet), matching: find.text('work')), findsOneWidget);
    expect(find.text('A new window in tmux session work'), findsOneWidget);
    expect(find.descendant(of: find.byType(LaunchSheet), matching: find.text('SERVER')), findsOneWidget);
    expect(find.text("Can't start one here"), findsOneWidget);
    expect(find.text('nothing there can start one: pi starts agents while it runs in Rex, herdr, zellij, tmux or cmux, or with none running once /pirc launcher has run there; Claude Code, only while one of its sessions is open there'), findsOneWidget);
    await tester.tap(find.descendant(of: find.byType(LaunchSheet), matching: find.text('work')));
    await tester.pumpAndSettle();
    expect(find.text('Opens in laptop › work'), findsOneWidget);
    expect(find.descendant(of: find.byType(LaunchSheet), matching: find.text('/home/me/src/pirc')), findsOneWidget, reason: "pirc's folder");
    expect(find.descendant(of: find.byType(LaunchSheet), matching: find.text('/srv/deploy')), findsNothing, reason: "the other machine's folders gone");
    expect(sent.where((f) => f.hasRouted()).last.routed.session.instanceId, 'i1', reason: 'its folders asked of it');
    sent.clear();
    await tester.ensureVisible(find.text('Start agent'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start agent'));
    await tester.pump();
    final f = sent.lastWhere((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasLaunch());
    expect(f.routed.session.instanceId, 'i1', reason: 'opened by the pi chosen');
    expect(SessionMessage.fromBuffer(f.routed.payload).launch.cwd, '/home/me/src/pirc');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(milliseconds: connectMs));
  });

  testWidgets("a chat's path, beside the list: its host and group are links to their lists, its window and folder not", (tester) async {
    tester.view.devicePixelRatio = 2;
    tester.view.physicalSize = const Size(1366 * 2, 1024 * 2);
    addTearDown(tester.view.reset);
    final model = await fixture(tester);
    final shown = <(String, String?)>[];
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1', wide: true, show: (h, g) => shown.add((h, g))), size: const Size(1366, 1024)));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('Sessions in work'));
    await tester.tap(find.bySemanticsLabel('Sessions on laptop'));
    expect(shown, [('laptop', 'work'), ('laptop', null)]);
    expect(find.text(' · pirc · pirc'), findsOneWidget, reason: 'after dots, not a path');
    for (final label in ['Sessions in work', 'Sessions on laptop']) {
      expect(tester.getSize(find.bySemanticsLabel(label)).height, greaterThanOrEqualTo(24));
    }
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  });

  testWidgets("a new agent from the chat's actions, connecting before the launch is answered, its chat opened", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final opened = <String>[];
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1', open: opened.add), still: true));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('Session actions'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('New agent'));
    await tester.pumpAndSettle();
    expect(find.text('Another pi beside this one, in laptop › work'), findsOneWidget);
    await tester.tap(find.text('New agent'));
    await tester.pumpAndSettle();
    expect(find.text('Opens in laptop › work'), findsOneWidget, reason: 'said, though there is no choice');
    expect(find.text('Change'), findsOneWidget, reason: 'only the folder changes');
    await tester.enterText(find.descendant(of: find.byType(LaunchSheet), matching: find.byType(CupertinoTextField)), 'fix the login redirect');
    // This agent's folder, chosen at first.
    sent.clear();
    await tester.ensureVisible(find.text('Start agent'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start agent'));
    await tester.pump();
    final f = sent.lastWhere((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasLaunch());
    final launch = SessionMessage.fromBuffer(f.routed.payload).launch;
    expect(launch.cwd, '/home/me/src/pirc');
    expect(launch.name, 'fix the login redirect', reason: "its window's name too");
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i5', 'laptop', SessionAnnouncement(cwd: '/home/me/src/pirc', hostname: 'laptop.local', launchId: launch.requestId)))));
    await tester.pumpAndSettle();
    expect(opened, ['0101010101010101-i5'], reason: 'before the answer');
    final named = [for (final f in sent) if (f.hasRouted() && f.routed.session.instanceId == 'i5' && SessionMessage.fromBuffer(f.routed.payload).hasRename()) SessionMessage.fromBuffer(f.routed.payload).rename];
    expect(named.single.name, 'fix the login redirect', reason: "the session's name, given once it connects");
    model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: SessionMessage(accepted: Accepted(requestId: launch.requestId)).writeToBuffer())));
    final h = sent.lastWhere((f) => f.hasRouted() && f.routed.session.instanceId == 'i5');
    model.client.onFrame(Frame(routed: Routed(session: h.routed.session, payload: SessionMessage(history: History(requestId: SessionMessage.fromBuffer(h.routed.payload).historyRequest.requestId, seq: Int64(1))).writeToBuffer())));
    await tester.pumpAndSettle();
    expect(opened, ['0101010101010101-i5'], reason: 'once');
    await tester.pump(const Duration(milliseconds: connectMs));
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('a new agent refused, said why, and one typed in that never connects', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:server'}), still: true));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('New agent in work'));
    await tester.pumpAndSettle();
    final fields = find.descendant(of: find.byType(LaunchSheet), matching: find.byType(CupertinoTextField));
    await tester.tap(find.text('Folder'));
    await tester.pumpAndSettle();
    await tester.enterText(fields, '~/nowhere');
    await tester.pump(const Duration(milliseconds: checkMs));
    await tester.tap(find.text('Use this folder'));
    await tester.pumpAndSettle();
    await tester.enterText(fields, 'notes');
    await tester.pump();
    sent.clear();
    await tester.ensureVisible(find.text('Start agent'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start agent'));
    await tester.pump();
    final launch = SessionMessage.fromBuffer(sent.lastWhere((f) => f.hasRouted()).routed.payload).launch;
    expect(launch.cwd, '~/nowhere');
    expect(launch.name, 'notes', reason: 'the name typed');
    final f = sent.lastWhere((f) => f.hasRouted());
    model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: SessionMessage(error: Error(requestId: launch.requestId, code: ErrorCode.ERROR_CODE_INVALID, message: 'no folder ~/nowhere on this host')).writeToBuffer())));
    await tester.pump();
    expect(find.text('no folder ~/nowhere on this host'), findsOneWidget);
    // Accepted, and nothing connects.
    sent.clear();
    await tester.tap(find.text('Folder'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('/home/me/src/pirc'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('Start agent'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start agent'));
    await tester.pump();
    final again = SessionMessage.fromBuffer(sent.lastWhere((f) => f.hasRouted()).routed.payload).launch;
    model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: SessionMessage(accepted: Accepted(requestId: again.requestId)).writeToBuffer())));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: connectMs));
    expect(find.textContaining('has not connected yet'), findsOneWidget);
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('an agent waiting at startup on a computer with no sessions: its card in the New agent sheet, in the list under the computer, and on its page', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final solo = List<int>.filled(32, 3);
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: SessionEntry(
      session: SessionRef(hostKey: solo, sessionId: 's-l1', instanceId: 'l1'),
      hostLabel: 'solo',
      payload: SessionAnnouncement(cwd: '/home/me', hostname: 'solo.local', startsAgents: true, launcher: 'tmux', launcherLabel: 'new tmux window', requests: ['launch', 'list_past_sessions']).writeToBuffer(),
    ))));
    model.client.modelAgents(solo, [(id: 'claude-code', name: 'Claude Code', launch: true, why: '')]);
    model.client.pastFolders = (ref, agent) async => ['/home/me/untrusted'];
    model.client.launchAgent = (ref, agent, folder, name, {bool beside = false}) async => (launchId: 'L9', error: null);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, host: 'solo'), still: true));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('New agent on solo'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start Claude Code'));
    await tester.pump();
    expect(find.textContaining('Opening Claude Code in'), findsOneWidget);
    const screen = 'Do you trust the files in this folder?';
    model.client.modelPending(solo, [(launchId: 'L9', agent: 'claude-code', folder: '/home/me/untrusted', name: '', state: 1, screen: screen, openedAt: 1, screenAt: 2, why: '')]);
    await tester.pump();
    expect(find.text(screen), findsNWidgets(2), reason: 'in the sheet at once, and on the page behind it');
    expect(find.textContaining('Opening Claude Code in'), findsNothing);
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(find.text(screen), findsOneWidget, reason: "on the computer's page");
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}), still: true));
    await tester.pump();
    await tester.dragUntilVisible(find.text(screen), find.byType(Scrollable).first, const Offset(0, -200));
    expect(find.text('solo'), findsWidgets, reason: 'listed while an agent waits there');
    model.client.modelPending(solo, []);
    await tester.pump();
    expect(find.text(screen), findsNothing);
    expect(find.text('solo'), findsNothing, reason: 'no sessions and none waiting: not listed');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(milliseconds: connectMs));
  }, variant: ios);

  testWidgets('an agent waiting at startup less than 10 s: no card in the list yet, as most launches connect by then; shown once older', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final solo = List<int>.filled(32, 3);
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: SessionEntry(
      session: SessionRef(hostKey: solo, sessionId: 's-l1', instanceId: 'l1'),
      hostLabel: 'solo',
      payload: SessionAnnouncement(cwd: '/home/me', hostname: 'solo.local', startsAgents: true, launcher: 'tmux', launcherLabel: 'new tmux window', requests: ['launch']).writeToBuffer(),
    ))));
    const screen = 'Do you trust the files in this folder?';
    final opened = DateTime.now().millisecondsSinceEpoch;
    model.client.modelPending(solo, [(launchId: 'L9', agent: 'claude-code', folder: '/home/me', name: '', state: 1, screen: screen, openedAt: opened, screenAt: opened + 2000, why: '')]);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, host: 'solo'), still: true));
    await tester.pump();
    expect(find.text(screen), findsNothing, reason: 'too young for its card');
    // The computer's next read says it has waited 10 s.
    model.client.modelPending(solo, [(launchId: 'L9', agent: 'claude-code', folder: '/home/me', name: '', state: 1, screen: screen, openedAt: opened, screenAt: opened + pendingQuietMs, why: '')]);
    await tester.pump();
    expect(find.text(screen), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 11));
  }, variant: ios);

  testWidgets("a computer with no agents running: the sheet's recent folders are the picked agent's saved sessions, asked of the computer", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('l1', 'nas', SessionAnnouncement(
      cwd: '/home/me', hostname: 'nas.local', startsAgents: true, launcher: 'tmux', launcherLabel: 'new tmux window',
      requests: ['launch', 'list_past_sessions', 'check_folder'],
    )))));
    model.client.modelAgents(hostKey, [
      (id: 'pi', name: 'pi', launch: true, why: ''),
      (id: 'claude-code', name: 'Claude Code', launch: true, why: ''),
    ]);
    final asked = <String>[];
    model.client.pastFolders = (ref, agent) async {
      asked.add('${ref.instanceId} $agent');
      return agent == 'pi' ? ['/home/me/src/pirc', '/home/me/notes'] : ['/home/me/src/site'];
    };
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, host: 'nas'), still: true));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('New agent on nas'));
    await tester.pumpAndSettle();
    expect(asked, ['l1 pi']);
    expect(find.text('/home/me/src/pirc'), findsWidgets, reason: 'the newest, chosen');
    await tester.tap(find.text('Claude Code'));
    await tester.pumpAndSettle();
    expect(asked, ['l1 pi', 'l1 claude-code'], reason: 'asked again for the agent picked');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(milliseconds: connectMs));
  });

  testWidgets("a machine's launcher: not a session, its machine not listed without sessions, a new agent through it, a typed folder checked, and away", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    sent.clear();
    final ref = SessionRef(hostKey: hostKey, sessionId: 's-l1', instanceId: 'l1');
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('l1', 'nas', SessionAnnouncement(
      cwd: '/home/me', hostname: 'nas.local', startsAgents: true, launcher: 'tmux', launcherLabel: 'new tmux window',
      launcherDescription: 'a window in tmux session pirc', updateAvailable: '0.4.1', requests: ['launch', 'list_past_sessions', 'check_folder'],
      place: Place(kind: 'tmux', group: 'pirc', window: 'launcher'),
    )))));
    expect(sent.where((f) => f.hasRouted() && f.routed.session.instanceId == 'l1'), isEmpty, reason: 'no history asked of it');
    expect(model.sessions.where((s) => s.startsAgents == true), isEmpty);
    expect(model.launchers.single.session.hostLabel, 'nas');
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:server'}), still: true));
    await tester.pump();
    expect(find.bySemanticsLabel('Activity, 1 asking'), findsOneWidget, reason: 'not counted');
    expect(find.text(hostLine('nas')), findsNothing, reason: 'New starts agents there');
    expect(find.text('nas'), findsNothing);
    expect(find.text('launcher', findRichText: true), findsNothing);

    // From the counts: the machine's groups first, then the launcher.
    sent.clear();
    await tester.tap(find.bySemanticsLabel('New agent'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Change').last);
    await tester.pumpAndSettle();
    expect(find.descendant(of: find.byType(LaunchSheet), matching: find.text('NAS')), findsOneWidget);
    expect(find.text('On its own'), findsOneWidget);
    expect(find.text('A window in tmux session pirc'), findsOneWidget, reason: 'as the computer says it opens one');
    sent.clear();
    await tester.tap(find.text('On its own'));
    await tester.pumpAndSettle();
    expect(find.text('Opens in nas · new tmux window'), findsOneWidget);
    expect(find.text('A window in tmux session pirc'), findsOneWidget, reason: 'its description, not "Beside"');
    expect(find.textContaining('Beside'), findsNothing);
    // No folder of its own: the machine's past ones, the most recent chosen.
    final past = SessionMessage.fromBuffer(sent.lastWhere((f) => f.hasRouted()).routed.payload).listPastSessions;
    model.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(pastSessions: PastSessions(requestId: past.requestId, sessions: [
      PastSession(path: '/p/1.jsonl', cwd: '/srv/media'),
      PastSession(path: '/p/2.jsonl', cwd: '/srv/backup'),
    ])).writeToBuffer())));
    await tester.pumpAndSettle();
    expect(find.text('/srv/media'), findsOneWidget, reason: 'the most recent, chosen');
    await tester.tap(find.text('Folder'));
    await tester.pumpAndSettle();
    expect(find.text('/home/me'), findsNothing);
    expect(tester.widget<SheetRow>(find.ancestor(of: find.text('/srv/media'), matching: find.byType(SheetRow))).checked, isTrue);

    // A path typed into the search: checked after the last key, Use this
    // folder held until it is taken.
    final field = tester.widget<CupertinoTextField>(find.descendant(of: find.byType(LaunchSheet), matching: find.byType(CupertinoTextField)).first);
    expect(field.autocorrect, isFalse);
    expect(field.enableSuggestions, isFalse);
    expect(field.textCapitalization, TextCapitalization.none);
    expect(field.spellCheckConfiguration, isNull);
    sent.clear();
    await tester.enterText(find.descendant(of: find.byType(LaunchSheet), matching: find.byType(CupertinoTextField)).first, '/nope');
    await tester.pump();
    expect(find.text('Checking on nas…'), findsOneWidget);
    expect(sent.where((f) => f.hasRouted()), isEmpty, reason: 'not before 300 ms');
    await tester.pump(const Duration(milliseconds: checkMs));
    final check = SessionMessage.fromBuffer(sent.lastWhere((f) => f.hasRouted()).routed.payload).checkFolder;
    expect(check.path, '/nope');
    model.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(error: Error(requestId: check.requestId, code: ErrorCode.ERROR_CODE_INVALID, message: 'no such folder: /nope')).writeToBuffer())));
    await tester.pump();
    expect(find.text('No such folder: /nope'), findsOneWidget);
    expect(tester.widget<SheetRow>(find.ancestor(of: find.text('Use this folder'), matching: find.byType(SheetRow))).disabled, isTrue, reason: 'refused, it is off');
    await tester.enterText(find.descendant(of: find.byType(LaunchSheet), matching: find.byType(CupertinoTextField)).first, '/srv/new/');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: checkMs));
    final ok = SessionMessage.fromBuffer(sent.lastWhere((f) => f.hasRouted()).routed.payload).checkFolder;
    model.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(accepted: Accepted(requestId: ok.requestId)).writeToBuffer())));
    await tester.pump();
    expect(find.text('On nas.'), findsOneWidget);
    await tester.tap(find.text('Use this folder'));
    await tester.pumpAndSettle();
    sent.clear();
    await tester.ensureVisible(find.text('Start agent'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start agent'));
    await tester.pump();
    final f = sent.lastWhere((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasLaunch());
    expect(f.routed.session.instanceId, 'l1');
    expect(SessionMessage.fromBuffer(f.routed.payload).launch.cwd, '/srv/new/', reason: 'its trailing slash kept');
    Navigator.of(tester.element(find.byType(LaunchSheet))).pop();
    await tester.pumpAndSettle();

    // Its own page: none running, New agent, and the newer release.
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, host: 'nas')));
    await tester.pump();
    expect(find.text('No agents running'), findsOneWidget);
    expect(find.text('Start one on nas.'), findsOneWidget);
    expect(find.bySemanticsLabel('New agent on nas'), findsOneWidget);
    expect(find.textContaining('PiRC 0.4.1 is available on nas · run pi update there', findRichText: true), findsOneWidget);
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('launcher_host_light.png')));
    await tester.tap(find.bySemanticsLabel('New agent on nas'));
    await tester.pumpAndSettle();
    expect(find.text('Opens in nas · new tmux window'), findsOneWidget);
    Navigator.of(tester.element(find.byType(LaunchSheet))).pop();
    await tester.pumpAndSettle();

    // Unable to start one (no tmux): dimmed, saying why, as when away.
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('l1', 'nas', SessionAnnouncement(
      cwd: '/home/me', hostname: 'nas.local', startsAgents: true, requests: ['launch', 'list_past_sessions', 'check_folder'],
      launcherUnavailable: 'tmux is not installed: install it, or set launch in host.json',
    )))));
    await tester.pump();
    expect(find.text("Can't start one: tmux is not installed: install it, or set launch in host.json"), findsOneWidget);
    final unable = find.bySemanticsLabel('New agent on nas, unavailable: tmux is not installed: install it, or set launch in host.json');
    expect(unable, findsOneWidget);
    await tester.tap(unable);
    await tester.pumpAndSettle();
    expect(find.byType(LaunchSheet), findsNothing);
    expect(find.text('Tmux is not installed: install it, or set launch in host.json'), findsOneWidget);
    await tester.tap(find.text('OK'));
    await tester.pumpAndSettle();

    // Away: its page's New agent dimmed but saying why.
    model.client.onFrame(Frame(sessionEnded: SessionEnded(session: ref)));
    await tester.pump(const Duration(milliseconds: endGraceMs));
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, host: 'nas'), still: true));
    await tester.pump();
    final away = find.bySemanticsLabel(RegExp(r'^New agent on nas, unavailable: offline since '));
    expect(away, findsOneWidget);
    await tester.tap(away);
    await tester.pumpAndSettle();
    expect(find.text("Can't start agents on nas"), findsOneWidget);
    expect(find.textContaining('It has been offline since '), findsOneWidget);
    await tester.tap(find.text('OK'));
    await tester.pumpAndSettle();
    expect(find.byType(LaunchSheet), findsNothing);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(milliseconds: connectMs));
   }, variant: both);

  testWidgets('a reply in Markdown', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3')));
    await tester.pump();
    expect(find.text('ts'), findsOneWidget, reason: "the code block's language");
    expect(find.text('src/version.ts'), findsOneWidget, reason: 'and its file');
    expect(find.textContaining('export const version'), findsOneWidget);
    expect(find.text('Page'), findsOneWidget, reason: "the table's head");
    expect(find.text('Copy'), findsNWidgets(2), reason: 'the code and the reply');
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('markdown_light.png')));
  }, skip: !drawsGoldens, variant: ios);

  // pi writing in release (i1), a piece of block 0 at a time.
  var seq = 2;
  Future<void> event(WidgetTester tester, PircModel model, SessionEvent e) async {
    model.client.onFrame(Frame(routed: Routed(
      session: SessionRef(hostKey: hostKey, sessionId: 's-i1', instanceId: 'i1'),
      payload: SessionMessage(event: e..seq = Int64(++seq)..at = ts(now)).writeToBuffer(),
    )));
    // The frame, and the one the chat asks for after it, placing its centre.
    await tester.pump();
    await tester.pump();
  }

  Future<void> delta(WidgetTester tester, PircModel model, String text, {String id = 'a9', String turn = 't'}) =>
      event(tester, model, SessionEvent(assistantDelta: AssistantDelta(messageId: id, turnId: turn, text: text)));

  testWidgets("a wide screen: words in a column of 640, code too wide for it grows beside it; on a phone, it offers full screen", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    // A tablet's width, the chat beside nothing: rows span more than the column.
    const size = Size(1194, 834);
    tester.view.physicalSize = size * 3;
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1', wide: true), size: size));
    await tester.pump();
    final long = 'log.warn("relay closed the socket", { code, reason: socket.closeReason, after: Date.now() - openedAt, attempt: backoff.attempt, host })';
    await delta(tester, model, 'The relay logs it:\n\n```ts\n$long\n```\n');
    await tester.pump();
    await tester.pump();
    final words = tester.getRect(find.text('The relay logs it:'));
    final code = tester.getRect(find.ancestor(of: find.text('ts'), matching: find.byType(Container)).first);
    expect(words.left, moreOrLessEquals((size.width - 640) / 2, epsilon: 1), reason: 'the words in the centred column');
    expect(code.width, greaterThan(640), reason: 'the code grows beside it');
    expect((code.center.dx - size.width / 2).abs(), lessThan(2), reason: 'centred on the column');
    if (sfMono.existsSync()) expect(find.text('Full screen'), findsNothing, reason: 'grown, it fits');
    if (drawsGoldens) await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('wide_code_light.png')));
    // A phone: the column is the screen; the code scrolls, and opens full screen.
    tester.view.physicalSize = const Size(390, 844) * 3;
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    await tester.pump();
    await tester.pump();
    await tester.pump();
    expect(find.text('Full screen'), findsOneWidget);
    await tester.tap(find.text('Full screen'));
    await tester.pumpAndSettle();
    expect(find.text('Turn the phone sideways to see more'), findsOneWidget);
    expect(find.textContaining('relay closed the socket'), findsOneWidget, reason: 'full screen, the chat under it');
  }, variant: ios);

  testWidgets('the message box grows with a long message, to two fifths of the screen above the keyboard, then scrolls', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3')));
    await tester.pump();
    final box = find.byType(CupertinoTextField);
    final one = tester.getSize(box).height;
    await tester.enterText(box, List.filled(30, 'a line of a long prompt').join('\n'));
    await tester.pump();
    final grown = tester.getSize(box).height;
    expect(grown, greaterThan(one + 6 * 21), reason: 'past the six lines it used to stop at');
    expect(grown, lessThanOrEqualTo(844 * 0.4 + 24), reason: 'two fifths of the screen, then it scrolls');
    // The keyboard up: two fifths of what is left above it.
    tester.view.viewInsets = FakeViewPadding(bottom: 300 * tester.view.devicePixelRatio);
    addTearDown(tester.view.resetViewInsets);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3'), keyboard: 300));
    await tester.pump();
    expect(tester.getSize(box).height, lessThan(grown));
    expect(tester.getSize(box).height, lessThanOrEqualTo((844 - 300) * 0.4 + 24));
  }, variant: ios);

  testWidgets("a reply as it streams parses nothing else: the chat's finished replies are kept, and the list is not told", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    var listTold = 0;
    model.lists.addListener(() => listTold++);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    seq = 2;
    await delta(tester, model, 'The checks pass.');
    final before = markdownParses;
    for (final w in [' Tagging', ' 0.2', ' now.']) {
      await delta(tester, model, w);
    }
    expect(markdownParses - before, 3, reason: 'the growing reply alone, once a word');
    expect(listTold, 0, reason: "a reply's words are its chat's alone");
  });

  testWidgets('a reply as it streams: a cursor after its last word, or under its code', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    seq = 2;
    await delta(tester, model, 'The checks pass. Tagging **0.2**');
    expect(find.byType(Cursor), findsOneWidget);
    expect(find.descendant(of: find.byType(RichText), matching: find.byType(Cursor)), findsOneWidget, reason: 'in the last line');
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('streaming_text_light.png')));
    await delta(tester, model, ' with:\n\n```sh\ngit tag v0.2.0\n```');
    expect(find.descendant(of: find.byType(RichText), matching: find.byType(Cursor)), findsNothing, reason: 'under the code block');
    expect(find.byType(Cursor), findsOneWidget);
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('streaming_light.png')));
    // It blinks as the web's does: full, half, none, half.
    final bar = find.descendant(of: find.byType(Cursor), matching: find.byType(Opacity));
    final seen = <double>[];
    for (var i = 0; i < 5; i++) {
      seen.add(tester.widget<Opacity>(bar).opacity);
      await tester.pump(const Duration(milliseconds: 250));
    }
    expect(seen, [1, 0.5, 0, 0.5, 1]);
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("the message box's small controls: each a whole 44 points to tap", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    await tester.pump();
    // As the web page's New on a phone: 36 round, in the box's second row.
    for (final f in [find.bySemanticsLabel('Stop turn'), find.bySemanticsLabel(RegExp('^Add an image'))]) {
      final size = tester.getSize(f);
      expect(size.width >= 36 && size.height >= 36, isTrue, reason: '$f: $size');
    }
  });

  group("the session list, as Rex's", () {
    // Two groups on a third machine, last by name: ops busy now, old quiet for eight days.
    Future<PircModel> withBox(WidgetTester tester) async {
      final model = await fixture(tester);
      final d = 24 * 3600 * 1000;
      model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i5', 'yard', SessionAnnouncement(name: 'deploy', cwd: '/srv', hostname: 'yard', startedAt: ts(now - 60000), place: Place(kind: 'tmux', group: 'ops', window: 'deploy'))))));
      model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i6', 'yard', SessionAnnouncement(name: 'archive', cwd: '/srv', hostname: 'yard', startedAt: ts(now - 8 * d), place: Place(kind: 'tmux', group: 'old', window: 'archive'))))));
      return model;
    }

    Finder tileDots(Color c) => find.byWidgetPredicate((w) => w is Container && w.constraints?.maxWidth == 11 && (w.decoration as BoxDecoration?)?.color == c);
    final busy = find.byWidgetPredicate((w) => w.runtimeType.toString() == '_Busy');

    testWidgets('the hosts by name, whoever did something last', (tester) async {
      await phone(tester);
      final model = await withBox(tester);
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}), still: true));
      await tester.pump();
      final y = [for (final h in ['laptop', 'server', 'yard']) tester.getTopLeft(find.text(h)).dy];
      expect(y, [...y]..sort(), reason: 'yard started a minute ago, and is still last');
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets("a row's second line and time from the host's announcement alone, before any history", (tester) async {
      await phone(tester);
      final model = await withBox(tester);
      model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i7', 'yard', SessionAnnouncement(name: 'build', cwd: '/srv', hostname: 'yard', startedAt: ts(now - 3 * 3600000), place: Place(kind: 'tmux', group: 'ops', window: 'build'), latestMessage: LatestMessage(fromUser: true, text: 'ship it', at: ts(now - 2 * 3600000)))))));
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}), still: true));
      await tester.pump();
      expect(find.text('You: ship it'), findsOneWidget);
      final row = find.ancestor(of: find.text('build'), matching: find.byType(Row)).first;
      expect(find.descendant(of: row, matching: find.text('2h')), findsOneWidget, reason: 'when it was written, not when the session started');
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets("a host's sessions in no group come first, on a card of their own under its name, then its groups", (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}), still: true));
      await tester.pump();
      final host = tester.getTopLeft(find.text('laptop')).dy;
      final loose = [for (final n in ['fix the flaky tests', 'docs']) tester.getTopLeft(find.text(n)).dy];
      final group = tester.getTopLeft(find.text('work')).dy;
      final grouped = tester.getTopLeft(find.text('release')).dy;
      expect(loose.every((y) => y > host && y < group), isTrue, reason: 'laptop $host, loose $loose, work $group');
      expect(grouped, greaterThan(group));
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets("a host's name stays at the top while its sessions scroll under it, until the next host's pushes it off", (tester) async {
      await phone(tester);
      final model = await withBox(tester);
      // acre first, by name, with enough sessions to scroll under its name.
      for (var i = 0; i < 14; i++) {
        model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('y$i', 'acre', SessionAnnouncement(name: 'job $i', cwd: '/srv', hostname: 'acre', startedAt: ts(now - 120000 - i * 1000))))));
      }
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}), still: true));
      await tester.pump();
      final top = MediaQuery.paddingOf(tester.element(find.byType(SessionsScreen))).top;
      final acre = find.text('acre');
      final start = tester.getTopLeft(acre).dy;
      await tester.drag(find.byType(CustomScrollView), const Offset(0, -500));
      await tester.pump();
      final held = tester.getTopLeft(acre).dy;
      expect(find.text('job 13').hitTestable(), findsNothing, reason: 'the oldest, first, scrolled away');
      expect(held, lessThanOrEqualTo(start), reason: 'first on the list, already at the top');
      expect(held, greaterThanOrEqualTo(top), reason: 'under the status bar, held at the top');
      expect(held, lessThan(top + 48));
      expect(acre.hitTestable(), findsOneWidget, reason: 'on top of the rows passing under it');
      // On to laptop, whose name takes the top.
      await tester.dragUntilVisible(find.text('laptop'), find.byType(CustomScrollView), const Offset(0, -200));
      await tester.pump();
      // Its name to the top, and a little of its sessions under it.
      await tester.drag(find.byType(CustomScrollView), Offset(0, -(tester.getTopLeft(find.text('laptop')).dy - top) - 100));
      await tester.pump();
      final laptop = tester.getTopLeft(find.text('laptop')).dy;
      expect(laptop, greaterThanOrEqualTo(top));
      expect(laptop, lessThan(top + 48));
      expect(acre.hitTestable(), findsNothing, reason: "pushed off by laptop's");
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets("a row's dot: orange while pi asks, green when something is new, none else; pulsing dots while pi works", (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      model.markUnread(model.sessions.firstWhere((s) => s.hostLabel == 'server').id);
      for (final look in [Look.light, Look.dark]) {
        await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}), brightness: look == Look.dark ? Brightness.dark : Brightness.light, still: true));
        await tester.pump();
        expect(tileDots(look.asks), findsOneWidget, reason: 'fix the flaky tests asks');
        expect(tileDots(look.fresh), findsNWidgets(2), reason: "docs finished, and server's session marked new");
        expect(tileDots(look.attn), findsNothing, reason: 'not the sand, at this size');
        expect(busy, findsOneWidget, reason: 'release works');
      }
      expect(Look.light.asks, const Color(0xFFA8380A));
      expect(Look.dark.asks, const Color(0xFFFF8A50));
      expect(Look.light.fresh, const Color(0xFF237A35));
      expect(Look.dark.fresh, const Color(0xFF69DB7C));
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets('folding: a group quiet for a week starts folded, a fold chosen is kept, a folded host says its count and what needs you', (tester) async {
      await phone(tester);
      final model = await withBox(tester);
      var kept = <String>{};
      Widget list() => frame(SessionsScreen(model: model, open: (_) {}, folded: kept, onFold: (k) => kept = k), still: true);
      await tester.pumpWidget(list());
      await tester.pump();
      expect(find.text('deploy'), findsOneWidget, reason: 'ops is busy');
      expect(find.text('archive'), findsNothing, reason: 'old has been quiet for eight days');
      await tester.tap(find.text('old'));
      await tester.pump();
      expect(find.text('archive'), findsOneWidget);
      expect(kept, {'+g:yard/old'}, reason: 'opened by choice, kept');
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(list());
      await tester.pump();
      expect(find.text('archive'), findsOneWidget, reason: 'still open');
      // A host folded: its count and an orange dot for its question.
      await tester.tap(find.text(hostLine('laptop')));
      await tester.pump();
      expect(kept, {'+g:yard/old', 'h:laptop'});
      expect(find.text('release'), findsNothing);
      expect(find.text('3'), findsOneWidget, reason: "laptop's count");
      expect(find.byWidgetPredicate((w) => w is Container && w.constraints?.maxWidth == 8 && (w.decoration as BoxDecoration?)?.color == Look.light.asks), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(list());
      await tester.pump();
      expect(find.text('release'), findsNothing, reason: 'still folded');
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets("search: every session flat, the most recent first, each saying its host and group; what matched in a name bold and underlined in green", (tester) async {
      await phone(tester);
      final model = await withBox(tester);
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:laptop', 'h:yard'}), still: true));
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('Search'));
      await tester.pump();
      expect(find.text('Most recent first'), findsOneWidget);
      expect(find.text('archive'), findsOneWidget, reason: 'folded or quiet, every session is listed');
      expect(find.text('release'), findsOneWidget);
      final rows = [for (final n in ['deploy', 'fix the flaky tests', 'archive']) tester.getTopLeft(find.text(n)).dy];
      expect(rows, [...rows]..sort(), reason: 'a minute ago, three minutes, eight days');
      expect(find.textContaining('yard · ops', findRichText: true), findsOneWidget);
      expect(find.textContaining('laptop · work', findRichText: true), findsOneWidget);
      await tester.enterText(find.byType(CupertinoTextField), 'releas');
      await tester.pump();
      final name = tester.widget<RichText>(find.descendant(of: find.byType(SessionsScreen), matching: find.byWidgetPredicate((w) => w is RichText && w.text.toPlainText() == 'release')));
      final hits = <TextStyle>[];
      name.text.visitChildren((span) {
        if (span is TextSpan && (span.text ?? '').isNotEmpty && span.style?.decoration == TextDecoration.underline) hits.add(span.style!);
        return true;
      });
      expect(hits, isNotEmpty, reason: 'the matched letters');
      expect(hits.every((h) => h.fontWeight == FontWeight.w700 && h.decorationColor == Look.light.accent), isTrue, reason: 'bold, in green');
      expect(find.textContaining('laptop · work', findRichText: true), findsOneWidget, reason: 'where it runs');
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets("Activity's options, the button held: how it groups, quiet ones, every host or one's page, add a host", (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      var added = 0;
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, addHost: (_) => added++), still: true));
      await tester.pump();
      await tester.longPress(find.bySemanticsLabel(RegExp('^Activity')));
      await tester.pumpAndSettle();
      final sheet = find.byType(Sheet);
      for (final t in ['Activity', 'Group', 'By what needs you', 'By host and group', 'Quiet sessions too', 'Hosts', 'All', 'Add a host']) {
        expect(find.descendant(of: sheet, matching: find.text(t)), findsOneWidget, reason: t);
      }
      expect(find.descendant(of: sheet, matching: find.text('laptop')), findsOneWidget);
      expect(find.descendant(of: sheet, matching: find.text('server')), findsOneWidget);
      final order = [for (final t in ['By what needs you', 'Quiet sessions too', 'All', 'laptop', 'Add a host']) tester.getTopLeft(find.descendant(of: sheet, matching: find.text(t))).dy];
      expect(order, [...order]..sort());
      await tester.ensureVisible(find.descendant(of: sheet, matching: find.text('Add a host')));
      await tester.tap(find.descendant(of: sheet, matching: find.text('Add a host')));
      await tester.pumpAndSettle();
      expect(added, 1);
      // A grouping chosen turns it on.
      await tester.longPress(find.bySemanticsLabel(RegExp('^Activity')));
      await tester.pumpAndSettle();
      await tester.tap(find.descendant(of: find.byType(Sheet), matching: find.text('By host and group')));
      await tester.pumpAndSettle();
      expect(find.bySemanticsLabel('Activity, on'), findsOneWidget);
      expect(find.text(hostLine('laptop')), findsOneWidget, reason: 'under its host');
      expect(find.text(hostLine('server')), findsNothing, reason: 'a host with nothing for you');
      expect(find.text('1 quiet session'), findsOneWidget);
      // One host's: its page.
      await tester.longPress(find.bySemanticsLabel(RegExp('^Activity')));
      await tester.pumpAndSettle();
      await tester.tap(find.descendant(of: find.byType(Sheet), matching: find.text('server')));
      await tester.pumpAndSettle();
      expect(find.byType(BackLink), findsOneWidget, reason: "server's page");
      // A hosted account's are computers.
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, noComputers: () => false, addComputer: (_) => added++), still: true));
      await tester.pump();
      await tester.longPress(find.bySemanticsLabel(RegExp('^Activity')));
      await tester.pumpAndSettle();
      for (final t in ['Add a computer', 'Computers', 'By computer and group']) {
        expect(find.descendant(of: find.byType(Sheet), matching: find.text(t)), findsOneWidget, reason: t);
      }
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });
  });

  testWidgets('Activity tapped: what needs you across every host, by need, each row saying where; a failed turn its error in red; tapped again, the list as it was', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    // A turn on the server failed, and is not yet read.
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i4', 'server', SessionAnnouncement(cwd: '/srv/relay', hostname: 'server', startedAt: ts(now - 3 * 24 * 60 * 60000),
        latestMessage: LatestMessage(text: 'Checking the repository.', at: ts(now - 60000)), notice: Notice(number: Int64(now - 60000), kind: NoticeKind.NOTICE_KIND_FAILED, text: 'Repository is locked by another process'))))));
    final failed = model.sessions.firstWhere((s) => s.hostLabel == 'server');
    model.markUnread(failed.id);
    final activity = ValueNotifier(const ActivityChoice());
    // Everything folded.
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:laptop', 'h:server'}, settings: () {}, activity: activity)));
    await tester.pump();
    expect(find.text('fix the flaky tests'), findsNothing);
    await tester.tap(find.bySemanticsLabel('Activity, 1 asking'));
    await tester.pump();
    expect(activity.value.on, isTrue, reason: 'kept by the app');
    final heads = [for (final h in ['Asking you', 'Failed', 'Working']) tester.getTopLeft(find.textContaining(h, findRichText: true)).dy];
    expect(heads, [...heads]..sort(), reason: 'asking, failed, then working');
    expect(find.text('fix the flaky tests'), findsOneWidget);
    expect(find.text('laptop · work'), findsOneWidget, reason: 'where it runs, a line of its own');
    expect(find.bySemanticsLabel(RegExp(r'^laptop, .*sessions?$')), findsNothing, reason: 'no host headings');
    final error = find.textContaining('Repository is locked by another process', findRichText: true);
    expect(error, findsOneWidget);
    expect(tester.widget<Text>(find.ancestor(of: error, matching: find.byType(Text)).first).style?.color, Look.light.block, reason: 'in red');
    expect(find.text('release'), findsOneWidget);
    expect(find.text('docs'), findsOneWidget);
    // A working one, what it is doing now.
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i1', 'laptop', SessionAnnouncement(name: 'release', cwd: '/home/me/src/pirc', hostname: 'laptop.local', working: true, launcher: 'tmux',
        place: Place(kind: 'tmux', group: 'work', window: 'pirc'), doing: Doing(kind: 6, summary: 'sh/check.sh'))))));
    await tester.pump();
    expect(find.textContaining(r'$ sh/check.sh', findRichText: true), findsOneWidget);
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('activity_light.png')));
    // Tapped again, the folding as before.
    await tester.tap(find.bySemanticsLabel('Activity, on'));
    await tester.pump();
    expect(find.text('fix the flaky tests'), findsNothing);
    expect(find.text(hostLine('server')), findsOneWidget);
  });

  testWidgets('Activity with nothing to say: says so, and the quiet ones a line until shown', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final activity = ValueNotifier(const ActivityChoice(on: true));
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, host: 'server', activity: activity)));
    await tester.pump();
    expect(find.text('Nothing needs you on server now.'), findsOneWidget);
    expect(find.text('1 quiet session'), findsOneWidget);
    await tester.tap(find.text('Show'));
    await tester.pump();
    expect(activity.value.quiet, isTrue, reason: 'kept');
    expect(find.text('Hide'), findsOneWidget);
    expect(find.text('server'), findsWidgets, reason: 'the quiet one, saying where');
  });

  test("a reply in a peek: plain words, a table's cells apart, no marks", () {
    expect(plainOf('Done. Pagination is now **cursor-based** in v2.\n\n| Endpoint | Paged by |\n|---|---|\n| `/orders` | cursor |\n\n- one\n- two'), 'Done. Pagination is now cursor-based in v2.\nEndpoint · Paged by\n/orders · cursor\none\ntwo');
  });

  test('where Activity puts a session: a question first, working, then failed or finished only while unread', () {
    SessionView v({bool working = false, List<QuestionView>? questions, NoticeView? notice}) => SessionView(id: 's', sessionId: 's', hostLabel: 'h', hostname: 'h', name: '', cwd: '/', working: working, compacting: false, piVersion: '', extensionVersion: '', questions: questions, notice: notice);
    final asked = QuestionView(id: 'q', kind: 'confirm', title: 'Go?', answerable: true, askedAt: 1);
    expect(needOf(v(working: true, questions: [asked]), false), Need.asking);
    expect(needOf(v(working: true), false), Need.working);
    const failed = NoticeView(number: 1, kind: 'failed', text: 'No API key');
    expect(needOf(v(notice: failed), true), Need.failed);
    expect(needOf(v(notice: failed), false), isNull);
    expect(needOf(v(notice: const NoticeView(number: 2, kind: 'finished', text: '')), true), Need.done);
    expect(failureOf(v(notice: failed)), 'No API key');
    expect(failureOf(v(working: true, notice: failed)), isNull);
    expect(ActivityChoice.fromJson(const ActivityChoice(on: true, byPlace: true).toJson()), const ActivityChoice(on: true, byPlace: true));
    expect(ActivityChoice.fromJson('{'), const ActivityChoice());
    expect(doingSaid(const DoingView(kind: 6, summary: 'npm test')), r'$ npm test');
    expect(doingSaid(const DoingView(kind: 2, summary: 'a.md')), '✎ a.md');
    expect(doingSaid(const DoingView(kind: 5, summary: 'TODO')), 'TODO');
  });
  testWidgets("larger text: a host's and a group's counts fit their line", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    for (final scale in [1.0, 1.35, 2.0, 3.1]) {
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, settings: () {}), text: scale));
      await tester.pump();
      expect(tester.takeException(), isNull, reason: 'nothing overflows at $scale');
    }
  });

  testWidgets("larger text: New agent holds its words, not cut at its edges", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    for (final scale in [1.0, 2.0, 3.1]) {
      // The list's own counts, and a host's page, which has New agent.
      for (final screen in [SessionsScreen(model: model, open: (_) {}, settings: () {}), SessionsScreen(model: model, open: (_) {}, host: 'laptop')]) {
        await tester.pumpWidget(frame(screen, text: scale));
        await tester.pump();
        // New agent's box, and the words in it.
        final pills = [
          if (find.text('New agent').evaluate().isNotEmpty) find.ancestor(of: find.text('New agent'), matching: find.byType(Container)).first,
        ];
        expect(pills, isNotEmpty);
        for (final pill in pills) {
          // A paragraph given less height than its lines need is cut, and
          // still sits within the pill: the height it needs is what tells.
          for (final t in find.descendant(of: pill, matching: find.byType(RichText)).evaluate()) {
            final r = t.renderObject! as RenderBox;
            expect(r.getMinIntrinsicHeight(double.infinity), lessThanOrEqualTo(r.size.height + 0.01), reason: 'its words (${(t.widget as RichText).text.toPlainText()}) not cut at $scale');
          }
        }
      }
    }
  });

  testWidgets('larger text: Stop stays on the screen, in the message box', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    // The largest of the standard sizes, then the accessibility ones.
    for (final scale in [1.0, 1.35, 2.0, 3.1]) {
      await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), text: scale));
      await tester.pump();
      expect(tester.takeException(), isNull, reason: 'nothing overflows at $scale');
      final stop = tester.getRect(find.bySemanticsLabel('Stop turn'));
      final field = tester.getRect(find.byType(CupertinoTextField));
      expect(stop.right, lessThanOrEqualTo(390), reason: 'Stop on the screen at $scale');
      expect(stop.top, greaterThanOrEqualTo(field.bottom), reason: "in the box's second row at $scale");
      expect(stop.bottom, lessThanOrEqualTo(844), reason: 'above the bottom at $scale');
      // The header's way back is not cut: its words stop growing.
      expect(tester.getRect(find.bySemanticsLabel('Sessions')).top, greaterThanOrEqualTo(47), reason: 'under the status bar at $scale');
    }
  });

  testWidgets("other extensions: a message in the chat under its kind; widgets and status texts above the box, as they stand", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await tester.pump();
    seq = 2;
    await event(tester, model, SessionEvent(item: ConversationItem(entryId: 'x1', turnId: 't', at: ts(now),
        extensionMessage: ExtensionMessage(type: 'subagent-notify', text: 'The **review** agent finished: 2 findings.'))));
    expect(find.text('subagent-notify'), findsOneWidget);
    expect(find.textContaining('agent finished: 2 findings.', findRichText: true), findsOneWidget);
    expect(find.textContaining('Show all'), findsNothing, reason: 'a short one is whole');
    // A long one, folded to its start, with Show all.
    await event(tester, model, SessionEvent(item: ConversationItem(entryId: 'x2', turnId: 't', at: ts(now),
        extensionMessage: ExtensionMessage(type: 'subagent-notify', text: [
          'Background task completed: **scout**', '', 'Found 3 callers:', '', '- socket.ts:88', '- socket.ts:131', '- resume.ts:22', '',
          'None checks for 4409.', '', 'Parent action: Read the saved results above.',
        ].join('\n')))));
    expect(find.text('Show all · 3 more lines'), findsOneWidget);
    expect(find.textContaining('Parent action', findRichText: true), findsNothing);
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('extension_message_light.png')));
    await tester.tap(find.text('Show all · 3 more lines'));
    await tester.pump();
    expect(find.textContaining('Parent action', findRichText: true), findsOneWidget);
    expect(find.text('Show less'), findsOneWidget);
    // pi-subagents' notice that agents ended, as the extension words it: a
    // line per agent, its result on a tap; its XML, from an older
    // extension, never shown.
    await event(tester, model, SessionEvent(item: ConversationItem(entryId: 'x3', turnId: 't', at: ts(now),
        extensionMessage: ExtensionMessage(type: 'subagent-notification', text: '✓ scout finished\n✗ linter failed\n\n**scout**\n\nSeven callers of retry\n\n**linter**\n\nrate limited'))));
    expect(find.text('scout finished'), findsOneWidget);
    expect(find.text('linter failed'), findsOneWidget);
    expect(find.text('subagent-notification'), findsNothing, reason: 'no card heading');
    expect(find.textContaining('Seven callers of retry', findRichText: true), findsNothing, reason: 'the result waits for a tap');
    await tester.tap(find.text('scout finished'));
    await tester.pump();
    expect(find.textContaining('Seven callers of retry', findRichText: true), findsOneWidget);
    await event(tester, model, SessionEvent(item: ConversationItem(entryId: 'x4', turnId: 't', at: ts(now),
        extensionMessage: ExtensionMessage(type: 'subagent-notification', text: '<subagent-notification><status>completed</status></subagent-notification>'))));
    expect(find.text('An agent ended'), findsOneWidget);
    expect(find.textContaining('<subagent-notification>', findRichText: true), findsNothing);
    // As rpiv-todo and pi-subagents draw them, one pi shows under its input.
    await event(tester, model, SessionEvent(extensionUi: ExtensionUi(
      widgets: [
        pb.Widget(key: 'rpiv-todos', lines: ['● Todos (1/3)', '├─ ✓ bump the version', '├─ ◐ run the checks (Running the checks)', '└─ ○ tag it']),
        pb.Widget(key: 'subagent-async', belowEditor: true, lines: ['● Async agents · background', '└─ ⠹ reviewer · 3 tools', '     ⎿  reading CHANGELOG.md']),
      ],
      statuses: [pb.Status(key: 'plan', text: '⚠️ planning'), pb.Status(key: 'web', text: 'web: 3 searches')],
    )));
    expect(find.text('● Todos (1/3)', findRichText: true), findsOneWidget, reason: "a tree's first line, its card's heading");
    expect(find.textContaining('└─ ○ tag it', findRichText: true), findsOneWidget);
    expect(find.textContaining('◐ reviewer', findRichText: true), findsOneWidget, reason: "a spinner's frame as the working sign");
    expect(find.text('⚠️ planning'), findsOneWidget);
    expect(find.text('web: 3 searches'), findsOneWidget, reason: 'each status its own chip');
    expect(tester.getTopLeft(find.text('web: 3 searches')).dy, greaterThan(tester.getTopLeft(find.byType(CupertinoTextField).last).dy), reason: "under the box, as pi's footer");
    expect(tester.getTopLeft(find.textContaining('◐ reviewer', findRichText: true)).dy, greaterThan(tester.getTopLeft(find.byType(CupertinoTextField).last).dy), reason: 'a widget pi shows under its input, under the box');
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('extensions_light.png')));
    // Its heading folds a card, and unfolds it.
    await tester.tap(find.text('● Todos (1/3)', findRichText: true));
    await tester.pump();
    expect(find.textContaining('└─ ○ tag it', findRichText: true), findsNothing);
    await tester.tap(find.text('● Todos (1/3)', findRichText: true));
    await tester.pump();
    expect(find.textContaining('└─ ○ tag it', findRichText: true), findsOneWidget);
    // The whole of them each time: none left, none shown.
    await event(tester, model, SessionEvent(extensionUi: ExtensionUi()));
    expect(find.textContaining('└─ ○ tag it', findRichText: true), findsNothing);
    expect(find.textContaining('planning'), findsNothing);
    expect(find.text('subagent-notify'), findsNWidgets(2), reason: 'the messages are in the chat');
    // Plan mode's proposed plan: its plan_mode_complete result, whole, as a
    // plan of its own rather than a tool.
    await event(tester, model, SessionEvent(item: call('plan1', 'plan_mode_complete', '{}', now)));
    await event(tester, model, SessionEvent(item: result('plan1', now, text: '## Tiny todo app\n\n- `add <text>` adds a task\n- `list` shows them')));
    await tester.drag(find.byType(CustomScrollView).first, const Offset(0, -2000));
    await tester.pumpAndSettle();
    expect(find.text('PROPOSED PLAN'), findsOneWidget);
    expect(find.text('Tiny todo app', findRichText: true), findsOneWidget);
    expect(find.text('plan_mode_complete'), findsNothing, reason: 'not a tool card');
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('plan_light.png')));
  });

  testWidgets('scrolled up, a button goes back to the end, and says when more has come', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    seq = 2;
    await delta(tester, model, [for (var i = 1; i <= 12; i++) 'Step $i of the release checks, which takes a line or two to describe.'].join('\n\n'));
    expect(find.bySemanticsLabel('Go to the end'), findsNothing, reason: 'at the end');
    await tester.drag(find.byType(CustomScrollView), const Offset(0, 400));
    await tester.pump();
    expect(find.bySemanticsLabel('Go to the end'), findsOneWidget);
    await delta(tester, model, '\n\nDone.');
    expect(find.bySemanticsLabel('New messages: go to the end'), findsOneWidget);
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('away_light.png')));
    await tester.tap(find.text('New messages'));
    await tester.pump();
    expect(find.bySemanticsLabel(RegExp('go to the end', caseSensitive: false)), findsNothing);
    expect(find.textContaining('Done.'), findsOneWidget);
  }, skip: !drawsGoldens, variant: ios);

  // The chat's scroll position, and how far the end of its last row is from
  // the bottom of the chat (16, its padding, when at the end).
  ScrollPosition chatScroll(WidgetTester tester) => tester.state<ScrollableState>(find.descendant(of: find.byType(CustomScrollView), matching: find.byType(Scrollable)).first).position;
  double fromEnd(WidgetTester tester, Finder last) => tester.getRect(find.byType(CustomScrollView)).bottom - tester.getRect(last).bottom;
  final steps = [for (var i = 1; i <= 12; i++) 'Step $i of the release checks, which takes a line or two to describe.'].join('\n\n');

  testWidgets('pi working, its dots pulse one after another, as the web app\'s do; still if the phone asks for less motion', (tester) async {
    List<double> dots() => [
          for (final o in tester.widgetList<Opacity>(find.descendant(of: find.byWidgetPredicate((w) => w is Semantics && w.properties.label == 'Working'), matching: find.byType(Opacity)))) o.opacity,
        ];
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    await tester.pump();
    // Gone back in pi's tree to its first message, pi still on it.
    seq = 2;
    sent.clear();
    await event(tester, model, SessionEvent(branchChanged: BranchChanged(leafId: 'e0')));
    final f = sent.lastWhere((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasHistoryRequest());
    model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: SessionMessage(history: History(
      requestId: SessionMessage.fromBuffer(f.routed.payload).historyRequest.requestId,
      items: [user('Release 0.2: bump the version, run the checks, tag it.', now, entry: 'e1')],
      seq: Int64(seq),
    )).writeToBuffer())));
    await tester.pump();
    await tester.pump();
    expect(dots(), hasLength(3));
    // A second in, the first at its faintest, the others a step behind.
    await tester.pump(const Duration(seconds: 1));
    final [a, b, c] = dots();
    expect(a, moreOrLessEquals(0.5));
    expect(b, greaterThan(a));
    expect(c, greaterThan(b));
    await tester.pump(const Duration(seconds: 1));
    expect(dots().first, moreOrLessEquals(1));

    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await tester.pump(const Duration(seconds: 1));
    expect(dots(), [1, 1, 1]);
  });

  testWidgets('scrolled up, the chat gone back to a point where it fits the screen is at its end, its button gone', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    seq = 2;
    await delta(tester, model, [for (var i = 1; i <= 12; i++) 'Step $i of the release checks, which takes a line or two to describe.'].join('\n\n'));
    await tester.drag(find.byType(CustomScrollView), const Offset(0, 400));
    await tester.pump();
    expect(find.bySemanticsLabel('Go to the end'), findsOneWidget);
    // Gone back in pi's tree: the history asked for again, and short.
    sent.clear();
    await event(tester, model, SessionEvent(branchChanged: BranchChanged(leafId: 'e0')));
    final f = sent.lastWhere((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasHistoryRequest());
    final h = SessionMessage(history: History(
      requestId: SessionMessage.fromBuffer(f.routed.payload).historyRequest.requestId,
      items: [user('Release 0.2: bump the version, run the checks, tag it.', now, entry: 'e1')],
      seq: Int64(seq),
    ));
    model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: h.writeToBuffer())));
    await tester.pump();
    await tester.pump();
    await tester.pump();
    // Not pumpAndSettle: pi still works, and its dots pulse for as long.
    // A second, frame by frame, as the scroll takes it.
    for (var i = 0; i < 60; i++) {
      await tester.pump(const Duration(milliseconds: 16));
    }
    expect(find.textContaining('Step 12'), findsNothing);
    expect(find.bySemanticsLabel(RegExp('go to the end', caseSensitive: false)), findsNothing);
    final p = chatScroll(tester);
    expect(p.pixels, moreOrLessEquals(p.maxScrollExtent), reason: 'at the end');
    expect(p.maxScrollExtent - p.minScrollExtent, lessThan(1), reason: 'nothing to scroll');
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('a short chat does not scroll, and its end stays at the bottom as the keyboard opens and closes', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    for (final keyboard in [0.0, 300.0, 0.0]) {
      await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3'), keyboard: keyboard));
      await tester.pump();
      await tester.pump();
      // With the keyboard open, it is taller than what is left, and scrolls.
      final p = chatScroll(tester);
      if (keyboard == 0) expect(p.maxScrollExtent - p.minScrollExtent, lessThan(1), reason: 'keyboard $keyboard');
      // Its end, Copy under the reply, at the bottom: the 16 under it, 8
      // under Copy's word, and 8 that Copy is drawn up by.
      expect(fromEnd(tester, find.text('Copy').last), moreOrLessEquals(32, epsilon: 1), reason: 'its end at the bottom, keyboard $keyboard');
      if (keyboard > 0) continue;
      await tester.drag(find.byType(CustomScrollView), const Offset(0, 200));
      await tester.pumpAndSettle();
      expect(fromEnd(tester, find.text('Copy').last), moreOrLessEquals(32, epsilon: 1), reason: 'dragged, it comes back');
    }
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('a reply taller than the screen stays at the end as it grows, and the keyboard opens', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    seq = 2;
    await delta(tester, model, steps);
    for (var i = 1; i <= 5; i++) {
      await delta(tester, model, '\n\nMore $i.');
      expect(fromEnd(tester, find.textContaining('More $i.')), moreOrLessEquals(16, epsilon: 1), reason: 'piece $i');
    }
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), keyboard: 300));
    await tester.pump();
    expect(fromEnd(tester, find.textContaining('More 5.')), moreOrLessEquals(16, epsilon: 1), reason: 'the keyboard open');
    await delta(tester, model, '\n\nMore 6.');
    expect(fromEnd(tester, find.textContaining('More 6.')), moreOrLessEquals(16, epsilon: 1), reason: 'and growing');
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('scrolled up into a reply as it grows, what is read stays where it is', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    seq = 2;
    await delta(tester, model, steps);
    await tester.drag(find.byType(CustomScrollView), const Offset(0, 300));
    await tester.pumpAndSettle();
    final read = find.textContaining('Step 6 of');
    final y = tester.getRect(read).top;
    for (var i = 1; i <= 5; i++) {
      await delta(tester, model, '\n\nMore $i, and a line long enough to wrap onto a second one.');
      expect(tester.getRect(read).top, y, reason: 'piece $i');
    }
    // The reply ends and a new turn starts: still where it was.
    await event(tester, model, SessionEvent(item: reply('a9', [ContentBlock(text: '$steps\n\nDone.')], now)));
    await event(tester, model, SessionEvent(item: user('and tag it', now, entry: 'e9')..turnId = 't2'));
    await delta(tester, model, 'Tagging it now.', id: 'a10', turn: 't2');
    expect(tester.getRect(read).top, y, reason: 'a new turn');
    // Back at the end, it follows the new reply.
    await tester.tap(find.bySemanticsLabel(RegExp('go to the end', caseSensitive: false)));
    await tester.pump();
    await tester.pump();
    for (var i = 1; i <= 3; i++) {
      await delta(tester, model, ' More $i.', id: 'a10', turn: 't2');
      expect(fromEnd(tester, find.textContaining('Tagging it now.')), moreOrLessEquals(16, epsilon: 1), reason: 'piece $i');
    }
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('scrolled up, a fold above the centre opens and closes downward, nothing above it moving', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    seq = 2;
    // A new turn at the end, so that the first is above the centre.
    await event(tester, model, SessionEvent(item: user('and tag it', now, entry: 'e9')..turnId = 't2'));
    await delta(tester, model, steps, id: 'a10', turn: 't2');
    await tester.drag(find.byType(CustomScrollView), const Offset(0, 300));
    await tester.pumpAndSettle();
    await tester.dragUntilVisible(find.text('Thinking'), find.byType(CustomScrollView), const Offset(0, 100));
    await tester.drag(find.byType(CustomScrollView), const Offset(0, 100));
    await tester.pumpAndSettle();
    final above = find.textContaining('Release 0.2');
    final thought = find.text('The version lives in package.json and the Go module.');
    final at = (tester.getRect(above).top, tester.getRect(find.text('Thinking')).top);
    final below = tester.getRect(find.textContaining("I'll bump the version")).top;
    for (final open in [true, false]) {
      await tester.tap(find.text('Thinking'));
      await tester.pump();
      await tester.pump();
      expect(thought, open ? findsOneWidget : findsNothing);
      expect((tester.getRect(above).top, tester.getRect(find.text('Thinking')).top), at, reason: open ? 'opened' : 'closed');
      final now = tester.getRect(find.textContaining("I'll bump the version")).top;
      expect(open ? now > below : now == below, isTrue, reason: 'what is under it moved, open $open');
    }
  }, skip: !drawsGoldens, variant: ios);

  // docs (i3), idle, with its model and thinking level.
  Future<PircModel> docs(WidgetTester tester) async {
    await phone(tester);
    final model = await fixture(tester);
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', SessionAnnouncement(
      name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local',
      model: Model(provider: 'anthropic', id: 'claude-sonnet-5-5', name: 'Sonnet 5.5'), thinkingLevel: ThinkingLevel.THINKING_LEVEL_MEDIUM,
    )))));
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3')));
    await tester.pump();
    await tester.pump();
    return model;
  }

  testWidgets("a Claude Code session's thinking levels are its own, not pi's", (tester) async {
    final model = await docs(tester);
    final ref = model.client.refOf('0101010101010101-i3')!;
    model.client.modelAgent(ref, 'claude-code', 'Claude Code');
    // Its effort setting, as its v2 link says (model_chat.dart).
    model.client.thinkingLevels = (r) => r == ref ? [for (final l in ['low', 'medium', 'high', 'max']) (id: l, label: l)] : null;
    await tester.pump();
    await tester.tap(find.bySemanticsLabel(RegExp('^Model: ')));
    await tester.pumpAndSettle();
    expect(find.text('Thinking'), findsOneWidget);
    for (final l in ['low', 'med', 'high', 'max']) {
      expect(find.text(l), findsOneWidget, reason: 'one of its levels');
    }
    for (final l in ['off', 'min', 'xhigh']) {
      expect(find.text(l), findsNothing, reason: "pi's, not Claude Code's");
    }
    // Without its link's levels, today's whole row.
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    model.client.thinkingLevels = null;
    await tester.tap(find.bySemanticsLabel(RegExp('^Model: ')));
    await tester.pumpAndSettle();
    expect(find.text('xhigh'), findsOneWidget);
  });

  testWidgets('a phone on its side: the header on one line, the box at three, everything clear of the notch', (tester) async {
    showSpend();
    final model = await docs(tester);
    // An iPhone's notch on the left, its home bar under.
    const size = Size(932, 430);
    const padding = EdgeInsets.fromLTRB(59, 0, 59, 21);
    tester.view.physicalSize = size * 3;
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3'), size: size, padding: padding));
    await tester.pumpAndSettle();
    // The way back, the title and the actions, on one line 44 high.
    final back = tester.getRect(find.byType(BackLink));
    final name = tester.getRect(find.text('docs').first);
    final actions = tester.getRect(find.bySemanticsLabel('Session actions'));
    expect((back.center.dy - name.center.dy).abs(), lessThan(2));
    expect((actions.center.dy - name.center.dy).abs(), lessThan(2));
    expect(find.text(' · site'), findsNothing);
    expect(actions.bottom, lessThanOrEqualTo(44));
    expect(back.left, greaterThanOrEqualTo(59));
    expect(actions.right, lessThanOrEqualTo(932 - 59));
    // The box, clear of the notch, three lines at most.
    final box = tester.getRect(find.byType(CupertinoTextField));
    expect(box.left, greaterThanOrEqualTo(59));
    expect(box.right, lessThanOrEqualTo(932 - 59));
    await tester.enterText(find.byType(CupertinoTextField), List.filled(8, 'a line').join('\n'));
    await tester.pump();
    expect(tester.getRect(find.byType(CupertinoTextField)).height, lessThan(110));
    await tester.enterText(find.byType(CupertinoTextField), '');
    await tester.pump();
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('landscape_light.png')));
    // The list, as clear of it.
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, settings: () {}), size: size, padding: padding));
    await tester.pump();
    expect(tester.getRect(find.bySemanticsLabel('Activity, 1 asking')).left, greaterThanOrEqualTo(59));
    expect(tester.getRect(find.bySemanticsLabel('Settings')).right, lessThanOrEqualTo(932 - 59));
    // Upright again, the header in full.
    tester.view.physicalSize = const Size(390 * 3, 844 * 3);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3')));
    await tester.pump();
    expect(find.byType(BackLink), findsNothing, reason: 'a round way back');
    expect(find.bySemanticsLabel('Sessions'), findsOneWidget);
  }, variant: both);

  // The request the chat sent last, and its answer from pi.
  SessionMessage asked() => SessionMessage.fromBuffer(sent.lastWhere((f) => f.hasRouted()).routed.payload);
  Future<void> answer(WidgetTester tester, PircModel model, SessionMessage reply) async {
    final f = sent.lastWhere((f) => f.hasRouted());
    model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: reply.writeToBuffer())));
    await tester.pumpAndSettle();
  }

  testWidgets('felt on the phone: a message sent, a light tap; Stop, a firmer one; a thinking level picked, the selection tick', (tester) async {
    final felt = <String>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'HapticFeedback.vibrate') felt.add(call.arguments as String);
      return null;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await tester.pump();
    await tester.enterText(find.byType(CupertinoTextField), 'and the docs');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('send')).first);
    await tester.pump();
    expect(felt, ['HapticFeedbackType.lightImpact']);
    await tester.tap(find.bySemanticsLabel('Stop turn'));
    await tester.pump();
    expect(felt.last, 'HapticFeedbackType.mediumImpact');
    await tester.tap(find.bySemanticsLabel('Session actions'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('high'));
    await tester.pump();
    expect(felt.last, 'HapticFeedbackType.selectionClick');
    await tester.pump(const Duration(seconds: 46));
  }, variant: ios);

  Future<void> openActions(WidgetTester tester) async {
    await tester.tap(find.bySemanticsLabel('Session actions'));
    await tester.pumpAndSettle();
  }

  // The words marked as found in the chat: the text each is drawn in, the
  // word, and whether it is the match shown.
  List<({String text, String word, bool shown})> marks(WidgetTester tester) {
    final out = <({String text, String word, bool shown})>[];
    for (final rt in tester.widgetList<RichText>(find.descendant(of: find.byType(CustomScrollView), matching: find.byType(RichText)))) {
      final text = rt.text.toPlainText();
      rt.text.visitChildren((s) {
        final bg = s.style?.backgroundColor;
        if (s is TextSpan && s.text != null && bg != null) out.add((text: text, word: s.text!, shown: bg.a == 1));
        return true;
      });
    }
    return out;
  }

  Finder findField() => find.descendant(of: find.byType(FindBar), matching: find.byType(EditableText));
  Future<void> look(WidgetTester tester, String words) async {
    await tester.enterText(findField(), words);
    await tester.pump(const Duration(milliseconds: 150));
    await tester.pumpAndSettle();
  }

  Future<void> openFind(WidgetTester tester) async {
    await openActions(tester);
    await tester.tap(find.text('Find in chat'));
    await tester.pumpAndSettle();
  }

  testWidgets("finding words in the chat, from its actions: the newest match first, Earlier and Later wrapping, and Done", (tester) async {
    await docs(tester);
    await openFind(tester);
    expect(find.byType(FindBar), findsOneWidget);
    expect(FocusManager.instance.primaryFocus?.context?.findAncestorWidgetOfExactType<FindBar>(), isNotNull, reason: 'its field focused');
    await look(tester, '0.2');
    // Your message, the heading, the inline code, the code block and two
    // of the table's cells; not 0.1.4.
    expect(find.text('6 of 6'), findsOneWidget);
    expect(marks(tester).length, 6);
    expect(marks(tester).where((m) => m.shown).single.text, '0.2 entry', reason: 'the newest');
    await tester.tap(find.bySemanticsLabel('Earlier match'));
    await tester.pumpAndSettle();
    expect(find.text('5 of 6'), findsOneWidget);
    expect(marks(tester).where((m) => m.shown).single.text, '0.2.0');
    await tester.tap(find.bySemanticsLabel('Later match'));
    await tester.pumpAndSettle();
    await tester.tap(find.bySemanticsLabel('Later match'));
    await tester.pumpAndSettle();
    expect(find.text('1 of 6'), findsOneWidget, reason: 'after the newest, the oldest');
    expect(marks(tester).where((m) => m.shown).single.text, 'update the docs for 0.2');
    await tester.tap(find.bySemanticsLabel('Earlier match'));
    await tester.pumpAndSettle();
    expect(find.text('6 of 6'), findsOneWidget, reason: 'before the oldest, the newest');
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    expect(find.byType(FindBar), findsNothing);
    expect(marks(tester), isEmpty);
  }, variant: both);

  testWidgets("words found as drawn: in a code block, across bold, not Markdown's marks, nor thinking or tool calls; none said", (tester) async {
    await docs(tester);
    await openFind(tester);
    await look(tester, 'EXPORT');
    expect(find.text('2 of 2'), findsOneWidget, reason: 'twice in the code block, whatever the case');
    expect(marks(tester).map((m) => m.word), ['export', 'export']);
    await look(tester, 'install page');
    expect(find.text('1 of 1'), findsOneWidget, reason: '**install page** reads "install page"');
    expect(find.bySemanticsLabel('Earlier match'), findsOneWidget);
    await look(tester, '**install');
    expect(find.text('No matches'), findsOneWidget);
    expect(marks(tester), isEmpty);
    await look(tester, 'ts');
    expect(marks(tester).any((m) => m.text == 'src/version.ts'), isFalse, reason: "the code block's file is not what was written");
    await look(tester, '   ');
    expect(find.text('No matches'), findsNothing, reason: 'nothing searched for');
    // In release (i1): its thoughts and its tools' arguments are not
    // searched.
    await tester.pumpWidget(const SizedBox());
    await tester.pumpWidget(frame(ChatScreen(model: await fixture(tester), id: '0101010101010101-i1'), still: true));
    await tester.pump();
    await openFind(tester);
    await look(tester, 'version');
    expect(find.text('2 of 2'), findsOneWidget, reason: 'your message and the reply, not the thinking');
    await look(tester, 'package');
    expect(find.text('No matches'), findsOneWidget, reason: "only in a tool's arguments");
  }, variant: both);

  testWidgets('⌘F (Ctrl+F) opens the bar, from the message box too; again, its words selected; Return, Shift-Return and Esc in it', (tester) async {
    await docs(tester);
    Future<void> commandF() async {
      await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyF);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
      await tester.pumpAndSettle();
    }

    await tester.showKeyboard(find.byType(CupertinoTextField).last);
    await commandF();
    expect(find.byType(FindBar), findsOneWidget);
    expect(FocusManager.instance.primaryFocus?.context?.findAncestorWidgetOfExactType<FindBar>(), isNotNull);
    await look(tester, '0.2');
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();
    expect(find.text('5 of 6'), findsOneWidget, reason: 'Return: the one before');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
    await tester.pumpAndSettle();
    expect(find.text('6 of 6'), findsOneWidget, reason: 'Shift-Return: the one after');
    await commandF();
    final field = tester.widget<EditableText>(findField());
    expect(field.controller.selection, const TextSelection(baseOffset: 0, extentOffset: 3), reason: 'to type others');
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(find.byType(FindBar), findsNothing);
    expect(marks(tester), isEmpty);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyF);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(find.byType(FindBar), findsOneWidget, reason: 'Ctrl+F too');
    expect(findField(), findsOneWidget);
    expect(tester.widget<EditableText>(findField()).controller.text, '', reason: 'closed, its words cleared');
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    await openActions(tester);
    await commandF();
    expect(find.byType(FindBar), findsNothing, reason: 'not with a sheet over the chat');
  }, variant: ios);

  testWidgets('a match far up a long chat scrolled to the middle, and kept there as the reply grows', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    seq = 2;
    for (var i = 1; i <= 16; i++) {
      await event(tester, model, SessionEvent(item: reply('r$i', [ContentBlock(text: '${i == 2 ? 'A zebra crossing. ' : ''}$steps')], now)));
    }
    await delta(tester, model, 'Writing.');
    expect(find.textContaining('zebra'), findsNothing, reason: 'far above, not laid out');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyF);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    await tester.pumpAndSettle();
    await look(tester, 'zebra');
    expect(find.text('1 of 1'), findsOneWidget);
    final chat = tester.getRect(find.byType(CustomScrollView));
    final word = find.descendant(of: find.byType(CustomScrollView), matching: find.textContaining('zebra'));
    expect(word, findsOneWidget);
    final y = tester.getRect(word).top;
    // Its first line, of two, in the middle.
    expect(y + 12, moreOrLessEquals(chat.center.dy, epsilon: 4), reason: 'in the middle');
    expect(find.bySemanticsLabel('Go to the end'), findsOneWidget, reason: 'away from the end');
    await delta(tester, model, ' More.');
    await tester.pumpAndSettle();
    expect(tester.getRect(word).top, y, reason: 'not pulled back to the end');
  }, variant: ios);

  testWidgets('the find bar, its matches marked and the one shown, light', (tester) async {
    await docs(tester);
    await openFind(tester);
    await look(tester, '0.2');
    await tester.tap(find.bySemanticsLabel('Earlier match'));
    await tester.pumpAndSettle();
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('find_light.png')));
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("the header, as the web page's New on a phone: a round way back and actions, the title on a pill, what pi is doing and the context and cost under it; the model in the box", (tester) async {
    showSpend();
    final model = await docs(tester);
    final long = '/home/me/x/worktrees/${'a-very-long-folder-name/' * 6}site';
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', SessionAnnouncement(
      name: 'docs', cwd: long, hostname: 'laptop.local',
      model: Model(provider: 'openrouter', id: 'x/y', name: 'A model with a name far too long to fit on one line beside the cost'), thinkingLevel: ThinkingLevel.THINKING_LEVEL_MEDIUM,
    )))));
    await tester.pump();
    final name = tester.getRect(find.text('docs'));
    final back = tester.getRect(find.bySemanticsLabel('Sessions'));
    final actions = tester.getRect(find.bySemanticsLabel('Session actions'));
    expect(back.size, const Size(44, 44));
    expect(actions.size, const Size(44, 44));
    // The agent's mark before it, the two in the middle.
    final mark = tester.getRect(find.bySemanticsLabel('pi'));
    expect(name.left - mark.right, 6);
    expect((mark.expandToInclude(name).center.dx - 195).abs(), lessThan(2), reason: 'the title in the middle');
    expect(find.textContaining(long), findsNothing);
    final cost = find.text('61% context · \$1.84');
    expect(cost, findsOneWidget, reason: 'under the title, as chosen in Settings');
    expect(tester.getRect(cost).top, greaterThan(name.bottom));
    expect(tester.getRect(cost).right, lessThan(actions.left), reason: 'whole, inside the pill');
    // The model and thinking level, one button in the box.
    final chip = find.bySemanticsLabel(RegExp('^Model: A model'));
    expect(chip, findsOneWidget);
    expect(find.text('openrouter · medium'), findsOneWidget, reason: 'the provider and thinking level under the name');
    expect(tester.getRect(chip).top, greaterThan(tester.getRect(find.byType(CupertinoTextField)).bottom), reason: 'under the message');
    // Picked before: one this session offers, one it does not, and one
    // with another agent.
    addTearDown(recentModels.clear);
    recentModels['pi'] = [const ModelView(provider: 'openai', id: 'gpt-6', name: 'GPT-6'), const ModelView(provider: 'deepinfra', id: 'gone', name: 'Not offered')];
    recentModels['claude-code'] = [const ModelView(provider: 'anthropic', id: 'claude-opus-5-5', name: 'Opus 5.5')];
    await tester.tap(chip);
    await tester.pumpAndSettle();
    expect(find.text('Thinking'), findsOneWidget);
    expect(find.text('openrouter'), findsOneWidget, reason: 'the current model, with its provider, though the list lacks it');
    expect(find.text('GPT-6'), findsOneWidget, reason: 'picked with pi, and offered here');
    expect(find.text('Not offered'), findsNothing, reason: 'not one of this session\'s models');
    expect(find.text('Opus 5.5'), findsNothing, reason: "picked with another agent");
    expect(find.text('All models'), findsOneWidget);
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();

    await openActions(tester);
    expect(find.text('laptop · $long'), findsOneWidget, reason: 'the whole folder, in the actions');
  });

  testWidgets("the header's context and cost show always, with a ring; the setting is the list's only", (tester) async {
    addTearDown(() => spendShown.value = false);
    await docs(tester);
    await tester.pump();
    expect(spendShown.value, isFalse, reason: 'the default');
    expect(find.text('61% context · \$1.84'), findsOneWidget);
    expect(find.byType(ContextRing), findsOneWidget);
    spendShown.value = true;
    await tester.pump();
    expect(find.text('61% context · \$1.84'), findsOneWidget);
  });

  testWidgets("your message's code drawn as code, its other marks as typed; words found in each piece", (tester) async {
    docsAsked = 'Still failing after `pnpm test`, *only* on CI:\n\n```ts src/relay/socket.test.ts\nError: expected reconnect after 4409\n    at Object.<anonymous> (src/relay/socket.test.ts:41:5)\n```\n\nAny idea about 4409?';
    addTearDown(() => docsAsked = null);
    await docs(tester);
    expect(find.text('pnpm test'), findsOneWidget, reason: 'the inline code, without its backticks');
    expect(find.textContaining('*only* on CI:', findRichText: true), findsOneWidget, reason: 'other marks as typed');
    expect(find.textContaining('```'), findsNothing);
    expect(find.text('src/relay/socket.test.ts'), findsOneWidget, reason: "the block's file");
    expect(find.text('Error: expected reconnect after 4409\n    at Object.<anonymous> (src/relay/socket.test.ts:41:5)'), findsOneWidget, reason: 'the block, as written');
    expect(find.text('Copy'), findsNWidgets(3), reason: "its block's, and the reply's code and the reply");
    await tester.drag(find.byType(CustomScrollView), const Offset(0, 300));
    await tester.pumpAndSettle();
    if (drawsGoldens) await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('user_code_light.png')));
    await openFind(tester);
    await look(tester, '4409');
    expect(find.text('2 of 2'), findsOneWidget, reason: 'in the block and in the words after it');
    expect(marks(tester).map((m) => m.text), ['Error: expected reconnect after 4409\n    at Object.<anonymous> (src/relay/socket.test.ts:41:5)', 'Any idea about 4409?']);
    await look(tester, 'pnpm');
    expect(find.text('1 of 1'), findsOneWidget, reason: 'in the inline code');
    expect(marks(tester).single.shown, isTrue);
  });

  testWidgets("the header shows no context and cost, and no dot before them, while there is neither", (tester) async {
    statsSayNothing = true;
    addTearDown(() => statsSayNothing = false);
    await docs(tester);
    await tester.pump();
    expect(find.byType(SpendButton), findsNothing);
    expect(find.text(' · '), findsNothing);
  });

  testWidgets("context with no cost counted: the sheet says context only, once, in the agent's name", (tester) async {
    await tester.pumpWidget(frame(Builder(builder: (context) => CupertinoButton(onPressed: () => showUsage(context, const Spend(contextTokens: 120000, contextWindow: 200000, agent: 'Claude Code')), child: const Text('open')))));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.text('Context'), findsOneWidget, reason: 'the title only');
    expect(find.text('60% used'), findsOneWidget);
    expect(find.text('Cost'), findsNothing);
    expect(find.text('In the list, the bar beside a session is this meter.'), findsOneWidget);
    expect(find.textContaining('Claude Code compacts it'), findsOneWidget);
  });

  testWidgets("the header's context and cost, tapped, say what they are", (tester) async {
    showSpend();
    await docs(tester);
    expect(find.bySemanticsLabel('Context 61% used · \$1.84 so far: what these mean'), findsOneWidget);
    await tester.tap(find.text('61% context · \$1.84'));
    await tester.pumpAndSettle();
    expect(find.text('Context and cost'), findsOneWidget);
    expect(find.text('61% used'), findsOneWidget);
    expect(find.textContaining("fills 122k of the model's 200k tokens"), findsOneWidget);
    expect(find.textContaining("the bar beside a session's cost is this meter"), findsOneWidget);
    expect(find.text('\$1.84 so far'), findsOneWidget);
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    expect(find.text('Context and cost'), findsNothing);
  });

  testWidgets("the session's actions, and its thinking level changed from them", (tester) async {
    showSpend();
    final model = await docs(tester);
    expect(find.text('61% context · \$1.84'), findsOneWidget, reason: "the header's figures");
    await openActions(tester);
    expect(find.textContaining('Sonnet 5.5'), findsNWidgets(2), reason: 'in the actions, with its provider, and the box behind them');
    expect(find.text('61% context · \$1.84'), findsNWidgets(2), reason: 'in the actions, and the header behind them');
    expect(find.text('Quit pi'), findsOneWidget);
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('actions_light.png')));
    sent.clear();
    await tester.tap(find.text('high'));
    await tester.pumpAndSettle();
    expect(asked().setThinkingLevel.level, ThinkingLevel.THINKING_LEVEL_HIGH);
    expect(find.text('Thinking level'), findsNothing, reason: 'the sheet closed');
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: asked().setThinkingLevel.requestId)));
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('a model chosen by searching', (tester) async {
    final model = await docs(tester);
    await openActions(tester);
    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    expect(find.byIcon(CupertinoIcons.checkmark_alt), findsOneWidget, reason: 'a check before the current model');
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('models_light.png')));
    await tester.enterText(find.byType(SearchField), 'opus');
    await tester.pump();
    expect(find.text('GPT-6'), findsNothing);
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('models_search_light.png')));
    sent.clear();
    await tester.tap(find.textContaining('Opus'));
    await tester.pumpAndSettle();
    expect(asked().setModel.model.id, 'claude-opus-5-5');
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: asked().setModel.requestId)));
  }, skip: !drawsGoldens, variant: both);

  testWidgets('renamed, a new session asked for and refused, and the cost said under the header', (tester) async {
    final model = await docs(tester);
    await openActions(tester);
    await tester.tap(find.text('Rename'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(CupertinoTextField).last, 'docs for 0.2');
    await tester.pump();
    sent.clear();
    await tester.tap(find.text('Rename').last);
    await tester.pumpAndSettle();
    expect(asked().rename.name, 'docs for 0.2');
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: asked().rename.requestId)));
    // Clear conversation (a new session), asked first, and refused: why,
    // under the header.
    await openActions(tester);
    await tester.ensureVisible(find.text('Clear conversation'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Clear conversation'));
    await tester.pumpAndSettle();
    expect(find.textContaining("the action of pi's /new command"), findsOneWidget);
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('new_session_light.png')));
    sent.clear();
    await tester.tap(find.text('Clear').last);
    await tester.pumpAndSettle();
    expect(asked().hasNewSession(), isTrue);
    await answer(tester, model, SessionMessage(error: Error(requestId: asked().newSession.requestId, code: ErrorCode.ERROR_CODE_PI_FAILED, message: 'another extension cancelled it')));
    expect(find.textContaining('PI_FAILED: another extension cancelled it'), findsOneWidget);
    // The figures, in full.
    await openActions(tester);
    await tester.tap(find.text('Cost and context'));
    await tester.pumpAndSettle();
    expect(find.textContaining('so far · 48,210 in, 9,302 out, 310,455 cached'), findsOneWidget);
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('notice_light.png')));
    await tester.tap(find.bySemanticsLabel('Dismiss'));
    await tester.pump();
    expect(find.textContaining('so far'), findsNothing);
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("notifications muted and unmuted from the chat's actions, where pi takes it; not offered where it does not", (tester) async {
    final model = await docs(tester);
    await openActions(tester);
    expect(find.text('Mute notifications'), findsNothing, reason: 'its extension lists no set_muted');
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    SessionAnnouncement docsMuted(bool muted) => SessionAnnouncement(
          name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local', requests: ['prompt', 'rename', 'set_muted'], notificationsMuted: muted);
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', docsMuted(false)))));
    await tester.pump();
    await openActions(tester);
    expect(find.text('On every device, until unmuted'), findsOneWidget);
    sent.clear();
    await tester.tap(find.text('Mute notifications'));
    await tester.pumpAndSettle();
    expect(find.text('Mute notifications'), findsNothing, reason: 'the sheet closed');
    expect(asked().setMuted.muted, isTrue);
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: asked().setMuted.requestId)));
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', docsMuted(true)))));
    await tester.pump();
    await openActions(tester);
    expect(find.text('None are shown for this session, on any device'), findsOneWidget);
    sent.clear();
    await tester.tap(find.text('Unmute notifications'));
    await tester.pumpAndSettle();
    expect(asked().setMuted.muted, isFalse);
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: asked().setMuted.requestId)));
  }, variant: both);

  testWidgets("the chat's actions offer Reload, Clone, Resume and Clear only where pi takes them; a group left empty shows nothing", (tester) async {
    final model = await docs(tester);
    SessionAnnouncement docsTaking(List<String> requests) => SessionAnnouncement(name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local', requests: requests);
    int cards() => find.byType(SheetGroup).evaluate().where((e) => (e.widget as SheetGroup).children.isNotEmpty).length;
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', docsTaking(['prompt', 'reload', 'clone', 'list_past_sessions', 'new_session'])))));
    await tester.pump();
    await openActions(tester);
    for (final row in ['Reload', 'Clone', 'Resume', 'Clear conversation']) {
      expect(find.text(row), findsOneWidget, reason: '$row, which it takes');
    }
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', docsTaking(['prompt', 'reload'])))));
    await tester.pump();
    await openActions(tester);
    expect(find.text('Reload'), findsOneWidget);
    for (final row in ['Clone', 'Resume', 'Clear conversation', 'Branches']) {
      expect(find.text(row), findsNothing, reason: '$row, which it does not take');
    }
    final empty = find.byWidgetPredicate((w) => w is SheetGroup && w.children.isEmpty);
    expect(empty, findsOneWidget, reason: "Clone's group, left with no rows");
    expect(tester.getSize(empty).height, 0, reason: 'shows no card');
    expect(cards(), find.byType(SheetGroup).evaluate().length - 1);
  }, variant: both);

  testWidgets("Restart and Move to are offered where the computer can do them; a restart opens the new session, a move says where it went", (tester) async {
    final model = await docs(tester);
    final opened = <String>[];
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3', open: opened.add)));
    await tester.pump();
    await openActions(tester);
    expect(find.text('Move to…'), findsNothing, reason: 'not where the computer cannot');
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    final asked = <String>[];
    model.client.relocatable = (_) => true;
    model.client.restartAgent = (ref) async {
      asked.add('restart ${ref.instanceId}');
      return (launchId: 'L7', error: null);
    };
    model.client.listGroups = (ref) async => (groups: <GroupHere>[(id: 'g1', kind: 'tmux', name: 'work'), (id: 'g2', kind: 'tmux', name: 'elsewhere'), (id: 'g3', kind: 'rex', name: 'main')], error: null);
    model.client.moveAgent = (ref, group) async {
      asked.add('move ${ref.instanceId} $group');
      return (launchId: '', error: null);
    };
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', SessionAnnouncement(name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local', place: Place(kind: 'tmux', group: 'work', window: 'docs'))))));
    await tester.pump();
    await openActions(tester);
    await tester.ensureVisible(find.text('Move to…'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Move to…'));
    await tester.pumpAndSettle();
    expect(find.text('Here now'), findsOneWidget, reason: 'the group it is in');
    expect(find.text('main'), findsOneWidget, reason: "Rex's too");
    await tester.tap(find.text('elsewhere'));
    await tester.pumpAndSettle();
    expect(asked, ['move i3 g2']);
    expect(find.text('Moved to tmux elsewhere'), findsOneWidget);
    await openActions(tester);
    await tester.ensureVisible(find.text('Restart pi'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Restart pi'));
    await tester.pumpAndSettle();
    expect(find.text('Restart pi?'), findsOneWidget);
    await tester.tap(find.text('Restart'));
    await tester.pump();
    expect(asked.last, 'restart i3');
    expect(find.text('Restarting…'), findsOneWidget);
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i9', 'laptop', SessionAnnouncement(name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local', launchId: 'L7')))));
    await tester.pumpAndSettle();
    expect(find.text('Restart pi?'), findsNothing, reason: 'the sheet closed');
    expect(opened, ['0101010101010101-i9']);
    await tester.pump(const Duration(minutes: 1));
  });

  testWidgets('a restarted agent waiting at startup shows its terminal as plain text, and takes keys and a line', (tester) async {
    final model = await docs(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3', open: (_) {})));
    await tester.pump();
    final asked = <String>[];
    model.client.relocatable = (_) => true;
    model.client.restartAgent = (ref) async => (launchId: 'L7', error: null);
    model.client.answerLaunch = (ref, launchId, {int key = 0, String text = '', bool enter = false, bool forget = false}) async {
      asked.add('$launchId key=$key text=$text enter=$enter forget=$forget');
      return null;
    };
    await openActions(tester);
    await tester.ensureVisible(find.text('Restart pi'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Restart pi'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Restart'));
    await tester.pump();
    expect(find.text('Restarting…'), findsOneWidget);
    const screen = 'Trust this folder?\n**not bold** <b>nor this</b>\n> 1. Yes\n  2. No';
    model.client.modelPending(hostKey, [(launchId: 'L7', agent: 'pi', folder: '/home/me/src/site', name: 'docs', state: 1, screen: screen, openedAt: 1, screenAt: 2, why: '')]);
    await tester.pumpAndSettle();
    expect(find.text('pi is waiting at startup'), findsWidgets);
    expect(find.text('Restarting…'), findsNothing);
    expect(find.text(screen), findsWidgets, reason: 'the screen as it is, not as Markdown or HTML');
    await tester.tap(find.bySemanticsLabel('Down').first);
    await tester.pump();
    await tester.enterText(find.byType(CupertinoTextField).last, 'yes');
    await tester.testTextInput.receiveAction(TextInputAction.send);
    await tester.pump();
    expect(asked, ['L7 key=4 text= enter=false forget=false', 'L7 key=0 text=yes enter=true forget=false']);
    // Ended: its last screen, and Dismiss.
    model.client.modelPending(hostKey, [(launchId: 'L7', agent: 'pi', folder: '/home/me/src/site', name: 'docs', state: 2, screen: 'bye', openedAt: 1, screenAt: 3, why: '')]);
    await tester.pumpAndSettle();
    expect(find.text('pi ended at startup'), findsWidgets);
    expect(find.bySemanticsLabel('Down'), findsNothing, reason: 'no keys for an ended one');
    await tester.pump(const Duration(minutes: 1));
  });

  testWidgets('a screen reader hears who said what: You, then pi', (tester) async {
    await docs(tester);
    final semantics = tester.ensureSemantics();
    final yours = tester.getSemantics(find.text('update the docs for 0.2'));
    expect(yours.label, 'You\nupdate the docs for 0.2');
    expect(yours.hint, 'Go back or fork from here');
    final reply = tester.getSemantics(find.text('The README still says 0.1 in one example.', findRichText: true));
    expect(reply.label, startsWith('pi\nDone: the docs say 0.2'));
    semantics.dispose();
  });

  testWidgets("from one of your messages in Claude Code's session: the sheet asks Claude Code, without pi's commands", (tester) async {
    final model = await docs(tester);
    final id = model.sessions.firstWhere((x) => model.client.chat(x.id)?.items.any((i) => i is UserItem && i.text == 'update the docs for 0.2') ?? false).id;
    model.client.modelAgent(model.client.refOf(id)!, 'claude-code', 'Claude Code');
    await tester.pump();
    await tester.tap(find.text('update the docs for 0.2'));
    await tester.pumpAndSettle();
    expect(find.text('Asks Claude Code to fork before this message'), findsOneWidget);
    expect(find.textContaining('Asks pi'), findsNothing);
    expect(find.textContaining('(/fork)'), findsNothing);
  });

  testWidgets("Claude Code's session: its actions name Claude Code, never pi", (tester) async {
    final model = await docs(tester);
    final id = model.sessions.firstWhere((x) => model.client.chat(x.id)?.items.any((i) => i is UserItem && i.text == 'update the docs for 0.2') ?? false).id;
    model.client.modelAgent(model.client.refOf(id)!, 'claude-code', 'Claude Code');
    await tester.pump();
    await openActions(tester);
    expect(find.text('Quit Claude Code'), findsOneWidget);
    expect(find.text('Ends this Claude Code'), findsOneWidget);
    expect(find.textContaining(RegExp(r'\bpi\b')), findsNothing);
  });

  testWidgets('from one of your messages, gone back with a summary and forked, the message back in the box each time', (tester) async {
    final model = await docs(tester);
    String box() => tester.widget<CupertinoTextField>(find.byType(CupertinoTextField).last).controller!.text;
    await tester.tap(find.text('update the docs for 0.2'));
    await tester.pumpAndSettle();
    expect(find.text('From this message'), findsOneWidget);
    expect(find.text('Go back to here'), findsOneWidget);
    expect(find.text('Fork from here'), findsOneWidget);
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('from_message_light.png')));
    // Gone back, refused: the box as it was.
    sent.clear();
    await tester.tap(find.text('Go back to here'));
    await tester.pumpAndSettle();
    expect(asked().navigateTree.summarize, isFalse);
    await answer(tester, model, SessionMessage(error: Error(requestId: asked().navigateTree.requestId, code: ErrorCode.ERROR_CODE_BUSY, message: 'pi is working')));
    expect(box(), '');
    await tester.tap(find.text('update the docs for 0.2'));
    await tester.pumpAndSettle();
    sent.clear();
    await tester.tap(find.text('Go back with a summary'));
    await tester.pumpAndSettle();
    expect(find.text('From this message'), findsNothing, reason: 'the sheet closed');
    expect(asked().navigateTree.entryId, 'e3');
    expect(asked().navigateTree.summarize, isTrue);
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: asked().navigateTree.requestId)));
    expect(find.textContaining('with a summary of what came after'), findsOneWidget);
    expect(box(), 'update the docs for 0.2');
    // Forked, refused: the box as it was.
    await tester.ensureVisible(find.text('update the docs for 0.2').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('update the docs for 0.2').first);
    await tester.pumpAndSettle();
    sent.clear();
    await tester.tap(find.text('Fork from here'));
    await tester.pumpAndSettle();
    expect(asked().fork.entryId, 'e3');
    await answer(tester, model, SessionMessage(error: Error(requestId: asked().fork.requestId, code: ErrorCode.ERROR_CODE_BUSY, message: 'pi is working')));
    expect(find.textContaining('BUSY: pi is working'), findsOneWidget);
    expect(box(), 'update the docs for 0.2');
    // Forked: the message before what was being written.
    await tester.tap(find.text('update the docs for 0.2').first);
    await tester.pumpAndSettle();
    sent.clear();
    await tester.tap(find.text('Fork from here'));
    await tester.pumpAndSettle();
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: asked().fork.requestId)));
    expect(find.textContaining('Forked into a new session'), findsOneWidget);
    expect(box(), 'update the docs for 0.2\n\nupdate the docs for 0.2');
  }, skip: !drawsGoldens, variant: ios);

  // A few frames, which a phone draws anyway: by then what was laid out
  // late (a table, a tool's output) is known to its selection.
  Future<void> known(WidgetTester tester) async {
    for (var i = 0; i < 5; i++) {
      tester.binding.scheduleFrame();
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  // What was put on the clipboard last.
  Future<String?> Function() clipboard(WidgetTester tester) {
    String? copied;
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') copied = (call.arguments as Map)['text'] as String?;
      return null;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
    return () async => copied;
  }

  testWidgets('a reply selected with a long press, all of it copied, its controls left out; Copy reply its Markdown', (tester) async {
    await docs(tester);
    final copied = clipboard(tester);
    await tester.longPressAt(tester.getTopLeft(find.textContaining('now name')) + const Offset(16, 12));
    await tester.pumpAndSettle();
    await tester.pumpAndSettle();
    expect(find.text('Select All'), findsOneWidget, reason: "the system's menu");
    await tester.tap(find.text('Select All'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Copy').last);
    await tester.pumpAndSettle();
    final all = (await copied())!;
    for (final part in ['Done: the docs say 0.2\nThe install page', '\n1. bumped the version', '\n// the one place it is written\nexport const version = "0.2.0";', '\nPage\tBefore\tAfter\ninstall\t0.1.4\t0.2.0\n', '\nThe README still says 0.1']) {
      expect(all, contains(part), reason: 'a line each, beside each other a space');
    }
    expect(all, isNot(contains('update the docs')), reason: 'within the one message');
    expect(all, isNot(contains('Copy')), reason: 'the buttons are not text');
    expect(all, isNot(contains('Full screen')));
    await tester.tap(find.bySemanticsLabel(RegExp('^Copy reply')));
    await tester.pump();
    expect(await copied(), markdownReply);
    await tester.pump(const Duration(seconds: 2));
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('a selection ended by a tap beside the message, not by a scroll', (tester) async {
    await docs(tester);
    final copied = clipboard(tester);
    final words = find.textContaining('now name');
    await tester.longPressAt(tester.getTopLeft(words) + const Offset(16, 12));
    await tester.pumpAndSettle();
    await tester.drag(find.byType(CustomScrollView), const Offset(0, 40));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Copy').last);
    await tester.pumpAndSettle();
    expect(await copied(), 'The', reason: 'still selected after the scroll');
    await tester.longPressAt(tester.getTopLeft(words) + const Offset(16, 12));
    await tester.pumpAndSettle();
    expect(find.text('Select All'), findsOneWidget);
    await tester.tapAt(Offset(30, tester.getCenter(find.text('update the docs for 0.2')).dy));
    await tester.pumpAndSettle();
    expect(find.text('Select All'), findsNothing, reason: 'ended');
    expect(find.text('From this message'), findsNothing);
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("a selection in a reply ended by a tap on your message, which only ends it; the next offers going back", (tester) async {
    await docs(tester);
    final words = find.textContaining('now name');
    await tester.longPressAt(tester.getTopLeft(words) + const Offset(16, 12));
    await tester.pumpAndSettle();
    expect(find.text('Select All'), findsOneWidget);
    await tester.tap(find.text('update the docs for 0.2'));
    await tester.pumpAndSettle();
    expect(find.text('Select All'), findsNothing, reason: 'ended');
    expect(find.text('From this message'), findsNothing, reason: 'the tap only ended it');
    await tester.tap(find.text('update the docs for 0.2'));
    await tester.pumpAndSettle();
    expect(find.text('From this message'), findsOneWidget);
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("a table's empty cells copied as cells, its columns in place", (tester) async {
    await phone(tester);
    final copied = clipboard(tester);
    await tester.pumpWidget(frame(const CupertinoPageScaffold(child: SafeArea(child: Selectable(child: Markdown('| a | b | c |\n|---|---|---|\n| 1 |  | 3 |\n| 4 | 5 |'))))));
    await known(tester);
    await tester.longPressAt(tester.getTopLeft(find.text('3')) + const Offset(3, 8));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Select All'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Copy').last);
    await tester.pumpAndSettle();
    expect(await copied(), 'a\tb\tc\n1\t \t3\n4\t5\t ');
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('a code block selected with a long press; its Copy copies the code', (tester) async {
    await docs(tester);
    final copied = clipboard(tester);
    await tester.longPressAt(tester.getTopLeft(find.textContaining('the one place')) + const Offset(30, 10));
    await tester.pumpAndSettle();
    expect(find.text('Select All'), findsOneWidget);
    await tester.tapAt(const Offset(5, 300));
    await tester.pumpAndSettle();
    await tester.tap(find.bySemanticsLabel(RegExp('^Copy code')));
    await tester.pump();
    expect(await copied(), startsWith('// the one place it is written\nexport const version'));
    await tester.pump(const Duration(seconds: 2));
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('your message selected with a long press: no sheet; the tap that ends it only ends it, the next offers going back', (tester) async {
    await docs(tester);
    final copied = clipboard(tester);
    await tester.longPressAt(tester.getTopLeft(find.text('update the docs for 0.2')) + const Offset(20, 10));
    await tester.pumpAndSettle();
    expect(find.text('From this message'), findsNothing);
    await tester.tap(find.text('Copy').first);
    await tester.pumpAndSettle();
    expect(await copied(), isNotEmpty);
    await tester.longPressAt(tester.getTopLeft(find.text('update the docs for 0.2')) + const Offset(20, 10));
    await tester.pumpAndSettle();
    await tester.tap(find.text('update the docs for 0.2'));
    await tester.pumpAndSettle();
    expect(find.text('From this message'), findsNothing, reason: 'the selection ended');
    expect(find.text('Select All'), findsNothing);
    await tester.tap(find.text('update the docs for 0.2'));
    await tester.pumpAndSettle();
    expect(find.text('From this message'), findsOneWidget);
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("a tool's output, opened, selected with a long press", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await known(tester);
    await tester.tap(find.text('Calling 3 tools'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('sh/check.sh'));
    await tester.pumpAndSettle();
    final copied = clipboard(tester);
    await tester.longPressAt(tester.getTopLeft(find.textContaining('go vet')) + const Offset(10, 8));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Select All'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Copy').last);
    await tester.pumpAndSettle();
    expect(await copied(), allOf(contains('go vet, test'), contains('ok  pirc.dev/relay'), isNot(contains('bash')), isNot(contains('Output'))));
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("the conversation's branches, and one switched to", (tester) async {
    final model = await docs(tester);
    await openActions(tester);
    sent.clear();
    await tester.tap(find.text('Branches'));
    await tester.pumpAndSettle();
    expect(find.text('Loading…'), findsOneWidget);
    const m = 60 * 1000;
    await answer(tester, model, SessionMessage(tree: Tree(requestId: asked().listTree.requestId, branches: [
      Branch(leafId: 'l1', current: true, prompt: 'update the docs for 0.2', last: 'Updated the README and the changelog.', modifiedAt: ts(now - 40 * m), messageCount: 2),
      Branch(leafId: 'l2', prompt: 'write the docs as a tutorial', last: 'A first draft of the tutorial.', modifiedAt: ts(now - 2 * 60 * m), messageCount: 3),
    ])));
    expect(find.text('This one · 40m · 2 messages'), findsOneWidget);
    expect(find.text('“write the docs as a tutorial”'), findsOneWidget);
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('branches_light.png')));
    await tester.tap(find.text('“write the docs as a tutorial”'));
    await tester.pumpAndSettle();
    expect(find.text('Switch to this branch?'), findsOneWidget);
    expect(find.text('A first draft of the tutorial.'), findsOneWidget);
    sent.clear();
    await tester.tap(find.text('Switch'));
    await tester.pumpAndSettle();
    expect(asked().navigateTree.entryId, 'l2');
    expect(asked().navigateTree.summarize, isFalse);
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: asked().navigateTree.requestId)));
    expect(find.textContaining('Switched to the branch “write the docs as a tutorial”'), findsOneWidget);
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("what is being written is kept as the chat's draft, and cleared once sent", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final drafts = MemoryDrafts(now: () => now);
    // Kept by the chat's ID, as before drafts were kept by conversation.
    await drafts.save('0101010101010101-i3', 'and the README');
    final key = model.markKeyOf('0101010101010101-i3');
    expect(key, isNot('0101010101010101-i3'));
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3', drafts: drafts)));
    await tester.pump();
    expect(find.text('and the README'), findsOneWidget, reason: 'the draft, back in the box');
    expect(await drafts.load('0101010101010101-i3'), '', reason: 'moved to its conversation');
    await tester.enterText(find.byType(CupertinoTextField), 'and the README too');
    await tester.pump(const Duration(milliseconds: 500));
    expect(await drafts.load(key), 'and the README too');
    // Left before it was kept: kept on leaving.
    await tester.enterText(find.byType(CupertinoTextField), 'and the README, both');
    await tester.pumpWidget(const SizedBox());
    expect(await drafts.load(key), 'and the README, both');
    // Back, and sent: cleared.
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3', drafts: drafts)));
    await tester.pump();
    expect(find.text('and the README, both'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('send')));
    await tester.pump(const Duration(milliseconds: 500));
    expect(await drafts.load(key), '');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 1));
  }, skip: !drawsGoldens, variant: ios);

  // The picture the tests send and show: a PNG, 240 by 160.
  final picture = File('test/support/picture.png').readAsBytesSync();

  testWidgets("a message's images, as thumbnails that open full screen", (tester) async {
    final model = await docs(tester);
    model.client.onFrame(Frame(routed: Routed(
      session: SessionRef(hostKey: hostKey, sessionId: 's-i3', instanceId: 'i3'),
      payload: SessionMessage(event: SessionEvent(seq: Int64(2), at: ts(now), item: ConversationItem(
        entryId: 'e9', turnId: 't9', at: ts(now),
        userMessage: UserMessage(text: 'and this one, from the phone', images: [Image(mimeType: 'image/png', data: picture), Image(mimeType: 'image/png')]),
      ))).writeToBuffer(),
    )));
    await tester.pump();
    await tester.pump();
    expect(find.text('and this one, from the phone'), findsOneWidget);
    expect(find.bySemanticsLabel('Open image'), findsOneWidget);
    expect(find.text('Image'), findsOneWidget, reason: 'one left out of the frame: a placeholder');
    // Decoded at the height shown, in the screen's pixels, not whole.
    final thumb = tester.widget<widgets.Image>(find.descendant(of: find.bySemanticsLabel('Open image'), matching: find.byType(widgets.Image))).image;
    expect(thumb, isA<ResizeImage>().having((r) => r.height, 'height', (96 * MediaQuery.devicePixelRatioOf(tester.element(find.byType(ChatScreen)))).ceil()));
    await tester.runAsync(() => precacheImage(thumb, tester.element(find.byType(ChatScreen))));
    await tester.pump();
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('images_light.png')));
    await tester.tap(find.bySemanticsLabel('Open image'));
    await tester.pumpAndSettle();
    expect(find.byType(Viewer), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('Close'));
    await tester.pumpAndSettle();
    expect(find.byType(Viewer), findsNothing);
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('a picture sent from here stays shown while its copy comes without it', (tester) async {
    final model = await docs(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3')));
    await tester.pump();
    unawaited(model.prompt('0101010101010101-i3', 'this one, sent here', images: [StoredImage('image/png', picture)]));
    await tester.pump();
    final requestId = model.pending('0101010101010101-i3').last.requestId;
    // Its copy, the picture to fetch: no bytes in it.
    model.client.onFrame(Frame(routed: Routed(
      session: SessionRef(hostKey: hostKey, sessionId: 's-i3', instanceId: 'i3'),
      payload: SessionMessage(event: SessionEvent(seq: Int64(2), at: ts(now), item: ConversationItem(
        entryId: 'e10', turnId: 't10', at: ts(now),
        userMessage: UserMessage(text: 'this one, sent here', requestId: requestId, images: [Image(mimeType: 'image/png')]),
      ))).writeToBuffer(),
    )));
    await tester.pump();
    await tester.pump();
    expect(model.pending('0101010101010101-i3'), isEmpty, reason: 'shown from its copy');
    expect(find.text('this one, sent here'), findsOneWidget);
    expect(find.bySemanticsLabel('Open image'), findsOneWidget, reason: 'the picture as sent');
    expect(find.text('Image'), findsNothing, reason: 'no placeholder meanwhile');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 1));
  }, variant: ios);

  // As Igor's were: a monitor named by its description with a web address
  // in it, a hung shell with no description (its command cut as its title),
  // a subagent, and a shell that failed.
  const tasks = [
    ChildView(id: 'm1', kind: 5, title: 'live updates for artifact https://claude.ai/artifact/3f2a9c…', detail: 'live updates for artifact https://claude.ai/artifact/3f2a9c1e-77b0-4d2e-9a51-0c8e5d1b2f64', status: 2, canStop: true),
    ChildView(id: 'b1', kind: 3, title: 'S=/private/tmp/claude-501/-Users-sz-src…', detail: 'S=/private/tmp/claude-501/-Users-sz-src-soarez/b73c9e86/scratchpad; tail -f "\$S/sim.log" | grep --line-buffered TestFlight', status: 2, canStop: true),
    ChildView(id: 'a1', kind: 1, title: 'Explore how the relay closes idle sockets', model: 'haiku', status: 2),
    ChildView(id: 'b2', kind: 3, title: 'Run the app tests', detail: 'bash sh/app.sh', status: 1, stopReason: 3),
  ];

  test('a background task named for people: its description with a site for an address, a command as its program and argument', () {
    expect(taskName(tasks[0]), 'Live updates for artifact on claude.ai');
    expect(taskName(tasks[1]), 'tail sim.log');
    expect(taskName(tasks[2]), 'Explore how the relay closes idle sockets');
    expect(taskName(const ChildView(id: 'x', kind: 3, title: 'npm test', detail: 'npm test', status: 2)), 'npm test');
    expect(taskName(const ChildView(id: 'x', kind: 4, title: '', status: 2)), 'Background task');
    expect(taskStatus(tasks[2]), 'Subagent · haiku · running');
    final at = DateTime.utc(2026, 12, 12, 20);
    ChildView since(Duration d, {int kind = 3, int status = 2, int stop = 0}) => ChildView(id: 'x', kind: kind, title: 't', status: status, stopReason: stop, startedAt: at.subtract(d).millisecondsSinceEpoch);
    expect(taskStatus(since(const Duration(days: 4, hours: 1)), at), 'Background shell · running for 4 days');
    expect(taskStatus(since(const Duration(hours: 2, minutes: 1), kind: 5), at), 'Monitor · running for 2 h');
    expect(taskStatus(since(const Duration(minutes: 5)), at), 'Background shell · running for 5 min');
    expect(taskStatus(since(const Duration(seconds: 10)), at), 'Background shell · running for under a minute');
    expect(taskStatus(since(const Duration(minutes: 1), status: 1, stop: 3), at), 'Background shell · failed', reason: 'how long only while it runs');
    expect(tasksLine(tasks), '3 background tasks running · 1 failed');
    expect(tasksLine([tasks[3]]), '1 background task failed');
  });

  testWidgets('background tasks: a line above the box, and a sheet of them, each stopped with Stop where the agent takes it', (tester) async {
    final model = await docs(tester);
    const id = '0101010101010101-i3';
    final ref = SessionRef(hostKey: hostKey, sessionId: 's-i3', instanceId: 'i3');
    final asked = <String>[];
    String? refuse;
    model.client.stopChild = (r, child) async {
      asked.add('${r.instanceId} ${r.sessionId} $child');
      return refuse;
    };
    await tester.pumpWidget(frame(ChatScreen(model: model, id: id)));
    await tester.pump();
    expect(find.textContaining('background task'), findsNothing, reason: 'none yet');
    model.client.modelChat(ref, ChatView(items: model.client.chat(id)!.items, truncated: false, loading: false, children: tasks));
    await tester.pump();
    expect(find.text('3 background tasks running · 1 failed'), findsOneWidget);
    expect(find.text('Live updates for artifact on claude.ai'), findsNothing, reason: 'one line only, until opened');

    await tester.tap(find.text('3 background tasks running · 1 failed'));
    await tester.pumpAndSettle();
    expect(find.text('Background tasks'), findsOneWidget);
    expect(find.text('Live updates for artifact on claude.ai'), findsOneWidget);
    expect(find.text('Monitor · running'), findsOneWidget);
    expect(find.text(tasks[0].detail), findsOneWidget, reason: 'its whole text, wrapped');
    expect(find.text('tail sim.log'), findsOneWidget);
    expect(find.text('Background shell · failed'), findsOneWidget);
    expect(find.bySemanticsLabel('Stop Live updates for artifact on claude.ai'), findsOneWidget);
    expect(find.bySemanticsLabel('Stop tail sim.log'), findsOneWidget);
    expect(find.bySemanticsLabel(RegExp('^Stop Explore')), findsNothing, reason: 'the agent takes no stop for it');
    expect(find.bySemanticsLabel('Stop Run the app tests'), findsNothing, reason: 'it has ended');

    await tester.tap(find.bySemanticsLabel('Stop tail sim.log'));
    await tester.pump();
    expect(asked, ['i3 s-i3 b1']);
    expect(find.text('Background shell · stopping'), findsOneWidget);
    // It ends: gone from the sheet, which follows the chat.
    model.client.modelChat(ref, ChatView(items: model.client.chat(id)!.items, truncated: false, loading: false, children: [tasks[0], tasks[2], tasks[3]]));
    await tester.pump();
    expect(find.text('tail sim.log'), findsNothing);

    refuse = 'the monitor has already ended';
    await tester.tap(find.bySemanticsLabel('Stop Live updates for artifact on claude.ai'));
    await tester.pump();
    expect(find.text('Not stopped: the monitor has already ended'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 1));
  }, variant: ios);

  for (final b in Brightness.values) {
    testWidgets('background tasks, the line and the sheet, ${b.name}', (tester) async {
      await phone(tester);
      final model = await docs(tester);
      const id = '0101010101010101-i3';
      model.client.stopChild = (_, _) async => null;
      await tester.pumpWidget(frame(ChatScreen(model: model, id: id), brightness: b, still: true));
      await tester.pump();
      model.client.modelChat(SessionRef(hostKey: hostKey, sessionId: 's-i3', instanceId: 'i3'), ChatView(items: model.client.chat(id)!.items, truncated: false, loading: false, children: tasks));
      await tester.pump();
      await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('tasks_line_${b.name}.png')));
      await tester.tap(find.text('3 background tasks running · 1 failed'));
      await tester.pumpAndSettle();
      await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('tasks_sheet_${b.name}.png')));
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 1));
    }, skip: !drawsGoldens, variant: ios);
  }


  // Subagents with logs of their own: one running, one finished, one failed.
  final at = DateTime.now().millisecondsSinceEpoch;
  final subs = [
    ChildView(id: 's1', kind: 1, title: '', task: 'Find where the relay closes idle sockets', handle: 'scout', model: 'haiku', status: 2, canStop: true, canMessage: true, hasEntries: true, cost: 0.04, startedAt: at - 120000),
    const ChildView(id: 's2', kind: 1, title: 'Review last week\'s auth change', model: 'sonnet', status: 1, stopReason: 1, hasEntries: true, cost: 0.11),
    const ChildView(id: 's3', kind: 1, title: 'tests', model: 'haiku', status: 1, stopReason: 3, hasEntries: true, error: 'rate limited (429)', task: 'Run the app tests.'),
  ];
  ChatView subLog(List<Map<String, Object?>> items) => ChatView(items: [for (final j in items) ChatItem.fromJson(j)], truncated: false, loading: false);
  final subAsked = {'kind': 'user', 'id': 'u1', 'turnId': 't1', 'at': 0, 'text': 'Find where the relay closes idle sockets.', 'images': []};
  final subReply = {'kind': 'assistant', 'id': 'r1', 'turnId': 't1', 'at': now, 'blocks': [{'kind': 'text', 'text': 'At relay/socket.ts:131, after 60 s.'}], 'streaming': false, 'stop': 'stop'};

  test('a subagent\'s chat: how it stands, what its box says, and what its parent asked apart', () {
    expect(childState(subs[0], DateTime.fromMillisecondsSinceEpoch(at)).text, 'Running for 2 min');
    expect(childState(subs[1]).text, 'Finished');
    expect(childState(subs[2]), (text: 'Failed', running: false, bad: true));
    expect(boxWords(subs[0], 'scout')?.placeholder, 'Message scout');
    expect(boxWords(subs[1], 'it'), isNull, reason: 'it takes nothing once ended');
    expect(childName(subs[0]), 'scout', reason: 'what it is addressed by, with no title');
    expect(childName(const ChildView(id: 'x', kind: 1, title: 'Helper two', handle: 'general-purpose-2', status: 1)), 'Helper two', reason: 'the title, over the alias');
    expect(childName(subs[2]), 'Tests');
    expect(endedWords(subs[1], 'the subagent', 'pi'), 'The subagent has finished. Its answer went to pi.');
    expect(foldWords([subs[1], subs[2]]), '1 finished · 1 failed');
    expect(foldWords([subs[1], subs[1]]), '2 finished');
    expect(endedWords(subs[2], 'Tests', 'pi'), 'Tests failed: rate limited (429). pi was told.');
    expect(callOf(subs[1], taskName(subs[1])), 'the subagent', reason: 'a long description is no name');
    expect(opensAsChat(subs[0]), isTrue);
    expect(opensAsChat(tasks[2]), isFalse, reason: 'no log of its own');
    final split = splitLog(subLog([subAsked, subReply]));
    expect(split.asked, 'Find where the relay closes idle sockets.');
    expect(split.rest.length, 1);
    final cut = ChatView(items: subLog([subAsked, subReply]).items, truncated: true, loading: false);
    expect(splitLog(cut).asked, isNull, reason: 'its first message is not shown');
    expect(splitLog(cut, 'Find it').asked, 'Find it', reason: 'the child\'s copy of its task');
    expect(splitLog(cut, 'Find it').rest.length, 2);
  });


  testWidgets('a subagent\'s chat, live: its log asked for while open, a message sent to it, and the finished line opens it', (tester) async {
    await phone(tester);
    final model = await docs(tester);
    const id = '0101010101010101-i3';
    final ref = SessionRef(hostKey: hostKey, sessionId: 's-i3', instanceId: 'i3');
    final expanded = <String>[];
    final sent = <String>[];
    model.client.stopChild = (_, _) async => null;
    model.client.expandChild = (r, child, on) async {
      expanded.add('$child $on');
      return true;
    };
    var lost = false;
    model.client.childChat = (r, child) => child == 's1' && !lost ? subLog([subAsked, subReply]) : null;
    model.client.olderChild = (_, _) async => false;
    model.client.messageChild = (r, child, text) async {
      sent.add('$child $text');
      return null;
    };
    final items = [
      ...model.client.chat(id)!.items,
      const ExtensionItem(id: 'n1', turnId: '', at: 0, type: subagentNotice, text: '✓ scout finished\n✗ tests failed\n\n**scout**\n\nfound it', images: [], childIds: ['s1', 's3']),
    ];
    await tester.pumpWidget(frame(ChatScreen(model: model, id: id)));
    await tester.pump();
    model.client.modelChat(ref, ChatView(items: items, truncated: false, loading: false, children: subs));
    await tester.pump();
    expect(find.text('2 background tasks running · 1 failed'), findsNothing, reason: 'ended ones are not counted');
    expect(find.text('1 background task running · 1 failed'), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('scout finished. Open its chat'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 600));
    expect(expanded, ['s1 true']);
    expect(find.text('PI ASKED SCOUT'), findsOneWidget);
    await tester.enterText(find.byType(CupertinoTextField), 'Also the timer');
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('Send to scout'));
    await tester.pump();
    expect(sent, ['s1 Also the timer']);
    // Let go of for a moment as it ends, then listed again: asked for again.
    model.client.modelChat(ref, ChatView(items: items, truncated: false, loading: false, children: [subs[1], subs[2]]));
    await tester.pump();
    model.client.modelChat(ref, ChatView(items: items, truncated: false, loading: false, children: subs));
    await tester.pump();
    expect(expanded, ['s1 true', 's1 true'], reason: 'its log asked for again');
    expect(find.text('PI ASKED SCOUT'), findsOneWidget);
    // Its log lost while it stays listed: asked for again, once.
    lost = true;
    model.client.modelChat(ref, ChatView(items: items, truncated: false, loading: false, children: subs));
    await tester.pump();
    model.client.modelChat(ref, ChatView(items: items, truncated: false, loading: false, children: subs));
    await tester.pump();
    expect(expanded, ['s1 true', 's1 true', 's1 true'], reason: 'its lost log asked for again, once');
    lost = false;
    model.client.modelChat(ref, ChatView(items: items, truncated: false, loading: false, children: subs));
    await tester.pump();
    expect(find.text('PI ASKED SCOUT'), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('Back to ${title(model.session(id)!)}'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 600));
    expect(expanded, ['s1 true', 's1 true', 's1 true', 's1 false'], reason: 'let go as it closes');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 1));
  }, variant: ios);

  testWidgets('background tasks: subagents with logs open their own chats', (tester) async {
    final model = await docs(tester);
    const id = '0101010101010101-i3';
    final opened = <String>[];
    model.client.stopChild = (_, _) async => null;
    await tester.pumpWidget(frame(ChatScreen(model: model, id: id, openChild: opened.add)));
    await tester.pump();
    model.client.modelChat(SessionRef(hostKey: hostKey, sessionId: 's-i3', instanceId: 'i3'), ChatView(items: model.client.chat(id)!.items, truncated: false, loading: false, children: [...subs, tasks[0]]));
    await tester.pump();
    await tester.tap(find.textContaining('background tasks running'));
    await tester.pumpAndSettle();
    expect(find.text('SUBAGENTS'), findsOneWidget);
    expect(find.text('OTHER TASKS'), findsOneWidget);
    expect(find.text('Live updates for artifact on claude.ai'), findsOneWidget, reason: 'the rest as before');
    expect(find.text('Review last week\'s auth change'), findsNothing, reason: 'ended ones are folded');
    await tester.tap(find.text('1 finished · 1 failed'));
    await tester.pumpAndSettle();
    expect(unfolded, {id}, reason: 'kept unfolded for the session');
    expect(find.text('Subagent · sonnet · Finished · \$0.11'), findsOneWidget);
    await tester.tap(find.text('Review last week\'s auth change'));
    await tester.pumpAndSettle();
    expect(opened, ['s2']);
    expect(find.text('Background tasks'), findsNothing, reason: 'the sheet closes');
    unfolded.clear();
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 1));
  }, variant: ios);

  testWidgets('a subagent\'s chat: what it was asked, its log, a message to it, and Stop', (tester) async {
    await phone(tester);
    final model = await docs(tester);
    final parent = model.session('0101010101010101-i3')!;
    final sent = <String>[];
    var stops = 0;
    Widget screen(ChildView c, ChatView log) => frame(SubagentScreen(model: model, parent: parent, child: c, chat: log, send: (t) async {
          sent.add(t);
          return null;
        }, stop: () async {
          stops++;
          return 'it has already ended';
        }));
    await tester.pumpWidget(screen(subs[0], subLog([subAsked, subReply])));
    await tester.pump();
    expect(find.text('PI ASKED SCOUT'), findsOneWidget);
    expect(find.text('Find where the relay closes idle sockets.'), findsOneWidget);
    expect(find.text('At relay/socket.ts:131, after 60 s.'), findsOneWidget);
    expect(find.text('Message scout'), findsOneWidget);
    expect(find.text('It reads it after the step it is on'), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('Stop scout'));
    await tester.pump();
    expect(stops, 1);
    expect(find.text('Not stopped: it has already ended'), findsOneWidget);
    await tester.enterText(find.byType(CupertinoTextField), 'Also check the heartbeat');
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('Send to scout'));
    await tester.pump();
    expect(sent, ['Also check the heartbeat']);
    expect(find.text('Scout reads it after its current step'), findsOneWidget);
    // Its log shows it: the note goes.
    await tester.pumpWidget(screen(subs[0], subLog([subAsked, subReply, {'kind': 'user', 'id': 'u2', 'turnId': 't2', 'at': 0, 'text': 'Also check the heartbeat', 'images': []}])));
    await tester.pump();
    expect(find.text('Scout reads it after its current step'), findsNothing);
    expect(find.text('Also check the heartbeat'), findsOneWidget);

    await tester.pumpWidget(screen(subs[1], subLog([subAsked, subReply])));
    await tester.pump();
    expect(find.text('The subagent has finished. Its answer went to pi.'), findsOneWidget);
    expect(find.text('Finished · its answer went to pi'), findsOneWidget);
    await tester.pumpWidget(screen(subs[2], subLog([subAsked])));
    await tester.pump();
    expect(find.text('Tests failed: rate limited (429). pi was told.'), findsOneWidget);
    expect(find.text('Failed · pi was told'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 1));
  }, variant: ios);

  for (final b in Brightness.values) {
    testWidgets('a subagent\'s chat, ${b.name}', (tester) async {
      await phone(tester);
      final model = await docs(tester);
      await tester.pumpWidget(frame(SubagentScreen(model: model, parent: model.session('0101010101010101-i3')!, child: subs[0], chat: subLog([subAsked, subReply]), send: (_) async => null, stop: () async => null), brightness: b, still: true));
      await tester.pump();
      await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('subagent_${b.name}.png')));
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 1));
    }, skip: !drawsGoldens, variant: ios);
  }

  // A message to another session and what the agent sent the person, as
  // Claude Code has them.
  List<ChatItem> claudeLines(List<ChatItem> before) => [
        ...before,
        ChatItem.fromJson({
          'kind': 'tool', 'id': 'm1', 'entryId': 'm1', 'turnId': 't9', 'at': 0, 'name': 'SendMessage',
          'args': jsonEncode({'to': 'release-builds', 'summary': 'Build 32cf2a0 for the next PiRC Test, with the background tasks redesign and its age', 'message': 'The owner approved the redesign: build **32cf2a0** for PiRC Test.'}),
          'result': {'text': 'sent', 'isError': false},
        }),
        ChatItem.fromJson({
          'kind': 'tool', 'id': 'm2', 'entryId': 'm2', 'turnId': 't9', 'at': 0, 'name': 'SendMessage',
          'args': jsonEncode({'to': 'uds:/tmp/x.sock', 'summary': 'Yellow dot was mine', 'message': 'The dot was the working colour.'}),
          'result': {'text': 'no session at that address', 'isError': true},
        }),
        ChatItem.fromJson({'kind': 'extension', 'id': 'c1', 'entryId': 'c1', 'turnId': 't9', 'at': 0, 'type': 'Sent to you', 'text': 'The mockups, light and dark\n\nnotes.md', 'images': []}),
      ];

  testWidgets('a message to another session is a line of its own that opens to the whole of it; what the agent sent is a card of its own', (tester) async {
    final model = await docs(tester);
    const id = '0101010101010101-i3';
    await tester.pumpWidget(frame(ChatScreen(model: model, id: id)));
    await tester.pump();
    model.client.modelChat(SessionRef(hostKey: hostKey, sessionId: 's-i3', instanceId: 'i3'), ChatView(items: claudeLines(model.client.chat(id)!.items), truncated: false, loading: false));
    await tester.pump();
    expect(find.textContaining('Messaged @release-builds'), findsOneWidget);
    expect(find.textContaining('Not sent to another session'), findsOneWidget);
    expect(find.textContaining('The owner approved the redesign'), findsNothing, reason: 'one line, until opened');
    await tester.tap(find.textContaining('Messaged @release-builds'));
    await tester.pump();
    expect(find.textContaining('The owner approved the redesign'), findsOneWidget);
    await tester.tap(find.textContaining('Not sent to another session'));
    await tester.pump();
    expect(find.text('no session at that address'), findsOneWidget);
    expect(find.text('Sent to you'), findsOneWidget);
    expect(find.bySemanticsLabel(RegExp('^Sent to you')), findsOneWidget);
    expect(find.textContaining('Called'), findsNothing, reason: 'messages are not folded with the tools');
  });

  for (final b in Brightness.values) {
    testWidgets('a message to another session and what the agent sent, ${b.name}', (tester) async {
      await phone(tester);
      final model = await docs(tester);
      const id = '0101010101010101-i3';
      await tester.pumpWidget(frame(ChatScreen(model: model, id: id), brightness: b, still: true));
      await tester.pump();
      model.client.modelChat(SessionRef(hostKey: hostKey, sessionId: 's-i3', instanceId: 'i3'), ChatView(items: claudeLines(model.client.chat(id)!.items), truncated: false, loading: false));
      await tester.pump();
      await tester.tap(find.textContaining('Messaged @release-builds'));
      await tester.pumpAndSettle();
      await tester.tap(find.textContaining('Not sent to another session'));
      await tester.pumpAndSettle();
      await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('claude_lines_${b.name}.png')));
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 1));
    }, skip: !drawsGoldens, variant: ios);
  }

  testWidgets('pictures from the phone added to a message, one removed, and sent with it', (tester) async {
    final was = ImagePickerPlatform.instance;
    final picker = _Picker([picture, picture, Uint8List.fromList(utf8.encode('not a picture'))]);
    ImagePickerPlatform.instance = picker;
    addTearDown(() => ImagePickerPlatform.instance = was);
    final model = await docs(tester);
    await tester.tap(find.bySemanticsLabel('Add an image'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Choose from your photos'));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
    await tester.pumpAndSettle();
    expect(picker.asked?.imageOptions.maxWidth, 2000, reason: "made to fit pi's side as picked");
    expect(find.bySemanticsLabel('Remove image'), findsNWidgets(2));
    expect(find.textContaining("format can't be sent"), findsOneWidget, reason: 'the third, said why');
    await tester.runAsync(() => precacheImage(ResizeImage(MemoryImage(picture), height: (96 * MediaQuery.devicePixelRatioOf(tester.element(find.byType(ChatScreen)))).ceil()), tester.element(find.byType(ChatScreen))));
    await tester.pump();
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('attached_light.png')));
    // Its target a whole 44 points: tapped 18 points beside its drawn
    // circle, out past the thumbnail's corner, it still removes.
    final remove = find.bySemanticsLabel('Remove image').first;
    expect(tester.getSize(remove), const Size(44, 44));
    await tester.tapAt(tester.getCenter(remove).translate(18, -18));
    await tester.pump();
    expect(find.bySemanticsLabel('Remove image'), findsOneWidget);
    sent.clear();
    await tester.tap(find.byKey(const ValueKey('send')));
    await tester.pump();
    final prompt = asked().prompt;
    expect((prompt.text, prompt.images.length, prompt.images.single.mimeType), ('', 1, 'image/png'), reason: 'an image alone is a message');
    expect(find.bySemanticsLabel('Remove image'), findsNothing, reason: 'sent, gone from the box');
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: prompt.requestId)));
    // pi, idle, never shows it here: after a moment the chat says it was
    // not sent.
    await tester.pump(const Duration(milliseconds: PircModel.lostMs));
  }, skip: !drawsGoldens, variant: ios);

  group('an image pasted into the box', () {
    // The phone's clipboard, holding [held]; null: text only.
    void clipboard(WidgetTester tester, List<Uint8List>? held) {
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(clipboardChannel, (call) async => switch (call.method) {
            'hasImages' => held != null,
            'images' => held ?? <Uint8List>[],
            _ => null,
          });
      addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(clipboardChannel, null));
    }

    Future<void> menu(WidgetTester tester) async {
      await tester.tap(find.byType(CupertinoTextField));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.longPress(find.byType(CupertinoTextField));
      await tester.pumpAndSettle();
    }

    testWidgets('Paste in the box\'s menu when the clipboard has an image; it goes in, and is sent', (tester) async {
      clipboard(tester, [picture]);
      final model = await docs(tester);
      await menu(tester);
      expect(find.text('Paste'), findsOneWidget);
      await tester.tap(find.text('Paste'));
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
      await tester.pumpAndSettle();
      expect(find.bySemanticsLabel('Remove image'), findsOneWidget);
      sent.clear();
      await tester.tap(find.byKey(const ValueKey('send')));
      await tester.pump();
      final prompt = asked().prompt;
      expect((prompt.images.length, prompt.images.single.mimeType), (1, 'image/png'));
      await answer(tester, model, SessionMessage(accepted: Accepted(requestId: prompt.requestId)));
      // pi, idle, never shows it here: after a moment the chat says it was
      // not sent.
      await tester.pump(const Duration(milliseconds: PircModel.lostMs));
    });

    testWidgets("the keyboard's Paste from Screenshots: the phone's paste of images goes in the box", (tester) async {
      clipboard(tester, [picture]);
      await docs(tester);
      await tester.tap(find.byType(CupertinoTextField));
      await tester.pump(const Duration(milliseconds: 400));
      // As lib/ui/images.dart's iOS side sends it, from the paste the
      // keyboard asked of the text box.
      await tester.binding.defaultBinaryMessenger.handlePlatformMessage(
          clipboardChannel.name, clipboardChannel.codec.encodeMethodCall(MethodCall('paste', [picture])), (_) {});
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
      await tester.pumpAndSettle();
      expect(find.bySemanticsLabel('Remove image'), findsOneWidget);
    });

    testWidgets('text alone on the clipboard: no Paste for an image', (tester) async {
      clipboard(tester, null);
      await docs(tester);
      await menu(tester);
      expect(find.text('Paste Image'), findsNothing);
      expect(find.bySemanticsLabel('Remove image'), findsNothing);
    });

    testWidgets('something not a picture: said why, nothing added', (tester) async {
      clipboard(tester, [Uint8List.fromList(utf8.encode('not a picture'))]);
      await docs(tester);
      await menu(tester);
      await tester.tap(find.text('Paste'));
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
      await tester.pumpAndSettle();
      expect(find.bySemanticsLabel('Remove image'), findsNothing);
      expect(find.text('That picture could not be read.'), findsOneWidget);
    });

    testWidgets("a large screenshot made to fit pi's side", (tester) async {
      final big = img.encodePng(img.Image(width: 3000, height: 1200));
      final fitted = (await tester.runAsync(() => fit(big)))!;
      final d = (await tester.runAsync(() async => ui.ImageDescriptor.encoded(await ui.ImmutableBuffer.fromUint8List(fitted))))!;
      expect((d.width, d.height, imageType(fitted)), (2000, 800, 'image/png'));
      expect(identical(await tester.runAsync(() => fit(picture)), picture), isTrue, reason: 'one that fits, as it is');
      // A photo-like one, too big as a PNG even made smaller: a JPEG.
      final noise = img.Image(width: 2400, height: 2400);
      var seed = 1;
      for (final px in noise) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        px.setRgb(seed & 0xff, (seed >> 8) & 0xff, (seed >> 16) & 0xff);
      }
      final photo = (await tester.runAsync(() => fit(img.encodePng(noise))))!;
      expect((imageType(photo), photo.length <= imageBytesMax), ('image/jpeg', true));
    });
  });

  testWidgets('a file chosen for a session that takes them: a chip, sent as chunks then the Prompt; one too large said', (tester) async {
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(pickChannel, (call) async => [
          {'name': 'notes.pdf', 'mimeType': 'application/pdf', 'size': 3, 'data': Uint8List.fromList([1, 2, 3])},
          {'name': 'film.mov', 'mimeType': 'video/quicktime', 'size': 50 << 20},
        ]);
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(pickChannel, null));
    final model = await docs(tester);
    expect(find.bySemanticsLabel('Add an image or a file'), findsNothing, reason: 'not offered where the session does not say it takes them');
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', SessionAnnouncement(
      name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local', requests: ['prompt', 'attachment_chunk', 'history_request', 'list_models'],
    )))));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('Add an image or a file'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Choose a file'));
    await tester.pumpAndSettle();
    expect(find.text('notes.pdf'), findsOneWidget);
    expect(find.text("film.mov is 52 MB. A message's files go up to 10 MB."), findsOneWidget);
    sent.clear();
    await tester.tap(find.byKey(const ValueKey('send')));
    await tester.pump();
    await tester.pump();
    final out = [for (final f in sent.where((f) => f.hasRouted())) SessionMessage.fromBuffer(f.routed.payload)];
    expect(out.map((m) => m.whichBody()), [SessionMessage_Body.attachmentChunk, SessionMessage_Body.prompt]);
    expect((out.last.prompt.attachments.single.name, out.last.prompt.attachments.single.id), ('notes.pdf', out.first.attachmentChunk.id));
    expect(find.text('notes.pdf'), findsOneWidget, reason: 'in the message as it is sent');
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: out.last.prompt.requestId)));
    // pi, idle, never shows it here: after a moment the chat says it was
    // not sent.
    await tester.pump(const Duration(milliseconds: PircModel.lostMs));
  });

  testWidgets('a photo taken with the camera, made to fit and sent; one refused, said why', (tester) async {
    final was = ImagePickerPlatform.instance;
    final picker = _Picker([picture]);
    ImagePickerPlatform.instance = picker;
    addTearDown(() => ImagePickerPlatform.instance = was);
    final model = await docs(tester);
    Future<void> take() async {
      await tester.tap(find.bySemanticsLabel('Add an image'));
      await tester.pumpAndSettle();
      expect(find.text('Take a photo'), findsOneWidget);
      if (picker.took == null) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('add_image_light.png')));
      await tester.tap(find.text('Take a photo'));
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
      await tester.pumpAndSettle();
    }

    await take();
    expect(picker.took?.source, ImageSource.camera);
    expect((picker.took?.options.maxWidth, picker.took?.options.maxHeight, picker.took?.options.imageQuality), (2000, 2000, 85), reason: "made to fit pi's side as taken");
    expect(find.bySemanticsLabel('Remove image'), findsOneWidget);
    // Refused the camera: why, and the photos instead.
    picker.refuse = true;
    await take();
    expect(find.textContaining('PiRC may not use the camera'), findsOneWidget);
    expect(find.bySemanticsLabel('Remove image'), findsOneWidget, reason: 'the photo taken stays');
    sent.clear();
    await tester.tap(find.byKey(const ValueKey('send')));
    await tester.pump();
    final prompt = asked().prompt;
    expect((prompt.images.length, prompt.images.single.mimeType), (1, 'image/png'));
    await answer(tester, model, SessionMessage(accepted: Accepted(requestId: prompt.requestId)));
    // pi, idle, never shows it here: after a moment the chat says it was
    // not sent.
    await tester.pump(const Duration(milliseconds: PircModel.lostMs));
  }, skip: !drawsGoldens, variant: ios);

  group("pi's questions, in the composer's place", () {
    const automode = 'Rule: bash(git push *)\n\nAction:\nbash {\n  "command": "git push nowhere main"\n}\n\nAllow this action to continue to auto-mode classification?';
    // release (i1), its check still running, asked a question.
    Future<PircModel> asked(WidgetTester tester, Question q, {Brightness brightness = Brightness.light, String id = 'i1', Size size = const Size(390, 844), double keyboard = 0, bool working = true}) async {
      await phone(tester);
      final model = await fixture(tester);
      model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry(id, 'laptop', SessionAnnouncement(
        name: 'release', cwd: '/home/me/src/pirc', hostname: 'laptop.local', working: working, launcher: 'tmux',
        place: Place(kind: 'tmux', group: 'work', window: 'pirc'), questions: [q],
      )))));
      await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-$id'), brightness: brightness, size: size, keyboard: keyboard));
      await tester.pump();
      return model;
    }

    Question confirm({String id = 'q9'}) => Question(id: id, kind: QuestionKind.QUESTION_KIND_CONFIRM, title: 'Auto mode permission ask', message: automode, answerable: true, askedAt: ts(now));
    Answer answered() => SessionMessage.fromBuffer(sent.lastWhere((f) => f.hasRouted()).routed.payload).answer;

    testWidgets("a questionnaire: an option or one's own words for each question, a note for the whole, one Send", (tester) async {
      await asked(tester, Question(id: 'q7', kind: QuestionKind.QUESTION_KIND_QUESTIONNAIRE, title: 'Which database?', answerable: true, askedAt: ts(now), items: [
        QuestionnaireItem(header: 'Database', question: 'Which database?', options: [
          QuestionnaireOption(label: 'Postgres', description: 'What production runs'),
          QuestionnaireOption(label: 'SQLite', description: 'One file, no server'),
        ]),
        QuestionnaireItem(header: 'Checks', question: 'Which checks should run?', multiSelect: true, options: [
          QuestionnaireOption(label: 'Unit'),
          QuestionnaireOption(label: 'End to end'),
        ]),
      ]));
      // A question at a time: a step for each, the first shown.
      expect(find.text('Which database?'), findsOneWidget);
      expect(find.text('Which checks should run?'), findsNothing);
      expect(find.text('What production runs'), findsOneWidget);
      expect(find.text('Pick one'), findsOneWidget);
      expect(find.text('Add a note for pi'), findsNothing, reason: 'the note is for the whole, on the last step');
      Future<void> tap(String text) async {
        await tester.ensureVisible(find.text(text).last);
        await tester.pump();
        await tester.tap(find.text(text).last);
        await tester.pump();
      }

      sent.clear();
      // A single choice, picked, moves on to the next question.
      await tap('Postgres');
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.text('Which checks should run?'), findsOneWidget);
      expect(find.text('Pick any'), findsOneWidget);
      if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('questionnaire_light.png')));
      expect(find.text('Answer Checks to send.'), findsOneWidget, reason: 'Send says what it waits for');
      await tap('Send');
      expect(sent.where((f) => f.hasRouted()), isEmpty, reason: 'the second question has no answer yet');
      // Back to the first: words instead, a single choice being one or the other.
      await tap('Back');
      await tester.enterText(find.widgetWithText(CupertinoTextField, 'Or answer in your own words'), 'Both, behind a flag');
      await tap('Next');
      await tap('End to end');
      await tap('Unit');
      await tester.enterText(find.widgetWithText(CupertinoTextField, 'Add a note for pi'), 'CI has Postgres');
      await tester.pump();
      await tap('Send');
      final a = answered();
      expect(a.questionId, 'q7');
      expect([for (final r in a.questionnaire.replies) '${r.options} ${r.text}'], ['[] Both, behind a flag', '[0, 1] ']);
      expect(a.note, 'CI has Postgres');
      await tester.pump(const Duration(seconds: 46));
    });

    testWidgets('a small phone with its keyboard up: every option and the note in reach', (tester) async {
      const se = Size(375, 667);
      await asked(tester, Question(id: 'q8', kind: QuestionKind.QUESTION_KIND_SELECT, title: 'tests/fixtures/cart.json is out of date. What should I do?',
          options: ['Regenerate it', 'Fix the tests to match it', 'Leave both for now', 'Ask me again later', 'Something else'], answerable: true, askedAt: ts(now)));
      tester.view.physicalSize = se * 3;
      final model = tester.widget<ChatScreen>(find.byType(ChatScreen)).model;
      await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), size: se, keyboard: 260));
      await tester.pump();
      expect(tester.takeException(), isNull, reason: 'nothing overflows');
      // Above the keyboard, each reachable: on the screen, or by scrolling.
      for (final o in ['Regenerate it', 'Something else', 'Add a note for pi']) {
        final f = find.text(o);
        await tester.ensureVisible(f);
        await tester.pump();
        final r = tester.getRect(f);
        expect(r.bottom, lessThanOrEqualTo(667 - 260), reason: '$o above the keyboard');
        expect(r.top, greaterThanOrEqualTo(0), reason: '$o on the screen');
      }
    });

    testWidgets("with no turn running (a command's dialog), Dismiss alone, sent at once, not in red", (tester) async {
      await asked(tester, Question(id: 'q11', kind: QuestionKind.QUESTION_KIND_SELECT, title: 'MCP servers', options: ['github', 'linear'], answerable: true, askedAt: ts(now)), working: false);
      expect(find.text('Dismiss and stop turn'), findsNothing);
      final look = Look.light;
      expect(tester.widget<Text>(find.text('Dismiss')).style?.color, look.ink2);
      sent.clear();
      await tester.tap(find.text('Dismiss'));
      await tester.pump();
      expect(find.text('Stop the turn?'), findsNothing, reason: 'nothing to stop, nothing to ask');
      expect((answered().questionId, answered().dismissed), ('q11', true));
      await tester.pump(const Duration(seconds: 46));
    });

    Question lone() => Question(id: 'q10', kind: QuestionKind.QUESTION_KIND_QUESTIONNAIRE, title: 'Which devices should still reach the endpoint?', answerable: true, askedAt: ts(now), items: [
          QuestionnaireItem(header: 'Devices', question: 'Which devices should still reach the endpoint?', options: [
            QuestionnaireOption(label: 'Only the phones', description: 'The laptops go through the other one.'),
            QuestionnaireOption(label: 'Phones and laptops', description: 'Every personal device keeps its access.'),
            QuestionnaireOption(label: 'Every peer', description: 'Nothing changes for now; I only add the logging.'),
            QuestionnaireOption(label: 'Not sure', description: 'I check which devices stay connected, then come back with what I find.'),
          ]),
        ]);

    testWidgets('a question asked alone, typed into with the keyboard up: the question above, Send below, in view', (tester) async {
      for (final (size, keyboard) in [(const Size(390, 844), 336.0), (const Size(375, 667), 260.0)]) {
        await tester.pumpWidget(const SizedBox());
        final model = await asked(tester, lone(), size: size);
        tester.view.physicalSize = size * 3;
        await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), size: size, keyboard: keyboard));
        await tester.enterText(find.byType(CupertinoTextField), 'What would the endpoint expose, and to whom?');
        await tester.pump();
        expect(tester.takeException(), isNull, reason: 'nothing overflows at $size');
        final above = size.height - keyboard;
        for (final t in ['Which devices should still reach the endpoint?', 'Send your answer']) {
          final r = tester.getRect(find.text(t));
          expect(r.top, greaterThanOrEqualTo(0), reason: '$t on the screen at $size');
          expect(r.bottom, lessThanOrEqualTo(above), reason: '$t above the keyboard at $size');
        }
        await tester.pump(const Duration(seconds: 46));
      }
    });

    testWidgets("a question asked alone: one box, own words or a note on the option picked; Send says what goes", (tester) async {
      await asked(tester, lone());
      Future<void> tap(String text) async {
        await tester.ensureVisible(find.text(text).last);
        await tester.pump();
        await tester.tap(find.text(text).last);
        await tester.pump();
      }

      expect(find.byType(CupertinoTextField), findsOneWidget, reason: 'no second box for a note');
      expect(find.text('Pick one, or answer in your own words'), findsOneWidget);
      expect(find.text('Pick one or write an answer'), findsOneWidget);
      // Picked: the box is for a note, and Send names the option.
      await tap('Not sure');
      expect(find.text('Send “Not sure”'), findsOneWidget);
      expect(find.widgetWithText(CupertinoTextField, 'Add a note for pi (optional)'), findsOneWidget);
      await tester.enterText(find.byType(CupertinoTextField), 'Check the hub first');
      await tester.pump();
      expect(find.text('Send “Not sure” with your note'), findsOneWidget, reason: 'typing keeps the pick');
      sent.clear();
      await tap('Send “Not sure” with your note');
      var a = answered();
      expect([for (final r in a.questionnaire.replies) '${r.options} ${r.text}'], ['[3] ']);
      expect(a.note, 'Check the hub first');
      await tester.pump(const Duration(seconds: 46));

      // Tapped again, the option lets go: the words are the answer.
      await tester.pumpWidget(const SizedBox());
      await asked(tester, lone());
      await tap('Only the phones');
      await tap('Only the phones');
      expect(find.text('Pick one or write an answer'), findsOneWidget);
      await tester.enterText(find.byType(CupertinoTextField), 'Only mine');
      await tester.pump();
      sent.clear();
      await tap('Send your answer');
      a = answered();
      expect([for (final r in a.questionnaire.replies) '${r.options} ${r.text}'], ['[] Only mine']);
      expect(a.note, '');
      await tester.pump(const Duration(seconds: 46));
    });

    for (final b in [Brightness.light, Brightness.dark]) {
      testWidgets('a confirm: its text as written, the tool waiting on it, Yes with a note, ${b.name}', (tester) async {
        await asked(tester, confirm(), brightness: b);
        expect(find.text('PI ASKS'), findsOneWidget);
        // As the web page's New: the eyebrow in the asking orange, Dismiss in
        // the stopping red, on a card 22 round.
        final look = b == Brightness.dark ? Look.dark : Look.light;
        expect(tester.widget<Text>(find.text('PI ASKS')).style?.color, look.asks);
        expect(tester.widget<Text>(find.text('Dismiss and stop turn')).style?.color, look.block);
        expect(find.ancestor(of: find.text('PI ASKS'), matching: find.byWidgetPredicate((w) => w is Container && (w.decoration as BoxDecoration?)?.borderRadius == BorderRadius.circular(22))), findsOneWidget);
        expect(find.text('Auto mode permission ask'), findsOneWidget);
        expect(find.textContaining('git push nowhere main'), findsWidgets);
        expect(find.text(' · Waiting for you'), findsOneWidget, reason: 'on the run with the check it is about');
        expect(find.text('Message pi now'), findsNothing, reason: 'no message box while pi asks');
        expect(find.text('Stop turn'), findsNothing);
        await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('question_${b.name}.png')));
        if (b == Brightness.dark) return;
        await tester.enterText(find.byType(CupertinoTextField), 'Also search /var/log/nginx');
        await tester.pump();
        expect(find.text('pi gets the note with your answer.'), findsOneWidget);
        await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('question_note_light.png')));
        sent.clear();
        await tester.tap(find.text('Yes'));
        await tester.pump();
        expect((answered().questionId, answered().confirmed, answered().note), ('q9', true, 'Also search /var/log/nginx'));
        await tester.pump(const Duration(seconds: 46));
      }, skip: !drawsGoldens, variant: both);
    }

    testWidgets('No without a note; Dismiss, a whole 44 points, closes it; the message box back once it goes', (tester) async {
      final model = await asked(tester, confirm());
      sent.clear();
      await tester.tap(find.text('No'));
      await tester.pump();
      expect((answered().confirmed, answered().note), (false, ''));
      model.client.onFrame(Frame(routed: Routed(session: sent.last.routed.session, payload: SessionMessage(error: Error(requestId: answered().requestId, code: ErrorCode.ERROR_CODE_INVALID, message: 'that question is no longer asked')).writeToBuffer())));
      await tester.pump();
      expect(find.textContaining('no longer asked'), findsOneWidget);
      // Dismiss and stop turn asks first; cancelled, nothing is sent.
      sent.clear();
      await tester.tap(find.text('Dismiss and stop turn'));
      await tester.pumpAndSettle();
      expect(find.text("Stop the turn?"), findsOneWidget);
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(sent.where((f) => f.hasRouted()), isEmpty, reason: 'cancelled');
      expect(find.text("Stop the turn?"), findsNothing);
      // Tapped 17 points above and below the word, then confirmed.
      for (final dy in [-17.0, 17.0]) {
        sent.clear();
        await tester.tapAt(tester.getCenter(find.text('Dismiss and stop turn')).translate(0, dy));
        await tester.pumpAndSettle();
        expect(find.text("Stop the turn?"), findsOneWidget, reason: '$dy from the word');
        await tester.tap(find.text('Dismiss and stop turn').last);
        await tester.pumpAndSettle();
        expect((answered().questionId, answered().dismissed), ('q9', true), reason: '$dy from the word');
        model.client.onFrame(Frame(routed: Routed(session: sent.last.routed.session, payload: SessionMessage(error: Error(requestId: answered().requestId, code: ErrorCode.ERROR_CODE_INVALID, message: 'again')).writeToBuffer())));
        await tester.pumpAndSettle();
      }
      // Answered elsewhere: the question leaves, the message box is back.
      model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i1', 'laptop', SessionAnnouncement(name: 'release', cwd: '/home/me/src/pirc', hostname: 'laptop.local', working: true)))));
      await tester.pump();
      expect(find.text('PI ASKS'), findsNothing);
      expect(find.text('Waiting for you'), findsNothing);
      expect(find.text('Message pi now'), findsOneWidget);
      await tester.pump(const Duration(seconds: 46));
    });

    testWidgets("a long command asked about wraps, all of it in sight before Yes, no sideways scroll", (tester) async {
      const long = 'ssh web-2 \'grep -r 502 /srv/api/logs/2026-11-30/access.log | sort | uniq -c | sort -rn | head -20\'';
      await asked(tester, Question(id: 'q4', kind: QuestionKind.QUESTION_KIND_CONFIRM, title: 'Auto mode permission ask',
          message: 'Rule: bash(ssh *)\n\nAction:\nbash {\n  "command": "$long"\n}\n\nAllow this action to continue to auto-mode classification?', answerable: true, askedAt: ts(now)));
      final code = find.textContaining('uniq -c');
      expect(code, findsOneWidget);
      expect(find.ancestor(of: code, matching: find.byWidgetPredicate((w) => w is Scrollable && w.axisDirection == AxisDirection.right)), findsNothing);
      final box = tester.getRect(code);
      expect(box.right, lessThanOrEqualTo(390), reason: 'within the screen');
      expect(box.height, greaterThan(40), reason: 'on more lines than its own');
      await tester.pump(const Duration(seconds: 46));
    });

    testWidgets('a select: its options as buttons, the note with them', (tester) async {
      await asked(tester, Question(id: 'q8', kind: QuestionKind.QUESTION_KIND_SELECT, title: 'tests/fixtures/cart.json is out of date. What should I do?',
          options: ['Regenerate it', 'Fix the tests to match it', 'Leave both for now'], answerable: true, askedAt: ts(now)));
      await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('question_select_light.png')));
      await tester.enterText(find.byType(CupertinoTextField), 'keep the old one as .bak');
      sent.clear();
      await tester.tap(find.text('Fix the tests to match it'));
      await tester.pump();
      expect((answered().option, answered().note), (1, 'keep the old one as .bak'));
      await tester.pump(const Duration(seconds: 46));
    }, skip: !drawsGoldens, variant: ios);

    testWidgets("a select's options by a hardware keyboard's numbers, not while the note has the keys", (tester) async {
      await asked(tester, Question(id: 'q5', kind: QuestionKind.QUESTION_KIND_SELECT, title: 'What should I do?',
          options: ['Regenerate it', 'Fix the tests', 'Leave both'], answerable: true, askedAt: ts(now)));
      await tester.showKeyboard(find.byType(CupertinoTextField));
      sent.clear();
      await tester.sendKeyEvent(LogicalKeyboardKey.digit2);
      await tester.pump();
      expect(sent.where((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasAnswer()), isEmpty, reason: 'typed into the note');
      FocusManager.instance.primaryFocus?.unfocus();
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.digit4);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyN);
      await tester.pump();
      expect(sent.where((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasAnswer()), isEmpty, reason: 'no fourth option, and n is not an answer');
      await tester.sendKeyEvent(LogicalKeyboardKey.digit3);
      await tester.pump();
      expect((answered().questionId, answered().option), ('q5', 2));
      await tester.pump(const Duration(seconds: 46));
    });

    testWidgets("an input: its text the answer, no note", (tester) async {
      await asked(tester, Question(id: 'q7', kind: QuestionKind.QUESTION_KIND_INPUT, title: 'Branch name?', placeholder: 'release/…', answerable: true, askedAt: ts(now)));
      expect(find.byType(CupertinoTextField), findsOneWidget, reason: 'the answer, and no note');
      await tester.enterText(find.byType(CupertinoTextField), 'release/2.4');
      await tester.pump();
      await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('question_input_light.png')));
      sent.clear();
      await tester.tap(find.text('Send'));
      await tester.pump();
      expect((answered().text, answered().note), ('release/2.4', ''));
      await tester.pump(const Duration(seconds: 46));
    }, skip: !drawsGoldens, variant: both);

    testWidgets("only pi's terminal can answer: where pi runs, and Stop", (tester) async {
      await asked(tester, Question(id: 'q6', kind: QuestionKind.QUESTION_KIND_EDITOR, title: 'Commit message', answerable: false, askedAt: ts(now)));
      expect(find.text('PI ASKS IN ITS TERMINAL'), findsOneWidget);
      expect(find.text("Only pi's terminal can answer this. Once it does, the box to write in comes back here."), findsOneWidget);
      expect(find.text("Stop turn ends pi's turn; the dialog stays in the terminal until it is answered there."), findsOneWidget);
      expect(find.text('Dismiss and stop turn'), findsNothing);
      expect(find.text('Waiting for you'), findsNothing, reason: 'not for the app to answer');
      await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('question_terminal_light.png')));
      sent.clear();
      await tester.tap(find.text('Stop turn'));
      await tester.pump();
      expect(SessionMessage.fromBuffer(sent.last.routed.payload).hasAbort(), isTrue);
      await tester.pump(const Duration(seconds: 46));
    }, skip: !drawsGoldens, variant: ios);

    testWidgets("a command's dialog in pi's terminal with no turn running (pi's /mcp): no Stop turn", (tester) async {
      await asked(tester, Question(id: 'q6', kind: QuestionKind.QUESTION_KIND_CUSTOM, title: 'MCP servers', answerable: false, askedAt: ts(now)), working: false);
      expect(find.text("Only pi's terminal can answer this. Once it does, the box to write in comes back here."), findsOneWidget);
      expect(find.text('Stop turn'), findsNothing);
      expect(find.textContaining('Stop turn ends'), findsNothing);
      await tester.pump(const Duration(seconds: 46));
    }, variant: ios);

    testWidgets("Claude Code's question says Claude Code, in its terminal too", (tester) async {
      final model = await asked(tester, Question(id: 'q6', kind: QuestionKind.QUESTION_KIND_EDITOR, title: 'Commit message', answerable: false, askedAt: ts(now)));
      model.client.modelAgent(model.client.refOf('0101010101010101-i1')!, 'claude-code', 'Claude Code');
      await tester.pump();
      expect(find.text('CLAUDE CODE ASKS IN ITS TERMINAL'), findsOneWidget);
      expect(find.text("Only Claude Code's terminal can answer this. Once it does, the box to write in comes back here."), findsOneWidget);
      expect(find.text("Stop turn ends Claude Code's turn; the dialog stays in the terminal until it is answered there."), findsOneWidget);
      expect(find.textContaining(RegExp(r'\bpi\b')), findsNothing);
      await tester.pump(const Duration(seconds: 46));
    }, skip: !drawsGoldens, variant: ios);
  });

  testWidgets("pi's notifications, in the chat where they were shown: info quiet, a warning and an error in their colours", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3')));
    await tester.pump();
    for (final (i, level, text) in [
      (2, NotificationLevel.NOTIFICATION_LEVEL_INFO, 'Checking the remote'),
      (3, NotificationLevel.NOTIFICATION_LEVEL_WARNING, 'Auto mode blocked bash: git push --force'),
      (4, NotificationLevel.NOTIFICATION_LEVEL_ERROR, 'The classifier failed'),
    ]) {
      model.client.onFrame(Frame(routed: Routed(
        session: SessionRef(hostKey: hostKey, sessionId: 's-i3', instanceId: 'i3'),
        payload: SessionMessage(event: SessionEvent(seq: Int64(i), at: ts(now), item: ConversationItem(turnId: 't', at: ts(now), notification: pb.Notification(id: 'n$i', level: level, text: text)))).writeToBuffer(),
      )));
    }
    await tester.pump();
    for (final t in ['Checking the remote', 'Auto mode blocked bash: git push --force', 'The classifier failed']) {
      expect(find.text(t), findsOneWidget);
    }
    expect(find.bySemanticsLabel(RegExp('^Warning')), findsOneWidget);
    expect(find.bySemanticsLabel(RegExp('^Error')), findsOneWidget);
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('notifications_light.png')));
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('a message sent while pi works steers, unless Queue is chosen', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    await tester.pump();
    await tester.enterText(find.byType(CupertinoTextField), 'and the docs too');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('send')));
    await tester.pump();
    expect(model.pending('0101010101010101-i1').single.delivery, 'steer');
    await tester.pump(const Duration(seconds: 46));
  });

  testWidgets("a hardware keyboard in the box: Return sends, Shift-Return does not, Option-Return queues, nor Return with the screen's keyboard up; Esc leaves the box, then stops pi", (tester) async {
    bool inBox() => FocusManager.instance.primaryFocus?.context?.findAncestorWidgetOfExactType<EditableText>() != null;
    await phone(tester);
    final model = await fixture(tester);
    const id = '0101010101010101-i1';
    Future<void> show({double keyboard = 0}) async {
      await tester.pumpWidget(frame(ChatScreen(model: model, id: id), keyboard: keyboard, still: true));
      await tester.pump();
    }

    await show();
    await tester.enterText(find.byType(CupertinoTextField), 'one');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
    await tester.pump();
    expect(model.pending(id), isEmpty, reason: 'Shift-Return: a new line');
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    expect(model.pending(id).single.delivery, 'steer', reason: 'Return sends, as the switch says');
    await tester.enterText(find.byType(CupertinoTextField), 'two');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.altLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.altLeft);
    await tester.pump();
    expect(model.pending(id).last.delivery, 'followUp', reason: 'Option-Return queues');
    // The screen's own keyboard up: its return key is a new line, and
    // ⌘-Return still sends.
    tester.view.viewInsets = FakeViewPadding(bottom: 300 * tester.view.devicePixelRatio);
    await show(keyboard: 300);
    await tester.enterText(find.byType(CupertinoTextField), 'three');
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    expect(model.pending(id), hasLength(2));
    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    await tester.pump();
    expect(model.pending(id), hasLength(3));
    // Esc leaves the box; a second stops pi.
    tester.view.resetViewInsets();
    await show();
    await tester.showKeyboard(find.byType(CupertinoTextField));
    sent.clear();
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pump();
    expect(inBox(), isFalse);
    expect(sent.where((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasAbort()), isEmpty);
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pump();
    expect(sent.where((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasAbort()), hasLength(1));
    // The chat dragged puts the screen's keyboard away at once, on Android;
    // on an iPhone, the keyboard follows the finger (below).
    await tester.showKeyboard(find.byType(CupertinoTextField));
    expect(inBox(), isTrue);
    await tester.drag(find.byType(CustomScrollView).first, const Offset(0, 120));
    await tester.pump();
    expect(inBox(), isFalse, reason: 'the chat dragged hides the keyboard');
    // So does a tap in the chat, but not one on the box's own buttons.
    await tester.showKeyboard(find.byType(CupertinoTextField));
    await tester.tap(find.bySemanticsLabel('Stop turn'), warnIfMissed: false);
    await tester.pump();
    expect(inBox(), isTrue, reason: 'Stop is part of the box');
    // Beside the messages, where nothing else takes the tap: on a message's
    // words it would start a selection, which takes the focus by itself.
    final beside = tester.getTopLeft(find.byType(CustomScrollView).first) + Offset(4, tester.getSize(find.byType(CustomScrollView).first).height / 2);
    await tester.tapAt(beside);
    await tester.pump();
    expect(inBox(), isFalse, reason: 'a tap in the chat hides the keyboard');
    await tester.showKeyboard(find.byType(CupertinoTextField));
    await tester.tapAt(beside, kind: ui.PointerDeviceKind.mouse);
    await tester.pump();
    expect(inBox(), isFalse, reason: 'a click, as on a computer');
    await tester.pump(const Duration(seconds: 46));
  });

  testWidgets('on an iPhone the chat dragged into the keyboard takes it down with the finger; up again, it stays', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    const id = '0101010101010101-i3';
    const keyboard = 336.0;
    await tester.pumpWidget(frame(ChatScreen(model: model, id: id), keyboard: keyboard));
    await tester.pump();
    await tester.showKeyboard(find.byType(CupertinoTextField));
    await tester.pump();
    bool inBox() => FocusManager.instance.primaryFocus?.context?.findAncestorWidgetOfExactType<CupertinoTextField>() != null;
    double box() => tester.getRect(find.byType(CupertinoTextField)).bottom;
    final resting = box();
    expect(resting, lessThan(844 - keyboard));
    tester.testTextInput.log.clear();
    List<String> told() => [for (final c in tester.testTextInput.log) c.method].where((m) => m.contains('InteractiveKeyboard')).toList();
    // A finger in the chat, down past the box into the keyboard: the
    // engine told where it is, and the box with the finger.
    final g = await tester.startGesture(const Offset(200, 250));
    for (var y = 270.0; y <= 760; y += 20) {
      await g.moveTo(Offset(200, y));
      await tester.pump();
    }
    expect(inBox(), isTrue, reason: 'a drag alone does not put it away');
    expect(told(), contains('TextInput.onPointerMoveForInteractiveKeyboard'));
    expect(box(), greaterThan(resting + 150), reason: 'the box follows the finger down');
    // Back up and let go: the keyboard's room comes back.
    for (var y = 740.0; y >= 300; y -= 20) {
      await g.moveTo(Offset(200, y));
      await tester.pump();
    }
    await g.up();
    await tester.pump();
    expect(told().last, 'TextInput.onPointerUpForInteractiveKeyboard');
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump(const Duration(milliseconds: 100));
    expect(box(), closeTo(resting, 1));
    expect(inBox(), isTrue);
    // A drag that starts in the box selects its words: nothing is told.
    tester.testTextInput.log.clear();
    await tester.dragFrom(tester.getCenter(find.byType(CupertinoTextField)), const Offset(0, 300));
    await tester.pump();
    expect(told(), isEmpty);
    await tester.pump(const Duration(seconds: 46));
  }, variant: ios);

  testWidgets('a turn that ends while its chat is on screen is read, one that ends after it is left is news', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    const id = '0101010101010101-i1';
    void ends(bool working) => model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i1', 'laptop', SessionAnnouncement(name: 'release', cwd: '/home/me/src/pirc', hostname: 'laptop.local', working: working)))));
    var good = 0;
    model.onGoodTurn = () => good++;
    await tester.pumpWidget(frame(ChatScreen(model: model, id: id)));
    await tester.pump();
    expect(model.news, isNot(contains(id)));
    expect(model.endedWell(id), isTrue, reason: 'its latest reply has no error');
    ends(false);
    await tester.pump();
    expect(model.news, isNot(contains(id)), reason: 'the reader watched it finish');
    expect(good, 1, reason: 'a good moment to ask for a rating (rating.dart)');
    // Left, then another turn ends: news.
    await tester.pumpWidget(frame(const SizedBox()));
    ends(true);
    ends(false);
    await tester.pump();
    expect(model.news, contains(id));
    expect(good, 1, reason: 'not watched: no rating asked');
    await tester.pump(const Duration(seconds: 46));
  });

  testWidgets("a question a tap answers has its answers on its row: Yes answers it there, the chat stays closed, and a screen reader has them too", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final opened = <String>[];
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: opened.add), still: true));
    await tester.pump();
    final asking = model.sessions.firstWhere((s) => (s.questions ?? const []).isNotEmpty);
    final semantics = tester.ensureSemantics();
    final ids = tester.getSemantics(find.text(title(asking)).first).getSemanticsData().customSemanticsActionIds ?? const [];
    expect({for (final id in ids) CustomSemanticsAction.getAction(id)!.label!}, containsAll(['Answer No', 'Answer Yes']));
    semantics.dispose();
    sent.clear();
    await tester.tap(find.text('Yes', findRichText: true));
    await tester.pump();
    final answers = [for (final f in sent) if (f.hasRouted()) SessionMessage.fromBuffer(f.routed.payload)].where((m) => m.hasAnswer()).toList();
    expect(answers, hasLength(1));
    expect(answers.single.answer.questionId, 'q1');
    expect(answers.single.answer.confirmed, isTrue);
    expect(opened, isEmpty, reason: 'answered from the list');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  });

  testWidgets("a row held: its chat's last exchange above the menu", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {})));
    await tester.pump();
    final s = model.sessions.firstWhere((s) => (model.chat(s.id)?.items ?? const []).whereType<UserItem>().isNotEmpty && (s.questions ?? const []).isEmpty);
    final user = model.chat(s.id)!.items.whereType<UserItem>().last.text.trim();
    expect(find.text(user), findsNothing);
    final hold = await tester.startGesture(tester.getCenter(find.text(title(s)).first));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(seconds: 1));
    await hold.up();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text(user), findsWidgets, reason: 'the message the reply answers');
    expect(find.text('Rename…'), findsOneWidget, reason: 'the menu, under it');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  }, variant: both);

  testWidgets("back from a chat on a phone: its row lit a moment", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final back = ValueNotifier<String?>(null);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, back: back), still: true));
    await tester.pump();
    final s = model.sessions.firstWhere((s) => (s.questions ?? const []).isEmpty);
    Color? wash() => (tester.widget<AnimatedContainer>(find.ancestor(of: find.text(title(s)).first, matching: find.byType(AnimatedContainer)).first).decoration as BoxDecoration?)?.color;
    expect(wash()?.a ?? 0, 0);
    back.value = s.id;
    await tester.pump();
    expect(wash(), Look.light.wash);
    await tester.pump(const Duration(milliseconds: 1200));
    expect(wash()?.a ?? 0, 0, reason: 'only a moment');
  });

  testWidgets("a row's menu: held, right-clicked or from a screen reader's actions; swiped, its read mark, Quit and More", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {})));
    await tester.pump();
    final idle = model.sessions.firstWhere((s) => !s.working && !s.compacting && s.last != null && !model.news.contains(s.id) && s.requests == null);
    final busy = model.sessions.firstWhere((s) => s.working);
    Finder rowOf(SessionView s) => find.text(title(s)).first;
    Set<String> spoken(SessionView s) {
      final ids = tester.getSemantics(rowOf(s)).getSemanticsData().customSemanticsActionIds ?? const [];
      return {for (final id in ids) CustomSemanticsAction.getAction(id)!.label!};
    }
    List<SessionMessage> asked() => [for (final f in sent) if (f.hasRouted()) SessionMessage.fromBuffer(f.routed.payload)];
    Future<void> settle() async {
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
    }

    // A screen reader has the whole menu on the row.
    final semantics = tester.ensureSemantics();
    expect(spoken(idle), containsAll(['Mark as unread', 'Rename', 'Quit pi']));
    expect(spoken(busy), containsAll(['Rename', 'Stop turn']));
    expect(spoken(busy), isNot(contains('Quit pi')), reason: 'not while it works, as in the chat');
    semantics.dispose();

    // Swiped past half the row, towards the end: unread, then read again.
    await tester.drag(rowOf(idle), const Offset(260, 0));
    await settle();
    expect(model.news, contains(idle.id));
    await tester.drag(rowOf(idle), const Offset(260, 0));
    await settle();
    expect(model.news, isNot(contains(idle.id)));
    // A short swipe only shows the action.
    await tester.drag(rowOf(idle), const Offset(70, 0));
    await settle();
    expect(find.text('Unread'), findsOneWidget);
    expect(model.news, isNot(contains(idle.id)));
    // A tap on the open row closes it, rather than opening the chat.
    await tester.tap(rowOf(idle), warnIfMissed: false);
    await settle();
    expect(find.text('Unread'), findsNothing);
    // Towards the start: Quit and More.
    await tester.drag(rowOf(idle), const Offset(-120, 0));
    await settle();
    expect(find.text('Quit'), findsOneWidget);
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('row_swiped_light.png')));
    // More: the menu, and Rename from it.
    await tester.tap(find.text('More'));
    await settle();
    await tester.tap(find.text('Rename…'));
    await settle();
    await tester.enterText(find.byType(CupertinoTextField).last, 'Renamed from the list');
    await tester.pump();
    await tester.tap(find.text('Rename').last);
    await settle();
    expect(asked().where((m) => m.hasRename()).single.rename.name, 'Renamed from the list');

    // Held: the menu, at the finger on Android, over the list on iOS.
    final hold = await tester.startGesture(tester.getCenter(rowOf(busy)));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(seconds: 1));
    await hold.up();
    await settle();
    expect(find.text('Rename…'), findsOneWidget);
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('row_menu_light.png')));
    // Working: Stop turn; Quit pi, as in the chat, waits (on iOS, whose
    // context menus have no greyed items, left out).
    if (!onAndroid) expect(find.text('Quit pi: stop the turn first'), findsNothing);
    await tester.tap(find.text('Stop turn'));
    await settle();
    expect(asked().where((m) => m.hasAbort()), hasLength(1));

    // Right-clicked with a mouse: the menu, the read mark from it.
    await tester.tapAt(tester.getCenter(rowOf(idle)), buttons: 2, kind: ui.PointerDeviceKind.mouse);
    await settle();
    await tester.tap(find.text('Mark as unread'));
    await settle();
    expect(model.news, contains(idle.id));
    // The requests unanswered, until they give up.
    await tester.pump(const Duration(seconds: 46));
  }, variant: both);

  testWidgets("a muted session's row: a crossed-out bell, and Unmute in its menu; Mute only where pi takes it", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {})));
    await tester.pump();
    const mutes = ['prompt', 'abort', 'rename', 'stop', 'set_muted'];
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i4', 'server', SessionAnnouncement(cwd: '/srv/relay', hostname: 'server', requests: mutes, notificationsMuted: true)))));
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i2', 'laptop', SessionAnnouncement(cwd: '/home/me/src/api', firstPrompt: 'fix the flaky tests', hostname: 'laptop.local', requests: mutes)))));
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', SessionAnnouncement(name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local', requests: ['prompt', 'rename'])))));
    await tester.pump();
    SessionView session(String instance) => model.sessions.firstWhere((s) => s.id.endsWith('-$instance'));
    final muted = session('i4'), unmuted = session('i2');
    expect(muted.notificationsMuted, isTrue);
    Finder rowOf(SessionView s) => find.text(title(s)).first;
    Set<String> spoken(SessionView s) {
      final ids = tester.getSemantics(rowOf(s)).getSemanticsData().customSemanticsActionIds ?? const [];
      return {for (final id in ids) CustomSemanticsAction.getAction(id)!.label!};
    }
    Future<void> settle() async {
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
    }

    // The mark, on the muted row only, on its one line, after the folder.
    final bell = find.byIcon(onAndroid ? Icons.notifications_off_outlined : CupertinoIcons.bell_slash);
    expect(bell, findsOneWidget);
    final row = tester.getRect(rowOf(muted));
    expect((tester.getCenter(bell).dy - row.center.dy).abs(), lessThan(6), reason: 'on its line');
    expect(tester.getCenter(bell).dx, greaterThan(row.right), reason: 'after its title');
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('row_muted_light.png')));
    final semantics = tester.ensureSemantics();
    expect(tester.getSemantics(rowOf(muted)).label, contains('Notifications muted'), reason: 'said with the row');
    expect(tester.getSemantics(rowOf(unmuted)).label, isNot(contains('Notifications muted')));
    // A screen reader has them in the row's actions.
    expect(spoken(muted), allOf(contains('Unmute notifications'), isNot(contains('Mute notifications'))));
    expect(spoken(unmuted), allOf(contains('Mute notifications'), isNot(contains('Unmute notifications'))));
    for (final s in [session('i3'), session('i1')]) {
      expect(spoken(s), isNot(anyOf(contains('Mute notifications'), contains('Unmute notifications'))), reason: '${title(s)} lists no set_muted');
    }
    semantics.dispose();

    // From the menu: unmuted, and muted.
    sent.clear();
    await tester.tapAt(tester.getCenter(rowOf(muted)), buttons: 2, kind: ui.PointerDeviceKind.mouse);
    await settle();
    expect(find.text('Mute notifications'), findsNothing);
    await tester.tap(find.text('Unmute notifications'));
    await settle();
    await tester.tapAt(tester.getCenter(rowOf(unmuted)), buttons: 2, kind: ui.PointerDeviceKind.mouse);
    await settle();
    expect(find.text('Unmute notifications'), findsNothing);
    await tester.tap(find.text('Mute notifications'));
    await settle();
    final muting = [
      for (final f in sent)
        if (f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasSetMuted()) (f.routed.session.instanceId, SessionMessage.fromBuffer(f.routed.payload).setMuted.muted),
    ];
    expect(muting, [('i4', false), ('i2', true)]);
    // The requests unanswered, until they give up.
    await tester.pump(const Duration(seconds: 46));
  }, variant: both);

  testWidgets('pinned sessions first, in their places, moved from the menu; hidden ones folded at the end of their host', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {})));
    await tester.pump();
    const takes = ['prompt', 'abort', 'rename', 'stop', 'set_pinned', 'set_hidden'];
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i4', 'server', SessionAnnouncement(cwd: '/srv/relay', hostname: 'server', requests: takes, pinned: 200)))));
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i3', 'laptop', SessionAnnouncement(name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local', requests: takes, pinned: 100)))));
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i2', 'laptop', SessionAnnouncement(cwd: '/home/me/src/api', firstPrompt: 'fix the flaky tests', hostname: 'laptop.local', requests: takes, hidden: true, questions: [
      Question(id: 'q1', kind: QuestionKind.QUESTION_KIND_CONFIRM, title: 'Overwrite tests/fixtures.json?', message: 'It has changes not yet committed.', answerable: true, askedAt: ts(now - 2 * 60 * 1000)),
    ])))));
    await tester.pump();
    SessionView session(String instance) => model.sessions.firstWhere((s) => s.id.endsWith('-$instance'));
    final relay = session('i4'), docs = session('i3'), hidden = session('i2');
    Future<void> settle() async {
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
    }

    // Pinned, above the hosts, in their places, each once, saying where it runs.
    final heading = tester.getRect(find.text('Pinned'));
    expect(tester.getRect(find.text(title(docs))).top, greaterThan(heading.top));
    expect(tester.getRect(find.text(title(relay))).top, greaterThan(tester.getRect(find.text(title(docs))).top), reason: 'by place, not by host');
    expect(tester.getRect(find.text(hostLine('laptop'))).top, greaterThan(tester.getRect(find.text(title(relay))).top));
    expect(find.text(title(docs)), findsOneWidget, reason: 'not under its host as well');
    // Hidden: folded at the end of its host, with a dot for its question.
    expect(find.text(title(hidden)), findsNothing);
    expect(find.text('1 hidden'), findsOneWidget);
    expect(find.bySemanticsLabel('Activity, 1 asking'), findsOneWidget, reason: 'counted, though hidden');
    if (drawsGoldens) await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('pinned_light.png')));
    final semantics = tester.ensureSemantics();
    expect(tester.getSemantics(find.text(title(docs))).label, contains('Pinned'));
    semantics.dispose();
    await tester.tap(find.text('1 hidden'));
    await settle();
    expect(find.text(title(hidden)), findsOneWidget);

    // From the menu: the first pinned moved down, after the last; the hidden
    // one shown again.
    sent.clear();
    await tester.tapAt(tester.getCenter(find.text(title(docs))), buttons: 2, kind: ui.PointerDeviceKind.mouse);
    await settle();
    expect(find.text('Move up'), findsNothing);
    expect(find.text('Unpin'), findsOneWidget);
    await tester.tap(find.text('Move down'));
    await settle();
    await tester.tapAt(tester.getCenter(find.text(title(hidden))), buttons: 2, kind: ui.PointerDeviceKind.mouse);
    await settle();
    expect(find.text('Pin'), findsOneWidget);
    await tester.tap(find.text('Show in the list'));
    await settle();
    final asked = [for (final f in sent) if (f.hasRouted()) (f.routed.session.instanceId, SessionMessage.fromBuffer(f.routed.payload))];
    expect([for (final (i, m) in asked) if (m.hasSetPinned()) (i, m.setPinned.pinned)], [('i3', 1200.0)]);
    expect([for (final (i, m) in asked) if (m.hasSetHidden()) (i, m.setHidden.hidden)], [('i2', false)]);
    // The requests unanswered, until they give up.
    await tester.pump(const Duration(seconds: 46));
  }, variant: both);

  testWidgets('a hardware keyboard in the list: n opens the next waiting, / searches, ? and ⌘, open Settings; not with a sheet over it', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    final opened = <String>[];
    var settings = 0;
    final selected = ValueNotifier<String?>(null);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (id) {
      opened.add(id);
      selected.value = id;
    }, settings: () => settings++, selected: selected), still: true));
    await tester.pump();
    final waiting = [for (final s in model.sessions) if ((s.questions ?? const []).isNotEmpty || model.news.contains(s.id)) s.id];
    expect(waiting.length, greaterThanOrEqualTo(2));
    await tester.sendKeyEvent(LogicalKeyboardKey.keyN);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyN);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyN);
    expect(opened.take(2).toSet(), waiting.take(2).toSet());
    expect(opened.first, '0101010101010101-i2', reason: 'the one asking first');
    expect(opened[2], opened[0], reason: 'round to the first');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.slash, character: '?');
    await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.comma);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    expect(settings, 2);
    await tester.sendKeyEvent(LogicalKeyboardKey.slash);
    await tester.pump();
    expect(FocusManager.instance.primaryFocus?.context?.findAncestorWidgetOfExactType<SearchField>(), isNotNull, reason: 'in the search');
    // Typed into the search, n is a letter.
    await tester.sendKeyEvent(LogicalKeyboardKey.keyN);
    expect(opened, hasLength(3));
    FocusManager.instance.primaryFocus?.unfocus();
    await tester.pump();
    // A sheet over the list: its keys wait.
    showSheet<void>(tester.element(find.byType(SessionsScreen)), (_) => const Sheet(title: 'A sheet', children: []));
    await tester.pumpAndSettle();
    await tester.sendKeyEvent(LogicalKeyboardKey.keyN);
    expect(opened, hasLength(3));
    // Esc closes it.
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(find.text('A sheet'), findsNothing);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  });

  testWidgets('while pi works Send steers; held, it offers to queue instead, and the message shows until pi has it', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await tester.pump();
    expect(find.text('Message pi now'), findsOneWidget);
    expect(find.text('Hold Send to queue it for when the whole task is done'), findsNothing, reason: 'nothing to send yet');
    // Tapped, it steers.
    await tester.enterText(find.byType(CupertinoTextField), 'use the staging relay');
    await tester.pump();
    expect(find.text('Hold Send to queue it for when the whole task is done'), findsOneWidget, reason: 'how to queue it instead');
    await tester.tap(find.byKey(const ValueKey('send')));
    await tester.pump();
    expect(model.pending('0101010101010101-i1').single.delivery, 'steer');
    model.dismiss('0101010101010101-i1', model.pending('0101010101010101-i1').single);
    // Held, a sheet: Cancel sends nothing; Queue queues.
    await tester.enterText(find.byType(CupertinoTextField), 'and update the changelog');
    await tester.pump();
    await tester.longPress(find.byKey(const ValueKey('send')));
    await tester.pumpAndSettle();
    expect(find.text('pi reads it when the whole task is done'), findsOneWidget);
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(model.pending('0101010101010101-i1'), isEmpty);
    expect(find.text('and update the changelog'), findsOneWidget, reason: 'still in the box');
    await tester.longPress(find.byKey(const ValueKey('send')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Queue'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(model.pending('0101010101010101-i1').single.delivery, 'followUp');
    expect(find.text('Sending'), findsOneWidget);
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('chat_sending_light.png')));
    // Unanswered, it fails at its deadline, to be retried.
    await tester.pump(const Duration(seconds: 46));
    expect(find.text('Retry'), findsOneWidget);
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('the "/" menu: the session\'s commands as typed, one taking text filling the box, one with none sent, a terminal one said so', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    const id = '0101010101010101-i3';
    await tester.pumpWidget(frame(ChatScreen(model: model, id: id), still: true));
    await tester.pump();
    final box = find.byType(CupertinoTextField).last;
    await tester.enterText(box, '/');
    await tester.pump();
    await tester.pump();
    for (final name in ['/compact', '/reload', '/resume', '/review', '/login']) {
      expect(find.textContaining(name, findRichText: true), findsOneWidget, reason: name);
    }
    await expectLater(find.byType(ChatScreen), matchesGoldenFile(golden('slash_menu_light.png')));
    await tester.enterText(box, '/co');
    await tester.pump();
    expect(find.textContaining('/reload', findRichText: true), findsNothing);
    await tester.tap(find.textContaining('/compact', findRichText: true));
    await tester.pump();
    expect(tester.widget<CupertinoTextField>(box).controller!.text, '/compact ');
    // A space ends the lookup: the menu goes.
    expect(find.textContaining('Compact the conversation', findRichText: true), findsNothing);

    // Tab, from a keyboard, completes the name and runs nothing.
    await tester.enterText(box, '/rel');
    await tester.pump();
    await tester.pump();
    final tabbed = sent.length;
    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await tester.pump();
    expect(tester.widget<CupertinoTextField>(box).controller!.text, '/reload ');
    expect(sent.skip(tabbed).where((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasPrompt()), isEmpty);
    expect(find.textContaining('Reload extensions', findRichText: true), findsNothing);

    await tester.enterText(box, '/rel');
    await tester.pump();
    await tester.pump();
    final before = sent.length;
    await tester.tap(find.textContaining('/reload', findRichText: true));
    await tester.pump();
    final f = sent.skip(before).lastWhere((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasPrompt());
    expect(SessionMessage.fromBuffer(f.routed.payload).prompt.text, '/reload');
    expect(tester.widget<CupertinoTextField>(box).controller!.text, '');

    await tester.enterText(box, '/log');
    await tester.pump();
    await tester.pump();
    expect(find.textContaining('Runs only in the terminal', findRichText: true), findsOneWidget);
    await tester.tap(find.textContaining('/login', findRichText: true));
    await tester.pump();
    expect(find.text('/login runs only in the terminal'), findsOneWidget);
    // The /reload sent, unanswered, runs out.
    await tester.pump(const Duration(seconds: 46));
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('a queued message, pi stopped: pi puts it back in its own input box, and the chat says it was not sent', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    const id = '0101010101010101-i1';
    await tester.pumpWidget(frame(ChatScreen(model: model, id: id), still: true));
    await tester.pump();
    Future<void> queue(String text) async {
      final before = sent.length;
      unawaited(model.prompt(id, text, delivery: 'followUp'));
      await tester.pump();
      final f = sent.skip(before).lastWhere((f) => f.hasRouted() && SessionMessage.fromBuffer(f.routed.payload).hasPrompt());
      final p = SessionMessage.fromBuffer(f.routed.payload).prompt;
      model.client.onFrame(Frame(routed: Routed(session: f.routed.session, payload: SessionMessage(accepted: Accepted(requestId: p.requestId)).writeToBuffer())));
      await tester.pump();
    }

    void announce({required bool working}) => model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i1', 'laptop', SessionAnnouncement(
        name: 'release', cwd: '/home/me/src/pirc', hostname: 'laptop.local', working: working, launcher: 'tmux', place: Place(kind: 'tmux', group: 'work', window: 'pirc'))))));
    const back = 'Not sent: pi stopped first, and put it back in its own input box';

    await queue('and update the changelog');
    expect(find.textContaining('sends when this turn ends', findRichText: true), findsOneWidget);
    // Still working: it waits for the turn's end, however long.
    await tester.pump(const Duration(seconds: 30));
    expect(find.text(back), findsNothing);
    // Stopped, pi idle with it still queued: a moment's grace, then not sent.
    announce(working: false);
    await tester.pump(const Duration(seconds: 4));
    expect(find.text(back), findsNothing);
    expect(find.textContaining('sends when this turn ends', findRichText: true), findsOneWidget);
    await tester.pump(const Duration(seconds: 2));
    expect(find.text(back), findsOneWidget);
    expect(find.text('Retry'), findsOneWidget);
    expect(model.pending(id).single.state, 'lost');

    // Idle only for a moment (pi takes the message up as its next turn
    // starts): nothing is said.
    model.dismiss(id, model.pending(id).single);
    announce(working: true);
    await queue('then tag it');
    announce(working: false);
    await tester.pump(const Duration(seconds: 2));
    announce(working: true);
    await tester.pump(const Duration(seconds: 10));
    expect(model.pending(id).single.state, 'queued');
    expect(find.text(back), findsNothing);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 1));
  });

  testWidgets("Send held in a Claude Code session says Claude Code reads it", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    model.client.modelAgent(model.client.refOf('0101010101010101-i1')!, 'claude-code', 'Claude Code');
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await tester.pump();
    await tester.enterText(find.byType(CupertinoTextField), 'and update the changelog');
    await tester.pump();
    await tester.longPress(find.byKey(const ValueKey('send')));
    await tester.pumpAndSettle();
    expect(find.text('Claude Code reads it after the step it is on'), findsOneWidget);
    expect(find.text('Claude Code reads it when the whole task is done'), findsOneWidget);
    expect(find.textContaining(RegExp(r'\bpi\b')), findsNothing);
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
  });

  testWidgets('joining and the lock', (tester) async {
    await phone(tester);
    await tester.pumpWidget(frame(JoinScreen(join: (_) async {}, scan: () async => null)));
    await tester.enterText(find.byType(CupertinoTextField), 'https://not-a-link');
    await tester.tap(find.text('Join with the link'));
    await tester.pump();
    expect(find.textContaining('not a PiRC join link'), findsOneWidget);
    await expectLater(find.byType(JoinScreen), matchesGoldenFile(golden('join_light.png')));
    await tester.pumpWidget(frame(LockScreen(unlock: () {})));
    await expectLater(find.byType(LockScreen), matchesGoldenFile(golden('lock_light.png')));
  }, skip: !drawsGoldens, variant: both);

  testWidgets("a join link from outside: its relay named, Join with a tap, Cancel or back to the screen as it is; one confirmed already joins", (tester) async {
    await phone(tester);
    const link = 'pirc://join?relay=wss%3A%2F%2Frelay.example.com&token=t1';
    final joined = <JoinLink>[];
    var fail = false;
    final incoming = ValueNotifier<IncomingLink?>((link: link, confirmed: false));
    addTearDown(incoming.dispose);
    Future<void> join(JoinLink l) async {
      joined.add(l);
      if (fail) throw const JoinFailed('The relay could not be reached.');
    }
    await tester.pumpWidget(frame(JoinScreen(join: join, incoming: incoming, scan: () async => null)));
    expect(find.text('Join this relay?'), findsOneWidget);
    expect(find.textContaining('the relay at relay.example.com.'), findsOneWidget);
    expect(joined, isEmpty, reason: 'never without a tap');
    if (drawsGoldens) await expectLater(find.byType(JoinScreen), matchesGoldenFile(golden('join_offer_light.png')));
    fail = true;
    await tester.tap(find.text('Join'));
    await tester.pump();
    expect(joined.single.token, 't1');
    expect(find.text('The relay could not be reached.'), findsOneWidget);
    expect(find.text('Join this relay?'), findsOneWidget, reason: 'tried again from here');
    // Android's back: the join screen as it is.
    await tester.binding.handlePopRoute();
    await tester.pump();
    expect(find.text('Add this phone'), findsOneWidget);
    // Confirmed already ("Leave and join"): joined at once.
    fail = false;
    incoming.value = (link: link, confirmed: true);
    await tester.pump();
    expect(joined, hasLength(2));
    // Not a join link: in the field, saying why.
    incoming.value = (link: 'pirc://join?relay=wss%3A%2F%2Fx', confirmed: false);
    await tester.pump();
    expect(find.text('Add this phone'), findsOneWidget);
    expect(find.textContaining('not a PiRC join link'), findsOneWidget);
  });

  testWidgets('what the camera is for, before the phone asks for it', (tester) async {
    await phone(tester);
    await tester.pumpWidget(frame(ScanScreen(explained: false, onExplained: () {})));
    expect(find.text('Scan the join code'), findsOneWidget);
    expect(find.textContaining('keeps no picture'), findsOneWidget);
    await expectLater(find.byType(ScanScreen), matchesGoldenFile(golden('scan_light.png')));
  }, skip: !drawsGoldens, variant: ios);

  testWidgets('the app opens on joining when it has no relay', (tester) async {
    await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: MemoryPrefs(), fontFamily: font));
    await tester.pump();
    expect(find.text('Add this phone'), findsOneWidget);
  });

  testWidgets('a build from source opens without the paywall', (tester) async {
    await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: MemoryPrefs(), subscription: subscriptionFor(TargetPlatform.android), fontFamily: font));
    await tester.pump();
    expect(find.text('Add this phone'), findsOneWidget);
    expect(find.text('Subscribe to PiRC'), findsNothing);
  });

  testWidgets("the iOS notification extension is told when the build has no store, and a store build's clears it", (tester) async {
    final prefs = MemoryPrefs()..set('store.none', 'yes');
    await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: prefs, subscription: FakeStore(const StoreStatus(Access.never)), fontFamily: font));
    await tester.pump();
    expect(await prefs.get('store.none'), isNull);
    await tester.pumpWidget(PircApp(key: const ValueKey('source'), store: MemoryKeyStore(), prefs: prefs, subscription: subscriptionFor(TargetPlatform.iOS), fontFamily: font));
    await tester.pump();
    expect(await prefs.get('store.none'), 'yes');
  });

  group('a sheet dragged down', () {
    // A page with a button that opens a sheet of [rows] rows.
    Future<void> open(WidgetTester tester, int rows) async {
      await tester.pumpWidget(frame(Builder(
        builder: (context) => CupertinoPageScaffold(
          child: Center(
            child: CupertinoButton(
              child: const Text('Open'),
              onPressed: () => showSheet<void>(context, (_) => Sheet(title: 'A sheet', done: 'Done', children: [
                    SheetGroup(children: [for (var i = 0; i < rows; i++) SheetRow(label: 'Row $i', onTap: () {})]),
                  ])),
            ),
          ),
        ),
      )));
      await tester.tap(find.text('Open'));
      await tester.pumpAndSettle();
      expect(find.text('A sheet'), findsOneWidget);
    }

    Offset top(WidgetTester tester) => tester.getTopLeft(find.text('A sheet'));

    testWidgets('by its handle, past a third: it closes', (tester) async {
      await open(tester, 3);
      await tester.timedDrag(find.text('A sheet'), const Offset(0, 250), const Duration(milliseconds: 600));
      await tester.pumpAndSettle();
      expect(find.text('A sheet'), findsNothing);
    });

    testWidgets('a little, slowly: it follows, then goes back', (tester) async {
      await open(tester, 3);
      final rest = top(tester);
      final g = await tester.startGesture(tester.getCenter(find.text('A sheet')));
      await g.moveBy(const Offset(0, 20));
      await g.moveBy(const Offset(0, 40));
      await tester.pump();
      expect(top(tester).dy, greaterThan(rest.dy + 30), reason: 'under the finger');
      await tester.pump(const Duration(seconds: 1));
      await g.up();
      await tester.pumpAndSettle();
      expect(find.text('A sheet'), findsOneWidget);
      expect(top(tester), rest);
    });

    testWidgets('flicked: it closes', (tester) async {
      await open(tester, 3);
      await tester.fling(find.text('A sheet'), const Offset(0, 80), 1500);
      await tester.pumpAndSettle();
      expect(find.text('A sheet'), findsNothing);
    });

    testWidgets('by rows that do not scroll: it closes; a tap on one still works', (tester) async {
      await open(tester, 3);
      await tester.tap(find.text('Row 1'));
      await tester.pumpAndSettle();
      expect(find.text('A sheet'), findsOneWidget);
      await tester.timedDrag(find.text('Row 1'), const Offset(0, 250), const Duration(milliseconds: 600));
      await tester.pumpAndSettle();
      expect(find.text('A sheet'), findsNothing);
    });

    testWidgets('by rows that scroll: they come back to the top first, then it closes', (tester) async {
      await open(tester, 40);
      final rest = top(tester);
      await tester.timedDrag(find.text('Row 5'), const Offset(0, -300), const Duration(milliseconds: 600));
      await tester.pumpAndSettle();
      expect(find.text('Row 0').hitTestable(), findsNothing, reason: 'scrolled');
      expect(top(tester), rest, reason: 'the title stays');
      // Back down by as much: the rows only.
      await tester.timedDrag(find.text('Row 10'), const Offset(0, 300), const Duration(milliseconds: 600));
      await tester.pumpAndSettle();
      expect(find.text('A sheet'), findsOneWidget);
      expect(find.text('Row 0').hitTestable(), findsOneWidget);
      // Down again from the top: the sheet.
      await tester.timedDrag(find.text('Row 3'), const Offset(0, 400), const Duration(milliseconds: 600));
      await tester.pumpAndSettle();
      expect(find.text('A sheet'), findsNothing);
    });

    testWidgets('down then up again before letting go: it stays, and so do the rows', (tester) async {
      await open(tester, 40);
      final rest = top(tester);
      final g = await tester.startGesture(tester.getCenter(find.text('Row 3')));
      for (var i = 0; i < 10; i++) {
        await g.moveBy(const Offset(0, 15));
        await tester.pump(const Duration(milliseconds: 16));
      }
      final down = top(tester).dy - rest.dy;
      expect(down, greaterThan(100));
      // Up by as far as the sheet came down.
      for (var i = 0; i < down ~/ 15; i++) {
        await g.moveBy(const Offset(0, -15));
        await tester.pump(const Duration(milliseconds: 16));
      }
      await tester.pump(const Duration(seconds: 1));
      await g.up();
      await tester.pumpAndSettle();
      expect(find.text('A sheet'), findsOneWidget);
      expect(top(tester), rest);
      expect(find.text('Row 0').hitTestable(), findsOneWidget, reason: 'not scrolled by the way back up');
    });

    test('the rule: a third of its height, or a flick, and never upwards', () {
      expect(dragCloses(299, 0, 900), isFalse);
      expect(dragCloses(301, 0, 900), isTrue);
      expect(dragCloses(301, -500, 900), isFalse, reason: 'thrown back up');
      expect(dragCloses(20, 800, 900), isTrue);
      expect(dragCloses(0, 800, 900), isFalse);
    });
  });

  group('a join link opened from outside the app', () {
    const channel = MethodChannel('dev.pirc.app/links');
    const first = 'pirc://join?relay=ws%3A%2F%2F127.0.0.1%3A9&token=t1';
    const second = 'pirc://join?relay=ws%3A%2F%2F127.0.0.1%3A9&token=t2';
    Future<void> open(WidgetTester tester, String link) =>
        tester.binding.defaultBinaryMessenger.handlePlatformMessage(channel.name, channel.codec.encodeMethodCall(MethodCall('opened', link)), (_) {});

    testWidgets('asks to join its relay, at start and while it runs, and joins only on a tap', (tester) async {
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async => call.method == 'launchedWith' ? first : null);
      addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, null));
      final store = MemoryKeyStore();
      await tester.pumpWidget(PircApp(store: store, prefs: MemoryPrefs(), links: LinkPlatform(), fontFamily: font));
      await tester.pump();
      await tester.pump();
      expect(find.text('Join this relay?'), findsOneWidget);
      expect(find.textContaining('the relay at 127.0.0.1:9.'), findsOneWidget);
      // Cancelled, the join screen as it is, its field empty.
      await tester.tap(find.text('Cancel'));
      await tester.pump();
      expect(find.text('Add this phone'), findsOneWidget);
      expect(tester.widget<CupertinoTextField>(find.byType(CupertinoTextField)).controller!.text, isEmpty);
      // Another, while it runs: asked again.
      await open(tester, second);
      await tester.pump();
      expect(find.text('Join this relay?'), findsOneWidget);
      expect(find.byType(Spinner), findsNothing);
      expect(await store.load('ws://127.0.0.1:9', KeyKind.main), isNull);
    });

    testWidgets('on a phone that has joined, says so and leaves it as it is', (tester) async {
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async => null);
      addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, null));
      const relay = 'ws://127.0.0.1:9';
      final store = MemoryKeyStore();
      await tester.runAsync(() => KeyHolder.create(store, relay, protect: false));
      await tester.pumpWidget(PircApp(store: store, prefs: MemoryPrefs(relay), links: LinkPlatform(), fontFamily: font, protect: false));
      for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump();
      }
      await open(tester, first);
      await tester.pumpAndSettle();
      expect(find.text('This phone is already added'), findsOneWidget);
      await tester.tap(find.text('OK'));
      await tester.pumpAndSettle();
      expect(find.byType(SessionsScreen), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });
  });

  testWidgets('the app opens a chat from its session list', (tester) async {
    const relay = 'ws://127.0.0.1:9';
    final store = MemoryKeyStore();
    await tester.runAsync(() => KeyHolder.create(store, relay, protect: false));
    await tester.pumpWidget(PircApp(store: store, prefs: MemoryPrefs(relay), fontFamily: font));
    for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await tester.pump();
    }
    tester.widget<SessionsScreen>(find.byType(SessionsScreen)).open('0101010101010101-i1');
    await tester.pumpAndSettle();
    expect(find.byType(ChatScreen), findsOneWidget);
    // Closing the app stops its connection; the unlocked key is forgotten
    // after its 30 minutes.
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  });

  testWidgets('with no private folder to be had, the app starts all the same, keeping no chats', (tester) async {
    const channel = MethodChannel('dev.pirc.app/files');
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async => throw PlatformException(code: 'files', message: 'locked'));
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, null));
    final cache = await keptChats(PrivateFiles());
    expect(cache, isNull);
    const relay = 'ws://127.0.0.1:9';
    final store = MemoryKeyStore();
    await tester.runAsync(() => KeyHolder.create(store, relay, protect: false));
    await tester.pumpWidget(PircApp(store: store, prefs: MemoryPrefs(relay), cache: cache, fontFamily: font));
    for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await tester.pump();
    }
    expect(find.byType(SessionsScreen), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 31));
  });

  testWidgets("on iOS the app names no font, so the system's (San Francisco) applies", (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    try {
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: MemoryPrefs()));
      await tester.pump();
      final title = tester.widget<RichText>(find.descendant(of: find.text('Add this phone'), matching: find.byType(RichText)));
      final family = DefaultTextStyle.of(tester.element(find.text('Add this phone'))).style.merge(title.text.style).fontFamily;
      expect(family, startsWith('CupertinoSystem'));
    } finally {
      debugDefaultTargetPlatformOverride = null;
    }
  });

  testWidgets("an alert: iOS's, its buttons under it; on Android Material's, its text buttons at its end, the destructive one red", (tester) async {
    await phone(tester);
    bool? chosen;
    await tester.pumpWidget(frame(Builder(
      builder: (context) => CupertinoPageScaffold(
        child: Center(
          child: Press(
            onPressed: () async => chosen = await showAlert<bool>(
              context,
              title: const Text('Delete this account?'),
              content: const Text('The relay deletes the account and everything it holds of it. Your sessions stay on your computers. This cannot be undone.'),
              actions: const [AlertAction('Cancel', false), AlertAction('Delete', true, destructive: true)],
            ),
            child: const Text('Open'),
          ),
        ),
      ),
    )));
    await tester.tap(find.text('Open'));
    await tester.pumpAndSettle();
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('alert_light.png')));
    await tester.tap(find.text('Delete'));
    await tester.pumpAndSettle();
    expect(chosen, isTrue);
    expect(find.text('Delete this account?'), findsNothing);
  }, skip: !drawsGoldens, variant: both);

  // Every enabled button on the screen can be pressed by a screen reader,
  // and says what it is: one drawn by hand whose semantics are its own
  // label keeps the tap.
  List<String> deaf(WidgetTester tester) {
    final out = <String>[];
    void visit(SemanticsNode n) {
      final d = n.getSemanticsData();
      if (d.flagsCollection.isButton && d.flagsCollection.isEnabled != ui.Tristate.isFalse && !d.hasAction(SemanticsAction.tap)) out.add(d.label);
      // And says what it is.
      // An icon button's name is its tooltip, which TalkBack reads.
      if (d.flagsCollection.isButton && d.label.trim().isEmpty && d.tooltip.trim().isEmpty) out.add('unlabelled at ${n.rect}');
      n.visitChildren((c) {
        visit(c);
        return true;
      });
    }

    visit(tester.binding.renderViews.first.owner!.semanticsOwner!.rootSemanticsNode!);
    return out;
  }

  testWidgets("a screen reader hears pi's reply, its failure and an extension's error as they come, not what was there", (tester) async {
    await phone(tester);
    final semantics = tester.ensureSemantics();
    final said = <String>[];
    tester.binding.defaultBinaryMessenger.setMockDecodedMessageHandler<dynamic>(SystemChannels.accessibility, (m) async {
      final data = (m as Map)['data'] as Map;
      if (m['type'] == 'announce') said.add(data['message'] as String);
      return null;
    });
    // On Android, a live region's words; on iOS, announcements.
    List<String> heard() => onAndroid ? [for (final n in find.semantics.byPredicate((n) => n.getSemanticsData().flagsCollection.isLiveRegion && n.label.isNotEmpty).evaluate()) n.label] : said;
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i3')));
    await tester.pump();
    expect(heard(), isEmpty, reason: 'what the chat showed when it opened');
    SessionEntry docs(Notice n) => entry('i3', 'laptop', SessionAnnouncement(name: 'docs', cwd: '/home/me/src/site', hostname: 'laptop.local', notice: n));
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: docs(Notice(number: Int64(now + 1), kind: NoticeKind.NOTICE_KIND_FINISHED, text: 'The docs say 0.2.')))));
    await tester.pump();
    await tester.pump();
    expect(heard().last, 'pi: The docs say 0.2.');
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: docs(Notice(number: Int64(now + 2), kind: NoticeKind.NOTICE_KIND_FAILED, text: 'rate limited')))));
    await tester.pump();
    await tester.pump();
    expect(heard().last, 'pi failed: rate limited');
    model.client.onFrame(Frame(routed: Routed(
      session: SessionRef(hostKey: hostKey, sessionId: 's-i3', instanceId: 'i3'),
      payload: SessionMessage(event: SessionEvent(seq: Int64(2), at: ts(now), item: ConversationItem(turnId: 't', at: ts(now), notification: pb.Notification(id: 'n5', level: NotificationLevel.NOTIFICATION_LEVEL_ERROR, text: 'lint broke')))).writeToBuffer(),
    )));
    await tester.pump();
    await tester.pump();
    expect(heard().last, 'Error: lint broke');
    semantics.dispose();
  }, variant: both);

  testWidgets('the thinking opens and closes, and a run of tools opens its calls, as buttons to a screen reader', (tester) async {
    await phone(tester);
    final semantics = tester.ensureSemantics();
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await tester.pump();
    FinderBase<SemanticsNode> button(String label) => find.semantics.byPredicate((n) => n.label.startsWith(label) && n.getSemanticsData().flagsCollection.isButton);
    expect(button('Thinking').evaluate().single.getSemanticsData().flagsCollection.isExpanded, ui.Tristate.isFalse);
    tester.semantics.tap(button('Thinking'));
    await tester.pumpAndSettle();
    expect(button('Thinking').evaluate().single.getSemanticsData().flagsCollection.isExpanded, ui.Tristate.isTrue);
    tester.semantics.tap(button('Calling 3 tools'));
    await tester.pumpAndSettle();
    expect(find.text('3 tools'), findsOneWidget, reason: 'the run opened');
    expect(button('Close'), findsOne);
    semantics.dispose();
  });

  testWidgets('with Show thinking on, the thinking opens by itself, and a tap still closes it', (tester) async {
    await phone(tester);
    thinkingOpen.value = true;
    addTearDown(() => thinkingOpen.value = false);
    final semantics = tester.ensureSemantics();
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await tester.pump();
    FinderBase<SemanticsNode> button(String label) => find.semantics.byPredicate((n) => n.label.startsWith(label) && n.getSemanticsData().flagsCollection.isButton);
    expect(button('Thinking').evaluate().single.getSemanticsData().flagsCollection.isExpanded, ui.Tristate.isTrue);
    tester.semantics.tap(button('Thinking'));
    await tester.pumpAndSettle();
    expect(button('Thinking').evaluate().single.getSemanticsData().flagsCollection.isExpanded, ui.Tristate.isFalse);
    semantics.dispose();
  });

  testWidgets("a run's view follows its calls: a running one's output as it comes and its result, while the chat goes on", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await tester.pump();
    await tester.tap(find.text('Calling 3 tools'));
    await tester.pump();
    await tester.tap(find.text('sh/check.sh'));
    await tester.pump();
    await tester.pump();
    expect(find.text('Output so far'), findsOneWidget);
    expect(find.textContaining('unit tests'), findsOneWidget);
    void event(int seq, SessionEvent e) => model.client.onFrame(Frame(routed: Routed(
          session: SessionRef(hostKey: hostKey, sessionId: 's-i1', instanceId: 'i1'),
          payload: SessionMessage(event: e..seq = Int64(seq)..at = ts(now)).writeToBuffer(),
        )));
    event(3, SessionEvent(toolProgress: ToolProgress(toolCallId: 'c3', text: 'go vet, test\nok  pirc.dev/relay  2.1s\nunit tests\nmore')));
    await tester.pump();
    expect(find.textContaining('unit tests\nmore'), findsOneWidget, reason: 'more output, as it comes');
    event(4, SessionEvent(item: result('c3', now, text: 'all checks pass')));
    await tester.pump();
    expect(find.text('Output'), findsOneWidget);
    expect(find.textContaining('all checks pass'), findsOneWidget, reason: 'its result');
    expect(find.text('done'), findsOneWidget, reason: 'its state');
    // The chat goes on, past a screen of notes: the view stays on the call.
    for (var i = 5; i < 25; i++) {
      event(i, SessionEvent(item: ConversationItem(turnId: 't', at: ts(now), notification: pb.Notification(id: 'n$i', level: NotificationLevel.NOTIFICATION_LEVEL_INFO, text: List.filled(12, 'A long note to fill the screen.').join(' ')))));
    }
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.textContaining('all checks pass'), findsOneWidget);
    expect(find.text(' · 3 of 3'), findsOneWidget, reason: 'still the third of the run');
  });

  testWidgets("as the web page's New: what pi is doing under the title, a list's discs in ink3 as the web's markers", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await tester.pump();
    expect(find.textContaining(RegExp(r'^Working')), findsOneWidget, reason: 'under the title, while pi works');
    expect(find.text('Hold Send to queue it for when the whole task is done'), findsNothing);
    // A list: a disc 6 across, in ink3 as the web's li::marker.
    await tester.pumpWidget(frame(const Markdown('- one\n- two')));
    await tester.pump();
    final discs = find.byWidgetPredicate((w) => w is Container && w.constraints?.maxWidth == 6 && (w.decoration as BoxDecoration?)?.shape == BoxShape.circle);
    expect(discs, findsNWidgets(2));
    expect((tester.widget<Container>(discs.first).decoration as BoxDecoration).color, Look.light.ink3);
  });

  testWidgets('a run of tool calls is one pill: calling, called, failed, waiting for you; opened, its calls', (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    await tester.pump();
    var n = 2;
    void event(SessionEvent e) => model.client.onFrame(Frame(routed: Routed(
          session: SessionRef(hostKey: hostKey, sessionId: 's-i1', instanceId: 'i1'),
          payload: SessionMessage(event: e..seq = Int64(++n)..at = ts(now)).writeToBuffer(),
        )));
    Animation<double> wrench() => tester.widget<FadeTransition>(find.ancestor(of: find.byWidgetPredicate((w) => w is LineIcon && w.name == 'tool'), matching: find.byType(FadeTransition)).first).opacity;
    // Two read and edit, the check still running: one line, closed.
    expect(find.text('Calling 3 tools'), findsOneWidget);
    expect(find.text('read'), findsNothing);
    expect(find.text('bash'), findsNothing);
    expect(wrench().status.isAnimating, isTrue, reason: 'the wrench pulses while one runs');
    expect(find.byWidgetPredicate((w) => w is LineIcon && w.name == 'think'), findsOneWidget, reason: 'the Thinking pill, its own mark');
    expect(tester.getSize(find.ancestor(of: find.text('Calling 3 tools'), matching: find.byType(Container)).first).height, tester.getSize(find.ancestor(of: find.text('Thinking'), matching: find.byType(Container)).first).height, reason: 'the two pills match');
    // The check fails: counted on the line.
    event(SessionEvent(item: result('c3', now, error: true, text: 'FAIL')));
    await tester.pump();
    expect(find.text('Called 3 tools'), findsOneWidget);
    expect(find.text(' · 1 failed'), findsOneWidget);
    expect(wrench().status.isAnimating, isFalse, reason: 'still once all are done');
    // Opened: each call on its line, out of the chat; closed again.
    await tester.tap(find.text('Called 3 tools'));
    await tester.pump();
    for (final t in ['Read package.json', 'Edited package.json', 'sh/check.sh']) {
      expect(find.text(t), findsOneWidget, reason: t);
    }
    await tester.tap(find.byWidgetPredicate((w) => w is LineIcon && w.name == 'close'));
    await tester.pump();
    expect(find.text('sh/check.sh'), findsNothing);
    // After a note, a run of one, which pi's question holds up.
    event(SessionEvent(item: ConversationItem(turnId: 't', at: ts(now), notification: pb.Notification(id: 'n1', level: NotificationLevel.NOTIFICATION_LEVEL_INFO, text: 'Next'))));
    event(SessionEvent(item: call('c4', 'write', '{"path":"a.txt"}', now)));
    await tester.pump();
    expect(find.text('Calling a tool'), findsOneWidget);
    expect(find.text(' · Waiting for you'), findsNothing);
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: entry('i1', 'laptop', SessionAnnouncement(
      name: 'release', cwd: '/home/me/src/pirc', hostname: 'laptop.local', working: true, launcher: 'tmux',
      place: Place(kind: 'tmux', group: 'work', window: 'pirc'),
      questions: [Question(id: 'q9', kind: QuestionKind.QUESTION_KIND_CONFIRM, title: 'Write a.txt?', answerable: true, askedAt: ts(now))],
    )))));
    await tester.pump();
    expect(find.text(' · Waiting for you'), findsOneWidget);
    expect(wrench().status.isAnimating, isFalse, reason: 'waiting, not working: still');
    // With less motion, the wrench is still while one runs.
    await tester.pumpWidget(const SizedBox());
    final quiet = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: quiet, id: '0101010101010101-i1'), still: true));
    await tester.pump();
    expect(find.text('Calling 3 tools'), findsOneWidget);
    expect(wrench().status.isAnimating, isFalse);
  });

  testWidgets("a run's calls out of the chat: the pill opens their list over the chat, a line opens its call, back and next step through them", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1'), still: true));
    await tester.pump();
    model.client.onFrame(Frame(routed: Routed(
      session: SessionRef(hostKey: hostKey, sessionId: 's-i1', instanceId: 'i1'),
      payload: SessionMessage(event: SessionEvent(seq: Int64(3), at: ts(now), item: ConversationItem(turnId: 't', at: ts(now), toolResult: ToolResult(
        toolCallId: 'c3',
        isError: true,
        text: 'go vet, test\nok  pirc.dev/relay  2.1s\nFAIL pirc.dev/app  0.4s\n--- FAIL: TestJoin\nCommand exited with code 1',
        durationMs: 41000,
        exitCode: 1,
      )))).writeToBuffer(),
    )));
    await tester.pump();
    final copied = clipboard(tester);
    // The list: each call on its line, the failure counted and in red.
    await tester.tap(find.text('Called 3 tools'));
    await tester.pumpAndSettle();
    expect(find.text('3 tools'), findsOneWidget);
    expect(find.text('1 failed'), findsOneWidget);
    expect(find.text('Read package.json'), findsOneWidget);
    expect(find.text('Edited package.json'), findsOneWidget);
    expect(find.text('failed · exit 1 · 41s'), findsOneWidget);
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('tools_light.png')));
    await tester.tap(find.bySemanticsLabel(RegExp('^Copy all the calls')));
    await tester.pump();
    expect(await copied(), allOf(startsWith('### Read package.json (0 lines)'), contains('### Run every check (failed · exit 1 · 41s)\n```\n\$ sh/check.sh\n```')));
    await tester.pump(const Duration(seconds: 2));
    // The failed check opened at its start: the tool's name over it, its
    // command whole, its output, and its details.
    await tester.tap(find.text('sh/check.sh'));
    await tester.pumpAndSettle();
    expect(find.text('bash'), findsWidgets, reason: 'the header names the tool, the command is under it whole');
    expect(find.text('Command'), findsOneWidget);
    expect(find.text('Output'), findsOneWidget);
    expect(find.text('4 lines'), findsOneWidget, reason: "pi's closing line left out");
    expect(find.text('Details'), findsOneWidget);
    expect(find.text('Exit code'), findsOneWidget);
    expect(find.text('Took'), findsOneWidget);
    expect(find.text(' · 3 of 3'), findsOneWidget);
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('tool_failed_light.png')));
    expect(find.text('Full screen'), findsNothing, reason: 'four lines need no more room');
    // The one before: the edit, its arguments; and the one after again.
    await tester.tap(find.bySemanticsLabel('The call before'));
    await tester.pumpAndSettle();
    expect(find.text('Edited package.json'), findsOneWidget);
    expect(find.text(' · 2 of 3'), findsOneWidget);
    expect(find.text('Arguments'), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('The call after'));
    await tester.pumpAndSettle();
    expect(find.text(' · 3 of 3'), findsOneWidget);
    // Back to the list, and the read opened from it.
    await tester.tap(find.bySemanticsLabel('All 3 calls'));
    await tester.pumpAndSettle();
    expect(find.text('3 tools'), findsOneWidget);
    await tester.tap(find.text('Read package.json'));
    await tester.pumpAndSettle();
    expect(find.text('No output.'), findsOneWidget);
    expect(find.text(' · 1 of 3'), findsOneWidget);
    expect(find.bySemanticsLabel('The call before'), findsOneWidget);
    // Dragged up by its top: all of the screen; tapped above it, closed.
    final top = tester.getTopLeft(find.bySemanticsLabel('Full height')).dy;
    await tester.drag(find.bySemanticsLabel('Full height'), const Offset(0, -80));
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(find.bySemanticsLabel('Half height')).dy, lessThan(top - 200));
    await tester.tap(find.bySemanticsLabel('Half height'));
    await tester.pumpAndSettle();
    await tester.tapAt(const Offset(200, 120));
    await tester.pumpAndSettle();
    expect(find.text('3 tools'), findsNothing);
    expect(find.text(' · 1 of 3'), findsNothing);
    // A run of one opens at its call.
    model.client.onFrame(Frame(routed: Routed(
      session: SessionRef(hostKey: hostKey, sessionId: 's-i1', instanceId: 'i1'),
      payload: SessionMessage(event: SessionEvent(seq: Int64(4), at: ts(now), item: ConversationItem(turnId: 't', at: ts(now), notification: pb.Notification(id: 'n1', level: NotificationLevel.NOTIFICATION_LEVEL_INFO, text: 'Next')))).writeToBuffer(),
    )));
    model.client.onFrame(Frame(routed: Routed(
      session: SessionRef(hostKey: hostKey, sessionId: 's-i1', instanceId: 'i1'),
      payload: SessionMessage(event: SessionEvent(seq: Int64(5), at: ts(now), item: call('c4', 'grep', '{"pattern":"4409","path":"src"}', now))).writeToBuffer(),
    )));
    await tester.pump();
    await tester.tap(find.text('Calling a tool'));
    await tester.pumpAndSettle();
    expect(find.text('Searched 4409 in src'), findsOneWidget);
    expect(find.text('Output so far'), findsOneWidget);
    expect(find.bySemanticsLabel('All 1 calls'), findsNothing, reason: 'no list for a run of one');
  }, skip: !drawsGoldens, variant: ios);

  testWidgets("beside the list, a run's calls open in a panel at the chat's right", (tester) async {
    tester.view.physicalSize = const Size(1000, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1', wide: true), size: const Size(1000, 800), still: true));
    await tester.pump();
    await tester.tap(find.text('Calling 3 tools'));
    await tester.pumpAndSettle();
    final panel = tester.getRect(find.byType(ToolsView));
    expect(panel.width, 420, reason: '42% of 1000');
    expect(panel.right, 1000);
    expect(panel.top, 0, reason: 'beside the whole chat');
    expect(tester.getRect(find.text('Calling 3 tools')).right, lessThan(panel.left), reason: 'the chat beside it, not under it');
    expect(find.bySemanticsLabel('Full height'), findsNothing, reason: 'no sheet');
    // Its output grown long: full screen, wrapped, with Copy.
    model.client.onFrame(Frame(routed: Routed(
      session: SessionRef(hostKey: hostKey, sessionId: 's-i1', instanceId: 'i1'),
      payload: SessionMessage(event: SessionEvent(seq: Int64(3), at: ts(now), toolProgress: ToolProgress(toolCallId: 'c3', text: [for (var i = 1; i <= 20; i++) 'ok  pirc.dev/pkg$i  0.${i}s'].join('\n')))).writeToBuffer(),
    )));
    await tester.pump();
    await tester.tap(find.text('sh/check.sh'));
    await tester.pumpAndSettle();
    expect(find.text('Output so far'), findsOneWidget);
    await tester.tap(find.text('Full screen'));
    await tester.pumpAndSettle();
    expect(find.byType(FullScreen), findsOneWidget);
    expect(find.text('Turn the phone sideways to see more'), findsNothing);
    expect(find.descendant(of: find.byType(FullScreen), matching: find.byType(CopyButton)), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('Close').last);
    await tester.pumpAndSettle();
    expect(find.byType(FullScreen), findsNothing);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowLeft);
    await tester.pump();
    expect(find.text(' · 2 of 3'), findsOneWidget, reason: '← steps back');
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pump();
    expect(find.byType(ToolsView), findsNothing, reason: 'Esc closes it');
  });

  testWidgets('every button answers a screen reader', (tester) async {
    await phone(tester);
    final semantics = tester.ensureSemantics();
    final model = await fixture(tester);
    model.client.onFrame(Frame(pendingHosts: PendingHosts(hosts: [PendingHost(publicKey: List.filled(32, 7), label: 'build-box', firstSeen: ts(now))])));
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, settings: () {})));
    await tester.pump();
    expect(deaf(tester), isEmpty, reason: 'the session list');
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, host: 'laptop')));
    await tester.pump();
    expect(deaf(tester), isEmpty, reason: "a host's page");
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, host: 'laptop', group: 'work')));
    await tester.pump();
    expect(deaf(tester), isEmpty, reason: "a group's page");
    // A new app, or the pages pushed above stay over what follows.
    await tester.pumpWidget(const SizedBox());
    await tester.pumpWidget(frame(ChatScreen(model: model, id: '0101010101010101-i1')));
    await tester.pump();
    expect(deaf(tester), isEmpty, reason: 'a chat');
    model.client.onFrame(Frame(keys: Keys(keys: [RegisteredKey(publicKey: List.filled(32, 1), role: Role.ROLE_HOST, label: 'laptop', online: true)])));
    final settings = await PhoneSettings.load(store: MemoryKeyStore(), prefs: MemoryPrefs('ws://127.0.0.1:9'));
    settings.relay = 'ws://127.0.0.1:9';
    final subscribed = ValueNotifier<StoreStatus?>(StoreStatus(Access.allowed, ends: DateTime.utc(2027, 11, 8), renews: true));
    await tester.pumpWidget(frame(SettingsScreen(settings: settings, model: model, subscription: subscribed, manage: () async {})));
    await tester.pumpAndSettle();
    expect(deaf(tester), isEmpty, reason: 'Settings');
    for (final (access, waiting) in [(Access.never, false), (Access.ended, false), (Access.payment, false), (Access.never, true)]) {
      await tester.pumpWidget(frame(PaywallScreen(
        access: access,
        waiting: waiting,
        product: const StoreProduct(price: '£19.99', trial: (count: 2, unit: 'week')),
        buy: () async => Bought.cancelled,
        restore: () async {},
        manage: () async {},
        retry: () async {},
      )));
      await tester.pump();
      expect(deaf(tester), isEmpty, reason: 'the paywall, ${access.name}${waiting ? ', waiting' : ''}');
    }
    await tester.pumpWidget(frame(PaywallScreen(
      access: Access.ended,
      product: const StoreProduct(price: '£19.99'),
      buy: () async => Bought.cancelled,
      restore: () async {},
      manage: () async {},
      retry: () async {},
      storeName: 'Google Play',
      theStore: 'Google Play',
      accountName: 'Google Play account',
      showTerms: false,
      manageWhenEnded: true,
      join: () {},
    )));
    await tester.pump();
    expect(deaf(tester), isEmpty, reason: "Play's paywall, ended");
    await tester.scrollUntilVisible(find.text('Join with a link'), 100, scrollable: find.descendant(of: find.byType(ListView), matching: find.byType(Scrollable)));
    await tester.pumpAndSettle();
    expect(deaf(tester), isEmpty, reason: "Play's paywall, scrolled to Join with a link");
    expect(find.bySemanticsLabel('Join with a link'), findsOneWidget);
    await tester.pumpWidget(frame(JoinScreen(join: (_) async {}, back: () {})));
    await tester.pump();
    expect(deaf(tester), isEmpty, reason: 'the join screen, from the paywall');
    expect(find.byTooltip('Back'), findsOneWidget);
    semantics.dispose();
  });

  group('the subscription', () {
    const relay = 'ws://127.0.0.1:9';
    const offered = StoreProduct(price: '£19.99', trial: (count: 2, unit: 'week'));
    final trialEnds = DateTime.utc(2026, 11, 22);

    Future<void> settle(WidgetTester tester, Finder until) async {
      for (var i = 0; i < 10 && until.evaluate().isEmpty; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump();
      }
    }

    // As many rounds, for what should not come.
    Future<void> rounds(WidgetTester tester) => settle(tester, find.byKey(const ValueKey('nothing')));

    for (final b in Brightness.values) {
      testWidgets('the paywall offers the free trial, its terms said, ${b.name}', (tester) async {
        await phone(tester);
        await tester.pumpWidget(frame(
          PaywallScreen(access: Access.never, product: offered, buy: () async => Bought.cancelled, restore: () async {}, manage: () async {}, retry: () async {}),
          brightness: b,
        ));
        await tester.pump();
        expect(find.text('Start your 14-day free trial'), findsOneWidget);
        expect(find.text('Then £19.99 a year'), findsOneWidget, reason: 'the amount billed, prominent');
        expect(find.textContaining('Free for 14 days, then £19.99 a year. Renews every year until cancelled.'), findsOneWidget);
        expect(find.text('Restore purchases'), findsOneWidget);
        expect(find.text('Terms of Use'), findsOneWidget);
        expect(find.text('Privacy Policy'), findsOneWidget);
        await expectLater(find.byType(PaywallScreen), matchesGoldenFile(golden('paywall_${b.name}.png')));
      }, skip: !drawsGoldens, variant: ios);
    }

    testWidgets('each state of the paywall', (tester) async {
      await phone(tester);
      Future<void> show(Access access, {StoreProduct? product = offered, bool waiting = false}) async {
        await tester.pumpWidget(frame(PaywallScreen(
          access: access,
          product: product,
          waiting: waiting,
          buy: () async => Bought.cancelled,
          restore: () async {},
          manage: () async {},
          retry: () async {},
        )));
        await tester.pump();
      }

      await show(Access.never, product: const StoreProduct(price: '£19.99'));
      expect(find.text('Subscribe to PiRC'), findsOneWidget, reason: 'the trial had already');
      expect(find.textContaining('£19.99 a year. Renews every year until cancelled.'), findsOneWidget);
      await show(Access.ended, product: const StoreProduct(price: '£19.99'));
      expect(find.text('Your subscription has ended'), findsOneWidget);
      expect(find.text('Subscribe'), findsOneWidget);
      await show(Access.payment);
      expect(find.text("There's a problem with your payment"), findsOneWidget);
      expect(find.text('Fix payment'), findsOneWidget);
      await show(Access.never, waiting: true);
      expect(find.text('Waiting for approval'), findsOneWidget);
      expect(find.text('Ask again'), findsOneWidget, reason: 'a request declined, asked again');
      await show(Access.never, product: null);
      expect(find.textContaining("Can't reach the App Store"), findsOneWidget);
      expect(find.text('Try again'), findsOneWidget);
      await show(Access.never, product: const StoreProduct(price: '£19.99', trial: (count: 1, unit: 'month')));
      expect(find.text('Start your 1-month free trial'), findsOneWidget);
      expect(find.textContaining('Free for 1 month, then £19.99 a year.'), findsOneWidget);
      await tester.tap(find.text('Restore purchases'));
      await tester.pump();
      expect(find.text('No subscription to restore on this Apple Account.'), findsOneWidget);
    });

    testWidgets("on Android: Google Play named, the privacy policy alone, and Play's page when ended", (tester) async {
      await phone(tester);
      var managed = 0;
      Future<void> show(Access access, {StoreProduct? product = offered}) async {
        await tester.pumpWidget(frame(PaywallScreen(
          access: access,
          product: product,
          buy: () async => Bought.cancelled,
          restore: () async {},
          manage: () async => managed++,
          retry: () async {},
          storeName: 'Google Play',
          theStore: 'Google Play',
          accountName: 'Google Play account',
          showTerms: false,
          manageWhenEnded: true,
        )));
        await tester.pump();
      }

      await show(Access.never);
      expect(find.textContaining('Cancel at any time in your Google Play settings'), findsOneWidget);
      expect(find.text('Terms of Use'), findsNothing);
      expect(find.text('Privacy Policy'), findsOneWidget);
      expect(find.text('Manage subscription'), findsNothing, reason: 'not had');
      await expectLater(find.byType(PaywallScreen), matchesGoldenFile(golden('paywall_play_light.png')), skip: !drawsGoldens);
      await show(Access.never, product: null);
      expect(find.text("Can't reach Google Play for the price."), findsOneWidget);
      await tester.tap(find.text('Restore purchases'));
      await tester.pump();
      expect(find.text('No subscription to restore on this Google Play account.'), findsOneWidget);
      await show(Access.ended, product: const StoreProduct(price: '£19.99'));
      expect(find.text('Your subscription has ended'), findsOneWidget);
      expect(find.text('Subscribe'), findsOneWidget);
      await tester.tap(find.text('Manage subscription'));
      await tester.pump();
      expect(managed, 1);
      await show(Access.payment);
      expect(find.text('Google Play could not take the last payment. Update your payment details to keep using PiRC.'), findsOneWidget);
      expect(find.text('Manage subscription'), findsNothing, reason: 'Fix payment is it');
    });

    testWidgets('a new phone: the paywall before joining, then the join screen once the trial starts', (tester) async {
      final store = FakeStore(const StoreStatus(Access.never), offered);
      store.onBuy = () => store.now = StoreStatus(Access.allowed, trial: true, ends: trialEnds, renews: true);
      final prefs = MemoryPrefs();
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: prefs, subscription: store, fontFamily: font));
      await settle(tester, find.text('Start free trial'));
      expect(find.text('Add this phone'), findsNothing);
      await tester.tap(find.text('Start free trial'));
      await settle(tester, find.text('Add this phone'));
      expect(find.text('Add this phone'), findsOneWidget);
      expect(await prefs.get('store.until'), trialEnds.add(const Duration(days: 3)).millisecondsSinceEpoch.toString());
    });

    testWidgets('a purchase that never answers: its button says so, and the store saying allowed lets the phone in', (tester) async {
      final store = FakeStore(const StoreStatus(Access.never), offered)..answer = Completer();
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: MemoryPrefs(), subscription: store, fontFamily: font));
      await settle(tester, find.text('Start free trial'));
      await tester.tap(find.text('Start free trial'));
      await tester.pump();
      // Waiting: still in its colour, its label and a spinner.
      final button = find.ancestor(of: find.text('Start free trial'), matching: find.byType(Press));
      expect(button, findsOneWidget);
      expect(tester.widget<Press>(button).onPressed, isNull);
      expect(tester.widget<Press>(button).disabledColor, Look.light.accent);
      expect(find.descendant(of: button, matching: find.byType(Spinner)), findsOneWidget);
      // The trial started, said outside the purchase.
      store.now = StoreStatus(Access.allowed, trial: true, ends: trialEnds, renews: true);
      store.change();
      await settle(tester, find.text('Add this phone'));
      expect(find.text('Add this phone'), findsOneWidget);
      store.answer!.complete(Bought.bought);
      await tester.pump();
    });

    testWidgets('a purchase that never answers: waited for through the store\'s sheets, given up 30 seconds after, its late error said', (tester) async {
      final store = FakeStore(const StoreStatus(Access.never), offered)..answer = Completer();
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: MemoryPrefs(), subscription: store, fontFamily: font));
      await settle(tester, find.text('Start free trial'));
      await tester.tap(find.text('Start free trial'));
      await tester.pump();
      final button = find.ancestor(of: find.text('Start free trial'), matching: find.byType(Press));
      bool waiting() => tester.widget<Press>(button).onPressed == null;
      expect(waiting(), isTrue);
      // Apple's password prompt, however long it is up, then between it
      // and the next.
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pump(const Duration(seconds: 40));
      expect(waiting(), isTrue, reason: 'the store is asking');
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump(const Duration(seconds: 20));
      expect(waiting(), isTrue);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump(const Duration(seconds: 29));
      expect(waiting(), isTrue, reason: '30 seconds from the last sheet');
      await tester.pump(const Duration(seconds: 2));
      expect(waiting(), isFalse, reason: 'given up');
      expect(find.descendant(of: button, matching: find.byType(Spinner)), findsNothing);
      // Asked again: a second purchase, also unanswered for now; the
      // first's late answer leaves it waiting.
      final first = store.answer!;
      store.answer = Completer();
      await tester.tap(find.text('Start free trial'));
      await tester.pump();
      expect(store.buys, 2);
      first.completeError(PlatformException(code: 'network'));
      await rounds(tester);
      expect(waiting(), isTrue);
      expect(find.textContaining("Can't reach"), findsNothing, reason: 'the older one says nothing');
      // Given up on too, and then failing: said, nothing newer begun.
      await tester.pump(const Duration(seconds: 31));
      expect(waiting(), isFalse);
      store.answer!.completeError(PlatformException(code: 'network'));
      await rounds(tester);
      expect(find.textContaining("Can't reach"), findsOneWidget);
    });

    testWidgets('a purchase that never answers: back in front, the store allowing it, the phone goes in', (tester) async {
      final store = FakeStore(const StoreStatus(Access.never), offered)..answer = Completer();
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: MemoryPrefs(), subscription: store, fontFamily: font));
      await settle(tester, find.text('Start free trial'));
      await tester.tap(find.text('Start free trial'));
      await tester.pump();
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      store.now = StoreStatus(Access.allowed, trial: true, ends: trialEnds, renews: true);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await settle(tester, find.text('Add this phone'));
      expect(find.text('Add this phone'), findsOneWidget);
      store.answer!.complete(Bought.bought);
      await tester.pump();
    });

    testWidgets('a purchase waiting for approval is said, across a restart, until it is approved', (tester) async {
      final store = FakeStore(const StoreStatus(Access.never), offered)..bought = Bought.pending;
      final prefs = MemoryPrefs();
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: prefs, subscription: store, fontFamily: font));
      await settle(tester, find.text('Start free trial'));
      await tester.tap(find.text('Start free trial'));
      await settle(tester, find.text('Waiting for approval'));
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: prefs, subscription: store, fontFamily: font));
      await settle(tester, find.text('Waiting for approval'));
      expect(find.text('Waiting for approval'), findsOneWidget);
      store.now = StoreStatus(Access.allowed, trial: true, ends: trialEnds);
      store.change();
      await settle(tester, find.text('Add this phone'));
      expect(find.text('Add this phone'), findsOneWidget);
      expect(await prefs.buyWaiting(), isFalse);
    });

    testWidgets('a request declined: asked again and given up, no longer waiting', (tester) async {
      final store = FakeStore(const StoreStatus(Access.never), offered)..bought = Bought.pending;
      final prefs = MemoryPrefs();
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: prefs, subscription: store, fontFamily: font));
      await settle(tester, find.text('Start free trial'));
      await tester.tap(find.text('Start free trial'));
      await settle(tester, find.text('Ask again'));
      store.bought = Bought.cancelled;
      await tester.tap(find.text('Ask again'));
      await settle(tester, find.text('Start free trial'));
      expect(find.text('Waiting for approval'), findsNothing);
      expect(await prefs.buyWaiting(), isFalse);
    });

    testWidgets('lapsed while Face ID is asked: not connected behind the paywall; allowed again, unlocked', (tester) async {
      final keys = SlowKeyStore();
      await tester.runAsync(() => KeyHolder.create(keys, relay, protect: false));
      final store = FakeStore(StoreStatus(Access.allowed, ends: DateTime.utc(2027, 11, 8), renews: true), offered);
      await tester.pumpWidget(PircApp(store: keys, prefs: MemoryPrefs(relay), subscription: store, fontFamily: font, protect: false));
      await settle(tester, find.byType(LockScreen));
      expect(keys.waiting, isNotNull, reason: 'the key asked for');
      store.now = const StoreStatus(Access.ended);
      store.change();
      await settle(tester, find.text('Your subscription has ended'));
      keys.answer();
      await settle(tester, find.byType(SessionsScreen));
      expect(find.byType(SessionsScreen), findsNothing);
      expect(find.text('Your subscription has ended'), findsOneWidget);
      store.now = StoreStatus(Access.allowed, ends: DateTime.utc(2028, 11, 8), renews: true);
      store.change();
      await settle(tester, find.byType(LockScreen));
      keys.answer();
      await settle(tester, find.byType(SessionsScreen));
      expect(find.byType(SessionsScreen), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets('lapsed while open: the paywall in place of the list, nothing deleted; subscribed again, the list', (tester) async {
      final keys = MemoryKeyStore();
      await tester.runAsync(() => KeyHolder.create(keys, relay, protect: false));
      final store = FakeStore(StoreStatus(Access.allowed, ends: DateTime.utc(2027, 11, 8), renews: true), offered);
      final prefs = MemoryPrefs(relay);
      await tester.pumpWidget(PircApp(store: keys, prefs: prefs, subscription: store, fontFamily: font, protect: false));
      await settle(tester, find.byType(SessionsScreen));
      expect(find.byType(SessionsScreen), findsOneWidget);
      store.now = const StoreStatus(Access.ended);
      store.change();
      await settle(tester, find.text('Your subscription has ended'));
      expect(find.byType(SessionsScreen), findsNothing);
      expect(await prefs.get('store.until'), isNull);
      expect(await prefs.relay(), relay);
      expect(await keys.load(relay, KeyKind.main), isNotNull);
      store.now = StoreStatus(Access.allowed, ends: DateTime.utc(2028, 11, 8), renews: true);
      store.change();
      await settle(tester, find.byType(SessionsScreen));
      expect(find.byType(SessionsScreen), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets('the store failing at launch: the time the app last saw it allowed, kept', (tester) async {
      final store = FakeStore(const StoreStatus(Access.never), offered)..fails = PlatformException(code: 'network');
      final until = DateTime.now().toUtc().add(const Duration(days: 2));
      final prefs = MemoryPrefs();
      await prefs.setAllowedUntil(until);
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: prefs, subscription: store, fontFamily: font));
      await settle(tester, find.text('Add this phone'));
      expect(find.text('Add this phone'), findsOneWidget, reason: 'allowed until then');
      expect(await prefs.allowedUntil(), until.copyWith(microsecond: 0), reason: 'not cleared by a store that did not answer');
      await prefs.setAllowedUntil(null);
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: prefs, subscription: store, fontFamily: font));
      await settle(tester, find.text('Try again'));
      expect(find.text('Try again'), findsOneWidget, reason: 'never seen allowed: the paywall, asking again');
    });

    testWidgets('a joined phone that has not subscribed opens on the paywall, not Face ID', (tester) async {
      final keys = MemoryKeyStore();
      // Kept protected, so that asking for it counts.
      await tester.runAsync(() => KeyHolder.create(keys, relay, protect: true));
      final store = FakeStore(const StoreStatus(Access.never), offered);
      await tester.pumpWidget(PircApp(store: keys, prefs: MemoryPrefs(relay), subscription: store, fontFamily: font, protect: false));
      await settle(tester, find.text('Start free trial'));
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
      expect(keys.asked, 0, reason: 'Face ID not asked for');
      expect(find.text('Join with a link'), findsNothing, reason: 'it joins one relay');
    });

    testWidgets("the paywall's Join with a link: the join screen, and back", (tester) async {
      final store = FakeStore(const StoreStatus(Access.never), offered);
      await tester.pumpWidget(PircApp(store: MemoryKeyStore(), prefs: MemoryPrefs(), subscription: store, fontFamily: font));
      await settle(tester, find.text('Start free trial'));
      await tester.tap(find.text('Join with a link'));
      await tester.pump();
      expect(find.text('Add this phone'), findsOneWidget);
      await tester.tap(find.byType(BackLink));
      await tester.pump();
      expect(find.text('Start free trial'), findsOneWidget);
      // Android's back as well.
      await tester.tap(find.text('Join with a link'));
      await tester.pump();
      await tester.binding.handlePopRoute();
      await tester.pump();
      expect(find.text('Start free trial'), findsOneWidget);
    });

    testWidgets('a join link opened while paywalled: the join screen asking to join, with a tap', (tester) async {
      const channel = MethodChannel('dev.pirc.app/links');
      const link = 'pirc://join?relay=wss%3A%2F%2Freview.pirc.dev&token=t1';
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async => call.method == 'launchedWith' ? link : null);
      addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, null));
      final keys = MemoryKeyStore();
      final store = FakeStore(const StoreStatus(Access.ended), offered);
      await tester.pumpWidget(PircApp(store: keys, prefs: MemoryPrefs(), links: LinkPlatform(), subscription: store, fontFamily: font));
      await settle(tester, find.text('Add this phone'));
      expect(find.text('Join this relay?'), findsOneWidget);
      expect(await keys.load(reviewRelay, KeyKind.main), isNull, reason: 'not joined without a tap');
    });

    testWidgets("joined to the review relay: allowed whatever the store says, its answer kept, and Settings says so", (tester) async {
      final keys = MemoryKeyStore();
      await tester.runAsync(() => KeyHolder.create(keys, reviewRelay, protect: false));
      final store = FakeStore(const StoreStatus(Access.ended), offered);
      final prefs = MemoryPrefs(reviewRelay);
      await tester.pumpWidget(PircApp(store: keys, prefs: prefs, subscription: store, fontFamily: font, protect: false));
      await settle(tester, find.byType(SessionsScreen));
      expect(find.byType(SessionsScreen), findsOneWidget);
      expect(await prefs.get('store.until'), isNull, reason: 'the store said ended, and that is kept');
      // Asked again, as on coming back: still allowed.
      store.change();
      await settle(tester, find.byType(PaywallScreen));
      expect(find.byType(PaywallScreen), findsNothing);
      expect(find.byType(SessionsScreen), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets('Settings on the review relay: review access, and the store only when it allows the phone', (tester) async {
      await phone(tester);
      final settings = await PhoneSettings.load(store: MemoryKeyStore(), prefs: MemoryPrefs(reviewRelay));
      settings.relay = reviewRelay;
      final sub = ValueNotifier<StoreStatus?>(const StoreStatus(Access.ended));
      await tester.pumpWidget(frame(SettingsScreen(settings: settings, subscription: sub, manage: () async {})));
      await tester.pump();
      expect(find.text('Review access'), findsOneWidget);
      expect(find.text('PiRC yearly'), findsNothing);
      sub.value = StoreStatus(Access.allowed, ends: DateTime.utc(2027, 11, 8), renews: true);
      await tester.pump();
      expect(find.text('Review access'), findsOneWidget);
      expect(find.text('Renews 8 Nov 2027'), findsOneWidget);
      settings.relay = relay;
      await tester.pumpWidget(frame(SettingsScreen(key: const ValueKey('other'), settings: settings, subscription: sub, manage: () async {})));
      await tester.pump();
      expect(find.text('Review access'), findsNothing, reason: 'another relay');
    });

    testWidgets('Settings: the trial, a renewal, renewal turned off, a failed payment, and without dates', (tester) async {
      await phone(tester);
      final settings = await PhoneSettings.load(store: MemoryKeyStore(), prefs: MemoryPrefs(relay));
      final sub = ValueNotifier<StoreStatus?>(StoreStatus(Access.allowed, trial: true, ends: trialEnds, renews: true));
      await tester.pumpWidget(frame(SettingsScreen(settings: settings, subscription: sub, manage: () async {})));
      await tester.pump();
      expect(find.text('Free trial'), findsOneWidget);
      expect(find.text('Until 22 Nov 2026, then renews yearly'), findsOneWidget);
      expect(find.text('Manage subscription'), findsOneWidget);
      sub.value = StoreStatus(Access.allowed, ends: DateTime.utc(2027, 11, 8), renews: true);
      await tester.pump();
      expect(find.text('Renews 8 Nov 2027'), findsOneWidget);
      sub.value = StoreStatus(Access.allowed, ends: DateTime.utc(2027, 11, 8), renews: false);
      await tester.pump();
      expect(find.text('Ends 8 Nov 2027'), findsOneWidget);
      sub.value = StoreStatus(Access.allowed, graceEnds: DateTime.utc(2026, 12, 8));
      await tester.pump();
      expect(find.textContaining('Fix it by 8 Dec 2026'), findsOneWidget);
      // Google Play gives the phone no dates.
      sub.value = const StoreStatus(Access.allowed, renews: true);
      await tester.pump();
      expect(find.text('Renews every year'), findsOneWidget);
      sub.value = const StoreStatus(Access.allowed, renews: false);
      await tester.pump();
      expect(find.text("Won't renew"), findsOneWidget);
    });
  });

  // The web page's gallery's table, wider than a phone.
  const wideTable = '''| Option | Change | Reconnect | Risk | Effort |
|---|---|--:|---|--:|
| A | Ping every 15 s | ≤ 15 s | More traffic | 1 h |
| B | Replace the old connection on a duplicate | < 1 s | The old tab loses its stream | 3 h |
| C | Resume token | < 1 s | Protocol change | 2 d |''';

  testWidgets('a wide table: its first column held, its edges faded, how many columns are out of sight, and full screen', (tester) async {
    await phone(tester);
    await tester.pumpWidget(frame(CupertinoPageScaffold(child: SafeArea(child: Padding(padding: const EdgeInsets.all(16), child: Markdown(wideTable))))));
    await tester.pump();
    await tester.pump();
    expect(find.text('Full screen'), findsOneWidget, reason: 'wider than the reply');
    final semantics = tester.ensureSemantics();
    await tester.pump();
    expect(deaf(tester), isEmpty, reason: 'a wide table');
    expect(find.byType(ExcludeSemantics), findsWidgets, reason: 'the held column, read once');
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('table_wide_light.png')), skip: !drawsGoldens);
    // Scrolled, the rest pass under the first column.
    await tester.drag(find.text('Ping every 15 s').first, const Offset(-200, 0));
    await tester.pumpAndSettle();
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('table_scrolled_light.png')), skip: !drawsGoldens);
    // A drag begun on the held column scrolls the rest too.
    final before = tester.getTopLeft(find.text('Ping every 15 s').first).dx;
    await tester.drag(find.text('B').last, const Offset(100, 0));
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(find.text('Ping every 15 s').first).dx, greaterThan(before));
    // How many columns are out of sight to the right; tapped, it scrolls
    // to them; at the end, it is gone.
    await tester.drag(find.text('Ping every 15 s').first, const Offset(1000, 0));
    await tester.pumpAndSettle();
    expect(find.text('3 more columns'), findsOneWidget, reason: 'Reconnect, Risk, Effort');
    final reconnect = tester.getTopLeft(find.text('≤ 15 s').first).dx;
    await tester.tap(find.text('3 more columns'));
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(find.text('≤ 15 s').first).dx, lessThan(reconnect));
    expect(find.textContaining('more column'), findsOneWidget, reason: 'fewer, not none yet');
    expect(find.text('3 more columns'), findsNothing);
    final scroll = tester.state<ScrollableState>(find.ancestor(of: find.text('Ping every 15 s').first, matching: find.byType(Scrollable)).first).position;
    scroll.jumpTo(scroll.maxScrollExtent);
    await tester.pump();
    expect(find.textContaining('more column'), findsNothing);
    await tester.tap(find.text('Full screen'));
    await tester.pumpAndSettle();
    expect(find.text('Turn the phone sideways to see more'), findsOneWidget);
    expect(deaf(tester), isEmpty, reason: 'a table full screen');
    await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('table_full_light.png')), skip: !drawsGoldens);
    await tester.tap(find.bySemanticsLabel('Close'));
    await tester.pumpAndSettle();
    expect(find.text('Turn the phone sideways to see more'), findsNothing);
    semantics.dispose();
  });

  testWidgets('a narrow table: nothing held, no full screen', (tester) async {
    await phone(tester);
    await tester.pumpWidget(frame(CupertinoPageScaffold(child: SafeArea(child: Padding(padding: const EdgeInsets.all(16), child: Markdown('| a | b |\n|---|---|\n| 1 | 2 |'))))));
    await tester.pump();
    await tester.pump();
    expect(find.text('Full screen'), findsNothing);
  });

  group('machines asking to join', () {
    // Two hosts asking, the first 2 minutes ago, as the web page's gallery.
    void asking(PircModel model, [int n = 2]) => model.client.onFrame(Frame(pendingHosts: PendingHosts(hosts: [
          PendingHost(publicKey: List.filled(32, 7), label: 'build-box', software: 'pirc-extension/0.1.9', remote: '203.0.113.24:51022', firstSeen: ts(now - 2 * 60000)),
          PendingHost(publicKey: List.filled(32, 9), label: '', software: '', remote: '', firstSeen: ts(now - 50 * 60000)),
        ].take(n))));

    Frame? lastTo(String which) => sent.lastWhere((f) => f.whichBody().name == which, orElse: () => Frame());

    for (final b in Brightness.values) {
      testWidgets('on the list, and the sheet to decide, ${b.name}', (tester) async {
        await phone(tester);
        final model = await fixture(tester);
        asking(model);
        await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:server', 'g:laptop/work'}, settings: () {}), brightness: b, still: true));
        await tester.pump();
        expect(find.text('build-box asks to join'), findsOneWidget);
        expect(find.text('A machine asks to join'), findsOneWidget, reason: 'one that gave no name');
        await expectLater(find.byType(SessionsScreen), matchesGoldenFile(golden('join_requests_${b.name}.png')));
        await tester.tap(find.text('build-box asks to join'));
        await tester.pumpAndSettle();
        expect(find.text('Add this machine?'), findsOneWidget);
        expect(find.text('Asked 2m ago from 203.0.113.24:51022'), findsOneWidget);
        expect(find.text('It runs pirc-extension/0.1.9.'), findsOneWidget);
        await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('approve_${b.name}.png')));
      }, skip: !drawsGoldens, variant: ios);
    }

    testWidgets('approved under a name of its own: the sheet and its line go once the relay says so', (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      asking(model);
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:laptop', 'h:server', 'h:box'})));
      await tester.pump();
      await tester.tap(find.text('build-box asks to join'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(CupertinoTextField).last, '  desk  ');
      await tester.tap(find.text('Approve'));
      await tester.pump();
      final f = lastTo('approveHost')!;
      expect(f.approveHost.publicKey, List.filled(32, 7));
      expect(f.approveHost.label, 'desk');
      expect(find.text('…'), findsOneWidget, reason: 'waiting for the relay');
      model.client.onFrame(Frame(hostDecided: HostDecided(requestId: f.approveHost.requestId)));
      await tester.pump();
      expect(find.text('Add this machine?'), findsOneWidget, reason: 'until the list changes');
      asking(model, 0);
      await tester.pumpAndSettle();
      expect(find.text('Add this machine?'), findsNothing);
      expect(find.text('build-box asks to join'), findsNothing);
    });

    testWidgets('rejected; and a refusal shown, the sheet kept', (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      asking(model);
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:laptop', 'h:server', 'h:box'})));
      await tester.pump();
      await tester.tap(find.text('A machine asks to join'));
      await tester.pumpAndSettle();
      expect(find.text('Asked 50m ago'), findsOneWidget, reason: 'no address given');
      await tester.tap(find.text('Approve'));
      await tester.pump();
      final f = lastTo('approveHost')!;
      expect(f.approveHost.label, '', reason: 'empty keeps the name it asked with');
      model.client.onFrame(Frame(error: Error(requestId: f.approveHost.requestId, code: ErrorCode.ERROR_CODE_INVALID, message: 'no host awaiting approval has that key')));
      await tester.pump();
      await tester.pump();
      expect(find.text('no host awaiting approval has that key'), findsOneWidget);
      expect(find.text('Approve'), findsOneWidget, reason: 'to try again');
      await tester.tap(find.text('Reject'));
      await tester.pump();
      final r = lastTo('rejectHost')!;
      expect(r.rejectHost.publicKey, List.filled(32, 9));
      expect(find.text('no host awaiting approval has that key'), findsNothing);
      model.client.onFrame(Frame(hostDecided: HostDecided(requestId: r.rejectHost.requestId)));
      asking(model, 1);
      await tester.pumpAndSettle();
      expect(find.text('Add this machine?'), findsNothing);
      expect(find.text('A machine asks to join'), findsNothing);
      expect(find.text('build-box asks to join'), findsOneWidget);
    });

    testWidgets('gone while the sheet closes, or with a screen over it: only the sheet goes', (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      asking(model);
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:laptop', 'h:server', 'h:box'})));
      await tester.pump();
      NavigatorState nav() => tester.state<NavigatorState>(find.byType(Navigator).first);
      // Dismissed, and decided elsewhere mid-animation.
      await tester.tap(find.text('build-box asks to join'));
      await tester.pumpAndSettle();
      nav().pop();
      await tester.pump(const Duration(milliseconds: 100));
      asking(model, 0);
      await tester.pumpAndSettle();
      expect(find.byType(SessionsScreen), findsOneWidget, reason: 'the list stays');
      // A screen opened over it, as a notification's chat is.
      asking(model);
      await tester.pump();
      await tester.tap(find.text('build-box asks to join'));
      await tester.pumpAndSettle();
      nav().push(CupertinoPageRoute<void>(builder: (_) => const CupertinoPageScaffold(child: Text('over it'))));
      await tester.pumpAndSettle();
      asking(model, 0);
      await tester.pumpAndSettle();
      expect(find.text('over it'), findsOneWidget, reason: 'what is over it stays');
      nav().pop();
      await tester.pumpAndSettle();
      expect(find.byType(DecideSheet), findsNothing);
      expect(find.byType(SessionsScreen), findsOneWidget);
    });

    testWidgets('decided elsewhere while its sheet is open: it closes', (tester) async {
      await phone(tester);
      final model = await fixture(tester);
      asking(model);
      await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, folded: const {'h:laptop', 'h:server', 'h:box'})));
      await tester.pump();
      await tester.tap(find.text('build-box asks to join'));
      await tester.pumpAndSettle();
      model.client.onFrame(Frame(pendingHosts: PendingHosts(hosts: [PendingHost(publicKey: List.filled(32, 9), firstSeen: ts(now))])));
      await tester.pumpAndSettle();
      expect(find.text('Add this machine?'), findsNothing);
      expect(find.text('A machine asks to join'), findsOneWidget);
    });
  });

  group("the relay's hosts and clients, in Settings", () {
    late List<Frame> out;
    RegisteredKey key(int b, Role role, String label, {bool online = true, bool push = false}) =>
        RegisteredKey(publicKey: List.filled(32, b), role: role, label: label, addedAt: ts(now - 10 * 86400000), online: online, push: push);
    final all = [
      key(1, Role.ROLE_HOST, 'laptop'),
      key(2, Role.ROLE_HOST, 'build-box', online: false),
      key(4, Role.ROLE_CLIENT, 'web'),
      key(3, Role.ROLE_CLIENT, 'iphone', push: true),
      key(5, Role.ROLE_CLIENT, 'pixel', online: false),
    ];

    // Settings for a phone whose key is the 3s, on a relay listing all.
    // With follow, the relay's address above them, as the app shows it.
    Future<PircModel> open(WidgetTester tester, {Brightness brightness = Brightness.light, bool ready = true, bool follow = false}) async {
      out = [];
      var n = 0;
      final model = PircModel(send: (f) {
        out.add(f);
        return true;
      }, newId: () => 'd-${++n}', now: () => now, publicKey: List.filled(32, 3));
      model.client.onState(RelayView(state: ready ? 'ready' : 'offline', reason: ready ? null : 'no network'));
      model.client.onFrame(Frame(keys: Keys(keys: all)));
      final settings = await PhoneSettings.load(store: MemoryKeyStore(), prefs: MemoryPrefs('ws://127.0.0.1:9'));
      settings.relay = 'wss://relay.example:8443';
      await tester.pumpWidget(frame(SettingsScreen(settings: settings, model: model, follow: follow ? (_) async => null : null, leave: follow ? ({phoneOnly = false}) async => null : null), brightness: brightness));
      await tester.pumpAndSettle();
      return model;
    }

    Frame sentOf(String which) => out.lastWhere((f) => f.whichBody().name == which);

    testWidgets("the relay's address, changed: what the relay at the new one said, and the old kept", (tester) async {
      tester.view.physicalSize = const Size(390 * 3, 844 * 3);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);
      final asked = <String>[];
      await tester.pumpWidget(frame(RelayAddressScreen(
        relay: 'wss://relay.example',
        follow: (to) async {
          asked.add(to);
          return "The relay at this address doesn't know this phone. Check that it is the same relay.";
        },
      )));
      expect(find.text('wss://relay.example'), findsOneWidget, reason: 'the address in use, to edit');
      await tester.enterText(find.byType(CupertinoTextField), 'wss://relay.example:8443');
      await tester.tap(find.text('Connect'));
      await tester.pumpAndSettle();
      expect(asked, ['wss://relay.example:8443']);
      expect(find.textContaining("doesn't know this phone"), findsOneWidget);
      await expectLater(find.byType(RelayAddressScreen), matchesGoldenFile(golden('relay_address_light.png')));
    }, skip: !drawsGoldens, variant: both);

    for (final b in Brightness.values) {
      testWidgets('listed, ${b.name}', (tester) async {
        tester.view.physicalSize = const Size(390 * 3, 1100 * 3);
        tester.view.devicePixelRatio = 3;
        addTearDown(tester.view.reset);
        await open(tester, brightness: b, follow: true);
        expect(find.text('This phone'), findsOneWidget, reason: 'first among the clients');
        expect(find.text('Online · Notifications on · key AwMDAwMD…'), findsOneWidget);
        expect(find.text('Offline · key AgICAgIC…'), findsOneWidget);
        await expectLater(find.byType(SettingsScreen), matchesGoldenFile(golden('settings_devices_${b.name}.png')));
      }, skip: !drawsGoldens, variant: ios);
    }

    testWidgets('a host renamed, the sheet closing once the relay has it', (tester) async {
      await phone(tester);
      final model = await open(tester);
      await tester.ensureVisible(find.text('build-box'));
      await tester.tap(find.text('build-box'));
      await tester.pumpAndSettle();
      expect(find.text('This host'), findsOneWidget);
      expect(find.text('Added ${day(now - 10 * 86400000, false)}, 2026'), findsOneWidget);
      await tester.enterText(find.descendant(of: find.byType(DeviceSheet), matching: find.byType(CupertinoTextField)), ' ci-box ');
      await tester.tap(find.text('Save'));
      await tester.pump();
      final f = sentOf('renameKey');
      expect(f.renameKey.publicKey, List.filled(32, 2));
      expect(f.renameKey.label, 'ci-box');
      model.client.onFrame(Frame(keyChanged: KeyChanged(requestId: f.renameKey.requestId)));
      await tester.pumpAndSettle();
      expect(find.byType(DeviceSheet), findsNothing);
    });

    testWidgets('an app removed after Remove? / Back / Remove; a refusal said', (tester) async {
      await phone(tester);
      final model = await open(tester);
      await tester.dragUntilVisible(find.text('pixel'), find.byType(Scrollable).first, const Offset(0, -200));
      await tester.pumpAndSettle();
      await tester.tap(find.text('pixel'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Remove this app'));
      await tester.pumpAndSettle();
      expect(find.text('Remove pixel?'), findsOneWidget);
      expect(find.textContaining('signed out of the relay'), findsOneWidget);
      await tester.tap(find.text('Back'));
      await tester.pumpAndSettle();
      expect(find.text('This app'), findsOneWidget);
      await tester.tap(find.text('Remove this app'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Remove'));
      await tester.pump();
      var f = sentOf('removeKey');
      expect(f.removeKey.publicKey, List.filled(32, 5));
      model.client.onFrame(Frame(error: Error(requestId: f.removeKey.requestId, code: ErrorCode.ERROR_CODE_INVALID, message: 'no such key')));
      await tester.pump();
      await tester.pump();
      expect(find.text('no such key'), findsOneWidget);
      await tester.tap(find.text('Remove'));
      await tester.pump();
      f = sentOf('removeKey');
      model.client.onFrame(Frame(keys: Keys(keys: all.where((k) => k.label != 'pixel'))));
      model.client.onFrame(Frame(keyChanged: KeyChanged(requestId: f.removeKey.requestId)));
      await tester.pumpAndSettle();
      expect(find.byType(DeviceSheet), findsNothing);
      expect(find.text('pixel'), findsNothing);
    });

    testWidgets("this phone's own row renames, and has no Remove", (tester) async {
      await phone(tester);
      await open(tester);
      // The row, under the section of the same name (on Android as written).
      await tester.scrollUntilVisible(find.text('This phone').last, 200);
      await tester.pumpAndSettle();
      await tester.tap(find.text('This phone').last);
      await tester.pumpAndSettle();
      expect(find.descendant(of: find.byType(DeviceSheet), matching: find.text('This phone')), findsOneWidget);
      expect(find.text('Remove this app'), findsNothing);
      expect(tester.widget<CupertinoTextField>(find.descendant(of: find.byType(DeviceSheet), matching: find.byType(CupertinoTextField))).controller!.text, 'iphone');
    });

    testWidgets('a host removed elsewhere while its sheet is open: it closes', (tester) async {
      await phone(tester);
      final model = await open(tester);
      await tester.tap(find.text('laptop'));
      await tester.pumpAndSettle();
      model.client.onFrame(Frame(keys: Keys(keys: all.where((k) => k.label != 'laptop'))));
      await tester.pumpAndSettle();
      expect(find.byType(DeviceSheet), findsNothing);
      expect(find.byType(SettingsScreen), findsOneWidget);
    });

    testWidgets('an app added: a one-time link and its QR code, copied as a secret, until it expires', (tester) async {
      await phone(tester);
      final copied = <(String, int?)>[];
      final secured = <bool>[];
      var clock = now;
      out = [];
      final model = PircModel(send: (f) {
        out.add(f);
        return true;
      }, newId: () => 'i-1', now: () => clock, publicKey: List.filled(32, 3));
      model.client.onState(const RelayView(state: 'ready'));
      model.client.onFrame(Frame(keys: Keys(keys: all)));
      await tester.pumpWidget(frame(InviteSheet(
        model: model,
        relay: 'wss://relay.example:8443',
        role: 'client',
        copy: (text, {expiresAt}) async => copied.add((text, expiresAt)),
        secure: (on) async => secured.add(on),
      )));
      await tester.pump();
      expect(find.text('With a one-time token, valid for 15 minutes'), findsOneWidget);
      await tester.enterText(find.byType(CupertinoTextField), ' ipad ');
      await tester.tap(find.text('Make a token'));
      await tester.pump();
      final f = sentOf('issueToken');
      expect(f.issueToken.role, Role.ROLE_CLIENT);
      expect(f.issueToken.label, 'ipad');
      final expires = now + 15 * 60000;
      model.client.onFrame(Frame(tokenIssued: TokenIssued(requestId: f.issueToken.requestId, token: 'tok+/en=', expiresAt: ts(expires))));
      await tester.pump();
      await tester.pump();
      expect(secured, [true], reason: 'kept out of snapshots while it shows');
      final end = DateTime.fromMillisecondsSinceEpoch(expires);
      expect(find.text('Valid until ${(end.hour + 11) % 12 + 1}:${end.minute.toString().padLeft(2, '0')} ${end.hour < 12 ? 'AM' : 'PM'}, for one app'), findsOneWidget,
          reason: "the phone's 12-hour clock");
      expect(find.byType(QrView), findsOneWidget);
      final link = tester.widget<QrView>(find.byType(QrView)).text;
      expect(find.text(link), findsOneWidget, reason: 'the link beside it');
      final parsed = parseJoinLink(link)!;
      expect((parsed.relay, parsed.token), ('wss://relay.example:8443', 'tok+/en='), reason: 'as the app reads it');
      await expectLater(find.byType(CupertinoApp), matchesGoldenFile(golden('invite_light.png')), skip: !drawsGoldens);
      await tester.tap(find.text('Copy'));
      await tester.pump();
      expect(copied.single, (link, expires), reason: 'gone from the clipboard when it expires');
      expect(find.text('Copied'), findsOneWidget);
      await tester.pump(const Duration(seconds: 2));
      expect(find.text('Copy'), findsOneWidget);
      clock = expires;
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('The token has expired'), findsOneWidget);
      expect(find.byType(QrView), findsNothing);
      expect(find.text(link), findsNothing, reason: 'no longer shown');
      expect(secured, [true, false], reason: 'expired: nothing left to hide');
      await tester.tap(find.text('Done'));
      await tester.pumpAndSettle();
      expect(secured, [true, false]);
    });

    testWidgets('a host added: the /pirc enrol line; a refusal said', (tester) async {
      await phone(tester);
      out = [];
      final model = PircModel(send: (f) {
        out.add(f);
        return true;
      }, newId: () => 'i-2', now: () => now, publicKey: List.filled(32, 3));
      model.client.onState(const RelayView(state: 'ready'));
      final secured = <bool>[];
      await tester.pumpWidget(frame(InviteSheet(model: model, relay: 'wss://relay.example:8443', role: 'host', copy: (_, {expiresAt}) async {}, secure: (on) async => secured.add(on))));
      await tester.pump();
      expect(find.text('Add a host'), findsOneWidget);
      await tester.tap(find.text('Make a token'));
      await tester.pump();
      var f = sentOf('issueToken');
      expect(f.issueToken.role, Role.ROLE_HOST);
      expect(f.issueToken.label, '', reason: 'its own, if left empty');
      model.client.onFrame(Frame(error: Error(requestId: f.issueToken.requestId, code: ErrorCode.ERROR_CODE_INVALID, message: 'label too long')));
      await tester.pump();
      await tester.pump();
      expect(find.text('label too long'), findsOneWidget);
      expect(secured, isEmpty, reason: 'no token, nothing to hide');
      await tester.tap(find.text('Make a token'));
      await tester.pump();
      f = sentOf('issueToken');
      model.client.onFrame(Frame(tokenIssued: TokenIssued(requestId: f.issueToken.requestId, token: 'T0KEN', expiresAt: ts(now + 15 * 60000))));
      await tester.pump();
      await tester.pump();
      expect(find.text('/pirc enrol wss://relay.example:8443 T0KEN'), findsOneWidget);
      expect(find.byType(QrView), findsNothing);
      expect(secured, [true]);
      // Gone while it showed, as on a relock.
      await tester.pumpWidget(const SizedBox());
      expect(secured, [true, false], reason: 'closed while it showed: the screen as it was');
    });

    testWidgets('out of reach of the relay: said so', (tester) async {
      await phone(tester);
      await open(tester, ready: false);
      expect(find.text('Not connected to the relay.'), findsNWidgets(2));
    });
  });

  group('Settings', () {
    const relay = 'ws://127.0.0.1:9';
    late MemoryPrefs prefs;
    late List<String> calls;
    late String permission;
    var resynced = 0;

    // The phone's push, answering as told and noting what it was asked.
    PushPlatform push(WidgetTester tester) {
      const channel = MethodChannel('test/settings-push');
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async {
        calls.add(call.method);
        switch (call.method) {
          case 'permission':
            return permission;
          case 'ask':
            permission = 'granted';
            return true;
        }
        return null;
      });
      addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, null));
      return PushPlatform(channel);
    }

    // Settings for a phone joined with store's key, unlocked, over the list.
    Future<PhoneSettings> open(WidgetTester tester, MemoryKeyStore store, {bool protect = true, Brightness brightness = Brightness.light}) async {
      final keys = await tester.runAsync(() => KeyHolder.create(store, relay, protect: protect));
      final s = await PhoneSettings.load(store: store, prefs: prefs, push: push(tester), resync: () => resynced++);
      s
        ..relay = relay
        ..key = keys!.main;
      await tester.pumpWidget(frame(SettingsScreen(settings: s), brightness: brightness));
      await tester.pumpAndSettle();
      return s;
    }

    Finder switchOf(String label) => find.descendant(of: find.ancestor(of: find.text(label), matching: find.byType(Row)).first, matching: find.byType(Toggle));

    setUp(() {
      prefs = MemoryPrefs(relay);
      calls = [];
      permission = 'granted';
      resynced = 0;
    });

    for (final b in Brightness.values) {
      testWidgets('this phone, ${b.name}', (tester) async {
        await phone(tester);
        await open(tester, MemoryKeyStore(), brightness: b);
        expect(find.text(defaultTargetPlatform == TargetPlatform.android ? 'Lock with face unlock' : 'Lock with Face ID'), findsOneWidget, reason: "each platform's name for it");
        expect(find.text('Ask again after'), findsOneWidget);
        expect(find.text('30 min'), findsOneWidget);
        expect(tester.widget<Toggle>(switchOf('Notifications')).value, isTrue);
        await expectLater(find.byType(SettingsScreen), matchesGoldenFile(golden('settings_${b.name}.png')));
      }, skip: !drawsGoldens, variant: both);
    }

    testWidgets("the lock is named for what the phone asks with: one biometric by its name, both or none as the phone's own unlock", (tester) async {
      final android = defaultTargetPlatform == TargetPlatform.android;
      for (final (kind, name) in [
        ('fingerprint', 'Lock with a fingerprint'),
        ('any', "Lock with the phone's unlock"),
        ('none', android ? "Lock with the phone's unlock" : 'Lock with the passcode'),
      ]) {
        await open(tester, MemoryKeyStore()..biometryKind = kind);
        expect(find.text(name), findsOneWidget, reason: kind);
      }
    }, variant: both);

    testWidgets('the lock turned off asks once and keeps the key unprotected; on again protects it', (tester) async {
      final store = MemoryKeyStore();
      final s = await open(tester, store);
      await tester.tap(switchOf('Lock with face unlock'));
      await tester.pumpAndSettle();
      expect(store.asked, 1);
      expect(store.protected(relay), isFalse);
      expect(await prefs.locks(), isFalse);
      expect(s.lock, isFalse);
      expect(find.text('Off: PiRC opens without asking.'), findsOneWidget);
      expect(find.text('Ask again after'), findsNothing, reason: 'nothing to ask again');
      await tester.tap(switchOf('Lock with face unlock'));
      await tester.pumpAndSettle();
      expect(store.asked, 1, reason: 'locking asks no one on iOS');
      expect(store.protected(relay), isTrue);
      expect(await prefs.locks(), isTrue);
      expect(find.text('Ask again after'), findsOneWidget);
    });

    testWidgets('turning the lock off, declined: it stays on', (tester) async {
      final store = MemoryKeyStore();
      await open(tester, store);
      store.decline = true;
      await tester.tap(switchOf('Lock with face unlock'));
      await tester.pumpAndSettle();
      expect(store.protected(relay), isTrue);
      expect(await prefs.locks(), isTrue);
      expect(tester.widget<Toggle>(switchOf('Lock with face unlock')).value, isTrue);
    });

    testWidgets('turning the lock on with no passcode: it stays off, the key kept, saying why', (tester) async {
      await prefs.setLocks(false);
      final store = _NoPasscode();
      await open(tester, store, protect: false);
      await tester.tap(switchOf('Lock with face unlock'));
      await tester.pumpAndSettle();
      expect(find.text('Set a passcode on this phone to lock PiRC'), findsOneWidget);
      expect(store.protected(relay), isFalse, reason: 'kept again as it was');
      expect(await prefs.locks(), isFalse);
    });

    testWidgets("the licences, with the app's name and version", (tester) async {
      await phone(tester);
      LicenseRegistry.addLicense(() => Stream.value(const LicenseEntryWithLineBreaks(['qr'], 'Copyright 2014, the Dart QR project authors.')));
      final s = await PhoneSettings.load(store: MemoryKeyStore(), prefs: prefs);
      await tester.pumpWidget(frame(SettingsScreen(settings: s, version: () async => '1.0.0 (3)')));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('Licences'));
      await tester.tap(find.text('Licences'));
      await tester.pumpAndSettle();
      expect(find.byType(LicensePage), findsOneWidget);
      expect(find.text('PiRC'), findsWidgets);
      expect(find.text('1.0.0 (3)'), findsOneWidget);
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 200)));
      await tester.pumpAndSettle();
      expect(find.text('qr'), findsOneWidget, reason: "a package's licence listed");
    });

    testWidgets('how long it holds is chosen and kept', (tester) async {
      await phone(tester);
      final s = await open(tester, MemoryKeyStore());
      await tester.tap(find.text('5 min'));
      await tester.pump();
      expect(s.hold, const Duration(minutes: 5));
      expect(await prefs.hold(), const Duration(minutes: 5));
      await tester.tap(find.text('Every time'));
      await tester.pump();
      expect(await prefs.hold(), Duration.zero);
    });

    testWidgets('notifications turned off here are unregistered at the relay; on again, registered', (tester) async {
      await open(tester, MemoryKeyStore());
      await tester.tap(switchOf('Notifications'));
      await tester.pumpAndSettle();
      expect(await prefs.notifies(), isFalse);
      expect(resynced, 1);
      await tester.tap(switchOf('Notifications'));
      await tester.pumpAndSettle();
      expect(await prefs.notifies(), isTrue);
      expect(resynced, 2);
      expect(calls, isNot(contains('ask')), reason: 'already allowed');
    });

    testWidgets('notifications never asked for: turning them on asks the phone', (tester) async {
      permission = 'undetermined';
      await open(tester, MemoryKeyStore());
      expect(tester.widget<Toggle>(switchOf('Notifications')).value, isFalse);
      expect(find.text('When a turn ends or an agent asks.'), findsOneWidget, reason: 'not refused, only not yet asked');
      expect(find.text("Open the phone's Settings"), findsNothing);
      await tester.tap(switchOf('Notifications'));
      await tester.pumpAndSettle();
      expect(calls, contains('ask'));
      expect(tester.widget<Toggle>(switchOf('Notifications')).value, isTrue);
      expect(resynced, 1);
    });

    testWidgets("notifications refused by the phone: said so, with the way to its Settings", (tester) async {
      permission = 'denied';
      await open(tester, MemoryKeyStore());
      expect(tester.widget<Toggle>(switchOf('Notifications')).value, isFalse);
      expect(tester.widget<Toggle>(switchOf('Notifications')).onChanged, isNull, reason: 'turned on only there');
      expect(find.text("Off for PiRC in the phone's Settings."), findsOneWidget);
      await tester.tap(find.text("Open the phone's Settings"));
      await tester.pump();
      expect(calls, contains('settings'));
      // Allowed there, and back.
      permission = 'granted';
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(tester.widget<Toggle>(switchOf('Notifications')).value, isTrue);
      expect(find.text("Open the phone's Settings"), findsNothing);
    });

    // The app with a protected key, asking "every time"; open on its list.
    Future<MemoryKeyStore> app(WidgetTester tester) async {
      final store = MemoryKeyStore();
      await tester.runAsync(() => KeyHolder.create(store, relay, protect: true));
      await prefs.setHold(Duration.zero);
      await tester.pumpWidget(PircApp(store: store, prefs: prefs, fontFamily: font));
      for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump();
      }
      expect(find.byType(SessionsScreen), findsOneWidget);
      return store;
    }

    Future<void> away(WidgetTester tester) async {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      for (var i = 0; i < 3; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump();
      }
    }

    // Settings opened from the app's list, and the background it draws.
    Future<void> openSettings(WidgetTester tester) async {
      await tester.tap(find.bySemanticsLabel('Settings'));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('Light or dark'));
      await tester.pumpAndSettle();
    }

    Color background(WidgetTester tester) => tester.widget<CupertinoPageScaffold>(find.descendant(of: find.byType(SettingsScreen), matching: find.byType(CupertinoPageScaffold)).first).backgroundColor!;

    testWidgets('Dark chosen on a light phone draws the app dark, status bar too, and is kept', (tester) async {
      final store = await app(tester);
      await openSettings(tester);
      expect(background(tester), Look.light.page, reason: "the phone's, to begin with");
      expect(tester.getSemantics(find.bySemanticsLabel('System')), isSemantics(hasTapAction: true, isButton: true, isSelected: true));
      await tester.tap(find.text('Dark'));
      await tester.pumpAndSettle();
      expect(background(tester), Look.dark.page);
      expect(MediaQuery.platformBrightnessOf(tester.element(find.byType(SettingsScreen))), Brightness.dark, reason: 'what every screen below reads');
      expect(tester.getSemantics(find.bySemanticsLabel('Dark')), isSemantics(hasTapAction: true, isButton: true, isSelected: true));
      expect(tester.getSemantics(find.bySemanticsLabel('System')), isSemantics(hasTapAction: true, isButton: true, isSelected: false));
      expect(SystemChrome.latestStyle?.statusBarBrightness, Brightness.dark);
      expect(SystemChrome.latestStyle?.statusBarIconBrightness, Brightness.light);
      expect(await prefs.scheme(), Scheme.dark);
      // Opened again: dark from the start.
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(PircApp(store: store, prefs: prefs, fontFamily: font));
      await tester.pump();
      expect(Look.of(tester.element(find.byType(CupertinoPageScaffold).first)).page, Look.dark.page);
      for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump();
      }
      expect(Look.of(tester.element(find.byType(SessionsScreen))).page, Look.dark.page);
      // Dark too while the rest is still loading, as the store is asked.
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(PircApp(store: store, prefs: prefs, fontFamily: font, hosted: 'ws://127.0.0.1:1', storefront: () => Completer<String?>().future));
      await tester.pump();
      expect(find.byType(SessionsScreen), findsNothing, reason: 'still loading');
      expect(tester.widget<CupertinoPageScaffold>(find.byType(CupertinoPageScaffold)).backgroundColor, Look.dark.page);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    }, variant: both);

    testWidgets('Context and cost in the list turned on in Settings, and kept', (tester) async {
      addTearDown(() => spendShown.value = false);
      final store = await app(tester);
      await openSettings(tester);
      final toggle = find.descendant(of: find.ancestor(of: find.text('Context and cost in the list'), matching: find.byType(Row)).first, matching: find.byType(Toggle));
      expect(tester.widget<Toggle>(toggle).value, isFalse, reason: 'off, the default');
      expect(find.text("Off: in the chat, under the session's name."), findsOneWidget);
      await tester.tap(toggle);
      await tester.pumpAndSettle();
      expect(tester.widget<Toggle>(toggle).value, isTrue);
      expect(spendShown.value, isTrue);
      expect(await prefs.spends(), isTrue);
      // Opened again: on from the start.
      spendShown.value = false;
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(PircApp(store: store, prefs: prefs, fontFamily: font));
      for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump();
      }
      expect(spendShown.value, isTrue);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets('Show thinking turned on in Settings, and kept', (tester) async {
      addTearDown(() => thinkingOpen.value = false);
      final store = await app(tester);
      await openSettings(tester);
      final toggle = find.descendant(of: find.ancestor(of: find.text('Show thinking'), matching: find.byType(Row)).first, matching: find.byType(Toggle));
      expect(tester.widget<Toggle>(toggle).value, isFalse, reason: 'off, the default');
      expect(find.text('Off: folded under Thinking.'), findsOneWidget);
      await tester.tap(toggle);
      await tester.pumpAndSettle();
      expect(tester.widget<Toggle>(toggle).value, isTrue);
      expect(find.text('Open on every reply.'), findsOneWidget);
      expect(thinkingOpen.value, isTrue);
      expect(await prefs.thinksOpen(), isTrue);
      // Opened again: on from the start.
      thinkingOpen.value = false;
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(PircApp(store: store, prefs: prefs, fontFamily: font));
      for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump();
      }
      expect(thinkingOpen.value, isTrue);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    });

    testWidgets('Light chosen on a dark phone draws light; System follows the phone as it changes', (tester) async {
      tester.platformDispatcher.platformBrightnessTestValue = Brightness.dark;
      addTearDown(tester.platformDispatcher.clearPlatformBrightnessTestValue);
      await prefs.setScheme(Scheme.light);
      await app(tester);
      await openSettings(tester);
      expect(background(tester), Look.light.page);
      expect(SystemChrome.latestStyle?.statusBarIconBrightness, Brightness.dark);
      await tester.tap(find.text('System'));
      await tester.pumpAndSettle();
      expect(background(tester), Look.dark.page, reason: "the phone's dark");
      expect(await prefs.scheme(), Scheme.system);
      tester.platformDispatcher.platformBrightnessTestValue = Brightness.light;
      await tester.pumpAndSettle();
      expect(background(tester), Look.light.page, reason: 'the phone turned light');
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(minutes: 31));
    }, variant: both);

    testWidgets('the app locks again after its hold, and unlocks as on opening', (tester) async {
      final store = await app(tester);
      expect(store.asked, 1);
      await tester.tap(find.bySemanticsLabel('Settings'));
      await tester.pumpAndSettle();
      expect(find.byType(SettingsScreen), findsOneWidget);
      store.decline = true;
      await away(tester);
      await tester.pumpAndSettle();
      expect(find.text('PiRC is locked'), findsOneWidget);
      expect(find.byType(SettingsScreen), findsNothing, reason: 'what was open goes with the key');
      store.decline = false;
      await tester.tap(find.text('Unlock'));
      for (var i = 0; i < 3; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump();
      }
      expect(find.byType(SessionsScreen), findsOneWidget);
      expect(store.asked, 3);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a trip to the photo picker is not leaving; with the lock off, nothing locks', (tester) async {
      final store = await app(tester);
      await goingOutside(() => away(tester));
      expect(find.byType(SessionsScreen), findsOneWidget);
      expect(store.asked, 1);
      await prefs.setLocks(false);
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(PircApp(store: store, prefs: prefs, fontFamily: font));
      for (var i = 0; i < 5 && find.byType(SessionsScreen).evaluate().isEmpty; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump();
      }
      final asked = store.asked;
      await away(tester);
      expect(find.byType(SessionsScreen), findsOneWidget);
      expect(store.asked, asked);
      await tester.pumpWidget(const SizedBox());
    });
  });

  test(goldensSkip, () {}, skip: drawsGoldens ? 'golden images drawn here' : goldensSkip);
}

// A phone with no passcode, which keeps no key protected.
class _NoPasscode extends MemoryKeyStore {
  @override
  Future<void> store(String relay, KeyKind kind, Uint8List seed, {required bool protect}) async {
    if (protect) throw const KeyUnavailable('Set a passcode on this phone to lock PiRC');
    await super.store(relay, kind, seed, protect: protect);
  }
}

// The phone's photo picker, handing over the pictures given.
class _Picker extends ImagePickerPlatform {
  _Picker(this.pictures);
  final List<Uint8List> pictures;
  MultiImagePickerOptions? asked;
  ({ImageSource source, ImagePickerOptions options})? took;
  // The camera refused, as by the phone's settings.
  bool refuse = false;

  @override
  Future<XFile?> getImageFromSource({required ImageSource source, ImagePickerOptions options = const ImagePickerOptions()}) async {
    took = (source: source, options: options);
    if (refuse) throw PlatformException(code: 'camera_access_denied', message: 'The user did not allow camera access.');
    return XFile.fromData(pictures.first);
  }

  @override
  Future<List<XFile>> getMultiImageWithOptions({MultiImagePickerOptions options = const MultiImagePickerOptions()}) async {
    asked = options;
    return [for (final p in pictures) XFile.fromData(p)];
  }
}

// A store that answers as the test sets it, and tells of a change when
// asked.
class FakeStore implements Store {
  FakeStore(this.now, [this._product]);

  StoreStatus now;
  final StoreProduct? _product;
  Bought bought = Bought.bought;
  // What status throws instead of answering, as Play may.
  Object? fails;
  void Function()? onBuy;
  // Buying answers only when this does, if ever, as StoreKit's purchase
  // did once on TestFlight after asking for the password twice.
  Completer<Bought>? answer;
  var buys = 0;
  final _changed = StreamController<void>.broadcast();

  void change() => _changed.add(null);

  @override
  Stream<void> get changed => _changed.stream;
  @override
  Future<StoreStatus> status() async => fails == null ? now : throw fails!;
  @override
  Future<StoreProduct?> product({String offer = ''}) async => _product;
  @override
  Future<void> redeem(String code) async {}

  @override
  Future<Bought> buy({String offer = ''}) async {
    buys++;
    onBuy?.call();
    return answer?.future ?? bought;
  }

  @override
  Future<void> restore() async {}
  @override
  Future<void> manage() async {}
}

// A key store whose main key comes only when the test answers, as Face ID
// does when the person looks.
class SlowKeyStore extends MemoryKeyStore {
  Completer<void>? waiting;

  void answer() {
    waiting?.complete();
    waiting = null;
  }

  @override
  Future<Uint8List?> load(String relay, KeyKind kind, {String reason = ''}) async {
    if (kind == KeyKind.main) await (waiting = Completer<void>()).future;
    return super.load(relay, kind, reason: reason);
  }
}

void _agentsKept() {
  test("a session's agent is kept on the phone: its mark shows before its computer says it again, and none before it is known", () async {
    final kept = MemoryValues();
    Future<PircModel> start() async {
      final m = PircModel(send: (_) => true, agentsKept: kept, unsaidAgent: null);
      await m.restore();
      m.client.onState(const RelayView(state: 'ready'));
      m.client.onFrame(Frame(sessionList: SessionList(sessions: [entry('i1', 'laptop', SessionAnnouncement(name: 'release'))])));
      return m;
    }

    final first = await start();
    expect(first.sessions.single.agent, isNull, reason: 'not known yet: no mark, not pi');
    first.client.modelAgent(first.client.refOf(first.sessions.single.id)!, 'claude-code', 'Claude Code');
    expect(first.sessions.single.agent, 'claude-code');

    final again = await start();
    expect(again.sessions.single.agent, 'claude-code', reason: 'kept from the last start');
    expect(again.sessions.single.agentName, 'Claude Code');
  });
}
