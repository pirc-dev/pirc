// Today's requests from the screens carried out on v2
// (lib/hosted/model_requests.dart), against a link whose frames are as
// pircd sends them: each becomes the command derive.ts's translate() makes,
// and the command's reply today's.
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/attachments.dart';
import 'package:pirc/core/protocol.dart' as v1;
import 'package:pirc/core/question_text.dart';
import 'package:pirc/gen/pirc/v2alpha1/channel.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/computer.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart';
import 'package:pirc/hosted/model_link.dart';
import 'package:pirc/hosted/model_requests.dart';

class _Channel implements V2Channel {
  final sent = <ClientFrame>[];
  @override
  bool sendV2(Uint8List frame) {
    sent.add(ClientFrame.fromBuffer(frame));
    return true;
  }

  @override
  void fault(String why) {}
}

final ref = SessionRef(instance: 'pi-a', session: 's1');

void main() {
  late _Channel ch;
  late ModelLink link;
  late ModelRequests req;
  void host(HostFrame f) => link.receive(f.writeToBuffer());

  // Today's request handled; the command it sent, answered with [reply].
  Future<(SessionCommand?, v1.SessionMessage?)> ask(v1.SessionMessage m, [SessionReply? reply]) async {
    final before = ch.sent.length;
    final got = req.handle('pi-a', 's1', m);
    // Uploads and the prompt go one after another, each once answered.
    SessionCommand? cmd;
    var seen = before;
    for (var i = 0; i < 20; i++) {
      await Future<void>.delayed(Duration.zero);
      for (; seen < ch.sent.length; seen++) {
        final f = ch.sent[seen];
        if (!f.hasSend() || !f.send.hasCommand()) continue;
        cmd = f.send.command;
        host(HostFrame(reply: Reply(clientSeq: f.send.clientSeq, command: cmd.hasUpload() ? SessionReply(accepted: Accepted()) : reply ?? SessionReply(accepted: Accepted()))));
      }
    }
    return (cmd, await got);
  }

  setUp(() {
    ch = _Channel();
    link = ModelLink(ch);
    req = ModelRequests(link);
    link.watch('pi-a', 's1');
    host(HostFrame(
      snapshot: Snapshot(
        ref: ref,
        epoch: 'e1',
        seq: Int64(1),
        state: SessionState(
          requests: [
            Request(id: 'q1', revision: 2, title: 'Run make?', permission: Permission(options: [
              Option(id: 'here', label: 'At the computer', atComputer: true),
              Option(id: 'yes', label: 'Yes'),
              Option(id: 'no', label: 'No', takesReply: true),
            ])),
            Request(id: 'q2', revision: 1, form: Form(questions: [Form_Question(id: 'f1', kind: 3, text: 'Sure?')])),
            Request(id: 'q3', revision: 1, atComputer: true, title: 'In the terminal'),
          ],
          settings: Settings(settings: [
            Setting(id: 'model', category: 1, scope: 1, current: 'a/one', values: [SettingValue(id: 'a/one', label: 'One'), SettingValue(id: 'a/two', label: 'Two')]),
            Setting(id: 'effort', category: 2, scope: 1, current: 'low', values: [SettingValue(id: 'low'), SettingValue(id: 'high')]),
          ]),
          actions: Actions(actions: [Action(id: 'stop', available: true), Action(id: 'compact', available: false, unavailableReason: 'nothing to compact'), Action(id: 'reload', available: true, takes: [2])]),
          commands: Commands(commands: [
            Command(name: 'review', kind: 2),
            Command(name: 'reload', description: 'Reload', action: 'reload', kind: 1),
            Command(name: 'login', atComputer: true, kind: 1),
            Command(name: 'model', setting: 'model', argumentHint: '<model>', kind: 1),
          ]),
        ),
      ),
    ));
  });

  test("a permission's card: the agent's words, the command as code under its subject, what the call is for under it, the folder", () {
    final q = questionOf(Request(id: 'p1', revision: 1, title: 'Bash', text: 'Claude wants to run a command', permission: Permission(subject: 1, target: 'pkill -f demo', reason: 'Stop the demo processes', folder: '~/src/api', options: [Option(id: 'yes', label: 'Yes'), Option(id: 'no', label: 'No')])));
    expect(q.kind, 'select');
    expect(q.options, ['Yes', 'No']);
    final blocks = questionBlocks(q.message!);
    expect(blocks.whereType<QuestionText>().map((b) => b.text), ['Claude wants to run a command', 'Stop the demo processes', 'in ~/src/api']);
    final code = blocks.whereType<QuestionCode>().single;
    expect([code.label, code.code], ['Command', 'pkill -f demo']);
    // Without a reason, none.
    final bare = questionOf(Request(id: 'p2', revision: 1, title: 'Bash', permission: Permission(subject: 1, target: 'ls', options: [Option(id: 'yes', label: 'Yes')])));
    expect(questionBlocks(bare.message!).whereType<QuestionText>(), isEmpty);
  });

  test('an answer by the option\'s place among those the phone may choose; a note with an option that takes a reply is that reply', () async {
    var (cmd, r) = await ask(v1.SessionMessage(answer: v1.Answer(requestId: 'a1', questionId: 'q1#2', option: 0)));
    expect(cmd!.answer.optionId, 'yes', reason: 'the option at the computer is not counted');
    expect(cmd.answer.revision, 2);
    expect(cmd.idempotencyKey, 'v1:a1');
    expect(r!.hasAccepted(), isTrue);

    (cmd, r) = await ask(v1.SessionMessage(answer: v1.Answer(requestId: 'a2', questionId: 'q1#2', option: 1, note: 'use ninja')));
    expect(cmd!.answer.optionId, 'no');
    expect(cmd.answer.reply, 'use ninja');

    (cmd, r) = await ask(v1.SessionMessage(answer: v1.Answer(requestId: 'a3', questionId: 'q2#1', confirmed: true)));
    expect(cmd!.answer.fields.single.questionId, 'f1');
    expect(cmd.answer.fields.single.text, 'yes');
  });

  test('an answer that cannot be carried out is refused here, as today\'s errors', () async {
    Future<v1.SessionMessage?> refused(v1.Answer a) async {
      final (cmd, r) = await ask(v1.SessionMessage(answer: a));
      expect(cmd, isNull, reason: 'nothing sent');
      return r;
    }

    expect((await refused(v1.Answer(requestId: 'b1', questionId: 'q9#1', option: 0)))!.error.code, v1.ErrorCode.ERROR_CODE_CONFLICT);
    expect((await refused(v1.Answer(requestId: 'b2', questionId: 'q1#1', option: 0)))!.error.message, 'the question changed');
    expect((await refused(v1.Answer(requestId: 'b3', questionId: 'q1#2', option: 5)))!.error.message, 'no such option');
    expect((await refused(v1.Answer(requestId: 'b4', questionId: 'q3#1', option: 0)))!.error.message, 'this question is answered at the computer');
  });

  test('a model and a thinking level as settings; a stop as the action; one not available refused with its reason; a rejection as today\'s error', () async {
    var (cmd, r) = await ask(v1.SessionMessage(setModel: v1.SetModel(requestId: 'm1', model: v1.Model(provider: 'a', id: 'two'))));
    expect(cmd!.setSetting.id, 'model');
    expect(cmd.setSetting.value, 'a/two');

    (cmd, r) = await ask(v1.SessionMessage(setThinkingLevel: v1.SetThinkingLevel(requestId: 'm2', level: v1.ThinkingLevel.THINKING_LEVEL_HIGH)));
    expect(cmd!.setSetting.value, 'high');

    (cmd, r) = await ask(v1.SessionMessage(abort: v1.Abort(requestId: 'm3')), SessionReply(rejection: Rejection(code: 2, message: 'busy')));
    expect(cmd!.action.id, 'stop');
    expect(r!.error.code, v1.ErrorCode.ERROR_CODE_BUSY);

    (cmd, r) = await ask(v1.SessionMessage(compact: v1.Compact(requestId: 'm4')));
    expect(cmd, isNull);
    expect(r!.error.message, 'nothing to compact');

    (cmd, r) = await ask(v1.SessionMessage(listModels: v1.ListModels(requestId: 'm5')));
    expect(cmd, isNull);
    expect([for (final m in r!.models.models) m.model.id], ['one', 'two']);
    expect(r.models.current.model.name, 'One');
  });

  test('a prompt: its file\'s pieces and its pictures sent ahead, its text as typed, "/name args" too (the session resolves it), today\'s request ID in its key', () async {
    final data = Uint8List.fromList(List.generate(10, (i) => i));
    expect(await req.handle('pi-a', 's1', v1.SessionMessage(attachmentChunk: v1.AttachmentChunk(id: 'f1', offset: Int64.ZERO, data: data.sublist(0, 6)))), isNull);
    expect(await req.handle('pi-a', 's1', v1.SessionMessage(attachmentChunk: v1.AttachmentChunk(id: 'f1', offset: Int64(6), data: data.sublist(6)))), isNull);
    final (cmd, r) = await ask(v1.SessionMessage(
      prompt: v1.Prompt(
        requestId: 'p1',
        text: '/review the diff',
        images: [v1.Image(mimeType: 'image/png', data: [9, 9])],
        attachments: [v1.Attachment(id: 'f1', name: 'a.txt', mimeType: 'text/plain', size: Int64(10))],
        delivery: v1.Delivery.DELIVERY_FOLLOW_UP,
      ),
    ));
    final p = cmd!.prompt;
    expect(cmd.idempotencyKey, 'v1:p1');
    expect(p.command, isEmpty);
    expect(p.text, '/review the diff');
    expect(p.delivery, 3);
    expect([for (final a in p.attachments) a.name], ['image-1', 'a.txt']);
    expect(p.attachments.first.inline, isEmpty);
    expect([for (final a in p.attachments) a.ref], everyElement(isNotEmpty), reason: 'uploaded ahead, the picture too');
    expect(p.attachments.first.mediaType, 'image/png');
    expect(r!.hasAccepted(), isTrue);

    // A file whose pieces did not all come: refused, nothing sent.
    final (none, bad) = await ask(v1.SessionMessage(prompt: v1.Prompt(requestId: 'p2', text: 'x', attachments: [v1.Attachment(id: 'f9', name: 'b.txt', size: Int64(3))])));
    expect(none, isNull);
    expect(bad!.error.message, 'the file b.txt did not arrive whole');
  });

  test("the app's own file, waiting by its ID: read from where it lies as its parts go, then named by ref; no pieces needed", () async {
    final going = Uploads();
    req = ModelRequests(link, outgoing: going);
    final reads = <int>[];
    final u = going.put('f2', OutgoingFile(name: 'clip.mov', mimeType: 'video/quicktime', size: uploadPart + 3, read: (o, n) async {
      reads.add(n);
      return Uint8List(n);
    }));
    final (cmd, r) = await ask(v1.SessionMessage(prompt: v1.Prompt(requestId: 'p3', text: 'clip', attachments: [v1.Attachment(id: 'f2', name: 'clip.mov', size: Int64(uploadPart + 3))])));
    expect(r!.hasAccepted(), isTrue);
    expect(cmd!.prompt.attachments.single.ref, u.ref);
    expect((cmd.prompt.attachments.single.name, cmd.prompt.attachments.single.size.toInt()), ('clip.mov', uploadPart + 3));
    expect(reads, [uploadPart, 3]);
    expect(u.complete, isTrue);
  });

  test("stats as derive.ts gives them: the cost and every token count; none said, zeros", () async {
    var (_, r) = await ask(v1.SessionMessage(statsRequest: v1.StatsRequest(requestId: 'u1')));
    expect(r!.stats.total.cost, 0);
    expect(r.stats.total.inputTokens, Int64.ZERO);
    host(HostFrame(changes: Changes(ref: ref, seq: Int64(2), events: [SessionEvent(usage: Usage(cost: 0.5, inputTokens: Int64(1200), outputTokens: Int64(300), cacheReadTokens: Int64(4000), cacheWriteTokens: Int64(80), contextTokens: Int64(9000), contextWindow: Int64(200000)))])));
    (_, r) = await ask(v1.SessionMessage(statsRequest: v1.StatsRequest(requestId: 'u2')));
    final u = r!.stats.total;
    expect([u.cost, u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens], [0.5, Int64(1200), Int64(300), Int64(4000), Int64(80)]);
    expect(r.stats.contextTokens, Int64(9000));
  });

  test("an action not available: busy while the agent works, else invalid, with its reason or \"not now\"", () async {
    var (cmd, r) = await ask(v1.SessionMessage(compact: v1.Compact(requestId: 'b1')));
    expect(cmd, isNull);
    expect(r!.error.code, v1.ErrorCode.ERROR_CODE_INVALID);
    host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e2', seq: Int64(1), state: SessionState(info: SessionInfo(state: State(status: 2)), actions: Actions(actions: [Action(id: 'compact', available: false)])))));
    (cmd, r) = await ask(v1.SessionMessage(compact: v1.Compact(requestId: 'b2')));
    expect(r!.error.code, v1.ErrorCode.ERROR_CODE_BUSY);
    expect(r.error.message, 'not now');
  });

  test('commands as derive.ts lists them: without `all` only what runs as itself; with it every one, with how each runs', () async {
    final (_, today) = await ask(v1.SessionMessage(listCommands: v1.ListCommands(requestId: 'c1')));
    expect([for (final c in today!.commands.commands) c.name], ['review']);
    final (_, every) = await ask(v1.SessionMessage(listCommands: v1.ListCommands(requestId: 'c2', all: true)));
    final c = {for (final x in every!.commands.commands) x.name: x};
    expect(c.keys, ['review', 'reload', 'login', 'model']);
    expect(c['reload']!.action, 'reload');
    expect(c['reload']!.takes, [2]);
    expect(c['login']!.atComputer, isTrue);
    expect(c['model']!.setting, 'model');
    expect(c['model']!.argumentHint, '<model>');
    expect(c['review']!.kind, 2);
    expect(c['review']!.source, v1.CommandSource.COMMAND_SOURCE_PROMPT);
  });

  test('a new agent beside a session not opened, known from the list, is of that session\'s agent, in its folder', () async {
    host(HostFrame(session: SessionEntry(ref: SessionRef(instance: 'cc-b', session: 's2'), info: SessionInfo(agent: Agent(id: 'claude-code', name: 'Claude Code'), folder: '/w'))));
    final before = ch.sent.length;
    final got = req.handle('cc-b', 's2', v1.SessionMessage(launch: v1.Launch(requestId: 'r1', cwd: '/w', name: 'shopping')));
    await Future<void>.delayed(Duration.zero);
    final f = ch.sent.skip(before).lastWhere((f) => f.hasSend() && f.send.hasComputer()).send;
    expect(f.computer.launch.agent, 'claude-code');
    expect(f.computer.launch.name, 'shopping');
    host(HostFrame(reply: Reply(clientSeq: ch.sent.last.send.clientSeq, computer: ComputerReply())));
    expect((await got)!.hasError(), false);

    final past = req.handle('cc-b', 's2', v1.SessionMessage(listPastSessions: v1.ListPastSessions(requestId: 'r2')));
    await Future<void>.delayed(Duration.zero);
    final p = ch.sent.lastWhere((f) => f.hasSend() && f.send.hasComputer()).send.computer.pastSessions;
    expect(p.agent, 'claude-code');
    expect(p.folder, '/w');
    host(HostFrame(reply: Reply(clientSeq: ch.sent.last.send.clientSeq, rejected: Rejection(code: 3, message: 'no'))));
    await past;
  });

  test('muting, pinning and hiding a session not opened, known from the list, go as asked', () async {
    host(HostFrame(session: SessionEntry(ref: SessionRef(instance: 'cc-b', session: 's2'), info: SessionInfo(agent: Agent(id: 'claude-code', name: 'Claude Code'), folder: '/w'))));
    Future<RunAction> sent(v1.SessionMessage m) async {
      final got = req.handle('cc-b', 's2', m);
      await Future<void>.delayed(Duration.zero);
      final f = ch.sent.lastWhere((f) => f.hasSend() && f.send.hasCommand()).send;
      expect(f.ref.session, 's2');
      host(HostFrame(reply: Reply(clientSeq: f.clientSeq, command: SessionReply(accepted: Accepted()))));
      expect((await got)!.hasError(), false);
      return f.command.action;
    }

    final pin = await sent(v1.SessionMessage(setPinned: v1.SetPinned(requestId: 'r1', pinned: 1200)));
    expect((pin.id, pin.pinned), ('pin', 1200.0));
    expect((await sent(v1.SessionMessage(setPinned: v1.SetPinned(requestId: 'r2')))).id, 'unpin');
    expect((await sent(v1.SessionMessage(setHidden: v1.SetHidden(requestId: 'r3', hidden: true)))).id, 'hide');
    expect((await sent(v1.SessionMessage(setMuted: v1.SetMuted(requestId: 'r4', muted: true)))).id, 'mute');
  });

  test('a read mark goes to the computer as Read, at the message time given', () async {
    host(HostFrame(session: SessionEntry(ref: SessionRef(instance: 'cc-b', session: 's2'), info: SessionInfo(agent: Agent(id: 'claude-code', name: 'Claude Code'), folder: '/w', readAt: Int64(100)))));
    final got = req.handle('cc-b', 's2', v1.SessionMessage(setRead: v1.SetRead(requestId: 'r1', at: v1.Timestamp.fromDateTime(DateTime.fromMillisecondsSinceEpoch(5250, isUtc: true)))));
    await Future<void>.delayed(Duration.zero);
    final f = ch.sent.lastWhere((f) => f.hasSend() && f.send.hasCommand()).send;
    expect((f.ref.session, f.command.hasRead(), f.command.read.at), ('s2', true, Int64(5250)));
    host(HostFrame(reply: Reply(clientSeq: f.clientSeq, command: SessionReply(accepted: Accepted()))));
    expect((await got)!.hasError(), false);
  });
}
