// A conversation followed by its session ID, not its process: quit and
// resumed on the computer (claude --resume, pi --session), it comes back
// in a new process, and a chat open on it, and its row, go with it.
import 'package:flutter/cupertino.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/app/drafts.dart';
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

  testWidgets('cleared, with another process taking its place: the open chat follows the session that replaced it', (tester) async {
    await t.phone(tester);
    final model = await t.fixture(tester);
    final opened = <String>[];
    await tester.pumpWidget(t.frame(ChatScreen(model: model, id: '0101010101010101-i2', open: opened.add)));
    await tester.pump();
    model.client.onFrame(Frame(sessionEnded: SessionEnded(session: SessionRef(hostKey: t.hostKey, sessionId: 's-i2', instanceId: 'i2'))));
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: _as('i5', 's-new'))));
    await tester.pump(const Duration(seconds: 10));
    await tester.pump();
    expect(opened, isEmpty, reason: 'another conversation, not yet said to replace it');
    model.client.modelReplaces(SessionRef(hostKey: t.hostKey, sessionId: 's-new', instanceId: 'i5'), 'i2');
    await tester.pump();
    await tester.pump();
    expect(opened, ['0101010101010101-i5']);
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

  testWidgets('resumed in a new process, the session keeps its unread mark and its draft', (tester) async {
    await t.phone(tester);
    final model = await t.fixture(tester);
    final drafts = MemoryDrafts();
    await tester.pumpWidget(t.frame(ChatScreen(model: model, id: '0101010101010101-i3', drafts: drafts, open: (_) {})));
    await tester.pump();
    await tester.enterText(find.byType(CupertinoTextField), 'and the README');
    await tester.pump(const Duration(milliseconds: 500));
    await tester.pumpWidget(const SizedBox());
    model.markUnread('0101010101010101-i3');
    model.client.onFrame(Frame(sessionEnded: SessionEnded(session: SessionRef(hostKey: t.hostKey, sessionId: 's-i3', instanceId: 'i3'))));
    await tester.pump(const Duration(seconds: 10));
    model.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: _as('i9', 's-i3'))));
    await tester.pump(const Duration(seconds: 10));
    expect(model.news, contains('0101010101010101-i9'), reason: 'still unread');
    await tester.pumpWidget(t.frame(ChatScreen(model: model, id: '0101010101010101-i9', drafts: drafts, open: (_) {})));
    await tester.pump();
    expect(find.text('and the README'), findsOneWidget, reason: 'its draft, back in the box');
    expect(model.news, isNot(contains('0101010101010101-i9')), reason: 'opened: read');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 1));
  });
}
