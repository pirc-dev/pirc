// A v2 session's conversation as the chat screen's items (core/view.dart),
// from the state the link holds (core/session_state.dart rows): the path
// from the leaf, each tool call with its result or its output so far, then
// the reply being written. The screens read it as they read a chat of
// today's protocol; nothing is turned into today's messages.
// extension/src/pircd/logderive.ts maps the same entries to today's items,
// and this keeps to its choices: ids, stop reasons, images inline.
import 'dart:async';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';

import '../core/client.dart';
import '../core/files.dart';
import '../core/protocol.dart' show hex, thinkingNames;
import '../core/session_state.dart';
import '../core/view.dart';
import '../gen/pirc/v1alpha1/common.pb.dart' as common;
import '../gen/pirc/v2alpha1/computer.pb.dart' show AnswerLaunch, ComputerRequest, ForgetLaunch, Group, Launch, ListGroups, ListPastSessions, Move, Restart;
import '../gen/pirc/v2alpha1/session.pb.dart';
import 'model_link.dart';
import 'model_requests.dart' show questionOf;

/// The idempotency key of a prompt sent as one of today's requests: the
/// request's ID after it.
const v1Key = 'v1:';

const _stop = {1: 'stop', 2: 'tool_use', 3: 'aborted', 4: 'length', 5: 'error'};

/// UserMessage.from 3: no person sent it.
const _noPerson = 3;

/// ToolResult.status 3: it worked.
const _done = 3;

/// A photo that came without its bytes but with a ref: its key once
/// fetched from the computer, else null (and the fetch under way).
typedef FetchPhoto = String? Function(Attachment a);

// A photo to fetch by its ref: an image with no bytes inline.
bool _byRef(Attachment x) => x.mediaType.startsWith('image/') && x.inline.isEmpty && x.ref.isNotEmpty;

/// Keeps an image's bytes for the screens; its key.
typedef PutImage = String Function(String mimeType, Uint8List data);

ModelView? _model(String id) {
  if (id.isEmpty) return null;
  final at = id.indexOf('/');
  return at > 0 ? ModelView(provider: id.substring(0, at), id: id.substring(at + 1), name: '') : ModelView(provider: '', id: id, name: '');
}

List<ImageView> _images(Iterable<Attachment> xs, PutImage put, FetchPhoto? photo) => [
      for (final x in xs)
        if (x.mediaType.startsWith('image/'))
          ImageView(mimeType: x.mediaType, key: x.inline.isNotEmpty ? put(x.mediaType, Uint8List.fromList(x.inline)) : _byRef(x) ? photo?.call(x) : null),
    ];

ToolResultView _result(ToolResult r, PutImage put, FetchPhoto? photo) => ToolResultView(
      text: r.output,
      isError: r.status != _done,
      durationMs: r.durationMs == 0 ? null : r.durationMs.toInt(),
      exitCode: r.hasExitCode() ? r.exitCode : null,
      diff: switch (r.changes.map((c) => c.patch).where((p) => p.isNotEmpty).join('\n')) { '' => null, final d => d },
      images: _images(r.images, put, photo),
    );

