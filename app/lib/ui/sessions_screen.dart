// The live sessions as Rex's list: hosts by name, each name large;
// under it each tmux session or herdr workspace, its name small and grey,
// its sessions on one rounded card, in a fixed order (core/order.dart), so
// that nothing moves with activity. Each row has pi's mark on a tile, a dot
// on its corner (orange, pi asks; green, something new), pi's name for it
// and when it last had a message, or pulsing dots while pi works, and
// under them what pi asks or the latest message. Folded, a host or group
// is its name and that dot (a host adds its count); a group quiet for a
// week starts folded, and a fold chosen is kept. Search lists every
// session flat, the most recent first, each saying its host and group. A
// group's +, or a host's when its sessions are all in one, opens a new
// agent there (launch.dart); New agent at the foot, beside one of the
// list's, chosen in its sheet. A machine with no sessions whose launcher
// starts agents is listed as having none. As the web page's New look on a
// phone (web/page/src/Sessions.tsx).
import 'activity.dart';
import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart' show ValueListenable;
import 'package:flutter/material.dart' show Icons, PopupMenuItem, SelectableText, showMenu;
import 'package:flutter/semantics.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';

import '../app/model.dart';
import '../core/fuzzy.dart';
import '../core/names.dart';
import 'agent_mark.dart';
import '../core/order.dart' show nextWaiting, pinnedOf, pinPlace;
import '../core/protocol.dart' show SessionMessage, SetHidden, SetMuted, SetPinned;
import '../core/tools.dart' show mainArg;
import '../core/view.dart';
import 'hosts.dart';
import 'keys.dart';
import 'launch.dart';
import 'markdown.dart' show plainOf;
import 'pending_launch.dart';
import 'look.dart';
import 'swipe.dart';
import 'uploads.dart';
import 'sheet.dart';
import 'spend_shown.dart';
import 'usage.dart';
import 'adaptive.dart';
import 'actions.dart' show ActionStart, SessionActions;
import 'row_menu.dart';
import '../core/results.dart' show Outcome;

// The date past a day, in the phone's language: a weekday, else day and
// month. Kept short and plain until the app has its translations.
const _weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const _months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

String day(int at, bool weekday) {
  final d = DateTime.fromMillisecondsSinceEpoch(at);
  return weekday ? _weekdays[d.weekday - 1] : '${_months[d.month - 1]} ${d.day}';
}

String _hostOf(SessionView s) => s.hostLabel.isNotEmpty ? s.hostLabel : s.hostname;

// When a machine's launcher was last seen: the time today, in the phone's
// 12- or 24-hour clock, else the day too.
String _since(BuildContext context, int at, int now) {
  final d = DateTime.fromMillisecondsSinceEpoch(at);
  final n = DateTime.fromMillisecondsSinceEpoch(now);
  final mm = d.minute.toString().padLeft(2, '0');
  final time = MediaQuery.alwaysUse24HourFormatOf(context) ? '${d.hour.toString().padLeft(2, '0')}:$mm' : '${(d.hour + 11) % 12 + 1}:$mm ${d.hour < 12 ? 'AM' : 'PM'}';
  return d.year == n.year && d.month == n.month && d.day == n.day ? time : '${day(at, false)}, $time';
}

// What a machine with no agents can do, in words: start one, or not while
// its launcher is away.
String _starts(BuildContext context, Launcher l, int now) => switch (_unusable(context, l, now)) { final why? => "Can't start one: $why", null => 'Start one' };

String _capital(String t) => t.isEmpty ? t : t[0].toUpperCase() + t.substring(1);

// Why a launcher cannot start an agent now: offline, or what it says.
String? _unusable(BuildContext context, Launcher l, int now) =>
    l.offlineSince != null ? 'offline since ${_since(context, l.offlineSince!, now)}' : l.session.launcherUnavailable;

// Where a newer release of PiRC is described.
const _releases = 'https://github.com/pirc-dev/pirc/releases';

// The group every one of the sessions is in, if they are all in one.
String? _oneGroup(List<SessionView> list) {
  final names = {for (final s in list) s.place?.group};
  return names.length == 1 && (names.first ?? '').isNotEmpty ? names.first : null;
}

// What a search reads, as the web page's: the title, the first message,
// where it runs, its folder and model, and the latest message; a row
// marks what matched in its name. Those whose title matches come first.
String _searched(SessionView s) => '${title(s)} ${s.first ?? ''} ${where(s)} ${details(s)} ${s.last?.text ?? ''}';

class _Group {
  _Group(this.name, this.number);
  final String name;
  final int number;
  final sessions = <SessionView>[];
}

// A host's sessions by the tmux session or herdr workspace they run in;
// those in none after, ungrouped. All in one says nothing, so they are
// listed as if ungrouped.
({List<_Group> groups, List<SessionView> loose}) _groups(List<SessionView> list) {
  final by = <String, _Group>{};
  final loose = <SessionView>[];
  for (final s in list) {
    final g = s.place?.group;
    if (g == null || g.isEmpty) {
      loose.add(s);
      continue;
    }
    by.putIfAbsent(g, () => _Group(g, s.place?.groupNumber ?? 1 << 30)).sessions.add(s);
  }
  if (by.length == 1 && loose.isEmpty) return (groups: [], loose: list);
  final groups = by.values.toList()..sort((a, b) => a.number != b.number ? a.number - b.number : a.name.compareTo(b.name));
  return (groups: groups, loose: loose);
}

// When a session last did anything: its latest message, or its start.
int _recent(SessionView s) => s.last?.at ?? s.startedAt ?? 0;

// Folded at first once a group's sessions have had nothing for this long.
const _quietFor = 7 * 24 * 3600 * 1000;

bool _quiet(List<SessionView> list, Set<String> news, int now) => list.every((s) => statusOf(s, news) == Status.idle && now - _recent(s) > _quietFor);

// Where a session runs, for a list with no headings: host · group.
String _placeOf(SessionView s) => [_hostOf(s), s.place?.group].whereType<String>().where((x) => x.isNotEmpty).join(' · ');

// The name a host's or group's page goes by on a navigator, so that the
// app can tell its pages from what else is open.
const scopeRoute = 'pirc.scope';

class SessionsScreen extends StatefulWidget {
  const SessionsScreen({super.key, required this.model, required this.open, this.folded = const {}, this.onFold, this.settings, this.host, this.group, this.openHere, this.selected, this.back, this.reveal, this.noComputers, this.addComputer, this.addHost, this.activity});

  final PircModel model;
  final void Function(String id) open;
  // What the list shows, as the web page's scopes: every session, one
  // host's, or one group's of a host, each a page of its own over the one
  // it was opened from.
  final String? host;
  final String? group;
  // Opens a session's chat over this page, so that going back returns
  // here; open, which goes back to the whole list, when none.
  final void Function(String id)? openHere;
  // The session whose chat is beside the list, on a wide screen: its row
  // marked, on every page of the list.
  final ValueListenable<String?>? selected;
  // The session whose chat was just left, on a phone: its row brought
  // into view and lit for a moment, so that the eye finds its place.
  final ValueListenable<String?>? back;
  // The hosts ("h:<host>") and groups ("g:<host>/<group>") folded, and
  // where to keep them when one opens or closes.
  final Set<String> folded;
  final void Function(Set<String>)? onFold;
  // Activity's choices (activity.dart), the same on every page of the list
  // and kept by the app.
  final ValueNotifier<ActivityChoice>? activity;
  // Opens Settings, from the button beside the title.
  final VoidCallback? settings;

  // A hosted account: whether it has no computer yet, when the empty list
  // says how to add one; and, on the account's phone, adding one.
  final bool Function()? noComputers;
  final void Function(BuildContext context)? addComputer;
  // Adding a host to a relay of one's own, from the filter's menu.
  final void Function(BuildContext context)? addHost;
  // A host's page, or a group's over it, asked for from elsewhere (a
  // chat's header): set, the whole list shows it, over itself, and clears
  // it.
  final ValueNotifier<(String, String?)?>? reveal;

  @override
  State<SessionsScreen> createState() => _SessionsScreenState();
}

class _SessionsScreenState extends State<SessionsScreen> with ScreenKeys {
  // The row lit on coming back from its chat, and for how long.
  String? _flash;
  Timer? _flashEnd;
  final _flashKey = GlobalKey();

