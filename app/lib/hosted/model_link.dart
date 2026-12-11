// A computer's sessions over the session protocol v2 (pirc.v2alpha1,
// channel.proto), on a channel to its host endpoint once its ListState
// says it serves v2: the hello, the computer, every session's info, the
// watched sessions subscribed and held whole as the model's state
// (core/session_state.dart), their older items paged in, and commands to a
// session or to the computer. The app's screens read the state itself;
// nothing is turned into today's protocol. The web's counterpart is
// web/core/hosted/model.ts.
import 'dart:async';
import 'dart:math';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';

import '../core/session_state.dart';
import '../gen/pirc/v2alpha1/channel.pb.dart';
import '../gen/pirc/v2alpha1/computer.pb.dart';
import '../gen/pirc/v2alpha1/session.pb.dart';

/// The model version this client speaks, and its minor (ClientHello).
const model = 2;
const minor = 0;

/// Older items asked for at once.
const olderPage = 200;

/// An Upload command's data, at most: well inside a frame.
const uploadPart = 512 * 1024;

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
  _Parts(this.epoch, this.seq, this.dropOlder, this.state);
  final String epoch;
  final Int64 seq;
  final bool dropOlder;
  final SessionState state;
}

// A session as this client holds it.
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
  // A page of older items on its way, per list ('' the session's own).
  final paging = <String>{};
}

/// A session's place: its pi and its ID on the computer.
typedef SessionKey = ({String instance, String session});

class ModelLink {
  ModelLink(this.channel, {this.changed, this.log});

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
  var _seq = Int64.ZERO;
  final _replies = <Int64, Completer<Reply?>>{};
  var _closed = false;

  static String _key(String instance, String session) => '$instance $session';

  /// Says hello; false when the channel does not take v2.
  bool start() => _sendFrame(ClientFrame(hello: ClientHello(models: [model], minor: minor)));

  /// The channel ended: every reply waiting fails, and nothing more is sent.
  void close() {
    _closed = true;
    for (final w in _replies.values) {
      w.complete(null);
    }
    _replies.clear();
  }

