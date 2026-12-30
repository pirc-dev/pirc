// What the app's screens ask of a session in today's protocol (a prompt, a
// stop, an answer, a model), carried out on the session protocol v2 through
// the computer's link (model_link.dart), and answered in today's protocol.
// The chat itself comes from the link's state (model_chat.dart); this is
// only the way back. extension/src/pircd/derive.ts translate() is the same
// mapping for the web's link and for pircd, and this keeps to it.
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:protobuf/well_known_types/google/protobuf/timestamp.pb.dart' show Timestamp;

import '../core/agents.dart' show reloadActions;
import '../core/attachments.dart' show FileUpload, OutgoingFile, Uploads, uploads;
import '../core/protocol.dart' as v1;
import '../core/view.dart' show OptionView, QuestionView, QuestionnaireItemView;
import '../gen/pirc/v2alpha1/computer.pb.dart';
import '../gen/pirc/v2alpha1/session.pb.dart';
import 'model_chat.dart' show v1Key;
import 'model_link.dart';

/// Files of today's prompts in pieces, all sessions together, and how long
/// they wait for their prompt.
const piecesMax = 64 << 20;
const piecesWait = Duration(minutes: 10);

/// Today's SELECT holds at most this many options.
const _selectMax = 64;

// A rejection's code (channel.proto Rejection) as today's error.
const _errorOf = {
  1: v1.ErrorCode.ERROR_CODE_INVALID,
  2: v1.ErrorCode.ERROR_CODE_BUSY,
  3: v1.ErrorCode.ERROR_CODE_PI_FAILED,
  4: v1.ErrorCode.ERROR_CODE_SESSION_GONE,
  5: v1.ErrorCode.ERROR_CODE_PERMISSION_DENIED,
  6: v1.ErrorCode.ERROR_CODE_CONFLICT,
  7: v1.ErrorCode.ERROR_CODE_RATE_LIMITED,
  8: v1.ErrorCode.ERROR_CODE_INVALID,
};

Setting? _setting(SessionState s, int category) =>
    s.settings.settings.where((x) => x.category == category && x.scope == 1).firstOrNull;

// What the list's menu does to a session: stop its turn, quit, rename,
// mute, pin, hide.
const _listActions = {'stop', 'quit', 'rename', 'mute', 'unmute', 'pin', 'unpin', 'hide', 'unhide'};

Action? _action(SessionState s, String id) => s.actions.actions.where((a) => a.id == id).firstOrNull;

v1.Model _model(String id, String label) {
  final at = id.indexOf('/');
  return at > 0 ? v1.Model(provider: id.substring(0, at), id: id.substring(at + 1), name: label) : v1.Model(id: id, name: label);
}

v1.SessionMessage _accepted(String id) => v1.SessionMessage(accepted: v1.Accepted(requestId: id));
v1.SessionMessage _invalid(String id, String why) => v1.errorReply(id, v1.ErrorCode.ERROR_CODE_INVALID, why);

/// A request's question id for today's clients: its id and revision.
String questionId(Request r) => '${r.id}#${r.revision}';

/// Whether today's clients can answer a request (derive.ts questionOf).
bool answerable(Request r) {
  if (r.atComputer) return false;
  final options = switch (r.whichKind()) {
    Request_Kind.permission => r.permission.options.where((o) => !o.atComputer).length,
    Request_Kind.planReview => r.planReview.options.where((o) => !o.atComputer).length,
    _ => 0,
  };
  switch (r.whichKind()) {
    case Request_Kind.permission:
      return options > 0;
    case Request_Kind.planReview:
      return options > 0 || r.planReview.takesReply;
    case Request_Kind.form:
      final qs = r.form.questions;
      if (qs.length == 1 && qs.single.kind == 3) return true;
      if (qs.length == 1 && (qs.single.kind == 1 || qs.single.kind == 2)) return !qs.single.secret;
      return qs.every((x) => x.kind == 4 || x.kind == 5);
    case Request_Kind.picker:
      return r.picker.entries.isNotEmpty && r.picker.entries.length <= _selectMax;
    default:
      return false;
  }
}

