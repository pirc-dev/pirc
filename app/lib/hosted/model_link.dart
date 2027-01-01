// A computer's sessions over the session protocol v2 (pirc.v2alpha1,
// channel.proto), on a channel to its host endpoint once its ListState
// says it serves v2: the hello, the computer, every session's info, the
// watched sessions subscribed and held as the model's state
// (core/session_state.dart), the entries before what each holds paged in,
// and commands to a session or to the computer. The app's screens read the state itself;
// nothing is turned into today's protocol. The web's counterpart is
// web/core/hosted/model.ts.
import 'dart:async';
import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';

import '../core/attachments.dart' show FileUpload, OutgoingFile;
import '../core/session_state.dart';
import '../gen/pirc/v2alpha1/channel.pb.dart';
import '../gen/pirc/v2alpha1/computer.pb.dart';
import '../gen/pirc/v2alpha1/session.pb.dart';
import '../core/pending.dart' show computerDropped;

/// The model version this client speaks, and its minor (ClientHello).
const model = 2;
const minor = 7;

/// Older entries asked for at once.
const olderPage = 200;

/// An Upload command's data, at most: below session.proto's cap on a part
/// (extension/src/pircd/model.ts, UPLOAD_PART_MAX), and within the 256 KiB
/// older computers take.
const uploadPart = 256 * 1024;
// The parts of one upload in flight at once, in order.
const uploadWindow = 4;

/// What a Send may come to: a channel frame's cap (channel.dart, frameMax)
/// less room for the frame around it. The computer ends a channel sent more.
const sendMax = 1 << 20;

/// Why a request got no reply: the channel to the computer ended first.
const dropped = computerDropped;

/// Why a request was not sent: one frame cannot carry it.
const tooLarge = 'too large to send in one message';

/// Replacements told before their session came, at most.
const replacingKept = 64;

/// Requests closed lately, kept per session.
const closedKept = 5;

final _random = Random.secure();

/// A random key of 128 bits, in hex: idempotency keys and upload refs.
String randomKey() => [for (var i = 0; i < 16; i++) _random.nextInt(256).toRadixString(16).padLeft(2, '0')].join();

/// A request that no longer waits, with what it asked and how it ended
/// (session.proto, RequestClosed).
class Closed {
  Closed({required this.requestId, required this.title, required this.outcome, required this.answeredBy, required this.reason, required this.at});
  final String requestId;
  final String title;
  final int outcome;
  final String answeredBy;
  final String reason;
  final DateTime at;
}

/// What the link needs of its channel.
abstract class V2Channel {
  /// Sends a ClientFrame's bytes; false when the channel does not take v2.
  bool sendV2(Uint8List frame);

  /// Ends the channel for a fault of the computer's.
  void fault(String why);
}

class _Parts {
  _Parts(this.epoch, this.seq, this.state);
  final String epoch;
  final Int64 seq;
  final SessionState state;
}

// A session as this client holds it.
// Rejection.code: the session is not on the computer (channel.proto).
const _rejectedGone = 4;

class _Held {
  _Held(this.instance, this.session);
  final String instance;
  final String session;
  // Its info from SessionEntry, and once subscribed its state whole.
  SessionInfo? info;
  SessionState? state;
  // Where the state stands (Snapshot, Changes).
  var epoch = '';
  var seq = Int64.ZERO;
  var watched = false;
  // Watched, and refused because the computer does not have it yet (a
  // pircd just started, its agents not back): watched once it comes.
  var awaited = false;
  // A snapshot in parts, until its last.
  _Parts? parts;
  // The requests closed lately, newest last (the state keeps only open ones).
  final closed = <Closed>[];
  // The state is the session's now: a snapshot came since the last watch.
  // Until then it is not shown or paged.
  var current = false;
  // Unsubscribes not answered yet: frames of the subscription before them
  // may still be on their way, and are dropped.
  var draining = 0;
  // Subscribes sent, so that a refusal undoes only its own.
  var watches = 0;
  // The agent instance of the session this one took the place of (a
  // SessionGone's replaced_by), so that a client showing that one follows.
  String? replaces;
  // A page on its way, per log ('' the session's own).
  final paging = <String>{};
  // Children whose Expand off pircd has not answered yet: what of them is
  // still on its way is ignored (channel.proto, Expand).
  final dropping = <String, int>{};
  // Carried from the link of an earlier channel (ModelLink.carry): its state
  // is shown as it stands from its watch, and only what came after it is
  // sent, or the session whole when pircd no longer can.
  var resumed = false;
}

