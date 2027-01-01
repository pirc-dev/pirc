// A hosted account's sessions for the app's Client (core/client.dart),
// which speaks v1alpha1: this turns the account's v1alpha2 frames and its
// channels (docs/e2e.md, sections 4 and 5) into the v1alpha1 frames the
// Client already reads, and the Client's frames into channel messages, so
// that the screens change little.
//
//   - The session list is the relay's sealed announcements, each opened
//     with this phone's box key and checked (the computer on the newest
//     list, the slot, the ordering value), and shown from what it holds:
//     name, folder, model and the computer's name.
//   - An endpoint gets a channel when one of its sessions is on screen or
//     a request needs one, never for an announcement alone: its first
//     frames are the sessions' whole announcements, which replace the
//     sealed ones, and then each session's messages both ways, as Routed.
//     An endpoint is a computer's host endpoint (pircd), which carries
//     every pi of the computer in one channel, when the session's entry
//     names one; else the pi process itself. A host endpoint sends a
//     session's messages only while the channel watches it: the sessions
//     on screen, and the few looked at last.
//     At most maxChannels are open; for another, the one used least lately
//     that is not on screen and waits for nothing closes.
//   - The newest list from wherever it comes, checked by HostedAccount; a
//     newer one from a computer is given to the relay too, and channels to
//     computers no longer on it are closed.
//   - Devices and the names the account's phone sealed, as Keys.
//
// What the relay could do in v1alpha1 and cannot here (approve hosts,
// rename or remove a key, issue tokens, leave) is not sent: the Client
// then says it could not.
import 'dart:async';
import 'dart:convert' show jsonDecode, jsonEncode, utf8;
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/foundation.dart' show debugPrint;
import 'package:protobuf/well_known_types/google/protobuf/timestamp.pb.dart';

import '../core/protocol.dart' show bodyOf, requestIdOf;
import '../core/view.dart' show RelayView;
import '../e2e/bytes.dart';
import '../e2e/list.dart';
import '../e2e/names.dart';
import '../e2e/sealed.dart';
import '../gen/pirc/v1alpha1/common.pb.dart' as common;
import '../gen/pirc/v1alpha1/common.pbenum.dart';
import '../gen/pirc/v1alpha1/relay.pb.dart' as v1;
import '../gen/pirc/v1alpha1/session.pb.dart' as sp;
import '../gen/pirc/v1alpha2/account.pb.dart';
import '../gen/pirc/v1alpha2/channel.pb.dart';
import '../gen/pirc/v1alpha2/relay.pb.dart' as v2;
import 'account.dart';
import 'channel.dart';
import 'connection.dart';
import 'keys.dart';
import 'copies.dart';
import 'model_link.dart';
import 'model_requests.dart';

/// How long a process's channel stays open after its last session ends.
const idleClose = Duration(seconds: 10);

/// A process's channel is opened again after this, doubling to a minute.
const reopenMin = Duration(seconds: 1);
const reopenMax = Duration(minutes: 1);

/// Requests held for a channel not ready yet, per process.
const heldMax = 64;

/// The sessions a channel to a host endpoint may watch at once
/// (channel.proto, Watch), and how many of them may be off screen: the
/// ones looked at last, so that going back to one is instant.
const watchMax = 8;
const watchRecent = 4;

/// The computers whose last link's copies are kept for their next channel.
const carriedMax = 16;

String _processId(List<int> hostKey, String instanceId) => '${hexOf(hostKey)} $instanceId';

// A session within its endpoint: its pi's instance and its ID.
String _sessionKey(String instanceId, String sessionId) => '$instanceId/$sessionId';

// A request held for a channel: the session's pi and ID, the message, and
// whether it asks for a history only.
typedef _Held = ({String instanceId, String sessionId, Uint8List message, bool history});

class _Session {
  _Session(this.ref);
  final common.SessionRef ref;

  /// What the sealed copy said, and whether the channel's whole
  /// announcement has replaced it.
  AnnouncementText? sealed;
  Timestamp? announcedAt;
  Uint8List? whole;

  /// The last whole announcement, once its channel closed: shown with what
  /// the sealed copies say until a channel brings a whole one again.
  Uint8List? kept;
}

class _Process {
  _Process(this.hostKey, this.instanceId, {required this.host});
  final Uint8List hostKey;

  /// The endpoint's instance: pircd's for a host endpoint, else the pi's.
  final String instanceId;

  /// A computer's host endpoint, carrying its pis; else a pi itself.
  final bool host;

  /// Its sessions, by _sessionKey.
  final sessions = <String, _Session>{};
  HostedChannel? channel;
  final held = <_Held>[];

  /// A host endpoint's sessions to watch, by _sessionKey, the one looked
  /// at last at the end; and those the open channel watches.
  final watched = <String>[];
  final watching = <String>{};

  /// Those watched before the relay connection went, oldest first:
  /// watched again as their sessions come back.
  final rewatch = <String>[];
  Timer? reopen;
  Timer? idle;
  var backoff = reopenMin;

  /// When the person last used it, by HostedSessions' count: the least
  /// recently used channel closes first.
  var used = 0;

  /// The requests sent and not answered yet, by their ID.
  final asked = <String>{};

  /// Held among [held] is something the person asked, not only a history.
  var urgent = false;

  /// On a host endpoint's channel that speaks the session protocol v2:
  /// its sessions, held as the session model.
  ModelLink? model;

  /// Today's requests to [model]'s sessions, carried out through it.
  ModelRequests? requests;

  /// Whether the computer serves v2 (ListState.models), once a channel
  /// has said; null before.
  bool? servesV2;

  /// The sessions a v2 link has listed, their info (the agent) known.
  final met = <String>{};
}

// A link's way to its channel.
class _LinkChannel implements V2Channel {
  _LinkChannel(this.ch);
  final HostedChannel ch;
  @override
  bool sendV2(Uint8List frame) => ch.sendV2(frame);
  @override
  void fault(String why) => ch.close(ErrorCode.ERROR_CODE_INVALID, why);
}

/// The relay's Error for a request.
class HostedRefusal implements Exception {
  const HostedRefusal(this.code, this.message);
  final ErrorCode code;
  final String message;
  @override
  String toString() => message.isEmpty ? 'the relay refused (${code.name})' : 'the relay refused: $message';
}

/// Where every client keeps the highest names ordering it has seen, with
/// the names that came with it, as JSON: the ordering in decimal under
/// "ordering", and under "names" each name by its signing key in hex. A
/// copy of that ordering again, as every login gives it, is refused like
/// an older one, so the names shown after a restart are these. A plain
/// decimal, as kept before, is the ordering alone.
const namesSeenKey = 'hosted.names.seen';