  void _cameBack() {
    final id = widget.back?.value;
    if (id == null || !mounted) return;
    _flashEnd?.cancel();
    setState(() => _flash = id);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final at = _flashKey.currentContext;
      if (at == null || !at.mounted) return;
      Scrollable.ensureVisible(at, alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtEnd);
      Scrollable.ensureVisible(at, alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtStart);
    });
    _flashEnd = Timer(const Duration(milliseconds: 1100), () {
      if (mounted) setState(() => _flash = null);
    });
  }

  // A question answered from its row: its chat stays closed.
  Future<void> _answerFromRow(SessionView s, QuestionView q, {int? option, bool? confirmed}) async {
    _told(await widget.model.answer(s.id, q.id, option: option, confirmed: confirmed));
  }

  late Set<String> _folded = {...widget.folded};
  final _query = TextEditingController();
  final _search = FocusNode();
  // The search, open at the list's top from the foot's button (or / on a
  // keyboard); closed again with Cancel.
  var _searching = false;

  void _openSearch() {
    setState(() => _searching = true);
    WidgetsBinding.instance.addPostFrameCallback((_) => _search.requestFocus());
  }

  void _closeSearch() {
    _query.clear();
    _search.unfocus();
    setState(() => _searching = false);
  }

  // A hardware keyboard's keys (keys.dart): n opens the next session
  // waiting, / or ⌘F (Ctrl+F) goes to the search, and ⌘, (Ctrl+,) or ?
  // opens Settings.
  @override
  bool onKey(KeyEvent e) {
    final ch = e.character;
    final key = e.logicalKey;
    if ((command && key == LogicalKeyboardKey.keyF) || (!anyModifier && ch == '/')) {
      if (widget.model.sessions.isEmpty) return false;
      _openSearch();
      return true;
    }
    if ((command && key == LogicalKeyboardKey.comma) || (!anyModifier && ch == '?')) {
      final settings = widget.settings;
      if (settings == null) return false;
      settings();
      return true;
    }
    if (anyModifier || ch != 'n') return false;
    final model = widget.model;
    final all = [for (final s in model.sessions) if ((widget.host == null || _hostOf(s) == widget.host) && (widget.group == null || s.place?.group == widget.group)) s];
    final at = {for (final (i, s) in all.indexed) s.id: i};
    final next = nextWaiting(all, model.news, (a, b) => at[a.id]! - at[b.id]!, widget.selected?.value);
    if (next != null) widget.open(next.id);
    return true;
  }
  // Activity, as the web page's: on, the list is what needs the person, by
  // need or under hosts and groups, all unfolded.
  late final ValueNotifier<ActivityChoice> _activity = widget.activity ?? ValueNotifier(const ActivityChoice());
  // What is folded while Activity shows, starting with nothing.
  Set<String> _shut = {};
  // Under hosts and groups, only those that need the person.
  bool _filter = false;
  // The pinned ones in the list of every session, in their places, as last
  // drawn: what a row's Move up and Move down move among.
  List<SessionView> _pinned = const [];

  void _setActivity(ActivityChoice c) {
    _shut = {};
    _activity.value = c;
  }

  // A fold chosen is kept: folded (its key) or opened ("+" and its key).
  // Otherwise all start open but a quiet group.
  bool _isOpen(String key, [bool quiet = false]) => _filter
      ? !_shut.contains(key)
      : _folded.contains(key)
          ? false
          : _folded.contains('+$key') || !quiet;

  @override
  void initState() {
    super.initState();
    widget.reveal?.addListener(_revealed);
    widget.back?.addListener(_cameBack);
  }

  @override
  void didUpdateWidget(SessionsScreen old) {
    super.didUpdateWidget(old);
    if (!identical(old.back, widget.back)) {
      old.back?.removeListener(_cameBack);
      widget.back?.addListener(_cameBack);
    }
    if (identical(old.reveal, widget.reveal)) return;
    old.reveal?.removeListener(_revealed);
    widget.reveal?.addListener(_revealed);
  }

  // Whatever is over the list goes (a chat, on a phone), then the host's
  // page, and the group's over it, so that going back goes up.
  void _revealed() {
    final at = widget.reveal?.value;
    if (at == null || !mounted) return;
    widget.reveal!.value = null;
    Navigator.of(context).popUntil((r) => r.isFirst);
    _go(at.$1);
    if (at.$2 != null) _go(at.$1, at.$2);
  }

  @override
  void dispose() {
    widget.reveal?.removeListener(_revealed);
    widget.back?.removeListener(_cameBack);
    _flashEnd?.cancel();
    _query.dispose();
    _search.dispose();
    super.dispose();
  }

  void _toggle(String key, [bool quiet = false]) {
    if (_filter) return setState(() => _shut = {..._shut}..toggle(key));
    final open = _isOpen(key, quiet);
    final next = {..._folded}
      ..remove(key)
      ..remove('+$key');
    if (open) {
      next.add(key);
    } else if (quiet) {
      next.add('+$key');
    }
    setState(() => _folded = next);
    widget.onFold?.call(_folded);
  }

  // A host's or group's page, over this one; what is open on it kept for
  // all.
  void _go(String host, [String? group]) => Navigator.of(context).push(_page(host, group));

  Route<void> _page(String host, [String? group]) => pageRoute<void>(
        settings: const RouteSettings(name: scopeRoute),
        builder: (_) => SessionsScreen(
          model: widget.model,
          open: widget.open,
          openHere: widget.openHere,
          back: widget.back,
          selected: widget.selected,
          folded: _folded,
          onFold: (keys) {
            _folded = keys;
            widget.onFold?.call(keys);
          },
          activity: _activity,
          host: host,
          group: group,
          noComputers: widget.noComputers,
          addComputer: widget.addComputer,
          addHost: widget.addHost,
        ),
      );

  void Function(String id) get _openChat => widget.openHere ?? widget.open;

  // The ids of the rows drawn since the last card, and each card's: the
  // groups a swipe in a chat moves through (swipe.dart).
  final _drawing = <String>[];
  var _drawn = <List<String>>[];
  _Card _card(List<Widget> rows) {
    _drawn.add(List.of(_drawing));
    _drawing.clear();
    return _Card(rows);
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final model = widget.model;
    return ListenableBuilder(
      // Not the model itself, which changes with each word of a reply: the
      // list is drawn again only when what it shows changes.
      listenable: Listenable.merge([model.lists, _query, _activity, ?widget.selected]),
      builder: (context, _) {
        final host = widget.host, group = widget.group;
        final all = [for (final s in model.sessions) if ((host == null || _hostOf(s) == host) && (group == null || s.place?.group == group)) s];
        final news = model.news;
        final (:asking, working: _, fresh: _) = counts(all, news);
        final act = _activity.value;
        Need? need(SessionView s) => needOf(s, news.contains(s.id));
        _filter = act.on && act.byPlace && !act.quiet;
        final sessions = _filter ? [for (final s in all) if (need(s) != null) s] : all;
        // The rest: quiet, and those hidden, which a question does not
        // bring back.
        final quiet = [for (final s in all) if (s.hidden == true || need(s) == null) s]..sort((a, b) => _recent(b) - _recent(a));
        final byNeed = {for (final n in Need.values) n: [for (final s in all) if (s.hidden != true && need(s) == n) s]..sort((a, b) => _recent(b) - _recent(a))};
        final nothing = act.on && byNeed.values.every((l) => l.isEmpty) && all.isNotEmpty;
        // On the list of every session, those pinned come first, in their
        // own order, and only there; those hidden stay with their host,
        // folded.
        final pinned = _pinned = host == null && group == null && !act.on ? pinnedOf([for (final s in sessions) if (s.hidden != true) s]) : const <SessionView>[];
        final pinnedIds = {for (final s in pinned) s.id};
        final hosts = <String, List<SessionView>>{};
        for (final s in sessions) {
          if (!pinnedIds.contains(s.id)) hosts.putIfAbsent(_hostOf(s), () => []).add(s);
        }
        final query = _query.text.trim();
        // The launchers of the machines in view (none on a group's page),
        // each a way to start agents there; a machine with one and no
        // sessions is listed as having none, but for a count shown.
        final launchers = group != null ? const <Launcher>[] : [for (final l in model.launchers) if (host == null || machineOf(l.session) == host) l];
        final liveLaunchers = connected(launchers);
        final mine = host == null ? null : launchers.where((l) => machineOf(l.session) == host).firstOrNull;
        final empty = _filter || query.isNotEmpty ? const <Launcher>[] : [for (final l in launchers) if (!hosts.containsKey(machineOf(l.session))) l];
        final found = query.isEmpty ? const <({SessionView item, FuzzyMatch match})>[] : rank(query, sessions, _searched, name: title);
        // With Activity on, a failed turn's row says its error, in red, and
        // a working one what it is doing now.
        _drawing.clear();
        _drawn = [];
        Widget drawn(SessionView s, RowUpload? upload, {String? at, Set<int>? matched, bool stack = false}) {
          return _actionable(s, news.contains(s.id), (actions) => _Row(s,
                key: s.id == _flash ? _flashKey : null,
                news: news.contains(s.id),
                now: model.now(),
                at: at,
                stack: stack,
                failed: act.on && need(s) == Need.failed ? (failureOf(s)!.isEmpty ? 'The turn failed' : failureOf(s)) : null,
                upload: upload,
                doing: act.on && need(s) == Need.working && s.doing != null ? doingSaid(s.doing!) : null,
                matched: matched,
                open: _openChat,
                answer: _answerFromRow,
                lit: s.id == _flash,
                selected: widget.selected?.value == s.id,
                actions: actions));
        }
        Widget row(SessionView s, {String? at, Set<int>? matched, bool stack = false}) {
          _drawing.add(s.id);
          // A message's files on their way: the row follows them, as the
          // model says how far, while the rest of the list stays.
          if (rowUploadOf(model.pending(s.id)) != null) {
            return ListenableBuilder(listenable: model, builder: (context, _) => drawn(s, rowUploadOf(model.pending(s.id)), at: at, matched: matched, stack: stack));
          }
          return drawn(s, null, at: at, matched: matched, stack: stack);
        }
        final list = CupertinoPageScaffold(
          backgroundColor: look.page,
          // Clear of a phone's notch, on its side.
          child: SafeArea(
            top: false,
            bottom: false,
            child: CustomScrollView(
                slivers: [
                  // The title under the phone's status bar, as the web page's
                  // header: no bar of its own above it. The status bar's strip
                  // stays, so that the search held under it is not behind it.
                  PinnedHeaderSliver(child: Container(height: MediaQuery.paddingOf(context).top, color: look.page)),
                  if (host != null)
                    SliverToBoxAdapter(
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(12, 4, 20, 0),
                        child: Align(
                          alignment: Alignment.centerLeft,
                          child: BackLink(label: group != null ? host : 'Sessions', onPressed: () => Navigator.of(context).maybePop()),
                        ),
                      ),
                    ),
                  // A host's or group's page says whose it is; the whole
                  // list has no title, as Rex's has none.
                  if (host != null)
                    SliverToBoxAdapter(
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(20, 0, 10, 6),
                        child: Semantics(
                          header: true,
                          child: Text(group ?? host, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.title, weight: FontWeight.w700, height: 1.25)),
                        ),
                      ),
                    ),
                  SliverToBoxAdapter(child: JoinRequests(model: model, day: day)),
                  if (mine?.session.updateAvailable case final v?) SliverToBoxAdapter(child: _UpdateNote(host: host!, version: v)),
                  if (all.isNotEmpty && _searching)
                    PinnedHeaderSliver(child: _SearchBar(look, _query, _search, sessions.length, kind: _filter ? ' needing you' : '', where: group != null ? ' in $group' : host != null ? ' on $host' : '', cancel: _closeSearch)),
                  if (all.isEmpty && mine != null)
                    SliverFillRemaining(
                      hasScrollBody: false,
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(32, 64, 32, 32),
                        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                          Text('No agents running', style: look.text(size: TextSize.title)),
                          const SizedBox(height: 10),
                          Text(mine.usable ? 'Start one on $host.' : _starts(context, mine, model.now()), style: look.text(size: TextSize.body, color: look.ink2, height: 1.5)),
                          const SizedBox(height: 18),
                          _StartButton(
                            label: mine.usable ? 'New agent on $host' : 'New agent on $host, unavailable: ${_unusable(context, mine, model.now())}',
                            off: !mine.usable,
                            onTap: () => mine.usable ? _launchFrom(const [], connected([mine])) : _why(host!, mine),
                          ),
                        ]),
                      ),
                    )
                  else if (all.isEmpty && empty.isEmpty && host == null && model.relay.state == 'ready' && (widget.noComputers?.call() ?? false))
                    SliverFillRemaining(
                      hasScrollBody: false,
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(32, 64, 32, 32),
                        child: _AddFirstComputer(add: widget.addComputer == null ? null : () => widget.addComputer!(context)),
                      ),
                    )
                  else if (all.isEmpty && empty.isEmpty && model.relay.state == 'ready')
                    SliverFillRemaining(
                      hasScrollBody: false,
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(32, 80, 32, 32),
                        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                          Text(host == null ? 'No sessions are running.' : 'No sessions ${group != null ? 'in $group' : 'on $host'} now.', style: look.text(size: TextSize.title)),
                          if (host == null) ...[
                            const SizedBox(height: 10),
                            Text('Start pi or Claude Code with PiRC on any of your machines and its sessions appear here.', style: look.text(size: TextSize.body, color: look.ink2, height: 1.5)),
                          ],
                        ]),
                      ),
                    ),
                  if (query.isNotEmpty) ...[
                    SliverToBoxAdapter(child: _caption(look, found.isEmpty ? 'No session matches “$query”' : '${found.length} ${found.length == 1 ? 'match' : 'matches'}, best first')),
                    if (found.isNotEmpty)
                      SliverToBoxAdapter(child: _card([for (final f in found) row(f.item, at: _placeOf(f.item), matched: {...f.match.positions})])),
                  ] else if (_searching && sessions.isNotEmpty) ...[
                    // Searching, before a word: every session, flat.
                    SliverToBoxAdapter(child: _caption(look, 'Most recent first')),
                    SliverToBoxAdapter(child: _card([for (final s in [...sessions]..sort((a, b) => _recent(b) - _recent(a))) row(s, at: _placeOf(s))])),
                  ] else if (act.on && !act.byPlace && all.isNotEmpty) ...[
                    // Activity by need: a heading for each, most recent
                    // first under it, each row saying where it runs.
                    if (nothing) SliverToBoxAdapter(child: _nothing(look, host)),
                    for (final MapEntry(key: n, value: list) in byNeed.entries)
                      if (list.isNotEmpty)
                        SliverMainAxisGroup(slivers: [
                          PinnedHeaderSliver(child: _needHead(look, n, list.length)),
                          SliverToBoxAdapter(child: _card([for (final s in list) row(s, at: _placeOf(s), stack: true)])),
                        ]),
                    if (quiet.isNotEmpty) SliverToBoxAdapter(child: _quietLine(look, act, quiet.length)),
                    if (act.quiet && quiet.isNotEmpty) SliverToBoxAdapter(child: _card([for (final s in quiet) row(s, at: _placeOf(s), stack: true)])),
                  ] else if (group != null) ...[
                    if (nothing && _filter) SliverToBoxAdapter(child: _nothing(look, host)),
                    if (sessions.isNotEmpty) SliverToBoxAdapter(child: Padding(padding: const EdgeInsets.only(top: 6), child: _card([for (final s in sessions) if (_filter || s.hidden != true) row(s)]))),
                    if (_hidden(sessions) case final away when away.isNotEmpty) SliverToBoxAdapter(child: _hiddenFold('x:$host/$group', away, news, row)),
                  ] else if (host != null) ...[
                    if (nothing && _filter) SliverToBoxAdapter(child: _nothing(look, host)),
                    if (sessions.isNotEmpty) SliverToBoxAdapter(child: Padding(padding: const EdgeInsets.only(top: 4), child: _body(look, host, sessions, news, row))),
                  ] else ...[
                    if (nothing && _filter) SliverToBoxAdapter(child: _nothing(look, host)),
                    if (pinned.isNotEmpty) _pinnedSection(look, pinned, row),
                    // The hosts by name.
                    for (final MapEntry(key: host, value: list) in ([...hosts.entries, for (final l in empty) MapEntry(machineOf(l.session), const <SessionView>[])]
                      ..sort((a, b) => a.key.compareTo(b.key))))
                      list.isEmpty
                          ? SliverToBoxAdapter(child: _none(look, host, empty.firstWhere((l) => machineOf(l.session) == host)))
                          : _host(look, host, list, news, row),
                  ],
                  if (act.on && act.byPlace && quiet.isNotEmpty && query.isEmpty && !_searching) SliverToBoxAdapter(child: _quietLine(look, act, quiet.length)),
                  // The list's end clears the foot's controls, as the web
                  // page's bar sits after the list: their height, however
                  // large the text, where they stand, and 24 between.
                  SliverToBoxAdapter(child: SizedBox(height: footRoom(context))),
                ],
              ),
          ),
        );
        listGroups = _drawn;
        return Stack(children: [
          list,
          Positioned(
            left: 16 + MediaQuery.paddingOf(context).left,
            right: 16 + MediaQuery.paddingOf(context).right,
            bottom: math.max(16, MediaQuery.paddingOf(context).bottom),
            child: _Foot(
              settings: host == null ? widget.settings : null,
              search: all.isEmpty ? null : _openSearch,
              activity: all.isEmpty ? null : () => _setActivity(act.copyWith(on: !act.on)),
              options: () => _activitySheet(quiet.length, [for (final s in all) if (news.contains(s.id)) s.id]),
              asking: asking,
              on: act.on,
              newAgent: launchable(sessions) != null || liveLaunchers.isNotEmpty ? () => _launchFrom(sessions, liveLaunchers) : null,
            ),
          ),
        ]);
      },
    );
  }

  // A row with its menu (row_menu.dart): held, a context menu over the
  // list on iOS, a menu at the finger on Android; right-clicked with a
  // mouse, the same; a screen reader's actions; and swipes: towards the
  // end, its read mark; towards the start, Quit pi and More.
  Widget _actionable(SessionView s, bool news, Widget Function(Map<CustomSemanticsAction, VoidCallback> actions) row) {
    final look = Look.of(context);
    final at = _pinned.indexWhere((x) => x.id == s.id);
    final items = rowItems(s, news: news, launches: true, moves: at < 0 ? null : (up: at > 0, down: at < _pinned.length - 1));
    final actions = {
      for (final x in items)
        if (!x.disabled) CustomSemanticsAction(label: x.label.replaceAll('…', '')): () => _rowAct(s, x.act),
    };
    final mark = items.where((x) => x.act == RowAct.read || x.act == RowAct.unread).firstOrNull;
    final stop = items.where((x) => x.act == RowAct.stop && !x.disabled).firstOrNull;
    Widget child = GestureDetector(
      onSecondaryTapUp: (d) => _menuAt(s, items, d.globalPosition),
      onLongPressStart: onAndroid
          ? (d) {
              HapticFeedback.mediumImpact();
              _menuSheet(s, items, peek: news);
            }
          : null,
      child: row(actions),
    );
    if (!onAndroid) {
      final row = child;
      // Lifted, the row becomes a peek at its chat, the list's width, on a
      // card of its own.
      child = LayoutBuilder(builder: (context, box) => CupertinoContextMenu.builder(
        builder: (context, lift) => SizedBox(
          width: box.maxWidth,
          child: lift.value < CupertinoContextMenu.animationOpensAt
              ? row
              : ClipRRect(borderRadius: BorderRadius.circular(12), child: ColoredBox(color: look.card, child: _Peek(model: widget.model, s: s, news: news))),
        ),
        actions: [
          for (final x in items)
            if (!x.disabled)
              CupertinoContextMenuAction(
                isDestructiveAction: x.danger,
                onPressed: () {
                  Navigator.of(context, rootNavigator: true).pop();
                  _rowAct(s, x.act);
                },
                // The app's own type, as everywhere else in it.
                child: Text(x.label, style: look.text(size: TextSize.body, color: x.danger ? look.block : look.ink, spacing: -0.4)),
              ),
        ],
      ));
    }
    return RowSwipe(
      key: ValueKey('swipe ${s.id}'),
      leading: mark == null ? null : (label: mark.act == RowAct.read ? 'Read' : 'Unread', color: look.ink, ink: look.page, go: () => _rowAct(s, mark.act)),
      trailing: [
        if (stop != null) (label: 'Quit', color: look.block, ink: const Color(0xFFFFFFFF), go: () => _rowAct(s, RowAct.stop)),
        (label: 'More', color: look.ink3, ink: const Color(0xFFFFFFFF), go: () => _menuSheet(s, items)),
      ],
      child: child,
    );
  }

  // The menu at the pointer on Android; elsewhere, and from More, a sheet.
  Future<void> _menuAt(SessionView s, List<RowItem> items, Offset at) async {
    if (!onAndroid) return _menuSheet(s, items);
    final look = Look.of(context);
    final over = Overlay.of(context).context.findRenderObject()! as RenderBox;
    final act = await showMenu<RowAct>(
      context: context,
      position: RelativeRect.fromRect(at & Size.zero, Offset.zero & over.size),
      items: [
        for (final x in items) PopupMenuItem(value: x.act, enabled: !x.disabled, child: Text(x.label, style: x.danger && !x.disabled ? TextStyle(color: look.block) : null)),
      ],
    );
    if (act != null && mounted) _rowAct(s, act);
  }

  // From a row held on Android, a peek at its chat above the menu, as
  // iOS's lifted row.
  Future<void> _menuSheet(SessionView s, List<RowItem> items, {bool? peek}) async {
    final act = await showSheet<RowAct>(
      context,
      (context) => Sheet(title: title(s), sub: peek == null ? null : statusLook(Look.of(context), statusOf(s, peek ? {s.id} : const {}), compacting: s.compacting).$4, done: 'Cancel', children: [
        if (peek != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
            child: ClipRRect(borderRadius: BorderRadius.circular(12), child: ColoredBox(color: Look.of(context).card, child: _Peek(model: widget.model, s: s, news: peek, named: false))),
          ),
        SheetGroup(children: [
          for (final x in items) SheetRow(label: x.label, danger: x.danger, disabled: x.disabled, onTap: () => Navigator.of(context).pop(x.act)),
        ]),
      ]),
    );
    if (act != null && mounted) _rowAct(s, act);
  }

  Future<void> _rowAct(SessionView s, RowAct act) async {
    final model = widget.model;
    switch (act) {
      case RowAct.read:
        model.markRead(s.id);
      case RowAct.unread:
        model.markUnread(s.id);
      case RowAct.abort:
        _told(await model.stop(s.id));
      case RowAct.mute || RowAct.unmute:
        _told(await model.act(s.id, (r) => SessionMessage(setMuted: SetMuted(requestId: r, muted: act == RowAct.mute))));
      case RowAct.pin || RowAct.unpin:
        _told(await model.act(s.id, (r) => SessionMessage(setPinned: SetPinned(requestId: r, pinned: act == RowAct.pin ? DateTime.now().millisecondsSinceEpoch.toDouble() : 0))));
      case RowAct.up || RowAct.down:
        final others = [for (final x in _pinned) if (x.id != s.id) x];
        final to = _pinned.indexWhere((x) => x.id == s.id) + (act == RowAct.up ? -1 : 1);
        if (to < 0 || to > others.length) return;
        _told(await model.act(s.id, (r) => SessionMessage(setPinned: SetPinned(requestId: r, pinned: pinPlace([for (final x in others) x.pinned!], to)))));
      case RowAct.hide || RowAct.unhide:
        _told(await model.act(s.id, (r) => SessionMessage(setHidden: SetHidden(requestId: r, hidden: act == RowAct.hide))));
      case RowAct.rename || RowAct.stop || RowAct.launch:
        await showSheet<void>(
          context,
          (_) => SessionActions(
            model: model,
            id: s.id,
            run: (request, {compacts = false}) async => _told(await model.act(s.id, request, compacts: compacts)),
            say: _say,
            open: _openChat,
            start: switch (act) { RowAct.rename => ActionStart.rename, RowAct.stop => ActionStart.stop, _ => ActionStart.launch },
          ),
        );
    }
  }

  // What went wrong, in an alert: the list has no line of its own for it.
  Outcome _told(Outcome r) {
    if (!r.ok && mounted) _alert('${r.code.isEmpty ? '' : '${r.code}: '}${r.message}');
    return r;
  }

  void _alert(String text) => showAlert<void>(context, title: const Text('Not done'), content: Text(text), actions: const [AlertAction('OK', null, primary: true)]);

  // What was done shows in the list (a name, a row gone); a screen reader
  // hears it too. Quitting says only how it went.
  void _say(String text) {
    if (!mounted) return;
    if (!text.endsWith(' has quit')) return _alert(text);
    SemanticsService.sendAnnouncement(View.of(context), text, Directionality.of(context));
  }

  // Activity's options, Activity held at the foot: how it groups, whether
  // quiet sessions show, which host (its page, or every host's), marking
  // all read, and adding a host.
  Future<void> _activitySheet(int quiet, List<String> unread) async {
    final look = Look.of(context);
    final hosted = widget.noComputers != null;
    final word = hosted ? 'computer' : 'host';
    final add = widget.addComputer ?? widget.addHost;
    final machines = <String, int>{};
    for (final s in widget.model.sessions) {
      machines[_hostOf(s)] = (machines[_hostOf(s)] ?? 0) + 1;
    }
    final names = machines.keys.toList()..sort();
    final act = _activity.value;
    Widget head(String t) => Padding(padding: const EdgeInsets.fromLTRB(32, 2, 32, 6), child: Text(t, style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: look.ink3)));
    final picked = await showSheet<_Pick>(
      context,
      (context) => Sheet(title: 'Activity', done: 'Cancel', children: [
        head('Group'),
        SheetGroup(children: [
          SheetRow(label: 'By what needs you', checked: !act.byPlace, onTap: () => Navigator.of(context).pop(const _Pick.group(false))),
          SheetRow(label: 'By $word and group', checked: act.byPlace, onTap: () => Navigator.of(context).pop(const _Pick.group(true))),
        ]),
        SheetGroup(children: [
          SheetRow(label: 'Quiet sessions too', value: Text('$quiet'), checked: act.quiet, onTap: () => Navigator.of(context).pop(const _Pick.quiet())),
        ]),
        head(hosted ? 'Computers' : 'Hosts'),
        SheetGroup(children: [
          SheetRow(label: 'All', value: Text('${widget.model.sessions.length}'), checked: widget.host == null, onTap: () => Navigator.of(context).pop(const _Pick.host(null))),
          for (final h in names) SheetRow(label: h, value: Text('${machines[h]}'), checked: widget.host == h, onTap: () => Navigator.of(context).pop(_Pick.host(h))),
        ]),
        SheetGroup(children: [
          if (unread.isNotEmpty) SheetRow(label: 'Mark all as read', onTap: () => Navigator.of(context).pop(const _Pick.read())),
          // Adding one last: an action, after what the list shows.
          if (add != null || hosted) SheetRow(label: 'Add a $word', onTap: () => Navigator.of(context).pop(const _Pick.add())),
        ]),
      ]),
    );
    if (!mounted || picked == null) return;
    switch (picked) {
      case _Pick(kind: _PickKind.add):
        if (add != null) return add(context);
        showAlert<void>(context, title: const Text('Add a computer'), content: const Text("Your phone adds computers: in the PiRC app's Settings."), actions: const [AlertAction('OK', null, primary: true)]);
      case _Pick(kind: _PickKind.host, :final host):
        if (host == widget.host) return;
        if (host == null) return Navigator.of(context).popUntil((r) => r.isFirst);
        if (widget.host == null) return _go(host);
        Navigator.of(context).pushReplacement(_page(host));
      case _Pick(kind: _PickKind.group, :final byPlace):
        _setActivity(act.copyWith(on: true, byPlace: byPlace));
      case _Pick(kind: _PickKind.quiet):
        _setActivity(act.copyWith(quiet: !act.quiet));
      case _Pick(kind: _PickKind.read):
        for (final id in unread) {
          widget.model.markRead(id);
        }
    }
  }

  // Nothing needs the person, with Activity on.
  Widget _nothing(Look look, String? host) => Padding(
        padding: const EdgeInsets.fromLTRB(24, 20, 24, 4),
        child: Text('Nothing needs you${host == null ? '' : ' on $host'} now.', style: look.text(size: TextSize.callout, color: look.ink2)),
      );

  // Activity's heading for a need, with how many, held as the list scrolls.
  Widget _needHead(Look look, Need n, int count) {
    final (label, color) = switch (n) {
      Need.asking => ('Asking you', look.asks),
      Need.failed => ('Failed', look.block),
      Need.working => ('Working', look.ink),
      Need.done => ('New', look.ink),
    };
    return Container(
      color: look.page,
      padding: const EdgeInsets.fromLTRB(24, 14, 24, 8),
      child: Semantics(
        header: true,
        label: '$label, $count',
        excludeSemantics: true,
        child: Text.rich(TextSpan(children: [
          TextSpan(text: label, style: look.text(size: TextSize.body, weight: FontWeight.w600, color: color, spacing: -0.3)),
          TextSpan(text: '  $count', style: look.text(size: TextSize.footnote, color: look.ink3)),
        ])),
      ),
    );
  }

  // The quiet sessions, one line until shown.
  Widget _quietLine(Look look, ActivityChoice act, int count) => Padding(
        padding: const EdgeInsets.fromLTRB(24, 4, 12, 4),
        child: Row(children: [
          Expanded(child: Text('$count quiet ${count == 1 ? 'session' : 'sessions'}', style: look.text(size: TextSize.callout, color: look.ink3))),
          Press(
            padding: const EdgeInsets.symmetric(horizontal: 12),
            minimumSize: const Size(44, 44),
            onPressed: () => _setActivity(act.copyWith(quiet: !act.quiet)),
            child: Text(act.quiet ? 'Hide' : 'Show', style: look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.accent)),
          ),
        ]),
      );

  // A host's or group's line's menu: its page, a new agent there as its +
  // starts, and folding it.
  List<_LineItem> _lineItems(String name, {required VoidCallback go, _NewAgent? add, required bool open, required VoidCallback toggle}) => [
        (label: 'Show only $name', act: go),
        if (add != null) (label: add.label, act: add.onTap),
        (label: open ? 'Fold' : 'Unfold', act: toggle),
      ];

  // A new agent beside one of these: from a group's +, its newest that
  // can open one; from the counts, one of the list's, chosen in the sheet.
  // With launchers, also through those machines' launchers, after their
  // groups (launchPlaces).
  void _launchFrom(List<SessionView> sessions, [List<SessionView> launchers = const []]) {
    final places = launchPlaces(sessions, launchers);
    showSheet<void>(context, (_) => LaunchSheet(model: widget.model, beside: places.first, places: places, unable: unlaunchable(sessions, launchers), why: unavailable(sessions, [for (final l in widget.model.launchers) l.session]), open: widget.open));
  }

  // A + for a new agent beside the newest of these that can open one, else
  // through one of the launchers.
  _NewAgent? _newAgent(List<SessionView> sessions, String where, [List<SessionView> launchers = const []]) {
    if (launchable(sessions) == null && launchers.isEmpty) return null;
    return (label: 'New agent in $where', onTap: () => _launchFrom(sessions, launchers));
  }

  // The machine's connected launcher, as a place to start agents.
  List<SessionView> _startOn(String host) => connected(widget.model.launchers.where((l) => machineOf(l.session) == host));

  // Why an away launcher's + does nothing.
  void _why(String host, Launcher l) => showAlert<void>(context,
      title: Text("Can't start agents on $host"),
      content: Text(l.offlineSince != null ? 'It has been offline since ${_since(context, l.offlineSince!, widget.model.now())}.' : _capital(l.session.launcherUnavailable ?? '')),
      actions: const [AlertAction('OK', null, primary: true)]);

  // A machine with no sessions whose launcher starts agents: its name,
  // which opens its page, over one row the list's width.
  Widget _none(Look look, String host, Launcher l) {
    final off = !l.usable;
    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Align(
          alignment: Alignment.centerLeft,
          child: Semantics(
            button: true,
            label: 'Open $host',
            excludeSemantics: true,
            onTap: () => _go(host),
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: () => _go(host),
              child: ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 44),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(24, 12, 24, 0),
                  child: _hostName(look, host),
                ),
              ),
            ),
          ),
        ),
        _Card([
          _NoAgents(
            label: off ? 'Start an agent on $host, unavailable: ${_unusable(context, l, widget.model.now())}' : 'Start an agent on $host',
            state: _starts(context, l, widget.model.now()),
            off: off,
            onTap: () => off ? _why(host, l) : _launchFrom(const [], _startOn(host)),
          ),
        ]),
      ]),
    );
  }

  // A host: its name, its counts, and when open the sessions in no group,
  // then its groups, each folding. Its name stays at the top while its
  // sessions scroll under it, until the next host's pushes it off.
  Widget _host(Look look, String host, List<SessionView> list, Set<String> news, Widget Function(SessionView) row) {
    final key = 'h:$host';
    final open = _isOpen(key);
    final add = _oneGroup(list) == null ? null : _newAgent(list, _oneGroup(list)!, _startOn(host));
    return SliverMainAxisGroup(slivers: [
      PinnedHeaderSliver(
        child: ColoredBox(
          color: look.page,
          child: _Fold(
            name: host,
            host: true,
            open: open,
            toggle: () => _toggle(key),
            label: _foldSaid(host, list, news),
            sessions: list,
            news: news,
            add: add,
            menu: _lineItems(host, go: () => _go(host), add: add, open: open, toggle: () => _toggle(key)),
          ),
        ),
      ),
      // Agents waiting at startup, before any session: their terminals.
      if (pendingOn(widget.model, list) case final waiting when waiting.isNotEmpty)
        SliverToBoxAdapter(child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [for (final w in waiting) PendingLaunchCard(key: ValueKey(w.launch.launchId), model: widget.model, launch: w.launch, via: w.via)])),
      if (open) SliverToBoxAdapter(child: _body(look, host, list, news, row)),
    ]);
  }

  // Those pinned, under their own heading, each saying where it runs;
  // moved from its menu. The heading stays at the top while they scroll
  // under it, as a host's.
  Widget _pinnedSection(Look look, List<SessionView> pinned, Widget Function(SessionView, {String? at, Set<int>? matched}) row) => SliverMainAxisGroup(slivers: [
        PinnedHeaderSliver(
          child: ColoredBox(
            color: look.page,
            child: Padding(
              padding: const EdgeInsets.only(top: 12, left: 24),
              child: ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 48),
                child: Align(alignment: Alignment.centerLeft, child: Semantics(header: true, child: _hostName(look, 'Pinned'))),
              ),
            ),
          ),
        ),
        SliverToBoxAdapter(child: _card([for (final s in pinned) row(s, at: _placeOf(s))])),
      ]);

  // Those hidden among [list], but for while a count shows, when they show
  // with the rest.
  List<SessionView> _hidden(List<SessionView> list) => _filter ? const [] : [for (final s in list) if (s.hidden == true) s];

  // Those hidden on a host, folded at its end until opened: how many, and a
  // dot for what needs you among them. A question does not bring one back.
  Widget _hiddenFold(String key, List<SessionView> away, Set<String> news, Widget Function(SessionView) row) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        _Fold(
          name: '${away.length} hidden',
          open: _isOpen(key, true),
          toggle: () => _toggle(key, true),
          label: _foldSaid('${away.length} hidden', away, news),
          sessions: away,
          news: news,
        ),
        if (_isOpen(key, true)) _card([for (final s in away) row(s)]),
      ]);

  // The sessions in no group, first, as the host's own, then its groups,
  // each folding, then those hidden: under its line in the whole list, and
  // on its own page.
  Widget _body(Look look, String host, List<SessionView> all, Set<String> news, Widget Function(SessionView) row) {
    final away = _hidden(all);
    final list = away.isEmpty ? all : [for (final s in all) if (s.hidden != true) s];
    final (:groups, :loose) = _groups(list);
    final now = widget.model.now();
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      if (loose.isNotEmpty) _card([for (final s in loose) row(s)]),
      for (final g in groups) ...[
        if (_quiet(g.sessions, news, now) case final quiet) ...[
          _Fold(
            name: g.name,
            open: _isOpen('g:$host/${g.name}', quiet),
            toggle: () => _toggle('g:$host/${g.name}', quiet),
            label: _foldSaid(g.name, g.sessions, news),
            sessions: g.sessions,
            news: news,
            add: _newAgent(g.sessions, g.name),
            menu: _lineItems(g.name, go: () => _go(host, g.name), add: _newAgent(g.sessions, g.name), open: _isOpen('g:$host/${g.name}', quiet), toggle: () => _toggle('g:$host/${g.name}', quiet)),
          ),
          if (_isOpen('g:$host/${g.name}', quiet)) _card([for (final s in g.sessions) row(s)]),
        ],
      ],
      if (away.isNotEmpty) _hiddenFold('x:$host', away, news, row),
    ]);
  }
}