/// A row as the chat's item; null for an entry the chat does not show.
ChatItem? itemOf(Row row, PutImage put, {LiveTool? live, FetchPhoto? photo}) {
  final e = row.entry;
  final id = 'e-${e.id}';
  final at = e.at.toInt();
  final turn = e.turnId;
  switch (e.whichKind()) {
    case Entry_Kind.user:
      final u = e.user;
      // No person sent it (a task's notice, another agent, a schedule):
      // a quiet line, not the user's message.
      if (u.from == _noPerson) return NotificationItem(id: id, turnId: turn, at: at, level: 'info', text: u.text);
      final key = u.idempotencyKey;
      return UserItem(
        id: id,
        entryId: e.id,
        turnId: turn,
        at: at,
        text: u.text,
        requestId: key.startsWith(v1Key) ? key.substring(v1Key.length) : null,
        // Pictures inline, and those fetched by ref (a photo bigger than a
        // frame), are images; other files, attachments.
        images: [
          for (final x in u.attachments)
            if (x.mediaType.startsWith('image/') && x.inline.isNotEmpty) ImageView(mimeType: x.mediaType, key: put(x.mediaType, Uint8List.fromList(x.inline)))
            else if (_byRef(x)) ImageView(mimeType: x.mediaType, key: photo?.call(x)),
        ],
        attachments: [
          for (final x in u.attachments)
            if (!(x.mediaType.startsWith('image/') && x.inline.isNotEmpty) && !_byRef(x)) AttachmentView(name: x.name, mimeType: x.mediaType, size: x.size.toInt()),
        ],
      );
    case Entry_Kind.agent:
      final m = e.agent;
      final u = m.hasUsage() ? m.usage : null;
      return AssistantItem(
        // A reply being written keeps its live id as it becomes an entry.
        id: row.running ? e.id : id,
        entryId: row.running ? null : e.id,
        turnId: turn,
        at: at,
        blocks: [for (final b in m.blocks) Block(kind: b.kind == 2 ? 'thinking' : 'text', text: b.text)],
        streaming: row.running,
        stop: _stop[m.stopReason],
        error: m.error.isEmpty ? null : m.error,
        model: _model(m.model),
        usage: u == null
            ? null
            : UsageView(input: u.input.toInt(), output: u.output.toInt(), cacheRead: u.cacheRead.toInt(), cacheWrite: u.cacheWrite.toInt(), cost: u.hasCost() ? u.cost : 0),
      );
    case Entry_Kind.call:
      final c = e.call;
      return ToolItem(
        id: e.id,
        entryId: e.id,
        turnId: turn,
        at: at,
        name: c.name,
        args: c.input,
        progress: row.running && live != null && live.output.isNotEmpty ? live.output : null,
        result: row.result == null ? null : _result(row.result!.result, put, photo),
      );
    case Entry_Kind.result:
      // A result whose call is not held: shown on its own.
      final r = e.result;
      return ToolItem(id: r.callId, entryId: e.id, turnId: turn, at: at, name: '', args: '', result: _result(r, put, photo));
    case Entry_Kind.compacted:
      return CompactionItem(id: id, entryId: e.id, turnId: turn, at: at, summary: e.compacted.summary, tokensBefore: e.compacted.tokensBefore.toInt());
    case Entry_Kind.branchSummary:
      return BranchSummaryItem(id: id, entryId: e.id, turnId: turn, at: at, summary: e.branchSummary.summary);
    case Entry_Kind.custom:
      return ExtensionItem(id: id, entryId: e.id, turnId: turn, at: at, type: e.custom.label, text: e.custom.markdown, images: _images(e.custom.images, put, photo), childIds: [...e.custom.childIds]);
    case Entry_Kind.command:
      return ExtensionItem(id: id, entryId: e.id, turnId: turn, at: at, type: e.command.name, text: e.command.output, images: const []);
    case Entry_Kind.notSet:
      // A kind this app does not know: its fallback text, when it has one.
      return e.text.isEmpty ? null : ExtensionItem(id: id, entryId: e.id, turnId: turn, at: at, type: e.title.isEmpty ? 'item' : e.title, text: e.text, images: const []);
  }
}

/// The session's conversation as the chat: `truncated` while entries
/// before those held exist, which the link pages in.
ChatView chatOf(SessionState s, PutImage put, {FetchPhoto? photo}) {
  final r = rows(s);
  final tools = s.hasLive() ? s.live.tools : const <String, LiveTool>{};
  return ChatView(
    items: withNotices([
      for (final row in r.rows) ?itemOf(row, put, live: tools[row.entry.id], photo: photo),
    ], s.hasPanels() ? s.panels.notices : const []),
    truncated: r.missing.isNotEmpty,
    loading: false,
    children: [
      for (final c in s.children)
        if (c.parentId.isEmpty)
          // Running or failed; an ended subagent or teammate too, whose chat
          // and notice stay.
          if (childView(c) case final v when v.running || v.failed || v.kind == 1 || v.kind == 2) v,
    ],
  );
}

const _levels = {2: 'warning', 3: 'error'};