/// A request as today's question (derive.ts questionOf): the chat's card
/// What a permission asks, as its card lays it out (question_text.dart):
/// the agent's words, what it is about as code under its subject, then what
/// the agent says the call is for, as its terminal shows under the command,
/// and the folder.
String? permissionText(String text, Permission p) {
  const subject = {1: 'Command', 2: 'File', 3: 'Host', 4: 'Access', 5: 'MCP tool'};
  final target = p.target.trim();
  final parts = [
    if (text.isNotEmpty) text,
    if (target.isNotEmpty) '${subject[p.subject] ?? 'About'}:\n${target.split('\n').map((l) => '    $l').join('\n')}',
    if (p.reason.trim().isNotEmpty) p.reason.trim().split('\n').map((l) => l.trim()).join('\n'),
    if (p.folder.isNotEmpty) 'in ${p.folder}',
  ];
  return parts.isEmpty ? null : parts.join('\n\n');
}

/// and the list's line, answered through [ModelRequests].
QuestionView questionOf(Request r) {
  final id = questionId(r);
  final message = r.text.isEmpty ? null : r.text;
  QuestionView custom([String? text]) => QuestionView(id: id, kind: 'custom', title: r.title, message: text ?? message, answerable: false, askedAt: 0);
  QuestionView select(List<Option> options, bool answerable) =>
      QuestionView(id: id, kind: 'select', title: r.title, message: message, options: [for (final o in options) o.label], answerable: answerable, askedAt: 0);
  if (r.atComputer) return custom();
  switch (r.whichKind()) {
    case Request_Kind.permission:
      final opts = [for (final o in r.permission.options) if (!o.atComputer) o];
      return QuestionView(id: id, kind: 'select', title: r.title, message: permissionText(r.text, r.permission), options: [for (final o in opts) o.label], answerable: opts.isNotEmpty, askedAt: 0);
    case Request_Kind.planReview:
      final opts = [for (final o in r.planReview.options) if (!o.atComputer) o];
      if (opts.isNotEmpty) return select(opts, true);
      if (r.planReview.takesReply) return QuestionView(id: id, kind: 'input', title: r.title, message: message, answerable: true, askedAt: 0);
      return custom();
    case Request_Kind.form:
      final qs = r.form.questions;
      if (qs.length == 1 && qs.single.kind == 3) return QuestionView(id: id, kind: 'confirm', title: r.title, message: qs.single.text.isNotEmpty ? qs.single.text : message, answerable: true, askedAt: 0);
      if (qs.length == 1 && (qs.single.kind == 1 || qs.single.kind == 2)) {
        return QuestionView(id: id, kind: 'input', title: r.title, message: qs.single.text.isNotEmpty ? qs.single.text : message, answerable: !qs.single.secret, askedAt: 0);
      }
      return QuestionView(
        id: id,
        kind: 'questionnaire',
        title: r.title,
        message: message,
        answerable: qs.every((x) => x.kind == 4 || x.kind == 5),
        askedAt: 0,
        items: [
          for (final x in qs)
            QuestionnaireItemView(
              header: x.header,
              question: x.text,
              options: [for (final o in x.options) OptionView(label: o.label, description: o.description.isEmpty ? null : o.description)],
              multiSelect: x.kind == 5,
            ),
        ],
      );
    case Request_Kind.picker:
      final opts = r.picker.entries;
      return select(opts, opts.isNotEmpty && opts.length <= _selectMax);
    case Request_Kind.url:
      return custom([r.text, r.url.url].where((x) => x.isNotEmpty).join('\n'));
    default:
      return custom();
  }
}

class _Piece {
  _Piece(this.at);
  final parts = BytesBuilder(copy: false);
  DateTime at;
}

/// One computer's v2 link, taking today's requests for its sessions.
class ModelRequests {
  ModelRequests(this.link, {DateTime Function()? now, Uploads? outgoing})
      : _now = now ?? DateTime.now,
        outgoing = outgoing ?? uploads;