class HostedSessions implements ChannelEvents {
  HostedSessions({
    required this.e2e,
    required this.account,
    required this.main,
    required this.sendRelay,
    required this.toClient,
    required this.relayState,
    this.onRemoved,
    this.values,
    this.onWelcome,
    this.onRefused,
    this.onReady,
    this.onResync,
    this.hostEndpoints = true,
    this.model = false,
    this.onModel,
    this.copies,
    Int64 Function()? now,
  }) : _now = now ?? (() => Int64(DateTime.now().millisecondsSinceEpoch)) {
    _boxSecret = main.box.secretKey.extractBytes();
    _listSub = account.changes.listen(_newer);
    _names0 = _loadSeen();
    unawaited(_loadCopies());
  }

  /// Where each computer's copies are kept while the app is closed
  /// (ModelLink.carry): written as the relay connection goes (the app sent
  /// away), read as it starts.
  final KeptCopies? copies;

  Future<void> _loadCopies() async {
    final kept = await copies?.load() ?? const <String, Carried>{};
    for (final MapEntry(:key, :value) in kept.entries) {
      _carried.putIfAbsent(key, () => value);
    }
  }

  /// Where the highest names ordering seen is kept, with its names, so that
  /// the relay cannot bring back older names after a restart either, and
  /// the names show again at once.
  final KeyValues? values;

  final E2e e2e;
  final HostedAccount account;
  final MainKeys main;

  /// Sends a frame to the relay; false when it could not.
  final bool Function(v2.Frame f) sendRelay;

  /// Each frame for the Client, in order.
  final void Function(v1.Frame f) toClient;

  /// The connection's state, for the Client.
  final void Function(RelayView r) relayState;

  /// The newest list no longer has this phone.
  final void Function()? onRemoved;

  /// Each login's Welcome, for the account's state: locked, and its
  /// subscriptions.
  final void Function(v2.Welcome w)? onWelcome;

  /// A login the relay refused, by its code: once deleting the account was
  /// asked for, that is how the phone learns it is done.
  final void Function(ErrorCode code)? onRefused;

  /// A session's channel is ready: what it missed while it had none can
  /// be asked for (Client.catchUp).
  final void Function(common.SessionRef ref)? onReady;

  /// A host endpoint dropped some of a session's messages to this phone:
  /// its history is to be asked for again (Client.resync).
  final void Function(common.SessionRef ref)? onResync;

  /// Whether sessions go by the host endpoint that carries their pi; false
  /// opens every channel by the pi's instance, as apps from before host
  /// endpoints do, which the relay routes (tests of that routing).
  final bool hostEndpoints;

  /// Whether a host endpoint that serves the session protocol v2 is spoken
  /// to in it: its sessions then reach [onModel], not the Client.
  final bool model;

  /// A computer's v2 link, or a session of it, changed (instance and
  /// session null: the computer, or the link opened or ended).
  final void Function(Uint8List hostKey, ModelLink link, String? instance, String? session)? onModel;

  final Int64 Function() _now;

  /// The v2 links open, one per computer whose host endpoint speaks v2.
  List<({Uint8List hostKey, ModelLink link})> get models => [
        for (final p in _processes.values)
          if (p.model case final m? when !m.closed) (hostKey: p.hostKey, link: m),
      ];

  /// The v2 link that holds a session, if one does.
  ModelLink? modelOf(common.SessionRef ref) {
    final m = _endpointOf(ref)?.model;
    return m == null || m.closed ? null : m;
  }

  late final Uint8List _boxSecret;
  late final StreamSubscription<HeldList> _listSub;
  final _processes = <String, _Process>{};
  // Each computer's watched sessions while the relay connection is away,
  // by process ID (_Process.rewatch).
  final _rewatch = <String, List<String>>{};
  // What each computer's last v2 link held, by process ID, for its next
  // channel's, whether the channel or the relay connection went: a session
  // comes back with what it missed, not whole (ModelLink.carry).
  final _carried = <String, Carried>{};
  // The host endpoint carrying each pi, by the pi's process ID: pircd's
  // instance, from the session entries.
  final _route = <String, String>{};
  // The sessions on screen, by computer and _sessionKey, with how many
  // screens show each.
  final _viewed = <String, int>{};
  final _viewedRefs = <String, common.SessionRef>{};
  var _uses = 0;
  // The highest ordering value seen per computer, session and kind.
  final _highest = <String, Int64>{};
  Int64? _namesHighest;
  // The kept highest read, before any names are opened; then each Devices
  // in turn.
  late Future<void> _names0;
  // Each computer's list counter, as its channels last said, by signing key
  // in hex: the highest it has confirmed.
  final _confirmed = <String, Int64>{};
  // Channels opened only to give computers a newer list, and to hear their
  // counter back (the account's phone, after a change).
  final _probes = <HostedChannel>[];
  Map<String, String> _names = {};
  // Each computer's own name, from what it sealed, by signing key in hex.
  final _computerNames = <String, String>{};
  // Frames for whoever else reads them (a join), and requests waiting for
  // their Done or Error.
  final _frames = StreamController<v2.Frame>.broadcast(sync: true);
  final _waiting = <String, Completer<void>>{};
  var _requests = 0;
  v2.Devices? _devices;
  // v1alpha1 push requests, answered by Done in v1alpha2.
  final _pushIds = <String>{};
  var _ready = false;
  var _removed = false;
  var _disposed = false;
  // Opens given up before the relay answered them: closed when it does.
  final _abandoned = <String>{};
  var _publishes = 0;
  final _welcomes = StreamController<void>.broadcast();

  /// Each login that reached Welcome, after this phone's newest was given
  /// to a relay behind it.
  Stream<void> get welcomes => _welcomes.stream;

  bool get _connected => _ready && !_removed && !_disposed;

  /// Stopped for good: nothing more is sent.
  bool get disposed => _disposed;

  /// Ends every channel and stops taking frames; the keys may be disposed
  /// after it.
  void dispose() {
    if (_disposed) return;
    _listSub.cancel();
    _closeAll('stopped', tell: true);
    _disposed = true;
    _ready = false;
    _abandoned.clear();
    _failWaiting('stopped');
    _frames.close();
    _welcomes.close();
    _boxSecret.fillRange(0, _boxSecret.length, 0);
  }

  // --- From the connection -------------------------------------------------

