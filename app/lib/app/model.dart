// What the screens show and do: the client logic's sessions and chats, the
// messages sent and not yet shown, and the requests the core version makes
// (prompt, stop, pi's questions). The relay connection feeds it frames and
// states; the screens listen to it.
import 'dart:async';
import 'dart:convert';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/foundation.dart';

import '../core/attachments.dart';
import '../core/client.dart';
import '../core/conversation.dart';
import '../core/images.dart';
import '../core/names.dart';
import '../core/order.dart';
import '../core/pending.dart';
import '../core/protocol.dart';
import '../core/results.dart';
import '../core/view.dart';
import '../hosted/account.dart' show KeyValues;
import 'chat_cache.dart';

// A prompt to an idle pi is answered once its run starts, which a question
// shown first holds up until the person answers (web/server/app.ts).
const askingMaxMs = 30 * 60 * 1000;

// A file's chunks wait while the connection holds back more than this for
// the session, and give up after backlogWaitMs of it.
const backlogMax = 1 << 20;
const backlogWaitMs = 60 * 1000;

class PircModel extends ChangeNotifier {
  // publicKey: this phone's, so that the relay's list of keys marks its own.
  // backlog: the bytes the connection holds back on their way to a
  // session, for files sent in pieces.
  // viewing: a chat shown (true) or no longer shown (false), for a
  // connection that opens a session's channel only while it is on screen.
  PircModel({required bool Function(Frame) send, String Function()? newId, Clock? clock, this.now = _now, this.cache, List<int>? publicKey, int Function(SessionRef)? backlog, this.viewing, this.agentsKept, String? unsaidAgent = 'pi'}) {
    client = Client(send: send, onEvent: _onEvent, newId: newId, clock: clock, publicKey: publicKey, backlog: backlog, unsaidAgent: unsaidAgent);
    cache?.prune(now());
  }

  static int _now() => DateTime.now().millisecondsSinceEpoch;

  // A turn ended well while its chat was on screen (rating.dart).
  void Function()? onGoodTurn;

  // Whether the chat's latest reply ended without an error.
  bool endedWell(String id) {
    final a = chat(id)?.items.whereType<AssistantItem>().lastOrNull;
    return a != null && !a.streaming && a.error == null && a.stop != 'error' && a.stop != 'aborted';
  }

  late final Client client;
  // Where each session's agent is kept between starts, so that its row shows
  // its mark before its computer says it again.
  final KeyValues? agentsKept;
  // By pi's session ID, the latest last: [agent's id, its name].
  final _agents = <String, List<String>>{};
  static const agentsKey = 'agents.v1';
  static const agentsMax = 500;
  final void Function(SessionRef ref, bool on)? viewing;
  // The sessions on screen, by chat ID, each as told to [viewing]: null
  // for one shown before the session was known, told once it is.
  final _shown = <String, List<SessionRef?>>{};
  // The chats opened lately, seeded into the client (restore) and kept as
  // they change.
  final ChatCache? cache;
  // When each chat was opened, for those kept.
  final _openedAt = <String, int>{};
  // Chats on screen, by session: a turn that ends in one is read, not news.
  final _onScreen = <String, int>{};
  // The sessions whose kept thumbnails were looked for, by pi's session ID.
  final _thumbsSought = <String>{};
  // Milliseconds since the epoch; a test's clock in tests.
  final int Function() now;
  final _starts = Starts();
  var _turnStarts = <String, int>{};
  final _pending = <String, List<Pending<StoredImage>>>{};
  // Each session's files on their way, until their Prompt goes.
  final _uploading = <String, Future<void>>{};
  // Sessions finished since the reader last opened them, by conversation
  // (markKey), so that one quit and resumed in a new process keeps its
  // mark; kept while it is gone, for when it comes back.
  final _news = <String>{};
  // Each session's markKey, by chat ID, as last announced.
  final _keys = <String, String>{};

  // The sessions with news, by chat ID.
  Set<String> get news => {for (final s in client.snapshot().sessions) if (_hasNews(s)) s.id};