extension on Set<String> {
  void toggle(String key) {
    if (!remove(key)) add(key);
  }
}

// A host's or group's line, as Rex's: the host's name large, a group's
// small and grey; folded, a dot for what needs you inside and a host's
// count; then its + and a chevron, which says whether it is open. Tapped
// anywhere, it folds and unfolds, as on the web page. Held or
// right-clicked, its menu (menu): at the finger on Android, elsewhere a
// sheet; to a screen reader, its actions.
class _Fold extends StatelessWidget {
  const _Fold({required this.name, required this.open, required this.toggle, required this.label, required this.sessions, required this.news, this.host = false, this.add, this.menu});
  final String name;
  final bool host;
  final bool open;
  final VoidCallback toggle;
  final String label;
  final List<SessionView> sessions;
  final Set<String> news;
  final _NewAgent? add;
  // Its menu's items; none for those hidden.
  final List<_LineItem>? menu;

  Future<void> _open(BuildContext context, List<_LineItem> items, Offset? at) async {
    final int? picked;
    if (onAndroid && at != null) {
      final over = Overlay.of(context).context.findRenderObject()! as RenderBox;
      picked = await showMenu<int>(
        context: context,
        position: RelativeRect.fromRect(at & Size.zero, Offset.zero & over.size),
        items: [for (final (i, x) in items.indexed) PopupMenuItem(value: i, child: Text(x.label))],
      );
    } else {
      picked = await showSheet<int>(
        context,
        (context) => Sheet(title: name, done: 'Cancel', children: [
          SheetGroup(children: [for (final (i, x) in items.indexed) SheetRow(label: x.label, onTap: () => Navigator.of(context).pop(i))]),
        ]),
      );
    }
    if (picked != null && context.mounted) items[picked].act();
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final add = this.add;
    final items = menu;
    final hint = open ? null : _Hint(sessions, news);
    return GestureDetector(
      onSecondaryTapUp: items == null ? null : (d) => _open(context, items, d.globalPosition),
      onLongPressStart: items == null
          ? null
          : (d) {
              HapticFeedback.mediumImpact();
              _open(context, items, d.globalPosition);
            },
      child: Padding(
        padding: EdgeInsets.only(top: host ? 12 : 0, right: 8),
        child: Row(children: [
          Expanded(
            child: Semantics(
              button: true,
              label: label,
              expanded: open,
              excludeSemantics: true,
              onTap: toggle,
              customSemanticsActions: items == null ? null : {for (final x in items) CustomSemanticsAction(label: x.label): x.act},
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: toggle,
                child: ConstrainedBox(
                  constraints: BoxConstraints(minHeight: host ? 48 : 44),
                  child: Padding(
                    padding: const EdgeInsets.only(left: 24),
                    child: Row(spacing: 8, children: [
                      Flexible(child: host ? _hostName(look, name) : Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.callout, color: look.ink3))),
                      ?hint,
                      if (!open && host) Text('${sessions.length}', style: look.text(size: TextSize.footnote, color: look.ink3).copyWith(fontFeatures: const [FontFeature.tabularFigures()])),
                    ]),
                  ),
                ),
              ),
            ),
          ),
          if (add != null)
            Semantics(
              button: true,
              label: add.label,
              excludeSemantics: true,
              onTap: add.onTap,
              child: Reach(
                onTap: add.onTap,
                child: Container(
                  width: 21,
                  height: 21,
                  decoration: BoxDecoration(shape: BoxShape.circle, border: Border.all(color: look.ink3, width: 1.5)),
                  child: Icon(CupertinoIcons.plus, size: 12, color: look.ink3),
                ),
              ),
            ),
          // Its fold is said once, by the name.
          ExcludeSemantics(
            child: Reach(
              onTap: toggle,
              child: AnimatedRotation(
                turns: open ? 0.25 : 0,
                duration: const Duration(milliseconds: 150),
                child: Icon(CupertinoIcons.chevron_right, size: 16, color: look.ink3),
              ),
            ),
          ),
        ]),
      ),
    );
  }
}