  void onState(HostedState s) {
    if (_removed || _disposed) return;
    if (s is! HostedReady) {
      _ready = false;
      _abandoned.clear();
      _failWaiting('the connection to the relay was lost');
      // A removed key is given the newest list, then refused: this phone
      // learns of its removal from that list, which it may hold already.
      if (s is HostedRefused && !account.listed) return _removedNow();
      if (s is HostedRefused) onRefused?.call(s.code);
      _closeAll('the connection went', tell: false);
      relayState(switch (s) {
        HostedConnecting() => const RelayView(state: 'connecting'),
        HostedOffline(:final reason) => RelayView(state: 'offline', reason: reason),
        HostedRefused(:final reason) => RelayView(state: 'offline', reason: reason),
        HostedUnsupported(:final reason) => RelayView(state: 'refused', reason: reason),
        HostedStopped() => const RelayView(state: 'stopped'),
        HostedReady() => const RelayView(state: 'ready'),
      });
      return;
    }
    _ready = true;
    final w = s.welcome;
    unawaited(_welcomed(w));
  }

  Future<void> _welcomed(v2.Welcome w) async {
    if (w.list.isNotEmpty) await _take(w.list, fromRelay: true);
    if (_disposed || _removed) return;
    // Removed by a version taken before this login, by this app before it
    // stopped or by the notification extension.
    if (!account.listed) return _removedNow();
    if (!_connected) return;
    // The relay is behind this phone: it is given the newer version.
    if (w.listCounter < account.newest.counter) _publish(account.newest.bytes);
    onWelcome?.call(w);
    _welcomes.add(null);
    // Locked, the relay takes only a renewal or a deletion: the sessions
    // are not asked for.
    if (w.locked) return relayState(const RelayView(state: 'offline', reason: 'the account is locked'));
    relayState(const RelayView(state: 'ready'));
  }

  void onFrame(v2.Frame f) {
    if (_removed || _disposed) return;
    _frames.add(f);
    switch (f.whichBody()) {
      case v2.Frame_Body.list:
        unawaited(_take(f.list.list, fromRelay: true));
      case v2.Frame_Body.sessionList:
        final entries = <v1.SessionEntry>[];
        for (final e in f.sessionList.sessions) {
          final entry = _sealedEntry(e);
          if (entry != null) entries.add(entry);
        }
        toClient(v1.Frame(sessionList: v1.SessionList(sessions: entries, more: f.sessionList.more)));
      case v2.Frame_Body.sessionUpdated:
        if (!f.sessionUpdated.hasEntry()) return;
        final entry = _sealedEntry(f.sessionUpdated.entry);
        if (entry != null) toClient(v1.Frame(sessionUpdated: v1.SessionUpdated(entry: entry)));
      case v2.Frame_Body.sessionEnded:
        if (!f.sessionEnded.hasSession()) return;
        _ended(f.sessionEnded.session);
      case v2.Frame_Body.devices:
        final d = f.devices;
        _names0 = _names0.then((_) async {
          if (_disposed) return;
          _devices = d;
          try {
            if (d.names.isNotEmpty) await _openNames(d.names);
          } on Object catch (e) {
            // A failed write of the ordering: these names wait for the next.
            debugPrint('hosted: names not taken: $e');
          }
          if (!_disposed) _sendKeys();
        });
      case v2.Frame_Body.channelOpened:
        if (_abandoned.remove(f.channelOpened.requestId)) {
          sendRelay(v2.Frame(closeChannel: v2.CloseChannel(channelId: f.channelOpened.channelId, code: ErrorCode.ERROR_CODE_SESSION_GONE)));
          return;
        }
        for (final ch in _channels) {
          if (ch.requestId == f.channelOpened.requestId) ch.opened(f.channelOpened.channelId);
        }
      case v2.Frame_Body.channelMessage:
        _byId(f.channelMessage.channelId)?.message(Uint8List.fromList(f.channelMessage.message));
      case v2.Frame_Body.closeChannel:
        _byId(f.closeChannel.channelId)?.close(f.closeChannel.code, 'the relay closed it (${f.closeChannel.code.name})', tell: false);
      case v2.Frame_Body.done:
        _waiting.remove(f.done.requestId)?.complete();
        if (_pushIds.remove(f.done.requestId)) toClient(v1.Frame(pushChanged: v1.PushChanged(requestId: f.done.requestId)));
      case v2.Frame_Body.error:
        final e = f.error;
        if (e.requestId.isEmpty) return debugPrint('hosted: relay: ${e.message}');
        _pushIds.remove(e.requestId);
        _abandoned.remove(e.requestId);
        _waiting.remove(e.requestId)?.completeError(HostedRefusal(e.code, e.message));
        for (final ch in _channels) {
          if (ch.requestId == e.requestId && ch.id == null) ch.refused('the relay: ${e.message}');
        }
        toClient(v1.Frame(error: e));
      default:
        return;
    }
  }

  // Every channel: the processes' and the probes.
  List<HostedChannel> get _channels => [
        for (final p in _processes.values) ?p.channel,
        ..._probes,
      ];

  HostedChannel? _byId(Int64 id) {
    for (final ch in _channels) {
      if (ch.id == id) return ch;
    }
    return null;
  }

  // --- The list ------------------------------------------------------------

  Future<void> _take(List<int> bytes, {required bool fromRelay}) async {
    final t = await account.take(bytes);
    if (t is TakenRefused) debugPrint('hosted: a list was refused: ${t.reason}');
    if (_disposed || _removed) return;
    // A version held already that does not have this phone: a removal
    // taken before, by this app or the notification extension.
    if (t is TakenOld && !account.listed) return _removedNow();
    // A version a computer had and the relay did not is given to the relay.
    if (t is TakenNewer && !fromRelay) _publish(t.list.bytes);
  }

  void _publish(Uint8List list) {
    sendRelay(v2.Frame(publishList: v2.PublishList(requestId: 'list${++_publishes}', list: list)));
  }

  // A newer version taken, from anywhere.
  void _removedNow() {
    _removed = true;
    _closeAll('this phone was removed from the account', tell: true, keep: false);
    relayState(const RelayView(state: 'refused', reason: 'this phone was removed from the account'));
    onRemoved?.call();
  }

  void _newer(HeldList list) {
    if (_disposed) return;
    if (!account.listed) return _removedNow();
    // Channels to computers no longer on it, and their sessions, go.
    for (final p in [..._processes.values]) {
      if (_computer(p.hostKey) == null) _dropProcess(p, 'its computer is no longer on the list');
    }
    // The account's phone, which shows which computers have confirmed the
    // change, gives it to each running process by a channel of its own,
    // and hears its counter back; the channels in use stay as they are.
    if (account.isPhone) {
      for (final p in _processes.values) {
        _probe(p);
      }
    }
    _sendKeys();
  }

  Device? _computer(List<int> hostKey) {
    for (final d in account.newest.body.devices) {
      if (d.role == roleComputer && bytesEqual(d.signingKey, hostKey)) return d;
    }
    return null;
  }

  // --- Sessions ------------------------------------------------------------