  // Where the computer keeps read marks (SessionView.readAt), they are the
  // person's on every device: a session has news while its latest message
  // is later than its mark and it has stopped working, and what is read
  // here goes to the computer (SetRead). Until its answer comes back, the
  // mark sent stands, for sentReadMs at most. Elsewhere the marks are the
  // app's own (_news).
  static const sentReadMs = 15000;
  final _sentReads = <String, ({int at, int until})>{};
  // Each session's latest message's time as last seen, by chat ID: a chat
  // on screen reads what is new, not a mark another device moved.
  final _lastAt = <String, int?>{};
  // Whether the app is in front of the person (app.dart's lifecycle).
  bool _inFront = true;

  static bool _shared(SessionView s) => s.readAt != null && (s.requests?.contains('set_read') ?? false);

  int _readOf(SessionView s) {
    final key = markKey(s);
    final x = _sentReads[key];
    if (x == null) return s.readAt!;
    if (x.at == s.readAt || x.until < now()) {
      _sentReads.remove(key);
      return s.readAt!;
    }
    return x.at;
  }

  bool _hasNews(SessionView s) {
    if (!_shared(s)) return _news.contains(markKey(s));
    final last = s.last;
    return last != null && last.at > _readOf(s) && !s.working && !s.compacting;
  }

  // Read up to `at`, told to the session's computer: never back, but to
  // mark it unread. One the computer did not take is dropped, so that the
  // session shows as it stands.
  void _read(SessionView s, int at, {bool back = false}) {
    if (!_shared(s)) return;
    final key = markKey(s);
    final read = _readOf(s);
    if (back ? read == at : read >= at) return;
    _sentReads[key] = (at: at, until: now() + sentReadMs);
    unawaited(act(s.id, (r) => SessionMessage(setRead: SetRead(requestId: r, at: Timestamp.fromDateTime(DateTime.fromMillisecondsSinceEpoch(at, isUtc: true))))).then((o) {
      if (o.ok || _sentReads[key]?.at != at) return;
      _sentReads.remove(key);
      if (!_gone) notifyListeners();
    }));
  }

  // The app came to the front or went away: the chats on screen are read
  // once the person sees them again.
  set inFront(bool v) {
    if (_inFront == v) return;
    _inFront = v;
    if (!v) return;
    for (final id in _onScreen.keys) {
      final s = session(id);
      final last = s?.last;
      if (s != null && last != null) _read(s, last.at);
    }
    notifyListeners();
  }

  // The read mark's and draft's key of a chat: its conversation's, once
  // its session is known.
  String markKeyOf(String id) {
    if (_keys[id] case final k?) return k;
    final s = session(id);
    return s == null ? id : markKey(s);
  }
  var _nextKey = 0;

  RelayView get relay => client.snapshot().relay;

  // The sessions in the list's order (core/order.dart). A machine's
  // launcher is not one (launchers).
  List<SessionView> get sessions {
    final list = [for (final s in client.snapshot().sessions) if (s.startsAgents != true) s];
    _turnStarts = _starts.update(list);
    // One row per conversation: a resumed one in a new process is the same.
    return onePerConversation(list)..sort(compare(title));
  }

  SessionView? session(String id) => client.snapshot().sessions.where((s) => s.id == id && s.startsAgents != true).firstOrNull;

  // Each machine's launcher, apart from the sessions: connected, or gone and
  // since when, until it is back or the app starts again.
  List<Launcher> get launchers => _launchers.values.toList();
  final _launchers = <String, Launcher>{};

  // The hosts asking to join, oldest first, for any client to approve or
  // reject (docs/design.md, 5.3).
  List<PendingHostView> get pendingHosts => client.snapshot().pendingHosts;

  ChatView? chat(String id) => client.chat(id);