  final ModelLink link;
  // The app's files on their way, by attachment ID (core/attachments.dart).
  final Uploads outgoing;
  final DateTime Function() _now;
  final _pieces = <String, _Piece>{};

  int get _piecesBytes => _pieces.values.fold(0, (n, p) => n + p.parts.length);

  /// Today's request to a session; its reply in today's protocol, or null
  /// when it has none (a file's piece, a history: the chat comes from the
  /// state).
  Future<v1.SessionMessage?> handle(String instance, String session, v1.SessionMessage m) async {
    if (m.whichBody() == v1.SessionMessage_Body.attachmentChunk) {
      _piece(session, m.attachmentChunk);
      return null;
    }
    if (m.whichBody() == v1.SessionMessage_Body.historyRequest) return null;
    final id = v1.requestIdOf(v1.bodyOf(m));
    final s = link.current(instance, session) ? link.state(instance, session) ?? SessionState() : SessionState();
    // The session's info, held from the list whether or not it is
    // subscribed: which agent it runs, in which folder.
    final info = (link.state(instance, session) ?? SessionState()).info;
    SessionCommand cmd(SessionCommand c) => c..idempotencyKey = '$v1Key$id';
    Future<v1.SessionMessage> send(SessionCommand c) async => replyOf(id, await link.command(instance, session, cmd(c)));
    // A session only listed, not subscribed, has no actions here: what the
    // list's menu does goes as asked, as the list offers it only where
    // pircd lists it, and the agent refuses one it does not take.
    final listed = !link.current(instance, session);
    Future<v1.SessionMessage> run(String action, [RunAction? extra]) async {
      final a = _action(s, action);
      if (!(listed && _listActions.contains(action))) {
        if (a == null) return _invalid(id, "this session's agent does not take that request; update it");
        // Not now, while the agent works: busy, as today's pi says.
        final status = s.info.state.status;
        if (!a.available) return v1.errorReply(id, status == 2 || status == 4 ? v1.ErrorCode.ERROR_CODE_BUSY : v1.ErrorCode.ERROR_CODE_INVALID, a.unavailableReason.isNotEmpty ? a.unavailableReason : 'not now');
      }
      return send(SessionCommand(action: (extra ?? RunAction())..id = action));
    }

    switch (m.whichBody()) {
      case v1.SessionMessage_Body.prompt:
        return _prompt(instance, session, id, m.prompt, s);
      case v1.SessionMessage_Body.abort:
        return run('stop');
      case v1.SessionMessage_Body.compact:
        return run('compact', RunAction(text: m.compact.instructions));
      case v1.SessionMessage_Body.newSession:
        return run('clear');
      case v1.SessionMessage_Body.rename:
        return run('rename', RunAction(text: m.rename.name));
      case v1.SessionMessage_Body.fork:
        return run('fork', RunAction(entryId: m.fork.entryId));
      case v1.SessionMessage_Body.clone_20:
        return run('clone');
      case v1.SessionMessage_Body.resume:
        return run('resume', RunAction(ref: m.resume.path));
      case v1.SessionMessage_Body.reload:
        return run(reloadActions.firstWhere((x) => _action(s, x) != null, orElse: () => 'pi/reload'));
      case v1.SessionMessage_Body.navigateTree:
        return run('navigate', RunAction(entryId: m.navigateTree.entryId, summarize: m.navigateTree.summarize));
      case v1.SessionMessage_Body.stop:
        return run('quit');
      case v1.SessionMessage_Body.setMuted:
        return run(m.setMuted.muted ? 'mute' : 'unmute');
      case v1.SessionMessage_Body.setPinned:
        return m.setPinned.pinned > 0 ? run('pin', RunAction(pinned: m.setPinned.pinned)) : run('unpin');
      case v1.SessionMessage_Body.setHidden:
        return run(m.setHidden.hidden ? 'hide' : 'unhide');
      case v1.SessionMessage_Body.setRead:
        return send(SessionCommand(read: Read(at: Int64(m.setRead.hasAt() ? v1.timestampMs(m.setRead.at) : 0))));
      case v1.SessionMessage_Body.listModels:
        final st = _setting(s, 1);
        if (st == null) return _invalid(id, 'this session has no model to choose');
        v1.ModelInfo info(SettingValue v) => v1.ModelInfo(model: _model(v.id, v.label), reasoning: v.reasoning, contextWindow: v.contextWindow, images: v.images);
        final cur = st.values.where((v) => v.id == st.current).firstOrNull;
        return v1.SessionMessage(models: v1.Models(requestId: id, models: st.values.map(info), current: cur == null ? null : info(cur)));
      case v1.SessionMessage_Body.setModel:
        final st = _setting(s, 1);
        final want = m.setModel.model;
        final v = st?.values.where((x) => m.setModel.hasModel() && (x.id == want.id || x.id == '${want.provider}/${want.id}')).firstOrNull;
        if (st == null || v == null) return _invalid(id, 'no such model for this session');
        return send(SessionCommand(setSetting: SetSetting(id: st.id, value: v.id)));
      case v1.SessionMessage_Body.setThinkingLevel:
        final st = _setting(s, 2);
        final name = v1.thinkingName(m.setThinkingLevel.level);
        if (st == null || name == null || !st.values.any((v) => v.id == name)) return _invalid(id, 'no such thinking level for this session');
        return send(SessionCommand(setSetting: SetSetting(id: st.id, value: name)));
      case v1.SessionMessage_Body.statsRequest:
        final u = s.usage;
        return v1.SessionMessage(
            stats: v1.Stats(requestId: id, total: v1.Usage(cost: u.cost, inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens), contextTokens: u.hasContextTokens() ? u.contextTokens : null, contextWindow: u.contextWindow));
      case v1.SessionMessage_Body.listCommands:
        // As derive.ts has it. Without `all`, today's set: what runs as
        // itself from here, and nothing an action, a setting or the
        // computer does. With it, every command, with how each runs.
        final all = m.listCommands.all;
        return v1.SessionMessage(
          commands: v1.Commands(requestId: id, commands: [
            for (final c in s.commands.commands)
              if (all || (!c.atComputer && c.action.isEmpty && c.setting.isEmpty))
                v1.CommandInfo(
                  name: c.name,
                  description: c.description,
                  source: c.kind == 2
                      ? v1.CommandSource.COMMAND_SOURCE_PROMPT
                      : c.kind == 3
                          ? v1.CommandSource.COMMAND_SOURCE_SKILL
                          : v1.CommandSource.COMMAND_SOURCE_EXTENSION,
                  argumentHint: all ? c.argumentHint : null,
                  atComputer: all ? c.atComputer : null,
                  action: all ? c.action : null,
                  setting: all ? c.setting : null,
                  takes: all && c.action.isNotEmpty ? (s.actions.actions.where((a) => a.id == c.action).firstOrNull?.takes ?? const <int>[]) : null,
                  kind: all ? c.kind : null,
                ),
          ]),
        );
      case v1.SessionMessage_Body.listTree:
        return send(SessionCommand(listBranches: ListBranches()));
      case v1.SessionMessage_Body.answer:
        return _answer(instance, session, id, m.answer, s, send);
      case v1.SessionMessage_Body.launch:
        return _computer(id, ComputerRequest(idempotencyKey: '$v1Key$id', launch: Launch(agent: info.agent.id, folder: m.launch.cwd, name: m.launch.name)));
      case v1.SessionMessage_Body.checkFolder:
        return _computer(id, ComputerRequest(checkFolder: CheckFolder(folder: m.checkFolder.path)));
      case v1.SessionMessage_Body.listPastSessions:
        return _computer(id, ComputerRequest(pastSessions: ListPastSessions(agent: info.agent.id, folder: m.listPastSessions.allFolders ? '' : info.folder, max: 200)));
      default:
        return _invalid(id, "this session's agent does not take that request; update it");
    }
  }