// What a folded host or group holds that needs you: a dot, orange for a
// question, green for something new; or pi at work.
class _Hint extends StatelessWidget {
  const _Hint(this.sessions, this.news);
  final List<SessionView> sessions;
  final Set<String> news;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final (:asking, :working, :fresh) = counts(sessions, news);
    Widget dot(Color c) => Container(width: 8, height: 8, decoration: BoxDecoration(color: c, shape: BoxShape.circle));
    if (asking > 0) return dot(look.asks);
    if (fresh > 0) return dot(look.fresh);
    return working > 0 ? const _Busy(small: true) : const SizedBox.shrink();
  }
}

// A host's name over its sessions: large and heavier.
Widget _hostName(Look look, String host) => Text(host, style: look.text(size: TextSize.body, weight: FontWeight.w600, spacing: -0.3), maxLines: 1, overflow: TextOverflow.ellipsis);

// A small grey line over a flat list: what it shows.
Widget _caption(Look look, String text) => Padding(
      padding: const EdgeInsets.fromLTRB(24, 6, 24, 8),
      child: Text(text, style: look.text(size: TextSize.footnote, color: look.ink3)),
    );

// What Activity's options picked: adding a host, a host's page (or every
// host's), how it groups, quiet sessions, or marking all read.
enum _PickKind { add, host, group, quiet, read }