/// The items with the notices the agent showed (pi's notify), each in the
/// conversation at the moment it was shown, as the agent's terminal shows
/// it; extension/src/pircd/logderive.ts, withNotices, does the same. A
/// notice from a host that does not say when is left out.
List<ChatItem> withNotices(List<ChatItem> items, List<PanelNotice> notices) {
  final out = [...items];
  for (final n in notices) {
    if (n.at == 0) continue;
    final at = n.at.toInt();
    var i = out.length;
    while (i > 0 && out[i - 1].at > at) {
      i--;
    }
    final text = [n.title, n.text].where((x) => x.isNotEmpty).join('\n');
    out.insert(i, NotificationItem(id: 'n-${n.id}', turnId: '', at: at, level: _levels[n.severity] ?? 'info', text: text));
  }
  return out;
}

/// Whether a session works, and what it asks, as its v2 link says: working
/// (status 2) or waiting for the person (3), whose turn Stop ends; its open
/// requests once its state is held whole, else, while it waits on a
/// request, its words for it, which the list shows. Null without its info.
/// Waiting on a request with its state held, a turn runs underneath when
/// the state says so (State.turn), or, from a computer that does not say it,
/// while a tool call or a reply is live: a command's dialog (pi's /mcp)
/// asks outside any turn, and there is none to stop.
({bool working, List<QuestionView>? questions, NoticeView? notice})? asksOf(ModelLink link, String instance, String session, SessionInfo? info) {
  if (info == null) return null;
  final status = info.state.status;
  final notice = noticeOf(info);
  final working = status == 2 || status == 3;
  if (link.current(instance, session)) {
    final state = link.state(instance, session);
    final requests = state?.requests ?? const <Request>[];
    final live = state?.live;
    final turn = status == 3 && info.state.waitingFor == 1 ? info.state.turn || (live != null && (live.tools.isNotEmpty || live.replies.isNotEmpty)) : working;
    return (working: turn, questions: requests.isEmpty ? null : [for (final r in requests) questionOf(r)], notice: notice);
  }
  if (status == 3 && info.state.waitingFor == 1) {
    final said = info.state.waitingText;
    return (working: working, questions: [QuestionView(id: '', kind: 'custom', title: said.isEmpty ? 'Asks you something' : said, answerable: false, askedAt: 0)], notice: notice);
  }
  return (working: working, questions: null, notice: notice);
}

/// The latest notice of a session, as its v2 info says it: a turn that
/// failed (idle, stopped as failed) with the agent's error, else the
/// notice's words; otherwise the info's notice. Null when it says none.
NoticeView? noticeOf(SessionInfo info) {
  final n = info.notice;
  if (info.state.status == 1 && info.state.stopReason == 3) {
    return NoticeView(number: n.number.toInt(), kind: 'failed', text: info.state.error.isNotEmpty ? info.state.error : n.kind == 2 ? n.text : '');
  }
  final kind = const {1: 'finished', 2: 'failed', 3: 'question', 4: 'question', 5: 'question'}[n.kind];
  return kind == null ? null : NoticeView(number: n.number.toInt(), kind: kind, text: n.text);
}

/// Each change a v2 link says of a session, as that session's chat for the
/// Client, at most once a frame: a reply streams as many changes. A chat
/// with fewer than historyLimit items and more before them pages them in.
class ModelChats {
  ModelChats(this.client, {this.wait = const Duration(milliseconds: 16)}) {
    client.stopChild = _stopChild;
    client.expandChild = (ref, childId, on) async {
      final link = _links[hex(ref.hostKey)];
      return link != null && !link.closed && await link.expand(ref.instanceId, ref.sessionId, childId, on);
    };
    client.childChat = _childChat;
    client.olderChild = (ref, childId) async {
      final link = _links[hex(ref.hostKey)];
      return link != null && !link.closed && await link.older(ref.instanceId, ref.sessionId, childId: childId);
    };
    client.messageChild = (ref, childId, text) => _childCommand(ref, ChildCommand(childId: childId, change: 2, text: text), 'it was not sent');
    client.readFile = _readFile;
    client.launchAgent = _launch;
    client.relocatable = _relocatable;
    client.restartAgent = (ref) => _launched(ref, ComputerRequest(restart: Restart(instance: ref.instanceId, session: ref.sessionId)));
    client.moveAgent = (ref, group) => _launched(ref, ComputerRequest(move: Move(instance: ref.instanceId, session: ref.sessionId, group: group)));
    client.listGroups = _groups;
    client.pastFolders = _pastFolders;
    client.answerLaunch = _answerLaunch;
    client.thinkingLevels = _thinkingLevels;
  }