  // Seeds the client with the chats kept on the phone, before connecting,
  // so that each shows at once and only what is new is fetched.
  Future<void> restore() async {
    try {
      final v = await agentsKept?.get(agentsKey);
      if (v != null) {
        for (final MapEntry(key: sessionId, value: a) in (jsonDecode(v) as Map<String, Object?>).entries) {
          if (a case [String id, String name]) {
            _agents[sessionId] = [id, name];
            client.seedAgent(sessionId, id, name);
          }
        }
      }
    } on Object {
      // Not readable: each agent is learnt again.
    }
    final kept = await cache?.loadAll() ?? const {};
    for (final MapEntry(key: sessionId, value: chat) in kept.entries) {
      client.seed(sessionId, chat);
    }
  }

  // When a working session's turn started, by the host's clock, as the list
  // last saw it.
  int? turnStart(String id) {
    sessions;
    return _turnStarts[id];
  }

  List<Pending<StoredImage>> pending(String id) => _pending[id] ?? const [];

  void _onEvent(ViewEvent e) {
    switch (e) {
      case SessionChanged(:final session) when session.startsAgents == true:
        _launchers[machineOf(session)] = Launcher(session);
      case SessionGone(:final id) when _launchers.values.any((l) => l.session.id == id):
        _launchers.updateAll((_, l) => l.session.id == id && l.offlineSince == null ? Launcher(l.session, offlineSince: now()) : l);
      case SessionChanged(:final session):
        _keepAgent(session);
        _shownKnown(session.id);
        final was = _working[session.id];
        _working[session.id] = session.working;
        final key = _keys[session.id] = markKey(session);
        // Read while on screen, in this process or another of its conversation.
        final seen = _onScreen.keys.any((id) => markKeyOf(id) == key);
        if (was == true && !session.working && !seen) _news.add(key);
        final lastAt = session.last?.at;
        final newLast = _lastAt[session.id] != lastAt;
        _lastAt[session.id] = lastAt;
        if (seen && _inFront && newLast && lastAt != null) _read(session, lastAt);
        if (was == true && !session.working && seen && endedWell(session.id)) onGoodTurn?.call();
        _settle(session.id);
      case ChatReset(:final id) || ChatItemChanged(:final id):
        _settle(id);
        _keep(id);
      case SessionGone(:final id):
        _openedAt.remove(id);
        _pending.remove(id);
        _keys.remove(id);
        _working.remove(id);
        _lastAt.remove(id);
      default:
    }
    _chatOnly = e is ChatReset || e is ChatItemChanged || e is ChatDelta || e is ToolProgressChanged || e is ExtensionUiChanged;
    notifyListeners();
    _chatOnly = false;
  }

  // What the session list shows changed: every change but a chat's own (a
  // reply growing word by word), which only its chat shows.
  final lists = _Lists();
  bool _chatOnly = false;

  @override
  void notifyListeners() {
    _watchLost();
    super.notifyListeners();
    if (!_chatOnly) lists.notify();
  }

  // pi idle with a message of this app's still queued or sent: stopped, pi
  // puts its queue back in its own input box, unsent; after lostMs the
  // message says so (web/page/src/Chat.tsx).
  static const lostMs = 5000;
  final _lostTimers = <String, Object>{};

  void _watchLost() {
    bool waiting(Pending<StoredImage> p) => p.state == 'queued' || p.state == 'sent';
    for (final id in {..._pending.keys, ..._lostTimers.keys}) {
      final s = session(id);
      final idle = s != null && !s.working && !s.compacting;
      if (idle && pending(id).any(waiting)) {
        _lostTimers[id] ??= client.clock.setTimeout(() {
          _lostTimers.remove(id);
          final ps = _pending[id];
          if (ps == null) return;
          _pending[id] = [for (final p in ps) waiting(p) ? p.copyWith(state: 'lost') : p];
          notifyListeners();
        }, lostMs);
      } else {
        client.clock.clearTimeout(_lostTimers.remove(id));
      }
    }
  }

  final _working = <String, bool>{};