  // A piece of a file for a prompt to come, as today's pis take it.
  void _piece(String session, v1.AttachmentChunk c) {
    if (c.id.isEmpty) return;
    final now = _now();
    _pieces.removeWhere((_, p) => now.difference(p.at) > piecesWait);
    final k = '$session\n${c.id}';
    if (c.offset == Int64.ZERO) _pieces[k] = _Piece(now);
    final p = _pieces[k];
    if (p == null || p.parts.length != c.offset.toInt()) {
      _pieces.remove(k);
      return;
    }
    if (_piecesBytes + c.data.length > piecesMax) {
      _pieces.remove(k);
      return;
    }
    p.parts.add(c.data);
    p.at = now;
  }

  Future<v1.SessionMessage> _prompt(String instance, String session, String id, v1.Prompt p, SessionState s) async {
    final files = <FileUpload>[];
    for (final a in p.attachments) {
      // The app's own, read from where it lies as it goes.
      final going = outgoing[a.id];
      if (going != null) {
        files.add(going);
        continue;
      }
      final piece = _pieces.remove('$session\n${a.id}');
      if (piece == null || piece.parts.length != a.size.toInt()) return _invalid(id, 'the file ${a.name} did not arrive whole');
      files.add(FileUpload(OutgoingFile(name: a.name, mimeType: a.mimeType, data: piece.parts.takeBytes())));
    }
    final images = [
      for (final (i, im) in p.images.indexed) Attachment(name: 'image-${i + 1}', mediaType: im.mimeType, size: Int64(im.data.length), inline: im.data),
    ];
    final delivery = switch (p.delivery) { v1.Delivery.DELIVERY_STEER => 2, v1.Delivery.DELIVERY_FOLLOW_UP => 3, _ => 1 };
    // As typed, as derive.ts sends it: the session resolves "/name args"
    // against its own command list, as it does for every client.
    final prompt = Prompt(text: p.text, attachments: images, delivery: delivery);
    // The key carries today's request ID, so the chat matches the message
    // to the one the screen shows as sending.
    return replyOf(id, await link.prompt(instance, session, prompt, files, idempotencyKey: '$v1Key$id'));
  }