  // A sealed entry opened and checked, as the Client's entry; null when it
  // does not check out, which leaves the session out.
  v1.SessionEntry? _sealedEntry(v2.SessionEntry e) {
    if (!e.hasSession() || e.sealed.isEmpty) return null;
    final ref = e.session;
    if (_computer(ref.hostKey) == null) return null;
    final sessionId = utf8.encode(ref.sessionId);
    if (!goodSessionId(sessionId)) return null;
    final key = '${hexOf(ref.hostKey)}/${ref.sessionId}/a';
    final known = _endpointOf(ref)?.sessions[_sessionKey(ref.instanceId, ref.sessionId)];
    // A session not held now, as after the connection went, takes the copy
    // it last took again: an idle computer announces nothing newer, and its
    // session would stay out. An older copy is still refused.
    final highest = _highest[key];
    final r = e2e.openAnnouncement(
      sealed: e.sealed,
      slot: Slot(accountId: account.accountId, computerKey: ref.hostKey, sessionId: sessionId),
      recipientSecretKey: _boxSecret,
      list: account.newest.body,
      highest: known == null && highest != null ? highest - 1 : highest,
      now: _now(),
    );
    if (r.result != 'accepted') {
      // An older copy than one seen keeps the one seen; anything else is
      // left out, and opens nothing.
      if (r.reason == 'ordering' && known != null && (known.sealed != null || known.whole != null)) return _entry(known);
      debugPrint('hosted: an announcement was refused: ${r.reason}');
      return null;
    }
    _highest[key] = r.ordering!;
    _routeTo(ref, hostEndpoints ? e.hostInstanceId : '');
    final p = _processFor(ref);
    // On screen, as after a new login: its channel again.
    if (_isViewed(p)) _need(p);
    // The account's phone shows which computers have its newest list: a
    // computer not heard from is asked, by a channel that closes once it
    // answers.
    if (account.isPhone && p.channel == null && !_confirmed.containsKey(hexOf(ref.hostKey)) && !_probes.any((c) => bytesEqual(c.hostKey, ref.hostKey))) _probe(p);
    final s = p.sessions.putIfAbsent(_sessionKey(ref.instanceId, ref.sessionId), () => _Session(common.SessionRef(hostKey: ref.hostKey, sessionId: ref.sessionId, instanceId: ref.instanceId)));
    s.sealed = r.body;
    final own = r.body!.computerName;
    if (own.isNotEmpty && _computerNames[hexOf(ref.hostKey)] != own) {
      _computerNames[hexOf(ref.hostKey)] = own;
      if (_devices != null) _sendKeys();
    }
    s.announcedAt = e.hasAnnouncedAt() ? e.announcedAt : null;
    if (p.host) _syncWatches(p);
    // A session its computer serves on v2 says its agent only there: the
    // channel opens to learn it for the list, as for a chat on screen.
    if (model && p.host && p.servesV2 != false && !p.met.contains(_sessionKey(ref.instanceId, ref.sessionId))) _need(p);
    // Watched, and its channel gone (its pircd restarted): watched again,
    // for its questions and its messages' answers off screen.
    final watchedKey = _sessionKey(ref.instanceId, ref.sessionId);
    if (p.host && p.channel == null && (p.watched.contains(watchedKey) || p.rewatch.contains(watchedKey))) _need(p);
    return _entry(s);
  }

  v1.SessionEntry _entry(_Session s) {
    final sealed = s.sealed;
    final payload = s.whole ?? _fromSealed(sealed, s.kept);
    return v1.SessionEntry(session: s.ref, hostLabel: _hostLabel(s.ref.hostKey, sealed?.computerName), payload: payload, announcedAt: s.announcedAt);
  }

  // What the sealed copy says: its details (the model's provider, the
  // place, the launcher), else what the last whole announcement said of
  // them, under its name, folder and computer. Its model's name is used
  // when the details have no model.
  Uint8List _fromSealed(AnnouncementText? sealed, Uint8List? kept) {
    sp.SessionAnnouncement? details;
    if (sealed?.details != null) {
      try {
        details = sp.SessionAnnouncement.fromBuffer(sealed!.details!);
      } catch (_) {}
    }
    final a = details ?? (kept == null ? sp.SessionAnnouncement() : sp.SessionAnnouncement.fromBuffer(kept));
    if (sealed != null) {
      a
        ..name = sealed.sessionName
        ..cwd = sealed.folder
        ..hostname = sealed.computerName;
      if (details != null) {
        if (!a.hasModel() && sealed.model.isNotEmpty) a.model = sp.Model(name: sealed.model);
      } else if (sealed.model.isEmpty) {
        a.clearModel();
      } else if (!a.hasModel() || a.model.name != sealed.model) {
        a.model = sp.Model(name: sealed.model);
      }
    }
    return a.writeToBuffer();
  }

  // The name the account's phone gave the computer, or the computer's own.
  String _hostLabel(List<int> hostKey, String? own) => _names[hexOf(hostKey)] ?? own ?? '';

  void _ended(common.SessionRef ref) {
    final p = _endpointOf(ref);
    final key = _sessionKey(ref.instanceId, ref.sessionId);
    p?.sessions.remove(key);
    toClient(v1.Frame(sessionEnded: v1.SessionEnded(session: ref)));
    if (p == null) return;
    // Only an Unwatch frees a watch (channel.proto).
    if (p.watched.remove(key)) _syncWatches(p);
    _idleSoon(p);
  }

  // A process with no session left closes its channel after a while.
  void _idleSoon(_Process p) {
    if (p.sessions.isNotEmpty) return;
    p.idle?.cancel();
    p.idle = Timer(idleClose, () => _dropProcess(p, 'no sessions left'));
  }

  // --- Processes and their channels -------------------------------------

  _Process _process(List<int> hostKey, String instanceId, {bool host = false}) {
    final id = _processId(hostKey, instanceId);
    final p = _processes.putIfAbsent(id, () => _Process(Uint8List.fromList(hostKey), instanceId, host: host)..rewatch.addAll(_rewatch.remove(id) ?? const []));
    p.idle?.cancel();
    p.idle = null;
    return p;
  }

  // The endpoint a pi's sessions are reached by: its host endpoint's
  // instance when one carries it, else its own.
  (String, bool) _endpointInstance(List<int> hostKey, String instanceId) {
    final host = _route[_processId(hostKey, instanceId)];
    return host == null ? (instanceId, false) : (host, true);
  }

  _Process? _endpointOf(common.SessionRef ref) {
    final (instance, _) = _endpointInstance(ref.hostKey, ref.instanceId);
    return _processes[_processId(ref.hostKey, instance)];
  }

  _Process _processFor(common.SessionRef ref) {
    final (instance, host) = _endpointInstance(ref.hostKey, ref.instanceId);
    return _process(ref.hostKey, instance, host: host);
  }