  void _settle(String id) {
    final ps = _pending[id];
    final items = client.chat(id)?.items;
    if (ps == null || items == null) return;
    final next = settle(ps, items);
    if (identical(next, ps)) return;
    // The images of a message now shown from its copy, kept to show
    // until the copy's own come (a photo fetched by its ref).
    for (final p in ps) {
      if (p.images != null && !next.contains(p)) _sentImages[p.requestId] = p.images!;
    }
    while (_sentImages.length > sentImagesKept) {
      _sentImages.remove(_sentImages.keys.first);
    }
    _pending[id] = next;
  }

  final _sentImages = <String, List<StoredImage>>{};

  /// How many sent messages' images are kept once shown from their copy.
  static const sentImagesKept = 16;

  /// The [i]th image this app sent with the request, while kept.
  Uint8List? sentImage(String? requestId, int i) {
    final x = requestId == null ? null : _sentImages[requestId];
    return x == null || i >= x.length ? null : x[i].data;
  }

  // Marked read or unread from the list, as a mail app's: unread, it is
  // news again until its chat is next opened.
  void markRead(String id) {
    final s = session(id);
    final last = s?.last;
    if (s != null && last != null && _shared(s)) {
      _read(s, last.at);
      return notifyListeners();
    }
    if (_news.remove(markKeyOf(id))) notifyListeners();
  }

  void markUnread(String id) {
    final s = session(id);
    final last = s?.last;
    if (s != null && last != null && _shared(s)) {
      _read(s, last.at - 1, back: true);
      return notifyListeners();
    }
    if (_news.add(markKeyOf(id))) notifyListeners();
  }

  var _gone = false;

  @override
  void dispose() {
    _gone = true;
    for (final t in _lostTimers.values) {
      client.clock.clearTimeout(t);
    }
    _lostTimers.clear();
    super.dispose();
  }

  // The reader opened the chat: it is no longer news, and it is kept; the
  // thumbnails kept with it shown, for the images the relay sends no more.
  void opened(String id) {
    _onScreen[id] = (_onScreen[id] ?? 0) + 1;
    if (viewing != null) {
      final ref = client.refOf(id);
      (_shown[id] ??= []).add(ref);
      if (ref != null) viewing!(ref, true);
    }
    _openedAt[id] = now();
    _keep(id);
    final here = session(id);
    final last = here?.last;
    if (here != null && last != null && _inFront) _read(here, last.at);
    // A chat opens as a screen is built: the list hears of it after.
    if (_news.remove(markKeyOf(id)) || (here != null && _shared(here))) {
      scheduleMicrotask(() {
        if (!_gone) notifyListeners();
      });
    }
    final s = session(id);
    if (cache != null && s != null && _thumbsSought.add(s.sessionId)) {
      cache!.images(s.sessionId).then((thumbs) {
        if (thumbs.isEmpty) {
          // None, or not readable now (the phone locked): sought again.
          _thumbsSought.remove(s.sessionId);
          return;
        }
        for (final MapEntry(:key, :value) in thumbs.entries) {
          client.seedImage(key, value);
        }
        notifyListeners();
      });
    }
  }

  // A chat shown before its session was known: told now.
  void _shownKnown(String id) {
    final refs = _shown[id];
    if (refs == null || !refs.contains(null)) return;
    final ref = client.refOf(id);
    if (ref == null) return;
    for (var i = 0; i < refs.length; i++) {
      if (refs[i] == null) {
        refs[i] = ref;
        viewing?.call(ref, true);
      }
    }
  }

  // A chat held up from the list, its last exchange shown: its channel
  // open while it shows, as an opened chat's, but neither read nor kept.
  void peek(String id) {
    final ref = client.refOf(id);
    (_shown[id] ??= []).add(ref);
    if (ref != null) viewing?.call(ref, true);
  }

  void unpeek(String id) {
    final refs = _shown[id];
    if (refs == null || refs.isEmpty) return;
    final ref = refs.removeLast();
    if (refs.isEmpty) _shown.remove(id);
    if (ref != null) viewing?.call(ref, false);
  }