class _Pick {
  const _Pick.add() : kind = _PickKind.add, host = null, byPlace = false;
  const _Pick.host(this.host) : kind = _PickKind.host, byPlace = false;
  const _Pick.group(this.byPlace) : kind = _PickKind.group, host = null;
  const _Pick.quiet() : kind = _PickKind.quiet, host = null, byPlace = false;
  const _Pick.read() : kind = _PickKind.read, host = null, byPlace = false;
  final _PickKind kind;
  final String? host;
  final bool byPlace;
}

// A host's or group's +: what it says, and the sheet it opens.
typedef _NewAgent = ({String label, VoidCallback onTap});

// An item of a host's or group's line's menu.
typedef _LineItem = ({String label, VoidCallback act});

// A host's or group's fold, to a screen reader: its name, then its counts
// in words (whether it is open, its expanded state says), as the web
// page's (listsaid.ts).
String _foldSaid(String name, List<SessionView> sessions, Set<String> news) {
  final (:asking, :working, :fresh) = counts(sessions, news);
  final n = sessions.length;
  return [name, if (asking > 0) '$asking asking', if (fresh > 0) '$fresh new', if (working > 0) '$working working', '$n ${n == 1 ? 'session' : 'sessions'}'].join(', ');
}

// How long ago in words, which a screen reader would read "5m" as five
// metres: "5 minutes ago", "1 hour ago"; "now", a day or a date as shown.
String _agoSaid(String shown) => shown.replaceFirstMapped(RegExp(r'^(\d+)([mh])$'), (m) => '${m[1]} ${m[2] == 'm' ? 'minute' : 'hour'}${m[1] == '1' ? '' : 's'} ago');