  final Client client;
  final Duration wait;
  final _due = <String, ({ModelLink link, common.SessionRef ref})>{};
  // Each computer's link, by its key, as it last said of a change.
  final _links = <String, ModelLink>{};
  Timer? _timer;
  // Photos fetched by ref, their image keys, by session and ref; those
  // being fetched; and the bytes' limit of one.
  final _photos = <String, String>{};
  final _fetching = <String>{};
  final _refused = <String>{};
  static const photoMax = 32 << 20;

  // A session's thinking Setting (category 2), the values the current
  // model takes, as the web page's AgentSettings: those today's request
  // can name.
  List<ThinkingLevel2>? _thinkingLevels(common.SessionRef ref) {
    final s = _links[hex(ref.hostKey)]?.state(ref.instanceId, ref.sessionId);
    if (s == null) return null;
    final all = s.settings.settings.where((x) => x.scope == 1);
    final st = all.where((x) => x.category == 2).firstOrNull;
    if (st == null || st.values.isEmpty) return null;
    final model = all.where((x) => x.category == 1).firstOrNull?.current ?? '';
    return [
      for (final v in st.values)
        if (thinkingNames.contains(v.id) && (v.forModels.isEmpty || model.isEmpty || v.forModels.contains(model))) (id: v.id, label: v.label.isEmpty ? v.id : v.label),
    ];
  }

  /// HostedSessions.onModel: a session's state changed (a computer's
  /// change, with no session, says nothing of a chat).
  void changed(Uint8List hostKey, ModelLink link, String? instance, String? session) {
    _links[hex(hostKey)] = link;
    client.modelAgents(hostKey, [
      if (link.computer case final c?) for (final a in c.agents)
        if (a.agent.id.isNotEmpty) (id: a.agent.id, name: a.agent.name, launch: a.launch, why: a.why),
    ]);
    client.modelPending(hostKey, [
      if (link.computer case final c?) for (final p in c.pending)
        (launchId: p.launchId, agent: p.agent, folder: p.folder, name: p.name, state: p.state, screen: p.screen, openedAt: p.openedAt.toInt(), screenAt: p.screenAt.toInt(), why: p.why),
    ]);
    // Each session's agent, and whether it works or asks, for its row,
    // watched or not.
    for (final x in link.sessions()) {
      if ((instance != null && x.instance != instance) || (session != null && x.session != session)) continue;
      final ref = common.SessionRef(hostKey: hostKey, instanceId: x.instance, sessionId: x.session);
      client.modelAsks(ref, link.closed ? null : asksOf(link, x.instance, x.session, x.info));
      client.modelReplaces(ref, link.replaces(x.instance, x.session));
      final agent = x.info?.agent;
      if (agent == null || agent.id.isEmpty) continue;
      client.modelAgent(ref, agent.id, agent.name);
    }
    if (instance == null || session == null) return;
    _due['${hex(hostKey)} $instance $session'] = (link: link, ref: common.SessionRef(hostKey: hostKey, instanceId: instance, sessionId: session));
    _timer ??= Timer(wait, flush);
  }

  /// Gives the Client every chat due now.
  void flush() {
    _timer?.cancel();
    _timer = null;
    final due = [..._due.values];
    _due.clear();
    for (final (:link, :ref) in due) {
      // Only a state that is the session's now: one unwatched is shown
      // from what the chat has.
      if (link.closed || !link.current(ref.instanceId, ref.sessionId)) continue;
      final s = link.state(ref.instanceId, ref.sessionId);
      if (s == null) continue;
      final chat = chatOf(s, client.putImage, photo: (a) => _photo(link, ref, a));
      client.modelChat(ref, chat);
      // As today's history: the latest historyLimit items, those before
      // what is held paged in; each page is a change, and comes back here.
      if (chat.truncated && chat.items.length < historyLimit) unawaited(link.older(ref.instanceId, ref.sessionId));
    }
  }