  // A session entry names the host endpoint carrying its pi, or none: a pi
  // that moved takes its sessions, held requests and watches with it.
  void _routeTo(common.SessionRef ref, String hostInstance) {
    final pid = _processId(ref.hostKey, ref.instanceId);
    final was = _route[pid];
    final now = hostInstance.isEmpty ? null : hostInstance;
    if (was == now) return;
    final from = _endpointOf(ref);
    if (now == null) {
      _route.remove(pid);
    } else {
      _route[pid] = now;
    }
    if (from == null) return;
    final to = _processFor(ref);
    final prefix = '${ref.instanceId}/';
    for (final k in [...from.sessions.keys.where((k) => k.startsWith(prefix))]) {
      to.sessions[k] = from.sessions.remove(k)!;
    }
    for (final h in [...from.held.where((h) => h.instanceId == ref.instanceId)]) {
      from.held.remove(h);
      to.held.add(h);
    }
    for (final k in [...from.watched.where((k) => k.startsWith(prefix))]) {
      from.watched.remove(k);
      if (to.host) to.watched.add(k);
    }
    _syncWatches(from);
    _syncWatches(to);
    _idleSoon(from);
  }

  // The process is needed now: on screen, or a request for it.
  void _need(_Process p) {
    p.used = ++_uses;
    if (p.channel == null && p.reopen == null) _open(p);
  }

  bool _isViewed(_Process p) => _viewedRefs.values.any((r) => identical(_endpointOf(r), p));

  bool _sessionViewed(_Process p, String key) => _viewed.containsKey('${hexOf(p.hostKey)} $key');

  // A host endpoint's session to watch, as the one looked at last; those
  // off screen past watchRecent, the oldest first, stop being watched.
  void _watch(_Process p, String key) {
    p.watched.remove(key);
    p.watched.add(key);
    final off = p.watched.where((k) => !_sessionViewed(p, k)).toList();
    while (off.length > watchRecent) {
      p.watched.remove(off.removeAt(0));
    }
    _syncWatches(p);
  }

  // The open channel watches what is to be watched, the last watchMax:
  // unwatches first, which free their slots. A newly watched session's
  // held history goes, and what it missed is asked for.
  void _syncWatches(_Process p) {
    final ch = p.channel;
    if (!p.host || ch == null || !ch.ready) return;
    // What was watched before the relay connection went, as its session
    // is back, before what has been looked at since.
    final back = p.rewatch.where(p.sessions.containsKey).where((k) => !p.watched.contains(k)).toList();
    p.rewatch.removeWhere(p.sessions.containsKey);
    p.watched.insertAll(0, back);
    // What is on screen is watched, whatever came before: a new process
    // after a reconnect, a pi that moved here, a session back again.
    for (final e in _viewedRefs.entries) {
      final ref = e.value;
      final key = _sessionKey(ref.instanceId, ref.sessionId);
      if (!p.watched.contains(key) && p.sessions.containsKey(key) && identical(_endpointOf(ref), p)) p.watched.add(key);
    }
    final want = p.watched.length > watchMax ? p.watched.sublist(p.watched.length - watchMax) : p.watched;
    for (final k in [...p.watching.where((k) => !want.contains(k))]) {
      final (instance, sessionId) = _split(k);
      if (p.model case final m?) {
        m.unwatch(instance, sessionId);
      } else {
        ch.watch(instance, sessionId, false);
      }
      p.watching.remove(k);
    }
    if (p.model case final m?) {
      for (final k in want) {
        if (!p.watching.add(k)) continue;
        final (instance, sessionId) = _split(k);
        m.watch(instance, sessionId);
      }
      return;
    }
    for (final k in want) {
      if (p.watching.contains(k)) continue;
      final (instance, sessionId) = _split(k);
      if (!ch.watch(instance, sessionId, true)) return;
      p.watching.add(k);
      _flushHeld(p, ch);
      final s = p.sessions[k];
      if (s != null) onReady?.call(s.ref);
    }
  }

  (String, String) _split(String key) {
    final i = key.indexOf('/');
    return (key.substring(0, i), key.substring(i + 1));
  }

  // Sends what is held for a ready channel; a host endpoint's history for
  // a session it does not watch stays held until it does.
  void _flushHeld(_Process p, HostedChannel ch) {
    if (p.model != null) return _flushModel(p);
    for (final h in [...p.held]) {
      if (p.host && h.history && !p.watching.contains(_sessionKey(h.instanceId, h.sessionId))) continue;
      p.held.remove(h);
      ch.sendSession(h.sessionId, h.message, instanceId: p.host ? h.instanceId : '');
    }
  }

  // Wanted while closed: on screen, or with the person's requests held.
  bool _wanted(_Process p) => _isViewed(p) || p.urgent;

  /// A chat shown ([on]) or no longer shown: a session on screen always has
  /// a channel, making room for it if need be.
  void view(common.SessionRef ref, bool on) {
    final key = _sessionKey(ref.instanceId, ref.sessionId);
    final id = '${hexOf(ref.hostKey)} $key';
    final n = (_viewed[id] ?? 0) + (on ? 1 : -1);
    if (n > 0) {
      _viewed[id] = n;
      _viewedRefs[id] = ref;
    } else {
      _viewed.remove(id);
      _viewedRefs.remove(id);
    }
    if (_computer(ref.hostKey) == null) return;
    // Off screen, it stays watched among the last few looked at.
    if (!on) {
      final p = _endpointOf(ref);
      if (p != null && p.host && p.watched.contains(key)) _watch(p, key);
      return;
    }
    if (!_connected) return;
    final p = _processFor(ref);
    if (p.host) _watch(p, key);
    // Waiting to be tried again: tried now.
    if (p.channel == null && p.reopen != null) {
      p.reopen!.cancel();
      p.reopen = null;
    }
    _need(p);
  }

  // Closes the channel used least lately that is not on screen, is open,
  // and waits for nothing, an idle pi's before a working one's; false when
  // there is none.
  bool _makeRoom() {
    _Process? least;
    bool working(_Process p) => p.sessions.values.any((s) => s.whole != null && sp.SessionAnnouncement.fromBuffer(s.whole!).working);
    for (final p in _processes.values) {
      final ch = p.channel;
      if (ch == null || !ch.ready || _isViewed(p) || p.held.any((h) => !h.history) || p.asked.isNotEmpty || ch.backlog > 0) continue;
      if (least == null) {
        least = p;
        continue;
      }
      final w = working(p), lw = working(least);
      if (w != lw ? !w : p.used < least.used) least = p;
    }
    if (least == null) return false;
    final ch = least.channel!;
    least.channel = null;
    _keep(least);
    ch.close(ErrorCode.ERROR_CODE_SESSION_GONE, 'making room for another', tell: true);
    return true;
  }