// A group's rows on one rounded card, a hairline between each, past the
// tile.
class _Card extends StatelessWidget {
  const _Card(this.rows);
  final List<Widget> rows;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Container(
      margin: const EdgeInsets.fromLTRB(14, 0, 14, 10),
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(22)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        for (final (i, r) in rows.indexed) ...[
          if (i > 0) Padding(padding: const EdgeInsets.only(left: 60, right: 16), child: Container(height: 0.5, color: look.rule)),
          r,
        ],
      ]),
    );
  }
}

// A session: pi's mark on a tile, a dot on its corner when pi asks
// (orange) or it finished since last opened (green); its name, heavier
// then, and when it last had a message, or pulsing dots while pi works;
// under them what pi asks, or the latest message. In a flat list it says
// first where it runs; a search marks what matched in its name. A question
// a tap can answer, a confirm's or a short select's, has its answers under
// it, as buttons.
class _Row extends StatefulWidget {
  const _Row(this.s, {super.key, required this.news, required this.now, required this.open, this.answer, this.at, this.stack = false, this.failed, this.doing, this.upload, this.matched, this.selected = false, this.lit = false, this.actions = const {}});
  final SessionView s;
  final Future<void> Function(SessionView s, QuestionView q, {int? option, bool? confirmed})? answer;
  // Lit a moment, on coming back from its chat.
  final bool lit;
  // Its menu's actions, for a screen reader (row_menu.dart).
  final Map<CustomSemanticsAction, VoidCallback> actions;
  // Its chat beside the list: on a wash, as the web page's.
  final bool selected;
  final bool news;
  final int now;
  final void Function(String id) open;
  // Where it runs, host · group, in a list with no headings; with stack, a
  // line of its own above what it says.
  final String? at;
  final bool stack;
  // A failed turn's error, said in red in place of the latest message; or
  // what it is doing now, as code.
  final String? failed;
  final String? doing;
  // Its message's files on their way, over the rest.
  final RowUpload? upload;
  final Set<int>? matched;

  @override
  State<_Row> createState() => _RowState();
}

class _RowState extends State<_Row> {
  var _down = false;
  // An answer on its way: the buttons wait.
  var _sending = false;

  Future<void> _answer(QuestionView q, {int? option, bool? confirmed}) async {
    if (_sending) return;
    setState(() => _sending = true);
    try {
      await widget.answer!(widget.s, q, option: option, confirmed: confirmed);
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  // A screen reader hears the cost too while it shows (spend_shown.dart).
  @override
  void initState() {
    super.initState();
    spendShown.addListener(_spendTurned);
  }

  @override
  void dispose() {
    spendShown.removeListener(_spendTurned);
    super.dispose();
  }

  void _spendTurned() => setState(() {});

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = widget.s;
    final status = statusOf(s, widget.news ? {s.id} : const {});
    final at = s.last?.at;
    final q = status == Status.asking ? (s.questions ?? const []).firstOrNull : null;
    final asks = q?.title.split('\n').first;
    // The answers a tap gives: a confirm's, or a select's of four at most.
    const none = <({String label, int? option, bool? confirmed})>[];
    final options = q?.options ?? const <String>[];
    final choices = q == null || !q.answerable || widget.answer == null
        ? none
        : q.kind == 'confirm'
            ? [(label: 'No', option: null, confirmed: false), (label: 'Yes', option: null, confirmed: true)]
            : q.kind == 'select' && options.isNotEmpty && options.length <= 4
                ? [for (final (i, o) in options.indexed) (label: o, option: i, confirmed: null)]
                : none;
    final heavy = status == Status.asking || widget.news;
    final name = marked(look, title(s), 0, widget.matched, look.text(size: TextSize.body, weight: heavy ? FontWeight.w600 : FontWeight.w400, height: 1.3));
    final last = s.last;
    final said = widget.upload?.text ?? widget.failed ?? widget.doing ?? asks ?? (last == null ? '' : '${last.who == 'user' ? 'You: ' : ''}${last.text.split('\n').first}');
    final shown = at == null ? '' : ago(at, widget.now, day);
    final busy = s.working || s.compacting;
    // To a screen reader, in the order that matters, not the row's: the
    // title, its status and when, then what pi asks, where it is and a
    // mute.
    final label = [
      title(s),
      statusLook(look, status, compacting: s.compacting).$4,
      if (at != null) _agoSaid(shown),
      ?asks,
      if (widget.upload case final u?) u.text,
      if (widget.failed case final f?) 'Failed: $f',
      if (widget.at case final where?) where else if (s.cwd.isNotEmpty) shortPath(s.cwd),
      if (s.pinned != null) 'Pinned',
      if (s.hidden == true) 'Hidden',
      if (s.notificationsMuted == true) 'Notifications muted',
      if (s.usage != null && spendShown.value) Spend.of(s.usage!).said,
    ].join(', ');
    final where = widget.stack ? null : widget.at;
    final above = widget.stack ? widget.at : null;
    return Semantics(
      button: true,
      selected: widget.selected,
      label: label,
      excludeSemantics: true,
      customSemanticsActions: {
        for (final c in choices) CustomSemanticsAction(label: 'Answer ${c.label}'): () => _answer(q!, option: c.option, confirmed: c.confirmed),
        ...widget.actions,
      },
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTapDown: (_) => setState(() => _down = true),
        onTapCancel: () => setState(() => _down = false),
        onTapUp: (_) => setState(() => _down = false),
        onTap: () => widget.open(s.id),
        child: Stack(children: [
          AnimatedContainer(
          duration: Duration(milliseconds: widget.lit ? 120 : 600),
          color: _down || widget.selected || widget.lit ? look.wash : look.wash.withValues(alpha: 0),
          constraints: const BoxConstraints(minHeight: 44),
          padding: const EdgeInsets.fromLTRB(14, 11, 16, 11),
          child: Row(crossAxisAlignment: choices.isEmpty ? CrossAxisAlignment.center : CrossAxisAlignment.start, children: [
            _PiTile(agent: s.agent, dot: status == Status.asking ? look.asks : widget.news ? look.fresh : null),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
                Row(children: [
                  Expanded(child: name),
                  if (s.pinned != null && where == null) ...[
                    const SizedBox(width: 6),
                    Icon(onAndroid ? Icons.push_pin_outlined : CupertinoIcons.pin, size: 13, color: look.ink3),
                  ],
                  if (s.notificationsMuted == true) ...[
                    const SizedBox(width: 6),
                    Icon(onAndroid ? Icons.notifications_off_outlined : CupertinoIcons.bell_slash, size: 13, color: look.ink3),
                  ],
                  const SizedBox(width: 10),
                  if (busy) const _Busy() else Text(shown, style: look.text(size: TextSize.footnote, color: look.ink3).copyWith(fontFeatures: const [FontFeature.tabularFigures()])),
                ]),
                if (above != null) Text(above, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink3)),
                if (where != null || said.isNotEmpty || s.usage != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 1),
                    child: _WithUsage(usage: s.usage, child: Text.rich(
                      TextSpan(children: [
                        if (where != null) TextSpan(text: where, style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.ink2)),
                        if (where != null && said.isNotEmpty) const TextSpan(text: ' · '),
                        TextSpan(text: said),
                      ]),
                      maxLines: choices.isEmpty && !widget.stack ? 1 : 3,
                      overflow: TextOverflow.ellipsis,
                      style: widget.upload != null ? look.text(size: TextSize.footnote, color: widget.upload!.bad ? look.block : look.ink2) : widget.doing != null && widget.failed == null ? look.mono(size: TextSize.footnote, color: look.ink2) : look.text(size: TextSize.footnote, color: widget.failed != null ? look.block : asks != null ? look.ink2 : look.ink3),
                    )),
                  ),
                if (choices.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Wrap(spacing: 8, runSpacing: 8, children: [
                      for (final (i, c) in choices.indexed)
                        _Choice(
                          lead: c.option == null ? null : '${i + 1}',
                          label: c.label,
                          enabled: !_sending,
                          onTap: () => _answer(q!, option: c.option, confirmed: c.confirmed),
                        ),
                    ]),
                  ),
              ]),
            ),
          ]),
        ),
          if (widget.upload case final u? when !u.bad) Positioned(left: 0, right: 0, bottom: 0, height: 3, child: RowUploadBar(percent: u.percent, paused: u.paused)),
        ]),
      ),
    );
  }
}