  // Starts an agent on the session's computer, beside it in its group or
  // where the computer chooses: the launch ID the new session announces,
  // or why not.
  Future<({String? launchId, String? error})> _launch(common.SessionRef ref, String agent, String folder, String name, {bool beside = false}) async {
    final link = _links[hex(ref.hostKey)];
    if (link == null || link.closed) return (launchId: null, error: 'the computer is not connected');
    final r = await link.computerRequest(ComputerRequest(launch: Launch(agent: agent, folder: folder, name: name, beside: beside ? ref.instanceId : '')));
    final no = r.rejection;
    if (no != null) return (launchId: null, error: no.message.isEmpty ? 'it did not start' : no.message);
    return (launchId: r.reply?.launched.launchId, error: null);
  }

  // Whether the session's computer can restart or move its agent: pircd
  // says it takes Restart and Move, and the agent runs in Rex, tmux or
  // herdr and says what resumes it.
  bool _relocatable(common.SessionRef ref) {
    final link = _links[hex(ref.hostKey)];
    if (link == null || link.closed || link.computer?.moves != true) return false;
    final info = link.sessions().where((x) => x.instance == ref.instanceId && x.session == ref.sessionId).firstOrNull?.info;
    return info != null && info.pastId.isNotEmpty && const {'rex', 'tmux', 'herdr', 'zellij', 'cmux'}.contains(info.place.kind);
  }

  // A restart or move: the launch ID its new session announces (empty for
  // a move that kept the agent running), or why not.
  Future<({String? launchId, String? error})> _launched(common.SessionRef ref, ComputerRequest req) async {
    final link = _links[hex(ref.hostKey)];
    if (link == null || link.closed) return (launchId: null, error: 'the computer is not connected');
    final r = await link.computerRequest(req);
    final no = r.rejection;
    if (no != null) return (launchId: null, error: no.message.isEmpty ? 'it was not done' : no.message);
    return (launchId: r.reply?.launched.launchId ?? '', error: null);
  }

  // Keys for a launch waiting at startup, or forgetting it: why not, or
  // null once done.
  Future<String?> _answerLaunch(common.SessionRef ref, String launchId, {int key = 0, String text = '', bool enter = false, bool forget = false}) async {
    final link = _links[hex(ref.hostKey)];
    if (link == null || link.closed) return 'the computer is not connected';
    final r = await link.computerRequest(forget ? ComputerRequest(forgetLaunch: ForgetLaunch(launchId: launchId)) : ComputerRequest(answerLaunch: AnswerLaunch(launchId: launchId, key: key, text: text, enter: enter)));
    final no = r.rejection;
    if (no != null) return no.message.isEmpty ? 'it was not sent' : no.message;
    return null;
  }

  Future<({List<GroupHere>? groups, String? error})> _groups(common.SessionRef ref) async {
    final link = _links[hex(ref.hostKey)];
    if (link == null || link.closed) return (groups: null, error: 'the computer is not connected');
    final r = await link.computerRequest(ComputerRequest(groups: ListGroups()));
    final no = r.rejection;
    if (no != null) return (groups: null, error: no.message.isEmpty ? 'they were not listed' : no.message);
    return (groups: [for (final g in r.reply?.groups.groups ?? <Group>[]) (id: g.id, kind: g.kind, name: g.name)], error: null);
  }

  // The folders of an agent's saved sessions on the computer, newest
  // first, each once; null when they could not be listed.
  Future<List<String>?> _pastFolders(common.SessionRef ref, String agent) async {
    final link = _links[hex(ref.hostKey)];
    if (link == null || link.closed) return null;
    final r = await link.computerRequest(ComputerRequest(pastSessions: ListPastSessions(agent: agent, max: 200)));
    final reply = r.reply;
    if (r.rejection != null || reply == null || !reply.hasPastSessions()) return null;
    final past = [...reply.pastSessions.sessions]..sort((a, b) => b.modifiedAt.compareTo(a.modifiedAt));
    return {for (final p in past) if (p.folder.isNotEmpty) p.folder}.toList();
  }

  // Stops a child of a session (ChildCommand change 1): why not, or null.
  Future<String?> _stopChild(common.SessionRef ref, String childId) => _childCommand(ref, ChildCommand(childId: childId, change: 1), 'it was not stopped');

  Future<String?> _childCommand(common.SessionRef ref, ChildCommand c, String refused) async {
    final link = _links[hex(ref.hostKey)];
    if (link == null || link.closed) return 'the computer is not connected';
    final r = await link.command(ref.instanceId, ref.sessionId, SessionCommand(child: c));
    return r.hasRejection() ? (r.rejection.message.isEmpty ? refused : r.rejection.message) : null;
  }