/// A session's place: its pi and its ID on the computer.
typedef SessionKey = ({String instance, String session});

/// What a closed link held of its sessions, for the next channel's
/// (ModelLink.carry).
class Carried {
  Carried._(this._held);
  final Map<String, _Held> _held;

  bool get isEmpty => _held.isEmpty;

  /// As bytes, to keep on the phone (KeptCopies): each session's state and
  /// position, those whose state is larger than [stateMax] left out.
  Uint8List toBytes({int stateMax = copyStateMax}) => utf8.encode(jsonEncode({
        'v': 1,
        'sessions': [
          for (final h in _held.values)
            if (h.state!.writeToBuffer() case final b when b.length <= stateMax)
              {'instance': h.instance, 'session': h.session, 'epoch': h.epoch, 'seq': h.seq.toString(), 'state': base64.encode(b)},
        ],
      }));

  /// What [toBytes] gave; none of it when it does not read.
  static Carried fromBytes(List<int> bytes) {
    final out = <String, _Held>{};
    try {
      final j = jsonDecode(utf8.decode(bytes)) as Map<String, Object?>;
      if (j['v'] != 1) return Carried._(out);
      for (final x in j['sessions'] as List<Object?>) {
        final m = x as Map<String, Object?>;
        final state = SessionState.fromBuffer(base64.decode(m['state'] as String));
        final h = _Held(m['instance'] as String, m['session'] as String)
          ..state = state
          ..info = state.hasInfo() ? state.info : null
          ..epoch = m['epoch'] as String
          ..seq = Int64.parseInt(m['seq'] as String)
          ..resumed = true;
        if (h.epoch.isEmpty) continue;
        out[ModelLink._key(h.instance, h.session)] = h;
      }
    } on Object {
      return Carried._({});
    }
    return Carried._(out);
  }
}

/// The largest state of a session kept on the phone (Carried.toBytes):
/// a larger one comes whole again after the app was closed.
const copyStateMax = 8 << 20;

class ModelLink {
  /// [from]: what the link of this computer's last channel held, so that a
  /// session subscribes from where its copy stands and takes only what it
  /// missed (channel.proto, Subscribe), not the session whole.
  ModelLink(this.channel, {this.changed, this.log, Carried? from}) : _carried = {...?from?._held};

  final V2Channel channel;

  /// The computer, or a session's state, changed (both null: the computer).
  final void Function(String? instance, String? session)? changed;
  final void Function(String m)? log;

  Computer? computer;
  var epoch = '';

  /// This client as pircd names it (HostWelcome.client).
  var client = '';

  /// Every session has been sent once since the welcome.
  var listed = false;

  final _held = <String, _Held>{};
  /// Sessions taken whole on this link (Snapshot), as a test counts them.
  var wholes = 0;

  // The earlier link's copies, until pircd lists the session again, or has
  // listed every one (HostFrame.listed) and the rest are gone.
  final Map<String, _Held> _carried;
  var _seq = Int64.ZERO;
  final _replies = <Int64, Completer<Reply?>>{};
  // What a reply changes, run as it is read, before any frame after it.
  final _settle = <Int64, void Function(Reply?)>{};
  var _closed = false;

  static String _key(String instance, String session) => '$instance $session';

  /// Says hello; false when the channel does not take v2.
  bool start() => _sendFrame(ClientFrame(hello: ClientHello(models: [model], minor: minor)));

  /// The channel ended: every reply waiting fails, and nothing more is sent.
  void close() {
    _closed = true;
    for (final w in _settle.values) {
      w(null);
    }
    _settle.clear();
    for (final w in _replies.values) {
      w.complete(null);
    }
    _replies.clear();
  }

  bool get closed => _closed;

