// A v2 session's state as the chat screen's items (lib/hosted/model_chat.dart):
// the path from the leaf, a call with its result or its output so far, a
// result alone, the reply being written last, images kept, and today's
// request ID from the prompt's key.
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/view.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart';
import 'package:pirc/hosted/model_chat.dart';

void main() {
  final put = <String>[];
  String keep(String mime, Uint8List data) {
    put.add('$mime ${data.length}');
    return 'k${put.length}';
  }

  test('the path as items: user, a call paired with its result, a running call with its output, a result alone, the live reply last', () {
    final s = SessionState(
      leaf: 'c4',
      entries: [
        Entry(id: 'x0', result: ToolResult(callId: 'gone', status: 3, output: 'alone')),
        Entry(id: 'u1', parent: 'x0', at: Int64(5), user: UserMessage(text: 'hi', idempotencyKey: '${v1Key}r9', attachments: [
          Attachment(name: 'a.png', mediaType: 'image/png', inline: [1, 2, 3]),
          Attachment(name: 'notes.txt', mediaType: 'text/plain', size: Int64(40), ref: 'f1'),
        ])),
        Entry(id: 'a1', parent: 'u1', agent: AgentMessage(blocks: [AgentMessage_Block(kind: 2, text: 'hmm'), AgentMessage_Block(kind: 1, text: 'ok')], stopReason: 2, model: 'anthropic/opus')),
        Entry(id: 'c2', parent: 'a1', call: ToolCall(name: 'Bash', input: '{"command":"ls"}')),
        Entry(id: 'x2', parent: 'c2', result: ToolResult(callId: 'c2', status: 4, output: 'nope', exitCode: 2, changes: [FileChange(patch: '@@ -1 +1 @@')])),
        Entry(id: 'c4', parent: 'x2', call: ToolCall(name: 'Read', input: '{}')),
      ],
      live: Live(tools: {'c4': LiveTool(status: 2, output: 'reading')}.entries, replies: [Entry(id: 'r5', agent: AgentMessage(blocks: [AgentMessage_Block(kind: 1, text: 'so far')]))]),
    );
    final chat = chatOf(s, keep);
    expect(chat.truncated, isFalse);
    expect([for (final it in chat.items) it.id], ['gone', 'e-u1', 'e-a1', 'c2', 'c4', 'r5']);

    final alone = chat.items[0] as ToolItem;
    expect(alone.result!.text, 'alone');
    expect(alone.result!.isError, isFalse);

    final u = chat.items[1] as UserItem;
    expect(u.requestId, 'r9');
    expect(u.at, 5);
    expect(u.images.single.key, 'k1');
    expect(put, ['image/png 3']);
    expect(u.attachments.single.name, 'notes.txt');

    final a = chat.items[2] as AssistantItem;
    expect([for (final b in a.blocks) b.kind], ['thinking', 'text']);
    expect(a.stop, 'tool_use');
    expect(a.model!.provider, 'anthropic');
    expect(a.streaming, isFalse);

    final done = chat.items[3] as ToolItem;
    expect(done.name, 'Bash');
    expect(done.result!.isError, isTrue);
    expect(done.result!.exitCode, 2);
    expect(done.result!.diff, '@@ -1 +1 @@');
    expect(done.progress, isNull);

    final running = chat.items[4] as ToolItem;
    expect(running.result, isNull);
    expect(running.progress, 'reading');

    final live = chat.items[5] as AssistantItem;
    expect(live.streaming, isTrue);
    expect(live.entryId, isNull);
    expect(live.blocks.single.text, 'so far');
  });

  test('the notices the agent showed are in the conversation at the moment shown; one with no time is left out', () {
    final s = SessionState(
      leaf: 'u2',
      entries: [
        Entry(id: 'u1', at: Int64(1000), user: UserMessage(text: 'one')),
        Entry(id: 'u2', parent: 'u1', at: Int64(3000), user: UserMessage(text: 'two')),
      ],
      panels: Panels(notices: [
        PanelNotice(id: 'n1', severity: 2, text: 'forum: 3 members', at: Int64(2000)),
        PanelNotice(id: 'bare', severity: 1, text: 'no time'),
      ]),
    );
    final items = chatOf(s, keep).items;
    expect(items.map((i) => i.id), ['e-u1', 'n-n1', 'e-u2']);
    final n = items[1] as NotificationItem;
    expect([n.level, n.text, n.at], ['warning', 'forum: 3 members', 2000]);
  });

  test("a user message no person sent is a quiet line, not the user's", () {
    final s = SessionState(leaf: 'e2', entries: [
      Entry(id: 'e1', user: UserMessage(text: 'hi', from: 2)),
      Entry(id: 'e2', parent: 'e1', user: UserMessage(text: 'Task done: the build passed', from: 3)),
    ]);
    final items = chatOf(s, (_, _) => 'k').items;
    expect(items[0], isA<UserItem>());
    expect(items[1], isA<NotificationItem>().having((x) => x.text, 'text', 'Task done: the build passed').having((x) => x.level, 'level', 'info'));
  });

  test('what runs beside the session: its own children running or failed, and subagents ended, not other tasks ended or a child\'s', () {
    final s = SessionState(leaf: 'e1', entries: [Entry(id: 'e1', user: UserMessage(text: 'hi'))], children: [
      Child(id: 'b1', kind: 3, title: 'npm test', state: State(status: 2), canStop: true, startedAt: Int64(1797000000000)),
      Child(id: 'b2', kind: 3, title: 'build', state: State(status: 1, stopReason: 3)),
      Child(id: 'b3', kind: 3, title: 'lint', state: State(status: 1, stopReason: 1)),
      Child(id: 'a2', parentId: 'a1', kind: 1, title: 'nested', state: State(status: 2)),
      Child(id: 'a3', kind: 1, title: 'scout', state: State(status: 1, stopReason: 1)),
    ]);
    final c = chatOf(s, (_, _) => 'k').children;
    expect([for (final x in c) '${x.id} ${x.running} ${x.failed} ${x.canStop} ${x.startedAt}'], ['b1 true false true 1797000000000', 'b2 false true false 0', 'a3 false false false 0']);
  });

  test('a path that reaches back past what is held is truncated', () {
    final s = SessionState(leaf: 'e2', entries: [Entry(id: 'e2', parent: 'e1', user: UserMessage(text: 'two'))]);
    expect(chatOf(s, keep).truncated, isTrue);
  });

  test('an entry of a kind this app does not know shows by its fallback text, or not at all', () {
    final s = SessionState(leaf: 'n2', entries: [Entry(id: 'n1', title: 'Plan', text: 'step one'), Entry(id: 'n2', parent: 'n1')]);
    final items = chatOf(s, keep).items;
    expect(items, hasLength(1));
    expect((items.single as ExtensionItem).type, 'Plan');
    expect((items.single as ExtensionItem).text, 'step one');
  });
}