  // A child's log as a chat, once asked for (its leaf held).
  ChatView? _childChat(common.SessionRef ref, String childId) {
    final link = _links[hex(ref.hostKey)];
    final s = link?.state(ref.instanceId, ref.sessionId);
    if (link == null || s == null || !s.childLeaves.containsKey(childId)) return null;
    final r = rows(s, childId);
    final tools = s.hasLive() ? s.live.tools : const <String, LiveTool>{};
    return ChatView(
      items: [for (final row in r.rows) ?itemOf(row, client.putImage, live: tools[row.entry.id], photo: (a) => _photo(link, ref, a))],
      truncated: r.missing.isNotEmpty,
      loading: false,
    );
  }

  // A piece of a file on the session's computer, which its pircd reads
  // whatever the agent (ItemDetail part 6).
  Future<FilePiece> _readFile(common.SessionRef ref, String path, int offset) async {
    final link = _links[hex(ref.hostKey)];
    if (link == null || link.closed || link.state(ref.instanceId, ref.sessionId) == null) return const FilePiece.refused(4, noFiles);
    final r = await link.command(ref.instanceId, ref.sessionId, SessionCommand(detail: ItemDetail(ref: path, part: 6, offset: Int64(offset))));
    if (r.hasRejection()) return FilePiece.refused(r.rejection.code, r.rejection.message);
    if (r.whichBody() != SessionReply_Body.detail) return const FilePiece.refused(1, 'the computer answered something else');
    final d = r.detail;
    return FilePiece(Uint8List.fromList(d.data), d.size.toInt(), d.mediaType, d.more, modifiedAt: d.modifiedAt.toInt());
  }

  // A photo's key once fetched; the first ask starts its fetch, piece by
  // piece (ItemDetail part 4), and the chat is given again once it is in.
  // One the computer does not give stays a placeholder.
  String? _photo(ModelLink link, common.SessionRef ref, Attachment a) {
    final k = '${hex(ref.hostKey)} ${ref.instanceId} ${ref.sessionId} ${a.ref}';
    final had = _photos[k];
    if (had != null || _refused.contains(k) || !_fetching.add(k)) return had;
    unawaited(_fetch(link, ref, a).then((got) {
      _fetching.remove(k);
      if (_disposed) return;
      if (got == null) {
        _refused.add(k);
        return;
      }
      _photos[k] = client.putImage(got.type, got.data);
      changed(Uint8List.fromList(ref.hostKey), link, ref.instanceId, ref.sessionId);
    }));
    return null;
  }

  Future<({Uint8List data, String type})?> _fetch(ModelLink link, common.SessionRef ref, Attachment a) async {
    final out = BytesBuilder(copy: false);
    var type = a.mediaType;
    for (;;) {
      if (link.closed) return null;
      final r = await link.command(ref.instanceId, ref.sessionId, SessionCommand(detail: ItemDetail(ref: a.ref, part: 4, offset: Int64(out.length))));
      if (r.whichBody() != SessionReply_Body.detail) return null;
      final d = r.detail;
      if (d.mediaType.isNotEmpty) type = d.mediaType;
      out.add(d.data);
      if (!d.more) break;
      if (d.data.isEmpty || out.length > photoMax) return null;
    }
    return out.isEmpty ? null : (data: out.takeBytes(), type: type);
  }

  var _disposed = false;

  void dispose() {
    _disposed = true;
    _timer?.cancel();
    _timer = null;
    _due.clear();
  }
}

/// A child of the session model as the app shows it.
ChildView childView(Child c) => ChildView(
      id: c.id,
      kind: c.kind,
      title: c.title,
      detail: c.detail,
      model: c.model,
      status: c.state.status,
      stopReason: c.state.stopReason,
      canStop: c.canStop,
      startedAt: c.startedAt.toInt(),
      endedAt: c.endedAt.toInt(),
      canMessage: c.canMessage,
      hasEntries: c.hasEntries,
      cost: c.hasCost() ? c.cost : null,
      toolUses: c.hasToolUses() ? c.toolUses : null,
      handle: c.handle,
      error: c.state.error,
      task: c.task,
      resultEntry: c.resultEntry,
    );