  // A channel gone: its sessions' whole announcements are kept, and the
  // sealed copies shown over them.
  void _keep(_Process p) {
    for (final s in p.sessions.values) {
      if (s.whole == null) continue;
      s.kept = s.whole;
      s.whole = null;
      toClient(v1.Frame(sessionUpdated: v1.SessionUpdated(entry: _entry(s))));
    }
  }

  void _open(_Process p) {
    p.reopen = null;
    if (!_connected) return;
    final computer = _computer(p.hostKey);
    if (computer == null) return;
    if (_channels.length >= maxChannels && !_makeRoom()) {
      debugPrint('hosted: $maxChannels channels open; ${p.instanceId} waits');
      return _later(p);
    }
    final ch = p.channel = HostedChannel(
      e2e: e2e,
      channelKey: main.channel.secretKey,
      hostKey: p.hostKey,
      hostChannelKey: Uint8List.fromList(computer.channelKey),
      instanceId: p.instanceId,
      accountId: account.accountId,
      list: account.newest.bytes,
      send: sendRelay,
      events: this,
    );
    ch.open();
  }

  void _later(_Process p) {
    p.reopen?.cancel();
    p.reopen = Timer(p.backoff, () => _open(p));
    final next = p.backoff * 2;
    p.backoff = next > reopenMax ? reopenMax : next;
  }

  _Process? _of(HostedChannel ch) {
    for (final p in _processes.values) {
      if (identical(p.channel, ch)) return p;
    }
    return null;
  }

  void _probe(_Process p) {
    // Probes and the processes' channels share one cap.
    if (!_connected || _channels.length >= maxChannels) return;
    final computer = _computer(p.hostKey);
    if (computer == null) return;
    final ch = HostedChannel(
      e2e: e2e,
      channelKey: main.channel.secretKey,
      hostKey: p.hostKey,
      hostChannelKey: Uint8List.fromList(computer.channelKey),
      instanceId: p.instanceId,
      accountId: account.accountId,
      list: account.newest.bytes,
      send: sendRelay,
      events: this,
    );
    _probes.add(ch);
    ch.open();
  }

  void _confirm(List<int> hostKey, Int64 counter) {
    final k = hexOf(hostKey);
    final had = _confirmed[k];
    if (had == null || counter > had) _confirmed[k] = counter;
  }

  @override
  void v2Frame(HostedChannel ch, Uint8List frame) => _of(ch)?.model?.receive(frame);

  // A host endpoint's channel that speaks v2: its link, which says hello.
  void _openModel(_Process p, HostedChannel ch) {
    late final ModelLink link;
    link = ModelLink(
      _LinkChannel(ch),
      from: _carried.remove(_processId(p.hostKey, p.instanceId)),
      changed: (instance, session) {
        if (!identical(p.model, link)) return;
        if (instance != null && session != null) _modelSession(p, instance, session);
        if (p.held.isNotEmpty) _flushModel(p);
        onModel?.call(p.hostKey, link, instance, session);
      },
      log: debugPrint,
    );
    p.model = link;
    p.requests = ModelRequests(link);
    if (!link.start()) {
      p.model = null;
      p.requests = null;
      return;
    }
    onModel?.call(p.hostKey, link, null, null);
  }

  static bool _listed(ModelLink link, String instance, String session) => link.sessions().any((x) => x.instance == instance && x.session == session);

  // Today's request to a v2 session, carried out through its link; the
  // reply to the Client in today's protocol.
  void _carry(_Process p, String instance, String session, sp.SessionMessage sm) {
    final ref = common.SessionRef(hostKey: p.hostKey, instanceId: instance, sessionId: session);
    unawaited(p.requests!.handle(instance, session, sm).then((r) {
      if (r != null) toClient(v1.Frame(routed: v1.Routed(session: ref, payload: r.writeToBuffer())));
    }));
  }

  // What is held, for a channel on v2: each request whose session the link
  // lists now carried out through it; a history is the link's to give.
  void _flushModel(_Process p) {
    final link = p.model;
    if (link == null || link.closed) return;
    for (final h in [...p.held]) {
      sp.SessionMessage? sm;
      try {
        sm = sp.SessionMessage.fromBuffer(h.message);
      } catch (_) {}
      // A typed folder is the computer's to check, listed or not, as when sent.
      final computers = sm != null && sm.whichBody() == sp.SessionMessage_Body.checkFolder;
      if (!computers && !_listed(link, h.instanceId, h.sessionId)) continue;
      p.held.remove(h);
      // Answered here, not by the channel: no longer waited for there.
      if (sm != null) p.asked.remove(requestIdOf(bodyOf(sm)));
      if (sm != null && !h.history) _carry(p, h.instanceId, h.sessionId, sm);
    }
  }

  // A v2 session listed or gone: known to the channel's watches and idling
  // as an announced one is.
  void _modelSession(_Process p, String instance, String session) {
    final key = _sessionKey(instance, session);
    final listed = p.model!.sessions().any((x) => x.instance == instance && x.session == session);
    if (!listed) {
      p.sessions.remove(key);
      p.watched.remove(key);
      p.watching.remove(key);
      _idleSoon(p);
      return;
    }
    p.met.add(key);
    if (p.sessions.containsKey(key)) return;
    if (hostEndpoints) _route[_processId(p.hostKey, instance)] = p.instanceId;
    p.sessions[key] = _Session(common.SessionRef(hostKey: p.hostKey, sessionId: session, instanceId: instance));
    p.idle?.cancel();
    p.idle = null;
    _syncWatches(p);
  }

  @override
  void listState(HostedChannel ch, Int64 counter, Uint8List? newer) {
    _confirm(ch.hostKey, counter);
    if (_probes.contains(ch)) {
      if (newer != null) unawaited(_take(newer, fromRelay: false));
      ch.close(ErrorCode.ERROR_CODE_SESSION_GONE, 'heard its counter');
      _sendKeys();
      return;
    }
    final p = _of(ch);
    if (p == null) return;
    p.backoff = reopenMin;
    if (newer != null) unawaited(_take(newer, fromRelay: false));
    p.urgent = false;
    if (p.host && model) p.servesV2 = ch.models.contains(2);
    if (p.host && model && ch.models.contains(2)) _openModel(p, ch);
    if (p.host) {
      // Watches belong to the channel: sent on each new one. Each one
      // sends its session's held history and asks for what it missed.
      p.watching.clear();
      _syncWatches(p);
      _flushHeld(p, ch);
    } else {
      _flushHeld(p, ch);
      for (final s in [...p.sessions.values]) {
        onReady?.call(s.ref);
      }
    }
    _idleSoon(p);
    _sendKeys();
  }