  // The reader left the chat.
  void left(String id) {
    final n = (_onScreen[id] ?? 0) - 1;
    if (n > 0) {
      _onScreen[id] = n;
    } else {
      _onScreen.remove(id);
    }
    final refs = _shown[id];
    if (refs == null || refs.isEmpty) return;
    final ref = refs.removeLast();
    if (refs.isEmpty) _shown.remove(id);
    if (ref != null) viewing?.call(ref, false);
  }

  void _keepAgent(SessionView s) {
    final id = s.agent, name = s.agentName;
    if (agentsKept == null || id == null || name == null) return;
    final had = _agents.remove(s.sessionId);
    _agents[s.sessionId] = [id, name];
    while (_agents.length > agentsMax) {
      _agents.remove(_agents.keys.first);
    }
    if (had != null && had[0] == id && had[1] == name) return;
    agentsKept!.set(agentsKey, jsonEncode(_agents));
  }

  // Keeps an opened chat once its history has come.
  void _keep(String id) {
    final at = _openedAt[id];
    final live = client.chat(id);
    final s = session(id);
    if (cache == null || at == null || live == null || live.loading || s == null) return;
    cache!.save(s.sessionId, live, at, image: client.image);
  }

  // --- Requests -----------------------------------------------------------

  // Sends a message; it shows until pi's copy of it does. delivery is
  // "steer" or "followUp" while pi works.
  // Sends a message, with images (each within pi's limits, attach.dart)
  // and files, whose bytes go first.
  // A retry passes its files' ids again (fileIds), so that their chunks
  // start those uploads afresh rather than leave them counted against the
  // session's cap.
  Future<Outcome> prompt(String id, String text,
      {List<StoredImage> images = const [], List<OutgoingFile> files = const [], List<String>? fileIds, String? delivery, int? retryKey}) async {
    final items = client.chat(id)?.items ?? const [];
    final key = retryKey ?? _nextKey++;
    final requestId = client.id();
    final ids = fileIds != null && fileIds.length == files.length ? fileIds : [for (final _ in files) client.id()];
    final sent = Pending<StoredImage>(
        key: key, requestId: requestId, text: text, images: images.isEmpty ? null : images, files: files.isEmpty ? null : files, fileIds: files.isEmpty ? null : ids,
        delivery: delivery, state: 'sending', before: userIds(items));
    _pending[id] = [...pending(id).where((p) => p.key != key), sent];
    notifyListeners();
    // In order: a message waits for the files of one sent before it, whose
    // Prompt goes once they have.
    final ahead = _uploading[id];
    final mine = files.isEmpty ? null : Completer<void>();
    if (mine != null) _uploading[id] = mine.future;
    void done() {
      if (mine == null) return;
      mine.complete();
      if (identical(_uploading[id], mine.future)) _uploading.remove(id);
    }

    if (ahead != null) await ahead;
    final total = files.fold(0, (n, f) => n + f.data.length);
    final unsent = files.isEmpty
        ? null
        : total > attachmentsMax
            ? 'the files come to more than ${sizeText(attachmentsMax)}'
            : await _sendFiles(id, files, ids);
    if (unsent != null) {
      done();
      return _answer(id, key, outcome(errorReply(requestId, ErrorCode.ERROR_CODE_INVALID, unsent)));
    }
    final asked = now();
    final m = SessionMessage(
      prompt: Prompt(
        requestId: requestId,
        text: text,
        images: [for (final i in images) Image(mimeType: i.mimeType, data: i.data)],
        attachments: [
          for (final (n, f) in files.indexed) Attachment(id: ids[n], name: f.name, mimeType: f.mimeType, size: Int64(f.data.length)),
        ],
        delivery: delivery == 'steer'
            ? Delivery.DELIVERY_STEER
            : delivery == 'followUp'
                ? Delivery.DELIVERY_FOLLOW_UP
                : Delivery.DELIVERY_UNSPECIFIED,
      ),
    );
    final reply = client.ask(id, m, () => client.compacting(id) || (client.asking(id) && now() - asked < askingMaxMs));
    done();
    return _answer(id, key, outcome(await reply));
  }