  bool get closed => _closed;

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
        changed?.call(h.instance, h.session);
      case HostFrame_Body.gone:
        final ref = f.gone.ref;
        _held.remove(_key(ref.instance, ref.session));
        changed?.call(ref.instance, ref.session);
      case HostFrame_Body.listed:
        listed = true;
        changed?.call(null, null);
      case HostFrame_Body.reply:
        _replies.remove(f.reply.clientSeq)?.complete(f.reply);
      case HostFrame_Body.snapshot:
        final s = f.snapshot;
        final h = _held[_key(s.ref.instance, s.ref.session)];
        if (h == null || !h.watched || h.draining > 0) return;
        final p = h.parts;
        if (p == null) {
          h.parts = _Parts(s.epoch, s.seq, s.dropOlder, s.hasState() ? s.state.deepCopy() : SessionState());
        } else {
          p.state.items.addAll(s.state.items);
          for (final MapEntry(:key, :value) in s.state.childItems.entries) {
            final had = p.state.childItems[key];
            if (had != null) {
              had.items.addAll(value.items);
            } else {
              p.state.childItems[key] = value;
            }
          }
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
      case HostFrame_Body.childItems:
        final c = f.childItems;
        final h = _held[_key(c.ref.instance, c.ref.session)];
        final s = h?.state;
        if (h == null || s == null || !h.current || !h.watched || h.draining > 0 || !c.hasList()) return;
        s.childItems[c.childId] = c.list;
        changed?.call(h.instance, h.session);
      case HostFrame_Body.notSet:
        return;
    }
  }

  _Held _hold(String instance, String session) => _held.putIfAbsent(_key(instance, session), () => _Held(instance, session));

  // A session whole, by the keep rule (channel.proto, Snapshot).
  void _snapshot(_Held h, _Parts p) {
    final s = applySnapshot(h.state, p.state, p.dropOlder);
    h.current = true;
    h.state = s;
    h.epoch = p.epoch;
    h.seq = p.seq;
    h.paging.clear();
    if (s.hasInfo()) h.info = s.info;
    changed?.call(h.instance, h.session);
  }

  // --- From the app ----------------------------------------------------------

  /// A session's events from now on (channel.proto, Subscribe), from where
  /// this client's copy stands.
  void watch(String instance, String session) {
    final h = _hold(instance, session);
    if (h.watched) return;
    h.watched = true;
    h.current = false;
    h.parts = null;
    // From where its copy stands, so that pircd says whether an older item
    // it holds may have changed meanwhile (Snapshot.drop_older). After an
    // Unsubscribe the session comes whole, so the state waits for that
    // snapshot before it is current.
    final from = h.state != null && h.epoch.isNotEmpty ? Position(epoch: h.epoch, seq: h.seq) : null;
    unawaited(_ask(instance, session, Send(subscribe: Subscribe(from: from))).then((r) {
      if (r == null || r.whichResult() != Reply_Result.rejected) return;
      h.watched = false;
      log?.call('hosted: subscribing to $session refused: ${r.rejected.message}');
      changed?.call(instance, session);
    }));
  }

  /// No more of a session's events. Its state is kept for the keep rule of
  /// the next snapshot, not shown.
  void unwatch(String instance, String session) {
    final h = _held[_key(instance, session)];
    if (h == null || !h.watched) return;
    h.watched = false;
    h.current = false;
    h.parts = null;
    h.draining++;
    unawaited(_ask(instance, session, Send(unsubscribe: Unsubscribe())).whenComplete(() => h.draining--));
    changed?.call(instance, session);
  }

  /// Whether a list ('' the session's own, else a child's) has older items
  /// to page in.
  bool hasOlder(String instance, String session, {String childId = ''}) {
    final h = _held[_key(instance, session)];
    final s = h?.state;
    if (h == null || s == null || !h.current) return false;
    if (childId.isEmpty) return s.moreBefore;
    return s.childItems[childId]?.moreBefore ?? false;
  }

  /// Pages in a list's older items, one page; false when there was none to
  /// ask for, or it was refused.
  Future<bool> older(String instance, String session, {String childId = ''}) async {
    final h = _held[_key(instance, session)];
    final s = h?.state;
    if (h == null || s == null || !h.current || h.paging.contains(childId)) return false;
    final ItemList? child = childId.isEmpty ? null : s.childItems[childId];
    if (childId.isNotEmpty && child == null) return false;
    final items = child?.items ?? s.items;
    final more = child?.moreBefore ?? s.moreBefore;
    if (!more) return false;
    final before = items.isNotEmpty ? items.first.order : (child?.floorOrder ?? s.floorOrder);
    final run = s.run;
    h.paging.add(childId);
    final Reply? r;
    try {
      r = await _ask(instance, session, Send(older: Older(limit: olderPage, beforeOrder: before, run: run, childId: childId)));
    } finally {
      h.paging.remove(childId);
    }
    // The state the page joins: still this session's, from the same run,
    // and still starting where it was asked from.
    final now = h.state;
    if (r == null || r.whichResult() != Reply_Result.older || now == null || !h.current || now.run != run || r.older.run != run) return false;
    final list = childId.isEmpty ? null : now.childItems[childId];
    if (childId.isNotEmpty && list == null) return false;
    final held = list?.items ?? now.items;
    final first = held.isNotEmpty ? held.first.order : (list?.floorOrder ?? now.floorOrder);
    if (first != before) return false;
    final page = r.older;
    final have = {for (final it in held) it.id};
    held.insertAll(0, page.items.where((it) => !have.contains(it.id) && it.order < before));
    final moreBefore = page.moreBefore && page.items.isNotEmpty;
    final floor = moreBefore ? page.floorOrder : Int64.ZERO;
    if (list != null) {
      moreBefore ? list.moreBefore = true : list.clearMoreBefore();
      floor == Int64.ZERO ? list.clearFloorOrder() : list.floorOrder = floor;
    } else {
      moreBefore ? now.moreBefore = true : now.clearMoreBefore();
      floor == Int64.ZERO ? now.clearFloorOrder() : now.floorOrder = floor;
    }
    changed?.call(instance, session);
    return true;
  }

  /// Asks for a child's items (on) or stops them (channel.proto, Expand);
  /// its list comes as ChildItems.
  Future<bool> expand(String instance, String session, String childId, bool on) async {
    final r = await _ask(instance, session, Send(expand: Expand(childId: childId, on: on)));
    if (!on) {
      _held[_key(instance, session)]?.state?.childItems.remove(childId);
      changed?.call(instance, session);
    }
    return r != null && r.whichResult() != Reply_Result.rejected;
  }

  /// A command to a session (session.proto, SessionCommand), under a key of
  /// its own unless it has one: its reply, or why not.
  Future<SessionReply> command(String instance, String session, SessionCommand cmd) async {
    if (cmd.idempotencyKey.isEmpty) cmd.idempotencyKey = randomKey();
    final r = await _ask(instance, session, Send(command: cmd));
    if (r != null && r.whichResult() == Reply_Result.command) return r.command;
    return SessionReply(rejection: r != null && r.whichResult() == Reply_Result.rejected ? r.rejected : _rejection(4, 'the channel closed'));
  }

  /// A prompt with files: each file sent ahead as Upload commands in parts,
  /// then the prompt naming them by ref. Its reply, or why not.
  Future<SessionReply> prompt(String instance, String session, Prompt p, List<({String name, String mediaType, Uint8List data})> files) async {
    for (final f in files) {
      final ref = randomKey();
      for (var at = 0; at == 0 || at < f.data.length; at += uploadPart) {
        final end = min(at + uploadPart, f.data.length);
        final first = at == 0;
        final up = Upload(
          ref: ref,
          offset: Int64(at),
          data: Uint8List.sublistView(f.data, at, end),
          last: end == f.data.length,
          size: first ? Int64(f.data.length) : null,
          name: first ? f.name : null,
          mediaType: first ? f.mediaType : null,
        );
        final r = await command(instance, session, SessionCommand(upload: up));
        if (r.hasRejection()) return r;
      }
      p.attachments.add(Attachment(ref: ref, name: f.name, mediaType: f.mediaType, size: Int64(f.data.length)));
    }
    return command(instance, session, SessionCommand(prompt: p));
  }

  /// A request to the computer itself (computer.proto), as a launch: its
  /// reply, or why not.
  Future<({ComputerReply? reply, Rejection? rejection})> computerRequest(ComputerRequest req) async {
    if (req.idempotencyKey.isEmpty) req.idempotencyKey = randomKey();
    final r = await _ask(null, null, Send(computer: req));
    if (r != null && r.whichResult() == Reply_Result.computer) return (reply: r.computer, rejection: null);
    return (reply: null, rejection: r != null && r.whichResult() == Reply_Result.rejected ? r.rejected : _rejection(4, 'the channel closed'));
  }

  // One Send, and its reply; null when the channel closed first.
  Future<Reply?> _ask(String? instance, String? session, Send send) {
    if (_closed) return Future.value(null);
    _seq += 1;
    send.clientSeq = _seq;
    if (instance != null && session != null) send.ref = SessionRef(instance: instance, session: session);
    final c = Completer<Reply?>();
    _replies[_seq] = c;
    if (!_sendFrame(ClientFrame(send: send))) {
      _replies.remove(_seq);
      c.complete(null);
    }
    return c.future;
  }

  bool _sendFrame(ClientFrame f) => !_closed && channel.sendV2(f.writeToBuffer());
}

Rejection _rejection(int code, String message) => Rejection(code: code, message: message);