  @override
  void session(HostedChannel ch, SessionFrame f) {
    if (_probes.contains(ch)) return;
    final p = _of(ch);
    if (p == null) return;
    // A host endpoint names each session's pi; a pi is its sessions' own.
    final instance = p.host ? f.instanceId : p.instanceId;
    if (instance.isEmpty) return ch.close(ErrorCode.ERROR_CODE_INVALID, 'a session frame named no pi');
    final ref = common.SessionRef(hostKey: p.hostKey, sessionId: f.sessionId, instanceId: instance);
    final key = _sessionKey(instance, f.sessionId);
    switch (f.whichBody()) {
      case SessionFrame_Body.announcement:
        try {
          sp.SessionAnnouncement.fromBuffer(f.announcement);
        } catch (_) {
          return ch.close(ErrorCode.ERROR_CODE_INVALID, 'an announcement did not parse');
        }
        if (p.host && hostEndpoints) _route[_processId(p.hostKey, instance)] = p.instanceId;
        final s = p.sessions.putIfAbsent(key, () => _Session(ref));
        s.whole = Uint8List.fromList(f.announcement);
        if (p.host) _syncWatches(p);
        p.idle?.cancel();
        p.idle = null;
        toClient(v1.Frame(sessionUpdated: v1.SessionUpdated(entry: _entry(s))));
      case SessionFrame_Body.message:
        if (p.asked.isNotEmpty) {
          try {
            final id = requestIdOf(bodyOf(sp.SessionMessage.fromBuffer(f.message)));
            if (id.isNotEmpty) p.asked.remove(id);
          } catch (_) {}
        }
        toClient(v1.Frame(routed: v1.Routed(session: ref, payload: f.message)));
      case SessionFrame_Body.resync when p.host:
        onResync?.call(ref);
      default:
        ch.close(ErrorCode.ERROR_CODE_INVALID, 'an empty session frame');
    }
  }

  @override
  void closed(HostedChannel ch, String why) {
    // Opened, and not answered yet: the relay's answer is closed when it comes.
    if (ch.id == null && ch.sentOpen && _ready) _abandoned.add(ch.requestId);
    if (_probes.remove(ch)) return;
    final p = _of(ch);
    if (p == null) return;
    debugPrint('hosted: channel to ${p.instanceId} closed: $why');
    p.channel = null;
    p.asked.clear();
    p.watching.clear();
    final link = p.model;
    p.model = null;
    p.requests = null;
    if (link != null) {
      _keepCopy(p, link);
      link.close();
      // Its sessions are known again from the next channel's link.
      p.sessions.clear();
      onModel?.call(p.hostKey, link, null, null);
    }
    _keep(p);
    if (!_connected || !identical(_processes[_processId(p.hostKey, p.instanceId)], p)) return;
    if (_wanted(p)) _later(p);
  }

  void _keepCopy(_Process p, ModelLink link) {
    final id = _processId(p.hostKey, p.instanceId);
    _carried.remove(id);
    _carried[id] = link.carry();
    if (_carried.length > carriedMax) _carried.remove(_carried.keys.first);
  }

  // Ends a process's channel and its sessions.
  void _dropProcess(_Process p, String why) {
    p.idle?.cancel();
    p.reopen?.cancel();
    _processes.remove(_processId(p.hostKey, p.instanceId));
    final ch = p.channel;
    p.channel = null;
    ch?.close(ErrorCode.ERROR_CODE_PERMISSION_DENIED, why);
    final link = p.model;
    p.model = null;
    p.requests = null;
    if (link != null) {
      link.close();
      onModel?.call(p.hostKey, link, null, null);
    }
    for (final s in p.sessions.values) {
      toClient(v1.Frame(sessionEnded: v1.SessionEnded(session: s.ref)));
    }
    p.sessions.clear();
  }

  // Every channel ends, and every process is forgotten: after a new login
  // the session list brings them back.
  void _closeAll(String why, {required bool tell, bool keep = true}) {
    for (final p in _processes.values) {
      // What it watched, for the process the next connection brings.
      final kept = [...p.rewatch, ...p.watched];
      if (p.host && kept.isNotEmpty) _rewatch[_processId(p.hostKey, p.instanceId)] = kept;
      p.idle?.cancel();
      p.reopen?.cancel();
      if (p.model case final m?) _keepCopy(p, m);
      final ch = p.channel;
      p.channel = null;
      ch?.close(ErrorCode.ERROR_CODE_SESSION_GONE, why, tell: tell);
    }
    _processes.clear();
    for (final ch in [..._probes]) {
      ch.close(ErrorCode.ERROR_CODE_SESSION_GONE, why, tell: tell);
    }
    _probes.clear();
    if (keep && _carried.isNotEmpty) unawaited(copies?.save(Map.of(_carried)));
  }

  // --- Devices and names -------------------------------------------------

  Future<void> _loadSeen() async {
    final kept = await values?.get(namesSeenKey);
    if (kept == null) return;
    final Int64 v;
    var names = <String, String>{};
    try {
      if (kept.startsWith('{')) {
        final j = jsonDecode(kept) as Map<String, Object?>;
        v = Int64.parseInt(j['ordering'] as String);
        names = (j['names'] as Map<String, Object?>).map((k, n) => MapEntry(k, n as String));
      } else {
        v = Int64.parseInt(kept);
      }
    } on Object {
      return;
    }
    if (v.isNegative || (_namesHighest != null && v <= _namesHighest!)) return;
    _namesHighest = v;
    _names = names;
  }

  Future<void> _openNames(List<int> sealed) async {
    final r = e2e.openNames(
      sealed: sealed,
      accountId: account.accountId,
      list: account.newest.body,
      phoneKey: account.phoneKey,
      recipientSecretKey: _boxSecret,
      highest: _namesHighest,
      now: _now(),
    );
    if (r.result != 'accepted') {
      if (r.reason != 'ordering') debugPrint('hosted: names ${r.result} ${r.reason ?? ''}');
      return;
    }
    final names = {for (final n in r.names) hexOf(n.signingKey): n.name};
    _namesHighest = r.ordering;
    await values?.set(namesSeenKey, jsonEncode({'ordering': '${r.ordering}', 'names': names}));
    if (_disposed) return;
    final before = _names;
    _names = names;
    // A computer's sessions show under its name: given again when it changed.
    for (final p in _processes.values) {
      final k = hexOf(p.hostKey);
      if (before[k] == _names[k]) continue;
      for (final s in p.sessions.values) {
        // Only rows the list shows: a session the v2 link alone knows has
        // none, and its gone ends nothing (_modelSession).
        if (s.sealed == null && s.whole == null && s.kept == null) continue;
        toClient(v1.Frame(sessionUpdated: v1.SessionUpdated(entry: _entry(s))));
      }
    }
  }