  /// What this link holds of each session, at the position it stands, for
  /// the link of the computer's next channel.
  Carried carry() => Carried._({
        for (final MapEntry(:key, value: h) in _held.entries)
          if (h.state != null && h.epoch.isNotEmpty && h.parts == null)
            key: _Held(h.instance, h.session)
              ..info = h.info
              ..state = h.state
              ..epoch = h.epoch
              ..seq = h.seq
              ..replaces = h.replaces
              ..closed.addAll(h.closed)
              ..resumed = true,
      });

  /// A session's state while subscribed and current; its info alone else;
  /// nothing once the link closed.
  SessionState? state(String instance, String session) {
    if (_closed) return null;
    final h = _held[_key(instance, session)];
    return h == null ? null : _shown(h);
  }

  SessionState? _shown(_Held h) {
    if (h.current && h.state != null) return h.state;
    return h.info == null ? null : SessionState(info: h.info);
  }

  /// Whether a session's state is whole and current: subscribed, its
  /// snapshot come.
  bool current(String instance, String session) => _held[_key(instance, session)]?.current ?? false;

  /// The requests of a session closed lately, newest last.
  List<Closed> closings(String instance, String session) => List.unmodifiable(_held[_key(instance, session)]?.closed ?? const <Closed>[]);

  /// The sessions this computer runs, with their info.
  List<({String instance, String session, SessionInfo? info})> sessions() => [
        for (final h in _held.values) (instance: h.instance, session: h.session, info: h.info),
      ];

  // --- From the computer -----------------------------------------------------

  /// A HostFrame's bytes from the channel.
  void receive(Uint8List bytes) {
    final HostFrame f;
    try {
      f = HostFrame.fromBuffer(bytes);
    } catch (_) {
      return channel.fault('a v2 frame did not parse');
    }
    switch (f.whichBody()) {
      case HostFrame_Body.welcome:
        epoch = f.welcome.epoch;
        client = f.welcome.client;
      case HostFrame_Body.computer:
        computer = f.computer;
        changed?.call(null, null);
      case HostFrame_Body.session:
        final ref = f.session.ref;
        if (ref.instance.isEmpty || ref.session.isEmpty) return;
        final h = _hold(ref.instance, ref.session);
        h.info = f.session.info;
        h.state?.info = f.session.info;
        if (h.awaited) {
          h.awaited = false;
          watch(h.instance, h.session);
        }
        changed?.call(h.instance, h.session);
      case HostFrame_Body.gone:
        final ref = f.gone.ref;
        _held.remove(_key(ref.instance, ref.session));
        _carried.remove(_key(ref.instance, ref.session));
        changed?.call(ref.instance, ref.session);
        // The session that took its place: told now when held, else once it comes.
        final by = f.gone.replacedBy;
        if (by.instance.isNotEmpty && by.session.isNotEmpty && by.instance != ref.instance) {
          final nk = _key(by.instance, by.session);
          final n = _held[nk];
          if (n != null) {
            n.replaces = ref.instance;
            changed?.call(n.instance, n.session);
          } else {
            _replacing.remove(nk);
            _replacing[nk] = ref.instance;
            if (_replacing.length > replacingKept) _replacing.remove(_replacing.keys.first);
          }
        }
      case HostFrame_Body.listed:
        listed = true;
        _carried.clear();
        changed?.call(null, null);
      case HostFrame_Body.reply:
        _settle.remove(f.reply.clientSeq)?.call(f.reply);
        _replies.remove(f.reply.clientSeq)?.complete(f.reply);
      case HostFrame_Body.snapshot:
        final s = f.snapshot;
        final h = _held[_key(s.ref.instance, s.ref.session)];
        if (h == null || !h.watched || h.draining > 0) return;
        final p = h.parts;
        if (p == null) {
          h.parts = _Parts(s.epoch, s.seq, s.hasState() ? s.state.deepCopy() : SessionState());
        } else {
          p.state.entries.addAll(s.state.entries);
        }
        if (s.more) return;
        final whole = h.parts!;
        h.parts = null;
        _snapshot(h, whole);
      case HostFrame_Body.changes:
        final c = f.changes;
        final h = _held[_key(c.ref.instance, c.ref.session)];
        final s = h?.state;
        if (h == null || s == null || !h.watched || !h.current || h.draining > 0) return;
        for (final e in c.events) {
          if (e.whichBody() != SessionEvent_Body.requestClosed) continue;
          final rc = e.requestClosed;
          final r = s.requests.where((x) => x.id == rc.requestId).firstOrNull;
          h.closed.add(Closed(requestId: rc.requestId, title: r?.title ?? '', outcome: rc.outcome, answeredBy: rc.answeredBy, reason: rc.reason, at: DateTime.now()));
          if (h.closed.length > closedKept) h.closed.removeAt(0);
        }
        for (final e in c.events) {
          applyEvent(s, e, allChildren: false);
        }
        h.seq = c.seq;
        if (s.hasInfo()) h.info = s.info;
        changed?.call(h.instance, h.session);
      case HostFrame_Body.childLog:
        final c = f.childLog;
        final h = _held[_key(c.ref.instance, c.ref.session)];
        final s = h?.state;
        if (h == null || s == null || !h.current || !h.watched || h.draining > 0 || h.dropping.containsKey(c.childId)) return;
        applyChildLog(s, c.childId, c.entries, c.leaf);
        changed?.call(h.instance, h.session);
      case HostFrame_Body.notSet:
        return;
    }
  }