// A chat held up from the list: its session's mark, name and status, then
// its last exchange, the reader's message and what came after it, the
// latest reply and the step running, cut short; what it asks, at the end.
// Its channel is open while it shows (PircModel.peek), so that a chat not
// opened lately comes.
class _Peek extends StatefulWidget {
  const _Peek({required this.model, required this.s, required this.news, this.named = true});
  final PircModel model;
  final SessionView s;
  final bool news;
  // With its mark, name and status at the top; not under a sheet's title.
  final bool named;

  @override
  State<_Peek> createState() => _PeekState();
}

class _PeekState extends State<_Peek> {
  @override
  void initState() {
    super.initState();
    widget.model.peek(widget.s.id);
  }

  @override
  void dispose() {
    widget.model.unpeek(widget.s.id);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return ListenableBuilder(
      listenable: widget.model,
      builder: (context, _) {
        final s = widget.model.session(widget.s.id) ?? widget.s;
        final status = statusOf(s, widget.news ? {s.id} : const {});
        final (colour, _, _, said) = statusLook(look, status, compacting: s.compacting);
        final items = widget.model.chat(s.id)?.items ?? const <ChatItem>[];
        final from = items.lastIndexWhere((i) => i is UserItem);
        final user = from < 0 ? null : (items[from] as UserItem).text;
        final after = from < 0 ? items : items.sublist(from + 1);
        final reply = after.whereType<AssistantItem>().map((a) => a.blocks.where((b) => b.kind == 'text').map((b) => b.text.trim()).where((t) => t.isNotEmpty).join('\n\n')).where((t) => t.isNotEmpty).lastOrNull;
        final step = switch (after.lastOrNull) { final ToolItem t when t.result == null => mainArg(t), _ => null };
        final asks = (s.questions ?? const []).firstOrNull?.title;
        final fallback = items.isEmpty ? s.last : null;
        return ConstrainedBox(
          constraints: const BoxConstraints(maxHeight: 380),
          child: SingleChildScrollView(
            physics: const NeverScrollableScrollPhysics(),
            reverse: true,
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 14),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
              if (widget.named) Row(children: [
                _PiTile(agent: s.agent),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(title(s), maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.callout, weight: FontWeight.w600)),
                    Text(said, style: look.text(size: TextSize.footnote, color: colour)),
                  ]),
                ),
              ]),
              if (user != null && user.trim().isNotEmpty)
                Align(
                  alignment: Alignment.centerRight,
                  child: Container(
                    margin: EdgeInsets.only(top: widget.named ? 10 : 0, left: 40),
                    padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 8),
                    decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(14)),
                    child: Text(user.trim(), maxLines: 3, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote)),
                  ),
                ),
              if (reply != null)
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Text(plainOf(reply), maxLines: 7, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink2)),
                ),
              if (fallback != null && fallback.text.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Text('${fallback.who == 'user' ? 'You: ' : ''}${plainOf(fallback.text)}', maxLines: 4, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink2)),
                ),
              if (step != null && step.isNotEmpty)
                Container(
                  margin: const EdgeInsets.only(top: 10),
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                  decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(10)),
                  child: Text(step, maxLines: 2, overflow: TextOverflow.ellipsis, style: look.mono(size: TextSize.caption, color: look.ink2)),
                ),
              if (asks != null)
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Text(asks, maxLines: 4, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.asks)),
                ),
            ]),
          ),
        );
      },
    );
  }
}

// One of a question's answers, on its row: a select's with its number.
class _Choice extends StatelessWidget {
  const _Choice({this.lead, required this.label, required this.enabled, required this.onTap});
  final String? lead;
  final String label;
  final bool enabled;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: enabled ? onTap : null,
      child: Container(
        constraints: const BoxConstraints(minHeight: 34),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
        decoration: BoxDecoration(color: look.card, border: Border.all(color: look.rule, width: 1.5), borderRadius: BorderRadius.circular(10)),
        child: Text.rich(
          TextSpan(children: [
            if (lead != null) TextSpan(text: '$lead  ', style: look.mono(size: TextSize.footnote, weight: FontWeight.w600, color: look.ink3)),
            TextSpan(text: label),
          ]),
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: enabled ? look.ink : look.ink3),
        ),
      ),
    );
  }
}

// A row's second line, and at its end, while turned on in Settings
// (spend_shown.dart), what the session has cost, its whole total as pi's
// footer shows it, and a meter of its context: grey, the working colour
// above 70% and the asking colour above 90%.
class _WithUsage extends StatelessWidget {
  const _WithUsage({required this.usage, required this.child});
  final SessionUsageView? usage;
  final Widget child;

  @override
  Widget build(BuildContext context) => ValueListenableBuilder<bool>(
        valueListenable: spendShown,
        builder: (context, on, _) {
          final u = usage;
          if (!on || u == null) return child;
          final look = Look.of(context);
          final spend = Spend.of(u);
          return Row(children: [
            Expanded(child: child),
            const SizedBox(width: 10),
            ExcludeSemantics(
              child: Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
                Text(spend.costText, style: look.text(size: TextSize.footnote, color: look.ink3).copyWith(fontFeatures: const [FontFeature.tabularFigures()])),
                ContextMeter(spend),
              ]),
            ),
          ]);
        },
      );
}

// The session's agent's mark (pi's pixel P and i, Claude Code's burst, ...)
// on a tile: its own colour, or dark on a light page and light on a dark
// one; a dot on its corner
// for what needs you.
class _PiTile extends StatelessWidget {
  const _PiTile({this.agent, this.dot});
  final String? agent;
  final Color? dot;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final dot = this.dot;
    return SizedBox(
      width: 34,
      height: 34,
      child: Stack(clipBehavior: Clip.none, children: [
        Container(
          width: 34,
          height: 34,
          alignment: Alignment.center,
          decoration: BoxDecoration(color: agentColour(agent) ?? look.ink, borderRadius: BorderRadius.circular(10)),
          child: AgentMark(agent, color: agentColour(agent) != null ? const Color(0xFFFFFFFF) : look.page, size: agent == null || agent == 'pi' ? 14 : 16),
        ),
        if (dot != null)
          Positioned(
            top: -3,
            right: -3,
            child: Container(width: 11, height: 11, decoration: BoxDecoration(color: dot, shape: BoxShape.circle, border: Border.all(color: look.card, width: 2, strokeAlign: BorderSide.strokeAlignOutside))),
          ),
      ]),
    );
  }
}

// pi at work: three grey dots, pulsing one after another; still if the
// phone asks for less motion.
class _Busy extends StatefulWidget {
  const _Busy({this.small = false});
  final bool small;

  @override
  State<_Busy> createState() => _BusyState();
}

class _BusyState extends State<_Busy> with SingleTickerProviderStateMixin {
  late final _pulse = AnimationController(vsync: this, duration: const Duration(milliseconds: 1200));

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      _pulse.reset();
    } else if (!_pulse.isAnimating) {
      _pulse.repeat();
    }
  }

  @override
  void dispose() {
    _pulse.dispose();
    super.dispose();
  }

  // Faint, then whole at its turn, then faint again.
  static double _opacity(double t) => 0.3 + 0.7 * math.max(0, 1 - (t - 0.25).abs() * 4);

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final size = widget.small ? 4.0 : 5.0;
    return Row(mainAxisSize: MainAxisSize.min, spacing: 4, children: [
      for (var i = 0; i < 3; i++)
        AnimatedBuilder(
          animation: _pulse,
          builder: (context, dot) => Opacity(opacity: _pulse.isAnimating ? _opacity((_pulse.value - i / 6) % 1) : 1, child: dot),
          child: Container(width: size, height: size, decoration: BoxDecoration(color: look.ink3, shape: BoxShape.circle)),
        ),
    ]);
  }
}