  void _sendKeys() {
    final status = <String, v2.DeviceStatus>{for (final d in _devices?.devices ?? <v2.DeviceStatus>[]) hexOf(d.publicKey): d};
    toClient(v1.Frame(
      keys: v1.Keys(keys: [
        for (final d in account.newest.body.devices)
          v1.RegisteredKey(
            publicKey: d.signingKey,
            role: d.role == roleComputer ? v1.Role.ROLE_HOST : v1.Role.ROLE_CLIENT,
            label: _names[hexOf(d.signingKey)] ?? _computerNames[hexOf(d.signingKey)] ?? '',
            online: status[hexOf(d.signingKey)]?.online ?? false,
            push: status[hexOf(d.signingKey)]?.push ?? false,
            readKey: d.readOnlyKey.isNotEmpty,
          ),
      ]),
    ));
  }

  /// The highest list counter each computer's channels said, by signing
  /// key in hex.
  Map<String, Int64> get hostCounters => Map.unmodifiable(_confirmed);

  // --- For the account's screens ----------------------------------------

  /// Every frame from the relay, as it comes, for a join (AddDevice).
  Stream<v2.Frame> get frames => _frames.stream;

  /// Sends a frame to the relay as it is; false when it could not.
  bool sendRaw(v2.Frame f) => _connected && sendRelay(f);

  /// The names the account's phone sealed, as last opened, by signing key
  /// in hex; and the highest ordering seen, for the phone's next.
  Map<String, String> get names => Map.unmodifiable(_names);
  Int64? get namesOrdering => _namesHighest;

  /// The computers on the newest list that have not confirmed it: no
  /// channel of theirs has said its counter, or one said a lower one. By
  /// signing key in hex.
  Set<String> get behind => {
        for (final d in account.newest.body.devices)
          if (d.role == roleComputer && (_confirmed[hexOf(d.signingKey)] ?? Int64.ZERO) < account.newest.counter) hexOf(d.signingKey),
      };

  /// A fresh request ID.
  String requestId(String kind) => '$kind${++_requests}';

  /// Sends [f], whose request ID is [id], and completes on its Done; with
  /// HostedRefusal on its Error, StateError when not sent or the
  /// connection goes, TimeoutException after [timeout].
  Future<void> request(String id, v2.Frame f, {Duration timeout = const Duration(seconds: 20)}) {
    if (!sendRaw(f)) return Future.error(StateError('not connected to the relay'));
    final c = _waiting[id] = Completer<void>();
    return c.future.timeout(timeout, onTimeout: () {
      _waiting.remove(id);
      throw TimeoutException('the relay did not answer');
    });
  }

  void _failWaiting(String why) {
    final all = [..._waiting.values];
    _waiting.clear();
    for (final c in all) {
      c.completeError(StateError(why));
    }
  }

  // --- From the Client -----------------------------------------------------

  /// The bytes held back on their way to a session's computer: queued for
  /// its channel's window, or held until the channel opens.
  int backlog(common.SessionRef ref) {
    final p = _endpointOf(ref);
    if (p == null) return 0;
    return (p.channel?.backlog ?? 0) + p.held.fold(0, (n, h) => n + h.message.length);
  }

  /// A frame the Client sends; false when it could not be sent.
  bool fromClient(v1.Frame f) {
    if (!_connected) return false;
    switch (f.whichBody()) {
      case v1.Frame_Body.subscribeSessions:
        return sendRelay(v2.Frame(subscribeSessions: v2.SubscribeSessions()));
      case v1.Frame_Body.watchKeys:
        _sendKeys();
        return sendRelay(v2.Frame(watchDevices: v2.WatchDevices()));
      case v1.Frame_Body.watchPendingHosts:
        // No host waits for approval: the list is the account.
        return true;
      case v1.Frame_Body.attach:
        // The computer sends every channel each session's events; the
        // channel opens when the session is on screen or asked something.
        final ref = f.attach.session;
        if (_computer(ref.hostKey) != null) _processFor(ref);
        return true;
      case v1.Frame_Body.detach:
        return true;
      case v1.Frame_Body.routed:
        final ref = f.routed.session;
        if (_computer(ref.hostKey) == null) return false;
        final p = _processFor(ref);
        final m = Uint8List.fromList(f.routed.payload);
        // A history asked for on announcement waits until the session is
        // on screen; anything else is the person's, and opens the channel.
        sp.SessionMessage? sm;
        try {
          sm = sp.SessionMessage.fromBuffer(m);
        } catch (_) {}
        final history = sm != null && sm.hasHistoryRequest();
        final id = sm == null ? '' : requestIdOf(bodyOf(sm));
        // A v2 session's: carried out through the link, answered here; one
        // the link does not list yet is held until it does.
        final link = p.model;
        final v2 = link != null && !link.closed;
        // A typed folder is the computer's to check, whichever entry asks:
        // the computer's own, which the link never lists as a session, too.
        final computers = sm != null && sm.whichBody() == sp.SessionMessage_Body.checkFolder;
        if (sm != null && v2 && (computers || _listed(link, ref.instanceId, ref.sessionId))) {
          if (!history) p.used = ++_uses;
          _carry(p, ref.instanceId, ref.sessionId, sm);
          return true;
        }
        final ch = p.channel;
        // A host endpoint's history waits for its session to be watched.
        final waits = v2 || (p.host && history && !p.watching.contains(_sessionKey(ref.instanceId, ref.sessionId)));
        if (ch != null && ch.ready && !waits) {
          if (!history) p.used = ++_uses;
          if (id.isNotEmpty) p.asked.add(id);
          return ch.sendSession(ref.sessionId, m, instanceId: p.host ? ref.instanceId : '');
        }
        // A session's latest history request is the one held, and
        // histories do not take the person's own requests' places.
        if (history) p.held.removeWhere((h) => h.history && h.instanceId == ref.instanceId && h.sessionId == ref.sessionId);
        if (!history && p.held.where((h) => !h.history).length >= heldMax) return false;
        p.held.add((instanceId: ref.instanceId, sessionId: ref.sessionId, message: m, history: history));
        if (id.isNotEmpty) p.asked.add(id);
        if (!history) p.urgent = true;
        if (!history || _isViewed(p)) _need(p);
        return true;
      case v1.Frame_Body.registerPush:
        _pushIds.add(f.registerPush.requestId);
        return sendRelay(v2.Frame(registerPush: v2.RegisterPush(requestId: f.registerPush.requestId, handle: f.registerPush.handle)));
      case v1.Frame_Body.unregisterPush:
        _pushIds.add(f.unregisterPush.requestId);
        return sendRelay(v2.Frame(unregisterPush: v2.UnregisterPush(requestId: f.unregisterPush.requestId)));
      default:
        return false;
    }
  }
}
