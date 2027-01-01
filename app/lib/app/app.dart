// The app's shell: the paywall while the store does not allow this phone,
// join when there is no relay, unlock the main key, then the session list
// and chats over a live relay connection, closed while the app is in the
// background so that the relay wakes it by push.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart' show InputDecoration, TextField;
import 'package:flutter/services.dart';

import '../core/protocol.dart';
import '../e2e/join.dart' show readJoinText;
import '../e2e/list.dart' show E2e, roleComputer;
import '../hosted/account.dart' show AccountUnreadable, KeyValues, MemoryCounter, PhoneCounter, accountKey;
import '../gen/pirc/v1alpha2/relay.pb.dart' as v2 show Welcome;
import '../gen/pirc/v1alpha2/relay.pbenum.dart' show SignUpMode;
import '../hosted/attest.dart';
import '../hosted/copies.dart' show KeptCopies;
import '../hosted/names.dart' show forgetNames;
import '../ui/activity.dart';
import '../ui/connection.dart';
import '../ui/hosted_account_screens.dart';
import '../hosted/model_chat.dart' show ModelChats;
import '../hosted/setup.dart';
import 'awake.dart';
import '../ui/files.dart' show removeOldCopies;
import '../hosted/try_stores.dart' show hostedBuild;
import '../ui/hosted_join_screens.dart' show ShowCodeScreen;
import '../ui/hosted_start_screen.dart';
import '../core/view.dart';
import '../join.dart';
import '../keys/key_holder.dart';
import '../keys/key_store.dart';
import '../relay/connection.dart';
import '../relay/keys.dart';
import '../ui/chat_screen.dart';
import '../ui/join_screen.dart';
import '../ui/lock_screen.dart';
import '../ui/notify_screen.dart';
import '../ui/leave.dart';
import '../ui/paywall_screen.dart';
import '../ui/scan_screen.dart';
import '../ui/look.dart';
import '../push/notifications.dart';
import '../push/push.dart';
import '../ui/sessions_screen.dart';
import '../ui/swipe.dart';
import '../ui/settings_screen.dart';
import '../ui/side.dart';
import '../ui/waiting.dart';
import '../ui/invite.dart';
import '../ui/sheet.dart';
import 'chat_cache.dart';
import 'drafts.dart';
import 'hosted_devices.dart';
import 'links.dart';
import 'model.dart';
import 'rating.dart';
import 'outside.dart';
import 'settings.dart';
import 'store.dart';
import '../ui/adaptive.dart';

// What the app keeps besides its keys, by key: on iOS in the App Group's
// defaults, which the notification extension reads ("relay", "notices.v1");
// on Android in a file out of backups.
abstract class AppPrefs implements KeyValues {
  @override
  Future<String?> get(String key);
  @override
  Future<void> set(String key, String? value);

  // The relay it joined; for a hosted account, its relay key
  // (hosted/setup.dart).
  Future<String?> relay() => get('relay');
  Future<void> setRelay(String? relay) => set('relay', relay);

  // The hosts and groups folded in the session list; all start open.
  Future<Set<String>> folded() async {
    try {
      final v = await get('folded');
      return v == null ? {} : {...(jsonDecode(v) as List).cast<String>()};
    } on FormatException {
      return {};
    }
  }

  Future<void> setFolded(Set<String> keys) => set('folded', jsonEncode([...keys]));

  // Activity's choices in the session list (activity.dart); off at first.
  Future<ActivityChoice> activity() async => ActivityChoice.fromJson(await get('activity'));
  Future<void> setActivity(ActivityChoice c) => set('activity', c.toJson());

  // The list's column on a wide screen: its width, and whether hidden.
  Future<Side> side() async {
    try {
      final v = await get('side');
      return v == null ? const Side() : Side.fromJson(jsonDecode(v));
    } on FormatException {
      return const Side();
    }
  }

  Future<void> setSide(Side side) => set('side', jsonEncode(side.toJson()));

  // Whether what the camera is for has been said, before the system first
  // asks for it.
  Future<bool> cameraExplained() async => await get('camera') != null;
  Future<void> setCameraExplained() => set('camera', 'explained');

  // Whether what notifications are for has been said, before the system
  // asks.
  Future<bool> notificationsExplained() async => await get('notifications') != null;
  Future<void> setNotificationsExplained() => set('notifications', 'explained');

  // What was last shown, as PircNotices reads it.
  Future<Shown> notices() async => Shown.parse(await get('notices.v1'));
  Future<void> setNotices(Shown shown) => set('notices.v1', jsonEncode(shown.toJson()));

  // The token last registered with the relay, through the gateway.
  Future<PushToken?> pushed() async {
    final v = await get('push');
    if (v == null) return null;
    return PushToken.fromJson(jsonDecode(v) as Map<String, Object?>);
  }

  Future<void> setPushed(PushToken? t) => set('push', t == null ? null : jsonEncode(t.toJson()));

  // Settings: the lock, on unless turned off; how long an unlocked key is
  // held, 30 minutes unless changed; notifications, on unless turned off;
  // and light or dark, the phone's unless chosen.
  Future<bool> locks() async => await get('lock') != 'off';
  Future<void> setLocks(bool on) => set('lock', on ? null : 'off');
  Future<Duration> hold() async => Duration(minutes: int.tryParse(await get('hold') ?? '') ?? 30);
  Future<void> setHold(Duration d) => set('hold', '${d.inMinutes}');
  Future<bool> notifies() async => await get('notify') != 'off';
  Future<void> setNotifies(bool on) => set('notify', on ? null : 'off');
  Future<Scheme> scheme() async {
    final v = await get('scheme');
    return Scheme.values.firstWhere((s) => s.name == v, orElse: () => Scheme.system);
  }

  Future<void> setScheme(Scheme s) => set('scheme', s == Scheme.system ? null : s.name);

  // Whether the list and the chat show a session's context and cost, off
  // unless turned on.
  Future<bool> spends() async => await get('spend') == 'on';
  Future<void> setSpends(bool on) => set('spend', on ? 'on' : null);

  // Whether replies show their thinking open, off unless turned on.
  Future<bool> thinksOpen() async => await get('thinking') == 'open';
  Future<void> setThinksOpen(bool on) => set('thinking', on ? 'open' : null);

  // A purchase waiting for approval (Ask to Buy, or the bank's own check),
  // which the store does not say, for the paywall to say across restarts.
  Future<bool> buyWaiting() async => await get('store.waiting') != null;
  Future<void> setBuyWaiting(bool waiting) => set('store.waiting', waiting ? 'yes' : null);

  // Until when notifications may show what happened while the store does
  // not answer the notification extension (or on Android the wake) itself
  // (ms since the epoch).
  Future<DateTime?> allowedUntil() async {
    final ms = int.tryParse(await get('store.until') ?? '');
    return ms == null ? null : DateTime.fromMillisecondsSinceEpoch(ms, isUtc: true);
  }

  Future<void> setAllowedUntil(DateTime? until) => set('store.until', until?.millisecondsSinceEpoch.toString());

  // That this build has no subscription, a build from source's
  // (store.dart's storeBuild), for the iOS notification extension, which
  // is built apart from the app and would otherwise ask StoreKit.
  Future<void> setNoStore(bool none) => set('store.none', none ? 'yes' : null);
}

// The platform's, over a channel (packages/pirc_platform).
class ChannelPrefs extends AppPrefs {
  ChannelPrefs([this.channel = const MethodChannel('dev.pirc.app/prefs')]);

  final MethodChannel channel;

  @override
  Future<String?> get(String key) => channel.invokeMethod<String>('get', {'key': key});
  @override
  Future<void> set(String key, String? value) => channel.invokeMethod('set', {'key': key, 'value': value});
}

class MemoryPrefs extends AppPrefs {
  MemoryPrefs([String? relay, Set<String>? folded]) {
    if (relay != null) _values['relay'] = relay;
    if (folded != null) _values['folded'] = jsonEncode([...folded]);
  }

  final _values = <String, String>{};