// The list's one coloured line: how many ask, which shows only those; while
// a filter is on, what it shows and the way back to every one.
// The controls over the list's end: Settings, Search and Activity, and
// New agent, the one in the accent. Activity has an orange dot while a
// session asks and it is off; held, its options.
// How much the list's end leaves for the foot's controls: where they
// stand over the bottom, their height (46, or the New agent button's as
// its text grows), and 24 between.
@visibleForTesting
double footRoom(BuildContext context) {
  final line = MediaQuery.textScalerOf(context).scale(TextSize.callout) * 1.25;
  return math.max(16.0, MediaQuery.paddingOf(context).bottom) + math.max(46.0, line + 8) + 24;
}

class _Foot extends StatelessWidget {
  const _Foot({this.settings, this.search, this.activity, this.options, this.newAgent, this.asking = 0, this.on = false});
  final VoidCallback? settings;
  final VoidCallback? search;
  final VoidCallback? activity;
  final VoidCallback? options;
  final VoidCallback? newAgent;
  final int asking;
  final bool on;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    BoxDecoration glass(Color c) => BoxDecoration(
          color: c,
          borderRadius: BorderRadius.circular(23),
          border: Border.all(color: look.rule, width: 0.5),
          boxShadow: const [BoxShadow(color: Color(0x1F000000), blurRadius: 12, offset: Offset(0, 2))],
        );
    Widget icon(String label, IconData i, VoidCallback f, {bool dot = false, bool on = false, VoidCallback? hold, String? holdSaid}) => Semantics(
          button: true,
          label: label,
          excludeSemantics: true,
          onTap: f,
          onLongPress: hold,
          onLongPressHint: holdSaid,
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: f,
            onLongPress: hold == null
                ? null
                : () {
                    HapticFeedback.selectionClick();
                    hold();
                  },
            onSecondaryTap: hold,
            child: SizedBox(
              width: 46,
              height: 46,
              child: Stack(alignment: Alignment.center, children: [
                if (on) Container(width: 38, height: 38, decoration: BoxDecoration(color: look.ink, shape: BoxShape.circle)),
                Icon(i, size: 20, color: on ? look.page : look.ink),
                if (dot) Positioned(top: 11, right: 10, child: Container(width: 7, height: 7, decoration: BoxDecoration(color: look.asks, shape: BoxShape.circle))),
              ]),
            ),
          ),
        );
    final settings = this.settings, search = this.search, activity = this.activity, newAgent = this.newAgent;
    // Spread across the line, New agent shrinking only when larger text
    // leaves it no room.
    return Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
      if (settings != null) DecoratedBox(decoration: glass(look.card), child: icon('Settings', onAndroid ? Icons.settings_outlined : CupertinoIcons.gear_alt, settings)),
      if (search != null || activity != null)
        DecoratedBox(
          decoration: glass(look.card),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              if (search != null) icon('Search', CupertinoIcons.search, search),
              if (activity != null) icon(on ? 'Activity, on' : asking > 0 ? 'Activity, $asking asking' : 'Activity', CupertinoIcons.smallcircle_fill_circle, activity, dot: asking > 0 && !on, on: on, hold: options, holdSaid: 'Activity options'),
            ]),
          ),
        ),
      if (newAgent != null)
        Flexible(child: Semantics(
          button: true,
          label: 'New agent',
          excludeSemantics: true,
          onTap: newAgent,
          child: GestureDetector(
            onTap: newAgent,
            child: Container(
              constraints: const BoxConstraints(minHeight: 46),
              padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 4),
              decoration: glass(look.accent),
              child: Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
                Icon(CupertinoIcons.plus, size: 17, color: look.onAccent),
                Flexible(child: Text('New agent', maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.onAccent))),
              ]),
            ),
          ),
        )),
    ]);
  }
}

// The search, held under the bar as the list scrolls.
class _SearchBar extends StatelessWidget {
  const _SearchBar(this.look, this.query, this.focus, this.count, {this.kind = '', this.where = '', required this.cancel});
  final VoidCallback cancel;
  final Look look;
  final TextEditingController query;
  final FocusNode focus;
  final int count;
  // " asking", " new", " working" while a count shows, or nothing.
  final String kind;
  // " in <group>", " on <host>", or nothing for every session.
  final String where;

  @override
  Widget build(BuildContext context) => Container(
        color: look.page,
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 6),
        child: Row(children: [
          Expanded(child: SearchField(controller: query, focusNode: focus, placeholder: 'Search $count$kind session${count == 1 ? '' : 's'}$where')),
          Press(
            padding: const EdgeInsets.only(left: 12),
            minimumSize: const Size(44, 44),
            onPressed: cancel,
            child: Text('Cancel', style: look.text(size: TextSize.body, color: look.ink)),
          ),
        ]),
      );
}


// A machine with no agents, as a row of the list: "No agents", what its
// launcher can do, and a +, dimmed while the launcher is away yet still
// answering, to say why.
class _NoAgents extends StatefulWidget {
  const _NoAgents({required this.label, required this.state, required this.off, required this.onTap});
  final String label;
  final String state;
  final bool off;
  final VoidCallback onTap;

  @override
  State<_NoAgents> createState() => _NoAgentsState();
}

class _NoAgentsState extends State<_NoAgents> {
  var _down = false;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final w = widget;
    return Semantics(
      button: true,
      label: w.label,
      excludeSemantics: true,
      onTap: w.onTap,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTapDown: (_) => setState(() => _down = true),
        onTapCancel: () => setState(() => _down = false),
        onTapUp: (_) => setState(() => _down = false),
        onTap: w.onTap,
        // A plain grey line under the machine's name: no agents, and
        // Start one, or why it can't.
        child: Container(
          color: _down ? look.wash : null,
          constraints: BoxConstraints(minHeight: onAndroid ? 48 : 44),
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 6),
          alignment: Alignment.centerLeft,
          child: Text.rich(
            TextSpan(children: [
              TextSpan(text: 'No agents. ', style: look.text(size: TextSize.footnote, color: look.ink3)),
              TextSpan(text: w.off ? _capital(w.state) : 'Start one', style: look.text(size: TextSize.footnote, color: w.off ? look.ink3 : look.ink)),
            ]),
          ),
        ),
      ),
    );
  }
}

// New agent on a machine's own page while none runs there: drawn dimmed
// while its launcher is away, still answering, to say why.
// A hosted account with no computer yet: how to add one, and on the
// account's phone the button that scans its code.
class _AddFirstComputer extends StatelessWidget {
  const _AddFirstComputer({required this.add});
  final VoidCallback? add;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final body = look.text(size: TextSize.body, color: look.ink2, height: 1.5);
    Widget step(int n, List<InlineSpan> text) => Padding(
          padding: const EdgeInsets.only(top: 12),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            SizedBox(width: 26, child: Text('$n.', style: body)),
            Expanded(child: SelectableText.rich(TextSpan(style: body, children: text))),
          ]),
        );
    TextSpan code(String t) => TextSpan(text: t, style: look.mono(size: TextSize.callout, color: look.ink));
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text('Add your first computer', style: look.text(size: TextSize.title)),
      const SizedBox(height: 10),
      Text('PiRC shows the pi and Claude Code sessions on your computers. On each one, macOS or Linux:', style: body),
      step(1, [
        const TextSpan(text: 'Add PiRC to your agent. For pi:\n'),
        code('pi install npm:pirc-extension'),
        const TextSpan(text: '\nFor Claude Code, at its prompt:\n'),
        code('/plugin marketplace add https://github.com/pirc-dev/pirc-claude'),
        const TextSpan(text: '\n'),
        code('/plugin install pirc@pirc-claude'),
      ]),
      step(2, [const TextSpan(text: 'In pi or Claude Code, run '), code('/pirc join'), const TextSpan(text: '. It shows a code.')]),
      step(3, [
        TextSpan(text: add != null ? 'Tap Add a computer, and scan the code.' : "On the account's phone, open Settings, tap Add a computer, and scan the code."),
      ]),
      if (add case final add?) ...[
        const SizedBox(height: 22),
        _StartButton(label: 'Add a computer', text: 'Add a computer', off: false, onTap: add),
      ],
    ]);
  }
}

class _StartButton extends StatelessWidget {
  const _StartButton({required this.label, required this.off, required this.onTap, this.text = 'New agent'});
  final String label;
  final bool off;
  final VoidCallback onTap;
  final String text;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Semantics(
      button: true,
      label: label,
      excludeSemantics: true,
      onTap: onTap,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Opacity(
          opacity: off ? 0.4 : 1,
          child: Container(
            constraints: BoxConstraints(minHeight: onAndroid ? 48 : 44),
            padding: const EdgeInsets.symmetric(horizontal: 22),
            decoration: BoxDecoration(color: look.accent, borderRadius: BorderRadius.circular(999)),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Text(text, style: look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.onAccent)),
            ]),
          ),
        ),
      ),
    );
  }
}

// A newer release of PiRC on a machine, said by its launcher, on the
// machine's page: what to run there, and where the release is described.
class _UpdateNote extends StatelessWidget {
  const _UpdateNote({required this.host, required this.version});
  final String host;
  final String version;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final style = look.text(size: TextSize.callout, color: look.ink2, height: 1.45);
    void open() => launchUrl(Uri.parse(_releases), mode: LaunchMode.externalApplication);
    return Container(
      margin: const EdgeInsets.fromLTRB(16, 4, 16, 6),
      padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
      decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(12)),
      child: Text.rich(TextSpan(style: style, children: [
        TextSpan(text: 'PiRC $version is available on $host · run '),
        TextSpan(text: 'pi update', style: look.mono(size: TextSize.footnote, color: look.ink)),
        const TextSpan(text: ' there · '),
        WidgetSpan(
          alignment: PlaceholderAlignment.baseline,
          baseline: TextBaseline.alphabetic,
          child: Semantics(
            link: true,
            label: "What's new",
            excludeSemantics: true,
            onTap: open,
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: open,
              child: Text("What's new", style: style.copyWith(color: look.ink, decoration: TextDecoration.underline, decorationColor: look.ink)),
            ),
          ),
        ),
      ])),
    );
  }
}