  Future<v1.SessionMessage> _answer(String instance, String session, String id, v1.Answer a, SessionState s, Future<v1.SessionMessage> Function(SessionCommand) send) async {
    final parts = a.questionId.split('#');
    final r = s.requests.where((x) => x.id == parts.first).firstOrNull;
    if (r == null) return v1.errorReply(id, v1.ErrorCode.ERROR_CODE_CONFLICT, 'already answered');
    if (parts.length != 2 || '${r.revision}' != parts[1]) return _invalid(id, 'the question changed');
    if (!answerable(r)) return _invalid(id, 'this question is answered at the computer');
    Future<v1.SessionMessage> answer(Answer x) => send(SessionCommand(answer: x
      ..requestId = r.id
      ..revision = r.revision
      ..note = a.note));
    const bad = 'that answer does not fit the question';
    if (a.whichValue() == v1.Answer_Value.dismissed) return answer(Answer(dismiss: true));
    switch (r.whichKind()) {
      case Request_Kind.permission || Request_Kind.planReview || Request_Kind.picker:
        final opts = switch (r.whichKind()) {
          Request_Kind.picker => [for (final o in r.picker.entries) (id: o.id, takesReply: false)],
          Request_Kind.permission => [for (final o in r.permission.options) if (!o.atComputer) (id: o.id, takesReply: o.takesReply)],
          _ => [for (final o in r.planReview.options) if (!o.atComputer) (id: o.id, takesReply: o.takesReply)],
        };
        if (a.whichValue() == v1.Answer_Value.option) {
          if (a.option >= opts.length) return _invalid(id, 'no such option');
          final o = opts[a.option];
          // Today's note with an option that takes a written reply is that
          // reply ("No, and tell Claude what to do differently").
          if (o.takesReply && a.note.trim().isNotEmpty) {
            return send(SessionCommand(answer: Answer(requestId: r.id, revision: r.revision, optionId: o.id, reply: a.note)));
          }
          return answer(Answer(optionId: o.id));
        }
        if (a.whichValue() == v1.Answer_Value.text && r.whichKind() == Request_Kind.planReview && r.planReview.takesReply) return answer(Answer(reply: a.text));
        return _invalid(id, bad);
      case Request_Kind.form:
        final qs = r.form.questions;
        if (qs.length == 1 && qs.single.kind == 3 && a.whichValue() == v1.Answer_Value.confirmed) {
          return answer(Answer(fields: [FieldAnswer(questionId: qs.single.id, text: a.confirmed ? 'yes' : 'no')]));
        }
        if (qs.length == 1 && a.whichValue() == v1.Answer_Value.text) return answer(Answer(fields: [FieldAnswer(questionId: qs.single.id, text: a.text)]));
        if (a.whichValue() == v1.Answer_Value.questionnaire) {
          final replies = a.questionnaire.replies;
          return answer(Answer(fields: [
            for (final (i, x) in qs.indexed)
              FieldAnswer(
                questionId: x.id,
                optionIds: [
                  for (final n in i < replies.length ? replies[i].options : const <int>[])
                    if (n < x.options.length) x.options[n].id,
                ],
                text: i < replies.length ? replies[i].text : '',
              ),
          ]));
        }
        return _invalid(id, bad);
      default:
        return _invalid(id, bad);
    }
  }