  @override
  Future<String?> get(String key) async => _values[key];
  @override
  Future<void> set(String key, String? value) async => value == null ? _values.remove(key) : _values[key] = value;
}

class PircApp extends StatefulWidget {
  const PircApp({super.key, required this.store, required this.prefs, this.cache, this.drafts, this.copies, this.scan, this.camera = false, this.protect = true, this.push, this.links, this.subscription, this.fontFamily, this.hosted = hostedBuild ? hostedRelay : null, this.attest = platformAttest, this.counter, this.storefront = hostedStorefront, this.proof = storeProof, this.model = modelBuild});

  // PiRC's hosted relay, offered at first run; none in a build without
  // PIRC_HOSTED.
  final String? hosted;
  final Attest attest;
  // Sessions a computer serves on the session protocol v2 are held and
  // shown from its state (HostedSessions.model).
  final bool model;
  // The App Store's storefront country, and the store's proof of this
  // phone's subscription (hosted/attest.dart).
  final Future<String?> Function() storefront;
  final Future<String?> Function() proof;
  // The account's phone's counter (hosted/account.dart); one in memory when
  // none is given, for the tests.
  final PhoneCounter? counter;

  final KeyStore store;
  final AppPrefs prefs;
  final ChatCache? cache;
  // What is being written in each chat; none kept when absent.
  final Drafts? drafts;
  // What each computer's v2 link held, for after the app was closed; none
  // kept when absent.
  final KeptCopies? copies;
  final Future<String?> Function()? scan;
  // Scanning with the camera (ScanScreen), when no scan is given.
  final bool camera;
  // Whether the main key may ask for Face ID or the passcode; false in
  // tests, which keep it unprotected whatever Settings says.
  final bool protect;
  // Notifications (lib/push); none in tests.
  final PushPlatform? push;
  // pirc://join links opened from outside the app; none in tests.
  final LinkPlatform? links;
  // The store's subscription (store.dart); none, no paywall: in tests that
  // are not of it, and on Android until Play's is built.
  final Store? subscription;
  final String? fontFamily;

  @override
  State<PircApp> createState() => _PircAppState();
}