  _Held _hold(String instance, String session) {
    final k = _key(instance, session);
    return _held.putIfAbsent(k, () => _carried.remove(k) ?? (_Held(instance, session)..replaces = _replacing.remove(k)));
  }

  /// The agent instance of the session a held one took the place of, if any
  /// (SessionGone.replaced_by).
  String? replaces(String instance, String session) => _held[_key(instance, session)]?.replaces;

  // A replacing session told before it came: its key to the instance it replaces.
  final _replacing = <String, String>{};

  // A session whole: the entries held stay, the rest is the snapshot's
  // (channel.proto, Snapshot).
  void _snapshot(_Held h, _Parts p) {
    wholes++;
    final had = h.state;
    final s = had == null ? p.state : applySnapshot(had, p.state);
    for (final c in h.dropping.keys) {
      dropChildLog(s, c);
    }
    h.current = true;
    h.state = s;
    h.epoch = p.epoch;
    h.seq = p.seq;
    if (s.hasInfo()) h.info = s.info;
    changed?.call(h.instance, h.session);
  }

  // --- From the app ----------------------------------------------------------

  /// A session's events from now on (channel.proto, Subscribe), from where
  /// this client's copy stands.
  void watch(String instance, String session) {
    final h = _hold(instance, session);
    h.awaited = false;
    if (h.watched) return;
    h.watched = true;
    // A copy carried from the last channel is shown as it stands: on this
    // channel pircd sends only what came after it, or the session whole.
    h.current = h.resumed && h.state != null;
    h.resumed = false;
    h.parts = null;
    // From where its copy stands. After an Unsubscribe the session comes
    // whole, so the state waits for that snapshot before it is current.
    final from = h.state != null && h.epoch.isNotEmpty ? Position(epoch: h.epoch, seq: h.seq) : null;
    // A refusal undoes this subscribe only, not one made since.
    final watches = ++h.watches;
    unawaited(_ask(instance, session, Send(subscribe: Subscribe(from: from)), settled: (r) {
      if (r == null || r.whichResult() != Reply_Result.rejected || h.watches != watches || !h.watched) return;
      h.watched = false;
      h.current = false;
      h.awaited = r.rejected.code == _rejectedGone;
      log?.call('hosted: subscribing to $session refused: ${r.rejected.message}');
      changed?.call(instance, session);
    }));
  }

  /// No more of a session's events. Its state is kept for its position on
  /// the next subscribe, not shown.
  void unwatch(String instance, String session) {
    final h = _held[_key(instance, session)];
    h?.awaited = false;
    if (h == null || !h.watched) return;
    h.watched = false;
    h.current = false;
    h.parts = null;
    h.draining++;
    unawaited(_ask(instance, session, Send(unsubscribe: Unsubscribe()), settled: (_) => h.draining--));
    changed?.call(instance, session);
  }

  /// Whether the conversation ('' the session's own, else an expanded
  /// child's) has entries before those held, to page in.
  bool hasOlder(String instance, String session, {String childId = ''}) {
    final h = _held[_key(instance, session)];
    final s = h?.state;
    if (h == null || s == null || !h.current) return false;
    return conversation(s, childId).missing.isNotEmpty;
  }