  Outcome _answer(String id, int key, Outcome o) {
    _pending[id] = [
      for (final p in pending(id))
        if (p.key != key) p else ?answered(p, o.ok, o.message, !o.ok && o.code == 'TIMEOUT'),
    ];
    _settle(id);
    notifyListeners();
    return o;
  }

  // Sends a failed message again, in its place.
  Future<Outcome> retry(String id, Pending<StoredImage> p) =>
      prompt(id, p.text, images: p.images ?? const [], files: p.files ?? const [], fileIds: p.fileIds, delivery: p.delivery, retryKey: p.key);

  // Sends files' chunks, each once the connection holds back less than
  // backlogMax for the session; why not, if they could not all go.
  Future<String?> _sendFiles(String id, List<OutgoingFile> files, List<String> ids) async {
    if (!client.takes(id, takesFiles)) return "this session's extension does not take files; update it";
    for (final (n, f) in files.indexed) {
      for (final c in chunksOf(ids[n], f.data)) {
        final until = now() + backlogWaitMs;
        while (client.waiting(id) > backlogMax) {
          if (now() > until) return 'the computer is not taking the files';
          await Future<void>.delayed(const Duration(milliseconds: 50));
        }
        if (!client.tell(id, SessionMessage(attachmentChunk: c))) return 'not connected to the computer';
      }
    }
    return null;
  }

  void dismiss(String id, Pending<StoredImage> p) {
    _pending[id] = [for (final x in pending(id)) if (x.key != p.key) x];
    notifyListeners();
  }

  // One of the session's actions (the web page's, web/server/app.ts's
  // COMMANDS): the request, made with a fresh request ID, answered. A
  // compaction, which takes minutes, is waited for while the session says
  // it compacts, up to 15 minutes.
  Future<Outcome> act(String id, SessionMessage Function(String requestId) request, {bool compacts = false}) async {
    final until = now() + 15 * 60 * 1000;
    return outcome(await client.ask(id, request(client.id()), compacts ? () => client.compacting(id) && now() < until : null));
  }

  // Stops pi's turn, as Esc in its terminal.
  Future<Outcome> stop(String id) async => outcome(await client.ask(id, SessionMessage(abort: Abort(requestId: client.id()))));

  // Answers one of the session's questions: an option's index for a select,
  // yes or no for a confirm, text for an input, or dismissed for any, which
  // closes it and stops the turn. A note for pi goes with an option or a
  // yes or no, in the same message, so that pi reads both in one step.
  // A questionnaire's answer is its replies, one for each question, with
  // the note for the whole.
  Future<Outcome> answer(String id, String questionId,
      {int? option, bool? confirmed, String? text, List<QuestionnaireReply>? replies, bool dismissed = false, String note = ''}) async {
    final a = Answer(requestId: client.id(), questionId: questionId);
    if (note.isNotEmpty && (option != null || confirmed != null || replies != null)) a.note = note;
    if (replies != null) {
      a.questionnaire = QuestionnaireAnswer(replies: replies);
    } else if (option != null) {
      a.option = option;
    } else if (confirmed != null) {
      a.confirmed = confirmed;
    } else if (text != null) {
      a.text = text;
    } else {
      a.dismissed = dismissed;
    }
    return outcome(await client.ask(id, SessionMessage(answer: a)));
  }
}

// A machine's name as the lists show it: its relay label, else its own.
String machineOf(SessionView s) => s.hostLabel.isNotEmpty ? s.hostLabel : s.hostname;

// A machine's launcher (SessionView.startsAgents): the pi that starts agents
// there with none running, never listed as a session; gone, since when, as
// the app last saw it.
class Launcher {
  const Launcher(this.session, {this.offlineSince});
  final SessionView session;
  // Milliseconds since the epoch; null while connected.
  final int? offlineSince;

  // Whether it can start an agent now: connected, and not saying why not.
  bool get usable => offlineSince == null && session.launcherUnavailable == null;
}

class _Lists extends ChangeNotifier {
  void notify() => notifyListeners();
}
