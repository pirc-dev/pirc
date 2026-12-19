// A conversation followed by its session ID, not its process: quit and
// resumed on the computer (claude --resume, pi --session), it comes back
// in a new process, and a chat open on it, and its row, go with it.
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/core/protocol.dart';
import 'package:pirc/ui/chat_screen.dart';
import 'screens_test.dart' as t;

SessionEntry _as(String instance, String session, {int? startedAt}) => SessionEntry(
      session: SessionRef(hostKey: t.hostKey, sessionId: session, instanceId: instance),
      hostLabel: 'laptop',
      payload: SessionAnnouncement(cwd: '/home/me/src/api', hostname: 'laptop.local', firstPrompt: 'fix the flaky tests', startedAt: startedAt == null ? null : t.ts(startedAt)).writeToBuffer(),
    );

void main() {
  setUpAll(t.loadFonts);

  testWidgets('quit and resumed in a new process, however much later: the open chat follows it, and the list has one row for it', (tester) async {
    await t.phone(tester);
    final model = await t.fixture(tester);
    final opened = <String>[];
    await tester.pumpWidget(t.frame(ChatScreen(model: model, id: '0101010101010101-i2', open: opened.add)));
    await tester.pump();
    model.client.onFrame(Frame(sessionEnded: SessionEnded(session: SessionRef(hostKey: t.hostKey, sessionId: 's-i2', instanceId: 'i2'))));
    await tester.pump(const Duration(minutes: 30));
    await tester.pump();
    expect(find.text('This session has ended'), findsOneWidget, reason: 'nothing runs it meanwhile');
    expect(opened, isEmpty);
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: _as('i9', 's-i2'))));
    await tester.pump(const Duration(seconds: 10));
    await tester.pump();
    expect(opened, ['0101010101010101-i9']);
    expect(model.sessions.where((s) => s.sessionId == 's-i2').map((s) => s.id), ['0101010101010101-i9']);
    // The history asked of the new process: its deadline passes.
    await tester.pump(const Duration(minutes: 1));
  });

  testWidgets('the same conversation in two processes at once: one row, the newer, and the chat goes to it', (tester) async {
    await t.phone(tester);
    final model = await t.fixture(tester);
    final opened = <String>[];
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: _as('i2', 's-i2', startedAt: 1000))));
    await tester.pumpWidget(t.frame(ChatScreen(model: model, id: '0101010101010101-i2', open: opened.add)));
    await tester.pump();
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: _as('i9', 's-i2', startedAt: 2000))));
    await tester.pump(const Duration(seconds: 10));
    await tester.pump();
    expect(opened, ['0101010101010101-i9']);
    expect(model.sessions.where((s) => s.sessionId == 's-i2').map((s) => s.id), ['0101010101010101-i9']);
    // The history asked of the new process: its deadline passes.
    await tester.pump(const Duration(minutes: 1));
  });

  testWidgets('another conversation in the same folder is not followed', (tester) async {
    await t.phone(tester);
    final model = await t.fixture(tester);
    final opened = <String>[];
    await tester.pumpWidget(t.frame(ChatScreen(model: model, id: '0101010101010101-i2', open: opened.add)));
    await tester.pump();
    model.client.onFrame(Frame(sessionEnded: SessionEnded(session: SessionRef(hostKey: t.hostKey, sessionId: 's-i2', instanceId: 'i2'))));
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: _as('i9', 's-new'))));
    await tester.pump(const Duration(seconds: 10));
    await tester.pump();
    expect(opened, isEmpty);
    expect(find.text('This session has ended'), findsOneWidget);
    // The history asked of the new process: its deadline passes.
    await tester.pump(const Duration(minutes: 1));
  });
}