  /// Pages in the entries before those held of a conversation, one page
  /// (channel.proto Older). A page is right whenever it comes. False when
  /// there was none to ask for, or none came.
  Future<bool> older(String instance, String session, {String childId = ''}) async {
    final h = _held[_key(instance, session)];
    final s = h?.state;
    if (h == null || s == null || !h.current || h.paging.contains(childId)) return false;
    final upto = conversation(s, childId).missing;
    if (upto.isEmpty) return false;
    h.paging.add(childId);
    try {
      final r = await _ask(instance, session, Send(older: Older(limit: olderPage, upto: upto)));
      if (r == null || r.whichResult() != Reply_Result.older) return false;
      final now = h.state;
      if (now == null) return false;
      applyPage(now, r.older);
      changed?.call(instance, session);
      return true;
    } finally {
      h.paging.remove(childId);
    }
  }

  /// Asks for a child's entries (on) or stops them (channel.proto, Expand);
  /// its log comes as ChildLog.
  Future<bool> expand(String instance, String session, String childId, bool on) async {
    final h = _held[_key(instance, session)];
    if (!on && h != null) {
      // Dropped as it is sent, and what of it is on its way ignored until
      // pircd answers.
      final s = h.state;
      if (s != null) dropChildLog(s, childId);
      h.dropping[childId] = (h.dropping[childId] ?? 0) + 1;
      changed?.call(instance, session);
    }
    try {
      final r = await _ask(instance, session, Send(expand: Expand(childId: childId, on: on)));
      return r != null && r.whichResult() != Reply_Result.rejected;
    } finally {
      if (!on && h != null) {
        final n = h.dropping[childId]! - 1;
        if (n > 0) {
          h.dropping[childId] = n;
        } else {
          h.dropping.remove(childId);
        }
      }
    }
  }


  /// A command to a session (session.proto, SessionCommand), under a key of
  /// its own unless it has one: its reply, or why not.
  Future<SessionReply> command(String instance, String session, SessionCommand cmd) async {
    if (cmd.idempotencyKey.isEmpty) cmd.idempotencyKey = randomKey();
    final r = await _ask(instance, session, Send(command: cmd));
    if (r != null && r.whichResult() == Reply_Result.command) return r.command;
    return SessionReply(rejection: r != null && r.whichResult() == Reply_Result.rejected ? r.rejected : _rejection(4, dropped));
  }

  /// A prompt with files: each file, and each image given inline, sent
  /// ahead as Upload commands in parts, then the prompt naming them by ref,
  /// under [idempotencyKey] when given: the prompt then fits in one frame,
  /// which images inline would not. Its reply, or why not.
  Future<SessionReply> prompt(String instance, String session, Prompt p, List<FileUpload> files, {String? idempotencyKey}) async {
    for (final a in p.attachments) {
      if (a.inline.isEmpty) continue;
      final u = FileUpload(OutgoingFile(name: a.name, mimeType: a.mediaType, data: Uint8List.fromList(a.inline)));
      final why = await upload(instance, session, u);
      if (why != null) return SessionReply(rejection: why);
      a.clearInline();
      a.ref = u.ref!;
    }
    for (final u in files) {
      final why = await upload(instance, session, u);
      if (why != null) return SessionReply(rejection: why);
      p.attachments.add(Attachment(ref: u.ref!, name: u.file.name, mediaType: u.file.mimeType, size: Int64(u.file.size)));
    }
    return command(instance, session, SessionCommand(prompt: p, idempotencyKey: idempotencyKey));
  }