  Future<v1.SessionMessage> _computer(String id, ComputerRequest req) async {
    final r = await link.computerRequest(req);
    final no = r.rejection;
    if (no != null) return v1.errorReply(id, no.code == 4 ? v1.ErrorCode.ERROR_CODE_SESSION_GONE : v1.ErrorCode.ERROR_CODE_INVALID, no.message);
    final reply = r.reply;
    if (reply != null && reply.hasPastSessions()) {
      Timestamp? at(Int64 v) => v == Int64.ZERO ? null : Timestamp.fromDateTime(DateTime.fromMillisecondsSinceEpoch(v.toInt(), isUtc: true));
      return v1.SessionMessage(
        pastSessions: v1.PastSessions(
          requestId: id,
          sessions: [
            for (final p in reply.pastSessions.sessions)
              v1.PastSession(path: p.id, sessionId: p.id, cwd: p.folder, name: p.title, firstPrompt: p.firstPrompt, createdAt: at(p.createdAt), modifiedAt: at(p.modifiedAt), messageCount: p.messages),
          ],
          truncated: reply.pastSessions.next.isNotEmpty,
        ),
      );
    }
    return _accepted(id);
  }
}

/// A command's reply in today's protocol.
v1.SessionMessage replyOf(String id, SessionReply r) {
  switch (r.whichBody()) {
    case SessionReply_Body.rejection:
      return v1.errorReply(id, _errorOf[r.rejection.code] ?? v1.ErrorCode.ERROR_CODE_INVALID, r.rejection.message);
    case SessionReply_Body.branches:
      final b = r.branches;
      return v1.SessionMessage(
        tree: v1.Tree(requestId: id, truncated: b.truncated, branches: [
          for (final x in b.branches)
            v1.Branch(
              leafId: x.leafId,
              current: x.current,
              prompt: x.prompt,
              last: x.latest,
              modifiedAt: x.modifiedAt == Int64.ZERO ? null : Timestamp.fromDateTime(DateTime.fromMillisecondsSinceEpoch(x.modifiedAt.toInt(), isUtc: true)),
              messageCount: x.entries,
            ),
        ]),
      );
    case SessionReply_Body.accepted:
      // An action's answer for this client alone (/session).
      return v1.SessionMessage(accepted: v1.Accepted(requestId: id, text: r.accepted.text));
    default:
      return _accepted(id);
  }
}