class _PircAppState extends State<PircApp> with WidgetsBindingObserver {
  // What the connection's line listens to before there is a model.
  final _noModel = ChangeNotifier();
  String? _relay;
  var _loaded = false;
  var _folded = <String>{};
  // Activity's choices, shared by every page of the list and kept.
  final _activity = ValueNotifier(const ActivityChoice());
  // The list's column on a wide screen; kept a moment after it last moves.
  final _side = ValueNotifier(const Side());
  // A host's or group's page asked for by a chat's header (SessionsScreen).
  final _reveal = ValueNotifier<(String, String?)?>(null);
  Timer? _sideKept;
  KeyHolder? _holder;
  DeviceKey? _key;
  String? _lockError;
  // The lock screen's error is that what is kept cannot be read.
  var _lockReset = false;
  PhoneSettings? _settings;
  // Light or dark as chosen in Settings; read apart from the rest of them
  // too, so that the first screen already shows in it.
  var _scheme = Scheme.system;
  // What is open beside the list on a wide screen, or over it on a narrow
  // one: a session's chat, or Settings; kept across the width changing, as
  // a tablet turns or a window is resized.
  final _chat = ValueNotifier<String?>(null);
  // The chat just left on a phone, for the list to show its row.
  final _back = ValueNotifier<String?>(null);
  var _inSettings = false;
  // Whether the list and what is open are side by side.
  var _wide = false;
  // The list's own pages (a host's, a group's), in its column when wide.
  final _listNav = GlobalKey<NavigatorState>();
  // The chat or Settings pushed over the list, on a narrow screen.
  Route<void>? _detail;
  // What is on the app's navigator, to move only what crossing the width
  // moves.
  final _routes = _Routes();
  // When the app went to the background, to lock it again after the hold,
  // and whether it went for a trip outside (outside.dart).
  DateTime? _awaySince;
  var _awayOutside = false;
  RelayConnection? _conn;
  // The hosted account's connection, in place of _conn.
  HostedRun? _hosted;
  // The v2 sessions' chats handed to the Client; it goes with _hosted.
  ModelChats? _chats;
  AppHostedDevices? _hostedDevices;
  AppHostedAccount? _hostedAccount;
  // The account as the last login said it: locked, its subscriptions.
  v2.Welcome? _hostedWelcome;
  // Whether the hosted relay is offered here: not on a China mainland
  // storefront (decision 6).
  var _hostedOffered = false;
  late final PhoneCounter _counter = widget.counter ?? MemoryCounter();
  // A relay of one's own chosen at the hosted build's first screen.
  var _ownRelay = false;
  // Who may sign up on the hosted relay, asked as its first screen shows;
  // null until the relay answers.
  SignUpMode? _signUpMode;
  var _modeAsked = false;
  PircModel? _model;
  // The app's navigator, which is below this widget, not above it.
  final _nav = GlobalKey<NavigatorState>();
  // A join link opened from outside, for the join screen; and one that
  // came before the prefs were read.
  final _incoming = ValueNotifier<IncomingLink?>(null);
  String? _early;
  // The join screen in place of the paywall, before subscribing: from its
  // "Join with a link", or for a link opened from outside.
  var _joinFirst = false;
  StreamSubscription<String>? _links;
  // What the store last said, and the product for the paywall.
  final _access = ValueNotifier<StoreStatus?>(null);
  StoreProduct? _product;
  var _buyWaiting = false;
  StreamSubscription<void>? _storeChanged;
  // Each purchase, so that one given up on and answered late changes no
  // newer one's waiting.
  var _buys = 0;
  // One ask of the store at a time, and one more after it when asked
  // meanwhile; one unlock at a time, which a shut since it began stops
  // short of connecting.
  Future<void>? _refreshing;
  var _refreshAgain = false;
  Future<void>? _unlocking;
  var _shuts = 0;
  // Leaving the relay: the request's id and its answer; and removing, once.
  var _leaves = 0;
  String? _leaveId;
  Completer<LeaveFailed?>? _leaving;
  Future<void>? _removing;
  // When to ask for a rating (rating.dart).
  late final RatingAsk _rating = RatingAsk(prefs: widget.prefs);
  late final Notifications? _notes = widget.push == null ? null : Notifications(platform: widget.push!, prefs: widget.prefs, open: _openChat);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    awake.addListener(_awakeChanged);
    // The picker's copies from before: no message needs them now.
    unawaited(removeOldCopies());
    _rating.used();
    widget.prefs.side().then((side) {
      if (!mounted) return;
      _side.value = side;
      _side.addListener(() {
        _sideKept?.cancel();
        _sideKept = Timer(const Duration(milliseconds: 400), () => widget.prefs.setSide(_side.value));
      });
    });
    widget.prefs.activity().then((a) {
      if (!mounted) return;
      _activity.value = a;
      _activity.addListener(() => widget.prefs.setActivity(_activity.value));
    });
    widget.prefs.scheme().then((s) {
      if (mounted && _settings == null) setState(() => _scheme = s);
    });
    final subscription = widget.subscription;
    Future.wait([
      // Said before anything connects, and so before any notification.
      widget.prefs.setNoStore(subscription == null).then((_) => widget.prefs.relay()),
      widget.prefs.folded(),
      PhoneSettings.load(store: widget.store, prefs: widget.prefs, push: widget.push, resync: () => _notes?.answered(), protect: widget.protect),
      if (subscription != null) _askStore(subscription),
      widget.prefs.buyWaiting(),
      // Asked before the first screen shows, briefly: on no answer the
      // hosted relay is not offered this time.
      if (widget.hosted != null)
        widget.storefront().then<String?>((c) => c).timeout(const Duration(seconds: 3), onTimeout: () => unknownStorefront).catchError((Object _) => unknownStorefront),
    ]).then((v) {
      if (!mounted) return;
      final r = v[0] as String?;
      setState(() {
        _folded = v[1] as Set<String>;
        _settings = (v[2] as PhoneSettings)..addListener(_schemeChosen);
        _scheme = _settings!.scheme;
        _relay = r;
        if (subscription != null) _access.value = (v[3] as (StoreStatus, bool)).$1;
        _buyWaiting = v[subscription != null ? 4 : 3] as bool;
        _hostedOffered = widget.hosted != null && v.last != chinaMainland && v.last != unknownStorefront;
        _loaded = true;
      });
      if (subscription != null && (v[3] as (StoreStatus, bool)).$2) _stored(_access.value!);
      if (r != null && _allowed) _unlock();
      final early = _early;
      _early = null;
      if (early != null) _opened(early);
    });
    final links = widget.links;
    if (links != null) {
      _links = links.opened.listen(_opened);
      links.launchedWith().then((l) {
        if (l != null) _opened(l);
      }, onError: (_) {});
    }
    _storeChanged = subscription?.changed.listen((_) => _refresh());
  }

  // Whether the store lets this phone be used: the trial, paid, or in its
  // grace after a failed payment; always, with no store, and while joined
  // to the review relay, whatever the store says.
  // On a hosted account the account's subscription, as the relay says it,
  // gates the phone instead (docs/design.md, step 14, stage 5, D1).
  bool get _allowed => widget.subscription == null || _relay == reviewRelay || _isHosted || _access.value?.access == Access.allowed;

  bool get _isHosted => _relay != null && hostedOriginOf(_relay!) != null;

  bool get _play => defaultTargetPlatform == TargetPlatform.android;

  // The store's answer, and whether it answered; when it fails or takes
  // longer than 8 seconds (Play may, and its errors come as exceptions),
  // the last one, or before any whether the app last saw the phone allowed
  // until now (store.until), or never subscribed.
  Future<(StoreStatus, bool)> _askStore(Store store) async {
    try {
      return (await store.status().timeout(const Duration(seconds: 8)), true);
    } on Object {
      final last = _access.value;
      if (last != null) return (last, false);
      final until = await widget.prefs.allowedUntil();
      return (until != null && until.isAfter(DateTime.now()) ? const StoreStatus(Access.allowed) : const StoreStatus(Access.never), false);
    }
  }

  // Asked again: on coming to the front, after the store's own sheets and
  // pages, and when it says something changed. Allowed no longer, what is
  // open closes as on locking; allowed again, the app opens as it would.
  Future<void> _refresh() {
    final running = _refreshing;
    if (running != null) {
      _refreshAgain = true;
      return running;
    }
    return _refreshing = _refreshOnce().then((_) {
      _refreshing = null;
      if (!_refreshAgain) return null;
      _refreshAgain = false;
      return _refresh();
    });
  }

  Future<void> _refreshOnce() async {
    final store = widget.subscription;
    if (store == null || !_loaded) return;
    final was = _allowed;
    final (status, answered) = await _askStore(store);
    if (!mounted) return;
    setState(() => _access.value = status);
    // What the store did not say changes nothing kept.
    if (answered) _stored(status);
    if (was && !_allowed) {
      _shut();
    } else if (!was && _allowed && _relay != null && _model == null) {
      _unlock();
    }
  }

  // What follows from the store's answer: the product for the paywall,
  // the waiting purchase done with once allowed, and until when the
  // notification extension may show what happened: the period's end, or
  // the grace's, and a few days beyond, so that a renewal while the app is
  // not opened does not silence them (the extension asks StoreKit itself
  // first).
  void _stored(StoreStatus status) {
    if (status.access == Access.allowed) {
      _waitingDone();
      final end = status.graceEnds ?? status.ends ?? DateTime.now();
      widget.prefs.setAllowedUntil(end.add(const Duration(days: 3)));
    } else {
      widget.prefs.setAllowedUntil(null);
      // Each time: whether the account can still have the trial changes
      // with it used on another device.
      widget.subscription!.product().then((p) {
        if (mounted && p != null) setState(() => _product = p);
      }, onError: (_) {});
    }
  }

  void _waitingDone() {
    if (!_buyWaiting) return;
    if (mounted) setState(() => _buyWaiting = false);
    widget.prefs.setBuyWaiting(false);
  }

  Future<Bought> _buy() async {
    final mine = ++_buys;
    final bought = await widget.subscription!.buy();
    // Bought again meanwhile, it leaves the newer purchase's waiting to
    // the newer one, and the rest to the store's status.
    final latest = mine == _buys;
    if (latest && bought == Bought.pending) {
      if (mounted) setState(() => _buyWaiting = true);
      await widget.prefs.setBuyWaiting(true);
    } else if (latest && bought == Bought.cancelled) {
      // Asked again and given up, as after a request declined.
      _waitingDone();
    }
    await _refresh();
    return bought;
  }

  Future<void> _restore() async {
    await widget.subscription!.restore();
    await _refresh();
  }

  Future<void> _manage() async {
    await widget.subscription!.manage();
    await _refresh();
  }

  // Try again, when the store could not be reached or to see whether a
  // purchase was approved.
  Future<void> _retry() async {
    _product = null;
    await _refresh();
  }

  // A pirc://join link from outside the app (links.dart): the join screen
  // asking to join its relay, never joined without the person's tap
  // ([confirmed]: tapped already, on "Leave and join"); on a phone that
  // has joined already, said so, since it joins one relay.
  void _opened(String link, {bool confirmed = false}) {
    if (!_loaded) {
      _early = link;
      return;
    }
    if (_relay == null) {
      _nav.currentState?.popUntil((r) => r.isFirst);
      _incoming.value = (link: link, confirmed: confirmed);
      // A link is to a relay of one's own: its join screen, past the
      // hosted build's first screen.
      if (_hostedOffered && !_ownRelay) setState(() => _ownRelay = true);
      if (!_allowed) setState(() => _joinFirst = true);
      return;
    }
    // After the next frame: a link that brings the app back comes before
    // the return, which may lock it again and close what is open.
    WidgetsBinding.instance.addPostFrameCallback((_) => _alreadyAdded(link));
    WidgetsBinding.instance.scheduleFrame();
  }

  // A link while joined. To another relay, once connected: leaving this
  // one first is offered, then the join screen with the link, each only on
  // the person's tap.
  Future<void> _alreadyAdded([String? link]) async {
    final context = _nav.currentState?.overlay?.context;
    if (context == null) return;
    final other = link == null ? null : parseJoinLink(link);
    final relay = _relay;
    // A hosted account is never left for a link: only the account's phone
    // changes the account.
    if (other != null && relay != null && other.relay != relay && _model != null && !_isHosted) {
      final left = await leaveRelay(
        context,
        relay: relay,
        leave: _leave,
        onlyClient: onlyClient(_model!),
        title: 'Leave ${hostOf(relay)} and join this one?',
        intro: 'This phone has joined ${hostOf(relay)}, and joins one relay at a time. The link is for ${hostOf(other.relay)}.',
        action: 'Leave and join',
      );
      if (left && mounted) _opened(link!, confirmed: true);
      return;
    }
    if (!context.mounted) return;
    await showAlert<void>(
      context,
      title: const Text('This phone is already added'),
      content: const Text('It has joined a relay, so the link was not used.'),
      actions: [AlertAction('OK', null, primary: true)],
    );
  }

  void _schemeChosen() {
    final s = _settings!.scheme;
    if (s != _scheme) setState(() => _scheme = s);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    awake.removeListener(_awakeChanged);
    _settings?.removeListener(_schemeChosen);
    _noModel.dispose();
    _conn?.stop();
    _hosted?.dispose();
    _chats?.dispose();
    _notes?.dispose();
    _links?.cancel();
    _storeChanged?.cancel();
    _incoming.dispose();
    _access.dispose();
    _sideKept?.cancel();
    _side.dispose();
    _reveal.dispose();
    _back.dispose();
    super.dispose();
  }

  var _paused = false;

  void _awakeChanged() {
    if (_paused && awake.value == 0) _hosted?.stop();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // What is on screen is read only while the person can see it.
    _model?.inFront = state == AppLifecycleState.resumed;
    if (state == AppLifecycleState.resumed) {
      _rating.used();
      // Files paused while the app was away carry on.
      _model?.resumeUploads();
      final back = _backFromStore;
      if (back != null && !back.isCompleted) back.complete();
      _refresh();
    }
    _paused = state == AppLifecycleState.paused;
    if (state == AppLifecycleState.paused) {
      _conn?.stop();
      // An add under way keeps the account's connection while iOS gives it
      // time; it stops once the add is done, if the app is still away.
      if (awake.value == 0) _hosted?.stop();
      if (_model != null && _awaySince == null) {
        _awaySince = DateTime.now();
        _awayOutside = outside;
      }
    } else if (state == AppLifecycleState.resumed && _key != null) {
      final away = _awaySince;
      _awaySince = null;
      final settings = _settings!;
      if (settings.lock && away != null && _locks(DateTime.now().difference(away), settings.hold)) return _lock();
      _notes?.resumed();
      _conn?.start();
      _hosted?.start();
    }
  }

  // Whether time away locks the app again. A trip outside, which takes
  // Android to the background (iOS stays in front for the picker, the
  // camera and its prompts), is not leaving, unless it lasts as long as the
  // hold and at least 5 minutes, as when the person goes home from it.
  bool _locks(Duration away, Duration hold) {
    if (_awayOutside && defaultTargetPlatform == TargetPlatform.android) return away >= hold && away >= tripMax;
    return away >= hold;
  }

  // Locked again, after the hold: the key is forgotten, with the
  // connection that logged in with it, and asked for as on opening, once
  // the store has said it still allows it.
  void _lock() {
    _shut();
    if (widget.subscription == null) {
      _unlock();
      return;
    }
    _refresh().whenComplete(() {
      if (mounted && _allowed && _relay != null && _model == null) _unlock();
    });
  }

  // What is open closed, and the key forgotten with the connection.
  void _shut() {
    _shuts++;
    _detail = null;
    _nav.currentState?.popUntil((r) => r.isFirst);
    _chat.value = null;
    _inSettings = false;
    _conn?.stop();
    _hosted?.dispose();
    _chats?.dispose();
    _notes?.detach();
    _holder?.forget();
    _settings!.key = null;
    setState(() {
      _key = null;
      _conn = null;
      _hosted = null;
      _hostedDevices = null;
      _hostedAccount = null;
      _hostedWelcome = null;
      _model = null;
      _lockError = null;
      _lockReset = false;
    });
  }

  Future<void> _unlock() => _unlocking ??= _unlockOnce().whenComplete(() => _unlocking = null);

  Future<void> _unlockOnce() async {
    final relay = _relay!;
    if (hostedOriginOf(relay) != null) return _unlockHosted(relay);
    final holder = _holder ??= KeyHolder(widget.store, relay, holdFor: _settings!.hold, protect: widget.protect);
    final shuts = _shuts;
    try {
      final key = await holder.unlock();
      if (!mounted) return;
      // Shut while Face ID was asked, as when the store stopped allowing
      // the phone: not connected behind the paywall.
      if (shuts != _shuts || !_allowed) {
        holder.forget();
        return;
      }
      if (key == null) {
        // The keys are gone (the app reinstalled): join again.
        await widget.prefs.setRelay(null);
        setState(() => _relay = null);
        return;
      }
      _connect(relay, key);
    } on KeyUnavailable catch (e) {
      setState(() => _lockError = e.cancelled ? null : e.reason);
    }
  }

  void _connect(String relay, DeviceKey key) {
    late final PircModel model;
    final conn = RelayConnection(
      url: relay,
      key: key,
      onFrame: (f) {
        _leaveAnswer(f);
        _notes?.onFrame(f);
        model.client.onFrame(f);
      },
      onState: (s) {
        if (s is Refused && s.removed) {
          // Closed as left: the relay took the key, as asked.
          final leaving = _leaving;
          if (leaving != null && !leaving.isCompleted) leaving.complete(null);
          _removed(relay);
        }
        _notes?.onState(s is Ready);
        model.client.onState(switch (s) {
        Ready() => const RelayView(state: 'ready'),
        Connecting() || AwaitingApproval() => const RelayView(state: 'connecting'),
        Offline(:final reason) => RelayView(state: 'offline', reason: reason),
        Refused(:final reason) => RelayView(state: 'refused', reason: reason),
        Stopped() => const RelayView(state: 'stopped'),
        });
      },
    );
    model = PircModel(send: conn.send, cache: widget.cache, publicKey: key.publicKey);
    model.onGoodTurn = _rating.goodTurn;
    _notes?.attach(model, conn.send);
    _settings!
      ..relay = relay
      ..key = key;
    setState(() {
      _key = key;
      _conn = conn;
      _model = model;
    });
    model.restore().whenComplete(conn.start);
    _explainNotifications();
  }

  // A dialog with an OK, over whatever is showing.
  void _say(String title, String body) {
    final context = _nav.currentState?.overlay?.context;
    if (context == null) return;
    showAlert<void>(
      context,
      title: Text(title),
      content: Text(body),
      actions: [AlertAction('OK', null, primary: true)],
    );
  }

  // What is open over the list (a chat, Settings) closed, as on locking.
  void _closeOpen() {
    _detail = null;
    _nav.currentState?.popUntil((r) => r.isFirst);
    _chat.value = null;
    _inSettings = false;
  }

  // --- A hosted account ---------------------------------------------------

  // The account's main seed asked for, then connected; the keys gone (the
  // app reinstalled), back to the first screen.
  Future<void> _unlockHosted(String relay) async {
    final shuts = _shuts;
    final OpenAccount? open;
    try {
      final e2e = await E2e.load();
      open = await openAccount(e2e: e2e, store: widget.store, values: widget.prefs, relay: relay);
    } on KeyUnavailable catch (e) {
      if (mounted) setState(() => _lockError = e.cancelled ? null : e.reason);
      return;
    } on AccountUnreadable catch (e) {
      if (mounted) {
        setState(() {
          _lockError = '$e';
          _lockReset = true;
        });
      }
      return;
    } on Object catch (e) {
      if (mounted) setState(() => _lockError = 'PiRC could not open the account: $e');
      return;
    }
    if (!mounted || shuts != _shuts) {
      open?.dispose();
      return;
    }
    if (open == null) {
      // The seeds are gone (a backup restored to another phone, the
      // passcode removed, the app reinstalled): the account they open goes
      // with them, and the phone is back at the first screen.
      await forgetNames(widget.prefs);
      await widget.prefs.set(unansweredListKey, null);
      await widget.prefs.set(accountKey, null);
      await widget.prefs.set(deletingKey, null);
      await widget.prefs.setRelay(null);
      if (mounted) setState(() => _relay = null);
      return;
    }
    await _connectHosted(relay, open);
  }

  Future<void> _connectHosted(String relay, OpenAccount open) async {
    final e2e = await E2e.load();
    late final PircModel model;
    late final ModelChats chats;
    final run = HostedRun(
      e2e: e2e,
      open: open,
      model: widget.model,
      copies: widget.copies,
      onModel: (hostKey, link, instance, session) => chats.changed(hostKey, link, instance, session),
      toClient: (f) {
        _notes?.onFrame(f);
        model.client.onFrame(f);
      },
      relayState: (r) {
        _notes?.onState(r.state == 'ready');
        model.client.onState(r);
      },
      // From a version the account's phone signed: said, then this phone's
      // keys, account and chats go, and it is back at the first screen.
      onRemoved: () => _hostedRemoved(relay),
      values: widget.prefs,
      onWelcome: (w) {
        if (!mounted || !identical(_hosted?.open, open)) return;
        // Locked: only its screen; what was open over the list closes.
        if (w.locked && _hostedWelcome?.locked != true) _closeOpen();
        setState(() => _hostedWelcome = w);
        // A deletion asked for and not known done: asked again, and a
        // refusal said, since the person was told it would finish.
        unawaited(_hostedAccount?.resumeDeletion().then((why) {
          if (why != null && mounted) _say('The account was not deleted', why);
        }));
      },
      // Refused with a deletion asked for: the account is gone, and so is
      // this phone's part of it.
      onRefused: (code) async {
        if (code != ErrorCode.ERROR_CODE_UNAUTHENTICATED) return;
        if (await _hostedAccount?.deleting() ?? false) {
          if (mounted && _relay == relay) await _removed(relay);
          return;
        }
        // Refused, and no deletion asked for here: the account deleted from
        // its phone, or this phone taken off by a version it never got.
        // Only the relay's word, so the person decides; asked once a run.
        if (!identical(_notMemberAsked, open)) {
          _notMemberAsked = open;
          await _notMember(relay);
        }
      },
      onReady: (ref) => model.client.catchUp(ref),
      onResync: (ref) => model.client.resync(ref),
    );
    model = PircModel(send: run.send, cache: widget.cache, publicKey: open.main.signing.publicKey, backlog: run.backlog, viewing: run.sessions.view, agentsKept: widget.prefs, unsaidAgent: widget.model ? null : 'pi');
    model.onGoodTurn = _rating.goodTurn;
    chats = ModelChats(model.client);
    _chats?.dispose();
    _chats = chats;
    _notes?.attach(model, run.send);
    final key = await DeviceKey.fromSeed(open.mainSeed);
    if (!mounted) {
      run.dispose();
      chats.dispose();
      return;
    }
    _settings!
      ..relay = relay
      ..key = key;
    setState(() {
      _key = key;
      _hosted = run;
      _hostedDevices = AppHostedDevices(e2e: e2e, run: run, values: widget.prefs, counter: _counter, scan: widget.scan ?? (widget.camera ? _scanText : null));
      _hostedAccount = AppHostedAccount(
        run: run,
        store: widget.subscription,
        storeName: widget.subscription == null ? null : _play ? 'Google Play' : 'the App Store',
        subscriptionsOf: () => _hostedWelcome?.subscriptions ?? const [],
        proof: widget.proof,
        // Deleted at the relay: this phone's part goes, as on a removal.
        deleted: () => _removed(relay),
        values: widget.prefs,
        left: () => _removed(relay),
      );
      _model = model;
    });
    model.restore().whenComplete(run.start);
    _explainNotifications();
  }

  Future<void> _hostedRemoved(String relay) async {
    final context = _nav.currentState?.overlay?.context;
    if (context != null) {
      await showAlert<void>(
        context,
        title: const Text('Removed from the account'),
        content: const Text("The account's phone took this phone off the account. Its keys are deleted now; to come back, join again from the account's phone."),
        actions: [AlertAction('OK', null, primary: true)],
      );
    }
    if (mounted && _relay == relay) await _removed(relay);
  }

  // The run the relay's refusal was last asked about.
  OpenAccount? _notMemberAsked;

  // The relay refuses this phone's key: told, with a way back to the first
  // screen. Kept trying otherwise, as the relay may be wrong.
  Future<void> _notMember(String relay) async {
    final context = _nav.currentState?.overlay?.context;
    if (context == null) return;
    final again = await showAlert<bool>(
      context,
      title: const Text('This phone is not on the account'),
      content: const Text("The relay refuses this phone: the account was deleted from its phone, or this phone was taken off it. "
          "Start again to remove the account from this phone and go back to the first screen, where you can make an account or join one."),
      actions: [AlertAction('Keep trying', false), AlertAction('Start again', true, destructive: true)],
    );
    if (again == true && mounted && _relay == relay) await _removed(relay);
  }

  // What is kept cannot be read: asked first, since on the account's phone
  // it cannot be undone.
  Future<void> _startAgain() async {
    final context = _nav.currentState?.overlay?.context;
    final relay = _relay;
    if (context == null || relay == null) return;
    final sure = await showAlert<bool>(
      context,
      title: const Text('Start again on this phone?'),
      content: const Text("This phone's keys and its account are deleted here. If it was the account's phone, nothing can be added to that account or taken off it again: "
            'run /pirc leave on each of its computers, then make a new account.'),
      actions: [AlertAction('Cancel', false), AlertAction('Start again', true, destructive: true)],
    );
    if (sure == true && mounted && _relay == relay) await _removed(relay);
  }

  // Makes an account on the hosted relay, this phone its phone.
  // [askCode]: asks for an invite or review code even when the relay's
  // sign-ups are open, as a store's reviewer, given a review code, does.
  Future<void> _signUp({bool askCode = false}) async {
    final origin = _origin;
    final e2e = await E2e.load();
    // Who may sign up, asked before anything is bought.
    final check = await checkInvite(e2e: e2e, origin: origin);
    var code = '';
    var review = false;
    InviteCheck? launch;
    if (check.mode == SignUpMode.SIGN_UP_MODE_CLOSED) throw 'Sign-ups are closed for now.';
    if (check.mode == SignUpMode.SIGN_UP_MODE_INVITE || askCode) {
      final typed = await _askInvite();
      if (typed == null || typed.trim().isEmpty) {
        throw askCode ? 'No code given, so no account was made.' : 'Signing up needs an invite code for now, so no account was made.';
      }
      final c = await checkInvite(e2e: e2e, origin: origin, code: typed);
      if (!c.valid) throw 'That invite code is not valid, used up or expired.';
      code = typed;
      review = c.review;
      if (c.launch) launch = c;
    }
    // A new account starts the store's trial or purchase before it is
    // made, and the store's proof goes in the sign-up (D1); a review
    // code's needs none.
    final store = widget.subscription;
    if (!review && store != null && _access.value?.access != Access.allowed && (launch == null || !await _freeYear(store, launch))) {
      final bought = await store.buy();
      if (bought == Bought.cancelled) throw 'Not subscribed, so no account was made.';
      if (bought == Bought.pending) throw 'The purchase waits for approval. Sign up again once it is approved.';
      await _refresh();
    }
    final open = await signUp(e2e: e2e, store: widget.store, values: widget.prefs, origin: origin, attest: widget.attest, protect: _settings!.lock, inviteCode: code);
    await _hostedJoined(open);
  }

  // The relay a sign-up or join goes to: the build's own, or in a test
  // build, PiRC's production relay when chosen on the first screen. An
  // account keeps the relay it was made on (its relay key), so the choice
  // matters only until there is one.
  var _production = false;
  String get _origin => _production ? productionRelay : widget.hosted!;

  // Asks the hosted relay once who may sign up, for its first screen;
  // unanswered, the screen offers both ways.
  void _askMode() {
    if (_modeAsked) return;
    _modeAsked = true;
    final origin = _origin;
    E2e.load().then((e2e) => checkInvite(e2e: e2e, origin: origin)).then((c) {
      if (mounted && origin == _origin) setState(() => _signUpMode = c.mode);
    }, onError: (Object e) {
      debugPrint('hosted: sign-up mode not known: $e');
    });
  }

  // A launch code's first year free, by the store's own offer: Google
  // Play's offer bought, or the App Store opened on the offer code and the
  // status asked again once the person is back. False when this store has
  // no such offer for the account, and the usual trial follows; throws,
  // as _signUp does, when the year is not taken.
  Future<bool> _freeYear(Store store, InviteCheck launch) async {
    final playOffer = _play ? launch.playOfferId : '';
    final appleCode = _play ? '' : launch.appleOfferCode;
    if (playOffer.isEmpty && appleCode.isEmpty) return false;
    StoreProduct? product;
    try {
      product = await store.product(offer: playOffer);
    } on Object catch (e) {
      debugPrint('store: no product for the launch offer: $e');
    }
    // Play lists a developer-determined offer to every account, so this
    // finds only whether the relay named one that exists; who gets it is
    // bounded by the invite code's uses.
    if (_play && product?.offer == null) return false;
    final context = _nav.currentState?.overlay?.context;
    if (context == null || !context.mounted) throw 'The free year could not be offered, so no account was made.';
    final then = product == null ? 'Then the yearly price' : 'Then ${product.price} a year';
    final go = await showAlert<bool>(
      context,
      title: const Text('Your first year free'),
      content: Text('$then. Cancel any time in ${_play ? 'Google Play' : 'Settings'}.'),
      actions: [const AlertAction('Cancel', false), const AlertAction('Get my free year', true, primary: true)],
    );
    if (go != true) throw 'No free year taken, so no account was made.';
    if (_play) {
      final bought = await store.buy(offer: playOffer);
      if (bought == Bought.cancelled) throw 'Not subscribed, so no account was made.';
      if (bought == Bought.pending) throw 'The purchase waits for approval. Sign up again once it is approved.';
      await _refresh();
      return true;
    }
    final back = _backFromStore = Completer<void>();
    try {
      await store.redeem(appleCode);
      // Never back to the front (the App Store beside the app on an iPad):
      // given up after a while rather than waiting for ever.
      await back.future.timeout(const Duration(minutes: 10), onTimeout: () {});
    } finally {
      _backFromStore = null;
    }
    // The App Store's answer can trail the person's return by a moment.
    for (var i = 0; i < 5 && _access.value?.access != Access.allowed; i++) {
      if (i > 0) await Future<void>.delayed(const Duration(seconds: 1));
      await _refresh();
    }
    if (_access.value?.access != Access.allowed) throw 'The App Store did not give the free year, so no account was made.';
    return true;
  }

  // Completed when the app comes back to the front, after the App Store
  // was opened on an offer code.
  Completer<void>? _backFromStore;

  // The invite code, typed; null when the person cancels.
  Future<String?> _askInvite() async {
    final context = _nav.currentState?.overlay?.context;
    if (context == null) return null;
    final field = TextEditingController();
    try {
      return await showAlert<String>(
        context,
        title: const Text('Invite code'),
        content: Column(children: [
          const Text('PiRC\'s relay takes new accounts by invite for now. Type the code you were given.'),
          const SizedBox(height: 12),
          if (onAndroid)
            TextField(controller: field, autofocus: true, autocorrect: false, decoration: const InputDecoration(hintText: 'XXXX-XXXX-XXXX-XXXX'), textCapitalization: TextCapitalization.characters)
          else
            CupertinoTextField(controller: field, autofocus: true, autocorrect: false, placeholder: 'XXXX-XXXX-XXXX-XXXX', textCapitalization: TextCapitalization.characters),
        ]),
        actions: [AlertAction('Cancel', null), AlertAction.read('Continue', () => field.text, primary: true)],
      );
    } finally {
      field.dispose();
    }
  }

  // Shows this phone's code until the account's phone adds it.
  Future<void> _joinPhone() async {
    final nav = _nav.currentState;
    if (nav == null) return;
    // A failure to reach the relay is said on the first screen.
    final j = await JoiningPhone.start(e2e: await E2e.load(), store: widget.store, values: widget.prefs, origin: _origin, attest: widget.attest, protect: _settings!.lock);
    if (!mounted) return j.cancel();
    // Joined, the screen shows it a moment, then the account opens.
    final route = pageRoute<void>(
      builder: (_) => ShowCodeScreen(
        text: j.text,
        done: j.joined,
        cancel: j.cancel,
        joined: (_) => Future<void>.delayed(const Duration(seconds: 2), () {
          if (mounted) nav.popUntil((r) => r.isFirst);
        }),
      ),
    );
    unawaited(nav.push(route));
    final OpenAccount open;
    try {
      // Awake in the background meanwhile: the account's phone app, to
      // add this one, may be on this same phone.
      open = await keptAwake(() => j.done);
    } on Object {
      // Said on the screen.
      return;
    }
    if (!mounted) return open.dispose();
    await _hostedJoined(open);
  }

  Future<void> _hostedJoined(OpenAccount open) async {
    final relay = hostedRelayKey(open.account.origin);
    await widget.prefs.setRelay(relay);
    if (!mounted) {
      open.dispose();
      return;
    }
    setState(() {
      _relay = relay;
      _ownRelay = false;
    });
    await _connectHosted(relay, open);
  }

  // Once, after joining (or on the first open since notifications came):
  // what they are for, then the system's prompt.
  Future<void> _explainNotifications() async {
    final push = widget.push;
    if (push == null || await widget.prefs.notificationsExplained()) return;
    if (await push.permission() == Permission.granted) return widget.prefs.setNotificationsExplained();
    await widget.prefs.setNotificationsExplained();
    final nav = _nav.currentState;
    if (nav == null || !mounted) return;
    await nav.push(pageRoute<void>(
      fullscreenDialog: true,
      builder: (context) => NotifyScreen(
        allow: () async {
          Navigator.of(context).pop();
          await goingOutside(push.ask);
          await _notes?.answered();
        },
        later: () => Navigator.of(context).pop(),
      ),
    ));
  }

  // A session's chat, over the list; with here, over what is open (a host's
  // or group's page), so that going back returns to it.
  // Wide, it is beside the list instead, whatever was there before.
  void _openChat(String id, {bool here = false}) {
    final model = _model;
    final nav = _nav.currentState;
    if (model == null || nav == null) return;
    if (_wide) {
      nav.popUntil((r) => r.isFirst);
      setState(() {
        _chat.value = id;
        _inSettings = false;
      });
      return;
    }
    if (!here) nav.popUntil((r) => r.isFirst);
    _pushChat(model, id);
  }

  // A host's list, or a group's of it, from a chat's header: on a phone in
  // the chat's place, going back to the whole list; wide, in the column
  // beside the chat, which stays, shown if it was hidden.
  void _showScope(String host, String? group) {
    if (_wide && _side.value.hidden) _side.value = _side.value.copyWith(hidden: false);
    _reveal.value = (host, group);
  }

  void _pushChat(PircModel model, String id) {
    _chat.value = id;
    _inSettings = false;
    // A sideways swipe moves to the next session of its group (swipe.dart).
    _pushDetail(pageRoute<void>(
      builder: (_) => ChatPager(
        first: id,
        chat: (id) => ChatScreen(model: model, id: id, drafts: widget.drafts, open: _openChat, show: _showScope),
        session: model.session,
        shown: (id) => _chat.value = id,
      ),
    ));
  }

  // The chat or Settings over the list. Closed on a narrow screen, nothing
  // is open; not when another took its place, or when it went because the
  // screen grew wide, where it is beside the list now.
  void _pushDetail(Route<void> route) {
    _detail = route;
    _nav.currentState!.push(route).then((_) {
      if (!identical(_detail, route)) return;
      _detail = null;
      if (_wide) return;
      final left = _chat.value;
      _chat.value = null;
      _inSettings = false;
      _back.value = null;
      _back.value = left;
    });
  }

  void _openSettings() {
    if (_wide) {
      _nav.currentState?.popUntil((r) => r.isFirst);
      setState(() {
        _inSettings = true;
        _chat.value = null;
      });
      return;
    }
    _pushSettings();
  }

  void _pushSettings() {
    _inSettings = true;
    _chat.value = null;
    _pushDetail(pageRoute<void>(builder: (_) => SettingsScreen(settings: _settings!, model: _model, subscription: widget.subscription == null ? null : _access, manage: _manage, follow: _isHosted ? null : _follow, leave: _isHosted ? null : _leave, hosted: _hostedDevices, hostedAccount: _hostedAccount)));
  }

  // Crossing 1024 points: what was over the list goes beside it, or what
  // was beside it over it. Only that, and the list's host and group pages,
  // move: a sheet or a full screen page of the list's stays where it is.
  void _crossed(bool wide) {
    _wide = wide;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final nav = _nav.currentState;
      if (nav == null || _model == null || _wide != wide) return;
      if (wide) {
        final stack = _routes.stack;
        final detail = _detail;
        final at = detail == null ? -1 : stack.indexOf(detail);
        // The chat or Settings, with any sheet over it, which was its own,
        // and the list's pages, which are in its column now.
        final going = [
          for (final (i, r) in stack.indexed)
            if (identical(r, detail) || r.settings.name == scopeRoute || (at >= 0 && i > at && r is PopupRoute)) r,
        ];
        _detail = null;
        for (final r in going.reversed) {
          nav.removeRoute(r);
        }
      } else {
        _narrowed();
      }
    });
  }

  // Narrowed with a chat or Settings beside the list: over it now, once
  // nothing else is (a sheet, a full screen page), so as not to bury it.
  void _narrowed() {
    final model = _model;
    if (_wide || model == null || _detail != null || (_chat.value == null && !_inSettings)) return;
    if (_routes.stack.length > 1) {
      _routes.changed = _narrowed;
      return;
    }
    _routes.changed = null;
    if (_chat.value != null) {
      _pushChat(model, _chat.value!);
    } else {
      _pushSettings();
    }
  }

  // Removed from the relay by another client, or left: its keys and kept
  // chats go, and the app is back to joining. Once, when both the relay's
  // answer and its closing say so.
  Future<void> _removed(String relay) => _removing ??= _removedOnce(relay).whenComplete(() => _removing = null);

  Future<void> _removedOnce(String relay) async {
    _conn?.stop();
    _hosted?.dispose();
    _chats?.dispose();
    _hosted = null;
    _hostedDevices = null;
    _hostedAccount = null;
    _hostedWelcome = null;
    await widget.store.delete(relay);
    if (hostedOriginOf(relay) != null) {
      await forgetNames(widget.prefs);
      await widget.prefs.set(unansweredListKey, null);
      await widget.prefs.set(accountKey, null);
      // The record of a deletion goes last (D5).
      await widget.prefs.set(deletingKey, null);
    }
    await widget.cache?.clear();
    await widget.drafts?.clear();
    await widget.copies?.clear();
    await widget.prefs.setRelay(null);
    _holder?.forget();
    _notes?.detach();
    _settings!
      ..relay = null
      ..key = null;
    _chat.value = null;
    _inSettings = false;
    _detail = null;
    _nav.currentState?.popUntil((r) => r.isFirst);
    if (!mounted) return;
    setState(() {
      _relay = null;
      _key = null;
      _conn = null;
      _model = null;
      _holder = null;
      _lockError = null;
      _lockReset = false;
    });
  }

  // Leaves the relay (Settings, Leave this relay): asks it to take this
  // phone's keys off its list, then, once it has, what _removed does. With
  // phoneOnly, that alone, the relay unasked, its entry staying on the list.
  // Null when left; otherwise why not.
  Future<LeaveFailed?> _leave({bool phoneOnly = false}) async {
    final relay = _relay;
    if (relay == null) return null;
    if (_isHosted) return const LeaveFailed("This phone is on a PiRC account: the account's phone takes devices off it.");
    if (!phoneOnly) {
      const unreachable = LeaveFailed("The relay can't be reached, so it can't take this phone off its list.", phoneOnly: true);
      final conn = _conn;
      if (conn == null || conn.current is! Ready) return unreachable;
      final id = 'leave-${++_leaves}';
      final done = _leaving = Completer<LeaveFailed?>();
      _leaveId = id;
      if (!conn.send(Frame(leaveRelay: LeaveRelay(requestId: id)))) return unreachable;
      final failed = await done.future.timeout(const Duration(seconds: 10), onTimeout: () => const LeaveFailed('The relay did not answer.', phoneOnly: true));
      _leaving = null;
      _leaveId = null;
      if (failed != null) return failed;
    }
    await _removed(relay);
    return null;
  }

  // The relay's answer to leaving: its key gone (KeyChanged), or refused.
  // A relay before 0.3.12 does not know the request, and says so with no
  // request id.
  void _leaveAnswer(Frame f) {
    final done = _leaving;
    if (done == null || done.isCompleted) return;
    if (f.hasKeyChanged() && f.keyChanged.requestId == _leaveId) {
      done.complete(null);
    } else if (f.hasError() && f.error.requestId == _leaveId) {
      done.complete(LeaveFailed(f.error.code == ErrorCode.ERROR_CODE_PERMISSION_DENIED
          ? "The relay doesn't let this phone leave: ${f.error.message}"
          : 'The relay refused: ${f.error.message}'));
    } else if (f.hasError() && f.error.requestId.isEmpty && f.error.code == ErrorCode.ERROR_CODE_INVALID) {
      done.complete(const LeaveFailed('This relay is too old to leave from the app. It needs PiRC 0.3.12 or later.', phoneOnly: true));
    }
  }

  // The relay at another address (Settings, Relay address): the phone logs
  // in there with its key, and only then keeps it under the new address,
  // which it saves, and drops the old. Null when it did; otherwise why
  // not, connected to the old address again.
  Future<String?> _follow(String to) async {
    if (_isHosted) return 'This phone is on a PiRC account, not on a relay of its own.';
    final from = _relay, key = _key;
    if (from == null || key == null) return 'Unlock PiRC first.';
    to = to.trim();
    _conn?.stop();
    try {
      await goingOutside(() => follow(from, to, key, widget.store, protect: _settings!.lock));
    } on JoinFailed catch (e) {
      if (mounted && identical(_key, key)) _conn?.start();
      return e.reason;
    }
    await widget.prefs.setRelay(to);
    await widget.store.delete(from);
    if (!mounted) return null;
    // The list, over the new connection; what was open was the old one's.
    _detail = null;
    _nav.currentState?.popUntil((r) => r.isFirst);
    _chat.value = null;
    _inSettings = false;
    _notes?.detach();
    _holder?.forget();
    _holder = KeyHolder(widget.store, to, holdFor: _settings!.hold, protect: widget.protect);
    setState(() => _relay = to);
    _connect(to, key);
    return null;
  }

  // The camera's scan, over the join screen; the link it read, or null.
  Future<String?> _scan() async {
    final explained = await widget.prefs.cameraExplained();
    return _nav.currentState!.push<String>(pageRoute(
      fullscreenDialog: true,
      builder: (_) => ScanScreen(explained: explained, onExplained: widget.prefs.setCameraExplained),
    ));
  }

  // The camera's scan of a device's code, for adding it to a hosted account.
  Future<String?> _scanText() async {
    final explained = await widget.prefs.cameraExplained();
    return _nav.currentState!.push<String>(pageRoute(
      fullscreenDialog: true,
      builder: (_) => ScanScreen(
        explained: explained,
        onExplained: widget.prefs.setCameraExplained,
        accepts: (t) => readJoinText(t) != null,
        wrong: "That code is not a device's PiRC code.",
      ),
    ));
  }

  Future<void> _join(JoinLink link) async {
    final keys = await join(link, widget.store, protect: _settings!.lock);
    await widget.prefs.setRelay(link.relay);
    setState(() {
      _relay = link.relay;
      _joinFirst = false;
    });
    // A link opened while joining, which the join screen kept for after.
    if (_incoming.value != null) {
      _incoming.value = null;
      _alreadyAdded();
    }
    // Joined from the paywall, to a relay other than the review relay: the
    // paywall again, not connected until the store allows the phone, as for
    // a lapsed subscription.
    if (!_allowed) return;
    _holder = KeyHolder(widget.store, link.relay, holdFor: _settings!.hold, protect: widget.protect);
    _connect(link.relay, keys.main);
  }

  @override
  Widget build(BuildContext context) {
    // The chosen light or dark, or the phone's; every screen below reads it
    // as the platform's, from the MediaQuery put over the app.
    final brightness = switch (_scheme) {
      Scheme.system => MediaQuery.platformBrightnessOf(context),
      Scheme.light => Brightness.light,
      Scheme.dark => Brightness.dark,
    };
    final look = (brightness == Brightness.dark ? Look.dark : Look.light).withFont(widget.fontFamily, mono: widget.fontFamily);
    final Widget home;
    // The model the main screens show, whose connection the line across
    // the top tells (ui/connection.dart); none before them.
    PircModel? shown;
    if (!_loaded) {
      home = CupertinoPageScaffold(backgroundColor: look.page, child: const SizedBox.shrink());
    } else if (_hostedOffered && _relay == null && !_ownRelay) {
      // Before the paywall: a hosted account is gated by its own
      // subscription, which the relay checks.
      _askMode();
      // While sign-ups need a code, one way in: "I have a code".
      final byCode = _signUpMode == SignUpMode.SIGN_UP_MODE_INVITE;
      home = HostedStartScreen(
        signUp: byCode ? null : _signUp,
        signUpWithCode: () => _signUp(askCode: true),
        joinPhone: _joinPhone,
        ownRelay: () => setState(() => _ownRelay = true),
        relay: widget.hosted == productionRelay ? null : _origin.replaceFirst(RegExp('^wss://'), ''),
        switchRelay: widget.hosted == productionRelay
            ? null
            : () => setState(() {
                _production = !_production;
                _signUpMode = null;
                _modeAsked = false;
              }),
      );
    } else if (!_allowed && _relay == null && _joinFirst) {
      home = JoinScreen(join: _join, incoming: _incoming, scan: widget.scan ?? (widget.camera ? _scan : null), back: () => setState(() => _joinFirst = false));
    } else if (!_allowed) {
      home = PaywallScreen(
        access: _access.value?.access ?? Access.never,
        product: _product,
        waiting: _buyWaiting,
        buy: _buy,
        restore: _restore,
        manage: _manage,
        retry: _retry,
        storeName: _play ? 'Google Play' : 'App Store',
        theStore: _play ? 'Google Play' : 'the App Store',
        accountName: _play ? 'Google Play account' : 'Apple Account',
        // Apple's standard licence is the App Store's; the Play build links
        // only the privacy policy.
        showTerms: !_play,
        manageWhenEnded: _play,
        // It joins one relay.
        join: _relay == null ? () => setState(() => _joinFirst = true) : null,
        hosted: _hostedOffered && _relay == null && _ownRelay ? () => setState(() => _ownRelay = false) : null,
      );
    } else if (_relay == null) {
      home = JoinScreen(
        join: _join,
        incoming: _incoming,
        scan: widget.scan ?? (widget.camera ? _scan : null),
        back: _hostedOffered ? () => setState(() => _ownRelay = false) : null,
      );
    } else if (_model != null && _isHosted && _hostedWelcome?.locked == true && _hostedAccount != null) {
      home = LockedAccountScreen(controls: _hostedAccount!);
    } else if (_model == null) {
      home = LockScreen(
        unlock: _unlock,
        error: _lockError,
        // What is kept cannot be read: this phone starts again.
        reset: _lockReset && _relay != null ? _startAgain : null,
      );
    } else {
      final model = _model!;
      shown = model;
      // As the web page's: on a tablet, a foldable opened or a wide window
      // (isWide), the list in a column beside what is open, which can be
      // hidden or made wider (side.dart); narrower, one or the other.
      final size = MediaQuery.sizeOf(context);
      final wide = isWide(size);
      if (wide != _wide) _crossed(wide);
      final list = SessionsScreen(
        model: model,
        folded: _folded,
        onFold: (keys) {
          _folded = keys;
          widget.prefs.setFolded(keys);
        },
        activity: _activity,
        open: _openChat,
        openHere: (id) => _openChat(id, here: true),
        settings: _openSettings,
        selected: wide ? _chat : null,
        back: _back,
        reveal: _reveal,
        noComputers: _hosted == null ? null : () => !_hosted!.open.account.newest.body.devices.any((d) => d.role == roleComputer),
        addComputer: _hostedDevices?.isPhone == true ? (context) => _hostedDevices!.addDevice(context) : null,
        addHost: _isHosted || _settings?.relay == null ? null : (context) => showSheet<void>(context, (_) => InviteSheet(model: model, relay: _settings!.relay!, role: 'host')),
      );
      home = !wide
          ? list
          : ListenableBuilder(
              listenable: Listenable.merge([_chat, _side]),
              builder: (context, _) {
                final side = _side.value;
                final width = sideWidth(side.width, size.width);
                return SideScope(
                  side: _side,
                  child: Stack(children: [
                    Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                      // Its own navigator, so that a host's or group's page
                      // stays in the column; sheets and full screen pages
                      // still cover everything. Hidden, it keeps where it
                      // was.
                      Offstage(
                        offstage: side.hidden,
                        child: SizedBox(
                          width: width,
                          // The system's back (Android's) goes to the
                          // column's pages first.
                          child: NavigatorPopHandler(
                            enabled: !side.hidden,
                            onPopWithResult: (_) => _listNav.currentState?.maybePop(),
                            child: Navigator(key: _listNav, onGenerateRoute: (_) => pageRoute<void>(builder: (_) => list)),
                          ),
                        ),
                      ),
                      Expanded(
                        child: _inSettings
                            ? SettingsScreen(key: const ValueKey('settings'), settings: _settings!, model: model, subscription: widget.subscription == null ? null : _access, manage: _manage, follow: _isHosted ? null : _follow, leave: _isHosted ? null : _leave, wide: true, hosted: _hostedDevices, hostedAccount: _hostedAccount)
                            : _chat.value != null
                                ? ChatScreen(key: ValueKey(_chat.value), model: model, id: _chat.value!, drafts: widget.drafts, open: _openChat, show: _showScope, wide: true)
                                : CupertinoPageScaffold(
                                    backgroundColor: look.card,
                                    child: SafeArea(
                                      child: Stack(children: [
                                        const Positioned(left: 4, top: 4, child: SideToggle()),
                                        WaitingPane(model: model, open: _openChat),
                                      ]),
                                    ),
                                  ),
                      ),
                    ]),
                    // Its edge, over the line between them.
                    if (!side.hidden) Positioned(left: width - 6, top: 0, bottom: 0, width: 12, child: SideEdge(side: _side, room: size.width)),
                  ]),
                );
              },
            );
    }
    final dark = brightness == Brightness.dark;
    return MediaQuery(
      data: MediaQuery.of(context).copyWith(platformBrightness: brightness),
      // The status bar's text and icons, to match: statusBarBrightness is
      // iOS's (what is behind them), statusBarIconBrightness Android's.
      child: AnnotatedRegion<SystemUiOverlayStyle>(
        value: SystemUiOverlayStyle(statusBarBrightness: brightness, statusBarIconBrightness: dark ? Brightness.light : Brightness.dark),
        child: LookScope(
          look: look,
          child: CupertinoApp(
            navigatorKey: _nav,
            navigatorObservers: [_routes],
            title: 'PiRC',
            theme: CupertinoThemeData(brightness: brightness, primaryColor: look.accent, scaffoldBackgroundColor: look.page),
            localizationsDelegates: appLocalizations,
            scrollBehavior: scrollBehavior,
            builder: (context, child) {
              final screens = LookScope(
                look: look,
                child: ConnectionBanner(listenable: shown ?? _noModel, relay: () => shown?.relay ?? const RelayView(state: 'ready'), child: child!),
              );
              return platformControls(look, brightness, screens);
            },
            home: home,
          ),
        ),
      ),
    );
  }
}

// The routes on the app's navigator, bottom first, and a call when they
// change.
class _Routes extends NavigatorObserver {
  final stack = <Route<dynamic>>[];
  VoidCallback? changed;

  void _changed() => WidgetsBinding.instance.addPostFrameCallback((_) => changed?.call());

  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) {
    stack.add(route);
    _changed();
  }

  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) {
    stack.remove(route);
    _changed();
  }

  @override
  void didRemove(Route<dynamic> route, Route<dynamic>? previousRoute) {
    stack.remove(route);
    _changed();
  }

  @override
  void didReplace({Route<dynamic>? newRoute, Route<dynamic>? oldRoute}) {
    final i = oldRoute == null ? -1 : stack.indexOf(oldRoute);
    if (i >= 0 && newRoute != null) stack[i] = newRoute;
    _changed();
  }
}