  /// A file's bytes as Upload commands in parts, each read as it goes,
  /// uploadWindow of them in flight, in order, under the upload's ref: from
  /// where the computer's taking stopped (acked) when it has one, or from
  /// where it says it stopped; else from 0 under a new ref, as again when
  /// it refuses to carry on. Null once it took all, else why not;
  /// [FileUpload.cut] when the connection went.
  Future<Rejection?> upload(String instance, String session, FileUpload u) async {
    if (u.complete && u.ref != null) return null;
    u.busy = true;
    try {
      var afresh = false;
      while (true) {
        if (u.ref == null) u.acked = 0;
        u.ref ??= randomKey();
        final from = u.acked;
        final why = await _parts(instance, session, u);
        if (why == null) {
          u.complete = true;
          return null;
        }
        if (why.message == dropped) {
          u.cut = true;
          return why;
        }
        // "the upload has N bytes: its next part starts there"
        final has = _has.firstMatch(why.message);
        final n = has == null ? null : min(int.parse(has.group(1)!), u.file.size);
        if (n != null && n != u.acked) {
          u.acked = n;
          continue;
        }
        // Not when busy with it (2), out of room (7) or its disk is full.
        if (from > 0 && u.acked == from && !afresh && why.code != 2 && why.code != 7 && !why.message.contains('disk')) {
          afresh = true;
          u.ref = null;
          continue;
        }
        return why;
      }
    } finally {
      u.busy = false;
    }
  }

  static final _has = RegExp(r'the upload has (\d+) bytes');

  // The parts from acked on, uploadWindow in flight; acked moves as each,
  // in order, is taken. Null once the last is, else the first refusal.
  Future<Rejection?> _parts(String instance, String session, FileUpload u) async {
    final flying = <(int, Future<SessionReply>)>[];
    var next = u.acked;
    var started = false;
    while (true) {
      while (flying.length < uploadWindow && (!started || next < u.file.size)) {
        if (u.cancelled) return _rejection(1, 'stopped');
        started = true;
        final at = next;
        final data = await u.file.read(at, uploadPart);
        final end = at + data.length;
        final up = Upload(
          ref: u.ref,
          offset: Int64(at),
          data: data,
          last: end >= u.file.size,
          size: at == 0 ? Int64(u.file.size) : null,
          name: at == 0 ? u.file.name : null,
          mediaType: at == 0 ? u.file.mimeType : null,
        );
        flying.add((end, command(instance, session, SessionCommand(upload: up))));
        next = end;
        if (data.isEmpty) break;
      }
      if (flying.isEmpty) return null;
      final (end, reply) = flying.removeAt(0);
      final r = await reply;
      if (r.hasRejection()) return r.rejection;
      u.acked = end;
      u.onPart?.call();
      if (flying.isEmpty && u.acked >= u.file.size) return null;
    }
  }

  /// A request to the computer itself (computer.proto), as a launch: its
  /// reply, or why not.
  Future<({ComputerReply? reply, Rejection? rejection})> computerRequest(ComputerRequest req) async {
    if (req.idempotencyKey.isEmpty) req.idempotencyKey = randomKey();
    final r = await _ask(null, null, Send(computer: req));
    if (r != null && r.whichResult() == Reply_Result.computer) return (reply: r.computer, rejection: null);
    // Nothing to give back (CheckFolder, AnswerLaunch, ForgetLaunch): an
    // empty reply.
    if (r != null && r.whichResult() == Reply_Result.done) return (reply: ComputerReply(), rejection: null);
    return (reply: null, rejection: r != null && r.whichResult() == Reply_Result.rejected ? r.rejected : _rejection(4, dropped));
  }

  // One Send, and its reply; null when the channel closed first.
  Future<Reply?> _ask(String? instance, String? session, Send send, {void Function(Reply?)? settled}) {
    if (_closed) {
      settled?.call(null);
      return Future.value(null);
    }
    _seq += 1;
    final seq = _seq;
    send.clientSeq = seq;
    if (instance != null && session != null) send.ref = SessionRef(instance: instance, session: session);
    final frame = ClientFrame(send: send);
    if (frame.writeToBuffer().length > sendMax) {
      final r = Reply(clientSeq: seq, rejected: _rejection(1, tooLarge));
      settled?.call(r);
      return Future.value(r);
    }
    final c = Completer<Reply?>();
    _replies[seq] = c;
    if (settled != null) _settle[seq] = settled;
    if (!_sendFrame(frame)) {
      _replies.remove(seq);
      _settle.remove(seq)?.call(null);
      c.complete(null);
    }
    return c.future;
  }

  bool _sendFrame(ClientFrame f) => !_closed && channel.sendV2(f.writeToBuffer());
}

Rejection _rejection(int code, String message) => Rejection(code: code, message: message);
