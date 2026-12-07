// The live sessions, by host, then by the tmux session or herdr workspace
// they run in, each closed until opened, the most recent first; or, with a
// search, every session that matches. Each shows pi's name for it, its
// window's above it, when it last had a message, and whether it has news:
// finished since it was last opened. A group's +, or a host's when its
// sessions are all in one, opens a new agent there (launch.dart); New
// agent by the counts, beside one of the list's, chosen in its sheet. A
// machine with no sessions whose launcher starts agents is listed as having
// none, with a + of its own. As the web page's Native look
// (web/page/src/Sessions.tsx), on the phone.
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
import '../core/order.dart' show nextWaiting;
import '../core/protocol.dart' show SessionMessage, SetMuted;
import '../core/view.dart';
import 'hosts.dart';
import 'keys.dart';
import 'launch.dart';
import 'look.dart';
import 'sheet.dart';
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
// where it runs, its folder and model, and the latest message; and where in
// it "where" starts, to mark what matched there.
String _searched(SessionView s) => '${title(s)} ${s.first ?? ''} ${where(s)} ${details(s)} ${s.last?.text ?? ''}';
int _whereAt(SessionView s) => title(s).length + 1 + (s.first ?? '').length + 1;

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

// The name a host's or group's page goes by on a navigator, so that the
// app can tell its pages from what else is open.
const scopeRoute = 'pirc.scope';

class SessionsScreen extends StatefulWidget {
  const SessionsScreen({super.key, required this.model, required this.open, this.folded = const {}, this.onFold, this.settings, this.host, this.group, this.openHere, this.selected, this.reveal, this.noComputers, this.addComputer});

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
  // The hosts ("h:<host>") and groups ("g:<host>/<group>") folded, and
  // where to keep them when one opens or closes.
  final Set<String> folded;
  final void Function(Set<String>)? onFold;
  // Opens Settings, from the button beside the title.
  final VoidCallback? settings;

  // A hosted account: whether it has no computer yet, when the empty list
  // says how to add one; and, on the account's phone, adding one.
  final bool Function()? noComputers;
  final void Function(BuildContext context)? addComputer;
  // A host's page, or a group's over it, asked for from elsewhere (a
  // chat's header): set, the whole list shows it, over itself, and clears
  // it.
  final ValueNotifier<(String, String?)?>? reveal;

  @override
  State<SessionsScreen> createState() => _SessionsScreenState();
}

class _SessionsScreenState extends State<SessionsScreen> with ScreenKeys {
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
  // A count tapped shows only its sessions (asking, done or working), under
  // their hosts and groups, all unfolded; tapped again, or "in all", every
  // one, as the web page's. Gone when its count is down to none.
  Status? _only;
  // What is folded while a count shows, starting with nothing.
  Set<String> _shut = {};
  Status? _filter;

  void _choose(Status? only) => setState(() {
        _only = only == _filter ? null : only;
        _shut = {};
      });

  bool _isOpen(String key) => _filter != null ? !_shut.contains(key) : !_folded.contains(key);

  @override
  void initState() {
    super.initState();
    widget.reveal?.addListener(_revealed);
  }

  @override
  void didUpdateWidget(SessionsScreen old) {
    super.didUpdateWidget(old);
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
    _query.dispose();
    _search.dispose();
    super.dispose();
  }

  void _toggle(String key) {
    if (_filter != null) return setState(() => _shut = {..._shut}..toggle(key));
    setState(() => _folded = {..._folded}..toggle(key));
    widget.onFold?.call(_folded);
  }

  // A host's or group's page, over this one; what is open on it kept for
  // all.
  void _go(String host, [String? group]) => Navigator.of(context).push(pageRoute<void>(
        settings: const RouteSettings(name: scopeRoute),
        builder: (_) => SessionsScreen(
          model: widget.model,
          open: widget.open,
          openHere: widget.openHere,
          selected: widget.selected,
          folded: _folded,
          onFold: (keys) {
            _folded = keys;
            widget.onFold?.call(keys);
          },
          host: host,
          group: group,
        ),
      ));

  void Function(String id) get _openChat => widget.openHere ?? widget.open;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final model = widget.model;
    return ListenableBuilder(
      // Not the model itself, which changes with each word of a reply: the
      // list is drawn again only when what it shows changes.
      listenable: Listenable.merge([model.lists, _query, ?widget.selected]),
      builder: (context, _) {
        final host = widget.host, group = widget.group;
        final all = [for (final s in model.sessions) if ((host == null || _hostOf(s) == host) && (group == null || s.place?.group == group)) s];
        final news = model.news;
        final (:asking, :working, :fresh) = counts(all, news);
        final only = _only;
        _filter = only != null && switch (only) { Status.asking => asking, Status.done => fresh, Status.working => working, Status.idle => 0 } > 0 ? only : null;
        final sessions = _filter == null ? all : [for (final s in all) if (statusOf(s, news) == _filter) s];
        final hosts = <String, List<SessionView>>{};
        for (final s in sessions) {
          hosts.putIfAbsent(_hostOf(s), () => []).add(s);
        }
        final query = _query.text.trim();
        // The launchers of the machines in view (none on a group's page),
        // each a way to start agents there; a machine with one and no
        // sessions is listed as having none, but for a count shown.
        final launchers = group != null ? const <Launcher>[] : [for (final l in model.launchers) if (host == null || machineOf(l.session) == host) l];
        final liveLaunchers = connected(launchers);
        final mine = host == null ? null : launchers.where((l) => machineOf(l.session) == host).firstOrNull;
        final empty = _filter != null || query.isNotEmpty ? const <Launcher>[] : [for (final l in launchers) if (!hosts.containsKey(machineOf(l.session))) l];
        final found = query.isEmpty ? const <({SessionView item, FuzzyMatch match})>[] : rank(query, sessions, _searched);
        Widget row(SessionView s, {bool window = true, Set<int>? matched}) =>
            _actionable(s, news.contains(s.id), (actions) => _Row(s, news: news.contains(s.id), now: model.now(), window: window, matched: matched, open: _openChat, selected: widget.selected?.value == s.id, actions: actions));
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
                  // What needs the person, the one coloured line, which
                  // shows only those and, tapped again, every one.
                  if (asking > 0 || _filter != null)
                    SliverToBoxAdapter(child: _Asking(count: asking, filter: _filter, onTap: () => _choose(_filter == null ? Status.asking : null))),
                  SliverToBoxAdapter(child: JoinRequests(model: model, day: day)),
                  if (mine?.session.updateAvailable case final v?) SliverToBoxAdapter(child: _UpdateNote(host: host!, version: v)),
                  if (all.isNotEmpty && _searching)
                    PinnedHeaderSliver(child: _SearchBar(look, _query, _search, sessions.length, kind: switch (_filter) { Status.asking => ' asking', Status.done => ' new', Status.working => ' working', _ => '' }, where: group != null ? ' in $group' : host != null ? ' on $host' : '', cancel: _closeSearch)),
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
                          Text(host == null ? 'No pi sessions are running.' : 'No pi sessions ${group != null ? 'in $group' : 'on $host'} now.', style: look.text(size: TextSize.title)),
                          if (host == null) ...[
                            const SizedBox(height: 10),
                            Text('Start pi with the PiRC extension on any of your machines and it appears here.', style: look.text(size: TextSize.body, color: look.ink2, height: 1.5)),
                          ],
                        ]),
                      ),
                    ),
                  if (query.isNotEmpty) ...[
                    SliverToBoxAdapter(
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(20, 14, 20, 4),
                        child: Text(
                          onAndroid ? (found.isEmpty ? 'No session matches “$query”' : '${found.length} ${found.length == 1 ? 'match' : 'matches'}, best first') : (found.isEmpty ? 'No session matches “$query”' : '${found.length} ${found.length == 1 ? 'match' : 'matches'}, best first').toUpperCase(),
                          style: onAndroid ? look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.accent, spacing: 0.1) : look.text(size: TextSize.caption, weight: FontWeight.w600, color: look.ink2, spacing: 1.6),
                        ),
                      ),
                    ),
                    if (found.isNotEmpty)
                      SliverToBoxAdapter(child: _Card([for (final f in found) row(f.item, window: false, matched: {...f.match.positions})])),
                  ] else if (group != null) ...[
                    if (sessions.isNotEmpty) SliverToBoxAdapter(child: Padding(padding: const EdgeInsets.only(top: 6), child: _Card([for (final s in sessions) row(s)]))),
                  ] else if (host != null) ...[
                    if (sessions.isNotEmpty) SliverToBoxAdapter(child: Padding(padding: const EdgeInsets.only(top: 4), child: _body(look, host, sessions, news, row))),
                  ] else
                    for (final MapEntry(key: host, value: list) in ([...hosts.entries, for (final l in empty) MapEntry(machineOf(l.session), const <SessionView>[])]..sort((a, b) => a.key.compareTo(b.key))))
                      SliverToBoxAdapter(
                        child: list.isEmpty
                            ? _none(look, host, empty.firstWhere((l) => machineOf(l.session) == host))
                            : _host(look, host, list, news, row),
                      ),
                  // Room for the foot's controls over the list's end.
                  const SliverToBoxAdapter(child: SizedBox(height: 96)),
                ],
              ),
          ),
        );
        return Stack(children: [
          list,
          Positioned(
            left: 16 + MediaQuery.paddingOf(context).left,
            right: 16 + MediaQuery.paddingOf(context).right,
            bottom: math.max(16, MediaQuery.paddingOf(context).bottom),
            child: _Foot(
              settings: host == null ? widget.settings : null,
              search: all.isEmpty ? null : _openSearch,
              filter: all.isEmpty ? null : () => _filterSheet(all.length, asking, fresh, working),
              asking: asking > 0,
              filtered: _filter != null,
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
    final items = rowItems(s, news: news, launches: true);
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
              _menuAt(s, items, d.globalPosition);
            }
          : null,
      child: row(actions),
    );
    if (!onAndroid) {
      final row = child;
      // Lifted, the row keeps the list's width, on a card of its own.
      child = LayoutBuilder(builder: (context, box) => CupertinoContextMenu.builder(
        builder: (context, lift) => SizedBox(
          width: box.maxWidth,
          child: lift.value < CupertinoContextMenu.animationOpensAt
              ? row
              : ClipRRect(borderRadius: BorderRadius.circular(12), child: ColoredBox(color: look.card, child: row)),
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
      leading: mark == null ? null : (label: mark.act == RowAct.read ? 'Read' : 'Unread', color: look.accent, ink: look.onAccent, go: () => _rowAct(s, mark.act)),
      trailing: [
        if (stop != null) (label: 'Quit pi', color: look.block, ink: const Color(0xFFFFFFFF), go: () => _rowAct(s, RowAct.stop)),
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

  Future<void> _menuSheet(SessionView s, List<RowItem> items) async {
    final act = await showSheet<RowAct>(
      context,
      (context) => Sheet(title: title(s), done: 'Cancel', children: [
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
  // hears it too. Quit pi says only how it went.
  void _say(String text) {
    if (!mounted) return;
    if (text != 'pi has quit') return _alert(text);
    SemanticsService.sendAnnouncement(View.of(context), text, Directionality.of(context));
  }

  // The list's filter, from the foot: every session, or only those that
  // ask, finished since last opened, or work, with how many of each.
  Future<void> _filterSheet(int all, int asking, int fresh, int working) async {
    final picked = await showSheet<(Status?,)>(
      context,
      (context) => Sheet(title: 'Show', done: 'Cancel', children: [
        SheetGroup(children: [
          SheetRow(label: 'Every session', value: Text('$all'), checked: _filter == null, onTap: () => Navigator.of(context).pop((null,))),
          if (asking > 0) SheetRow(label: 'Asking', value: Text('$asking'), checked: _filter == Status.asking, onTap: () => Navigator.of(context).pop((Status.asking,))),
          if (fresh > 0) SheetRow(label: 'New', value: Text('$fresh'), checked: _filter == Status.done, onTap: () => Navigator.of(context).pop((Status.done,))),
          if (working > 0) SheetRow(label: 'Working', value: Text('$working'), checked: _filter == Status.working, onTap: () => Navigator.of(context).pop((Status.working,))),
        ]),
      ]),
    );
    if (!mounted || picked == null) return;
    setState(() {
      _only = picked.$1;
      _shut = {};
    });
  }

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
                  padding: const EdgeInsets.fromLTRB(20, 14, 20, 0),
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

  // A host: its name, its counts, and when open its groups, each folding,
  // and the sessions in none.
  Widget _host(Look look, String host, List<SessionView> list, Set<String> news, Widget Function(SessionView) row) {
    final key = 'h:$host';
    final open = _isOpen(key);
    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        _Header(
          open: open,
          toggle: () => _toggle(key),
          label: _foldSaid(host, list, news),
          go: () => _go(host),
          goLabel: 'Open $host',
          padding: const EdgeInsets.fromLTRB(20, 14, 8, 0),
          name: _hostName(look, host),
          counts: open ? null : _Hidden(list.length),
          add: _oneGroup(list) == null ? null : _newAgent(list, _oneGroup(list)!, _startOn(host)),
        ),
        if (open) _body(look, host, list, news, row),
      ]),
    );
  }

  // A host's groups, each folding, and the sessions in none: under its
  // line in the whole list, and on its own page.
  Widget _body(Look look, String host, List<SessionView> list, Set<String> news, Widget Function(SessionView) row) {
    final (:groups, :loose) = _groups(list);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      for (final g in groups) ...[
        _Header(
          open: _isOpen('g:$host/${g.name}'),
          toggle: () => _toggle('g:$host/${g.name}'),
          label: _foldSaid(g.name, g.sessions, news),
          go: () => _go(host, g.name),
          goLabel: 'Open ${g.name}',
          padding: const EdgeInsets.fromLTRB(20, 0, 8, 0),
          minHeight: 32,
          name: Text(g.name, style: look.text(size: TextSize.footnote, color: look.ink3), maxLines: 1, overflow: TextOverflow.ellipsis),
          counts: _isOpen('g:$host/${g.name}') ? null : _Hidden(g.sessions.length),
          add: _newAgent(g.sessions, g.name),
        ),
        if (_isOpen('g:$host/${g.name}')) _Card([for (final s in g.sessions) row(s)]),
      ],
      if (loose.isNotEmpty) _Card([for (final s in loose) row(s)]),
    ]);
  }
}

extension on Set<String> {
  void toggle(String key) {
    if (!remove(key)) add(key);
  }
}

// A host's or group's line: its name, which opens its page, as the web
// page's does; when folded, how many rows it hides; the rest of the line
// folds or unfolds it. At its end a ··· with a new agent there.
class _Header extends StatelessWidget {
  const _Header({required this.open, required this.toggle, required this.label, required this.go, required this.goLabel, required this.padding, required this.name, this.counts, this.minHeight = 32, this.add});
  final bool open;
  final VoidCallback toggle;
  final String label;
  final VoidCallback go;
  final String goLabel;
  final EdgeInsets padding;
  final Widget name;
  // What it hides, folded.
  final Widget? counts;
  final double minHeight;
  final _NewAgent? add;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final add = this.add;
    Widget tap(String label, VoidCallback onTap, Widget child, {bool? expanded}) => Semantics(
          button: true,
          expanded: expanded,
          label: label,
          excludeSemantics: true,
          onTap: onTap,
          child: GestureDetector(behavior: HitTestBehavior.opaque, onTap: onTap, child: child),
        );
    Widget box(Widget child, {EdgeInsets? p}) => ConstrainedBox(
          constraints: BoxConstraints(minHeight: math.max(minHeight, 44)),
          child: Padding(padding: p ?? EdgeInsets.zero, child: Align(alignment: Alignment.centerLeft, widthFactor: 1, heightFactor: 1, child: child)),
        );
    return Padding(
      padding: EdgeInsets.only(top: padding.top, bottom: padding.bottom),
      child: LayoutBuilder(
        builder: (context, c) => Row(children: [
          tap(goLabel, go, box(ConstrainedBox(constraints: BoxConstraints(maxWidth: c.maxWidth * 0.6), child: name), p: EdgeInsets.only(left: padding.left))),
          Expanded(
            child: tap(label, toggle, expanded: open, box(Row(children: [
              if (counts != null) ...[const SizedBox(width: 6), Flexible(child: counts!)],
              const Spacer(),
            ]))),
          ),
          if (add != null)
            tap(add.label, add.onTap, SizedBox(width: 44, height: 44, child: Center(child: Text('···', style: look.text(size: TextSize.footnote, color: look.ink3, spacing: 1))))),
          SizedBox(width: padding.right),
        ]),
      ),
    );
  }
}

// How many rows a folded host or group hides.
class _Hidden extends StatelessWidget {
  const _Hidden(this.n);
  final int n;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Text('· $n hidden', maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink3));
  }
}

// A host's name over its sessions: small, heavier, in grey.
Widget _hostName(Look look, String host) => Text(host, style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: look.ink2), maxLines: 1, overflow: TextOverflow.ellipsis);

// A host's or group's +: what it says, and the sheet it opens.
typedef _NewAgent = ({String label, VoidCallback onTap});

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

// Rows on the page itself: no card, no hairlines, as Rex's list.
class _Card extends StatelessWidget {
  const _Card(this.rows);
  final List<Widget> rows;

  @override
  Widget build(BuildContext context) {
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: rows);
  }
}

// A session: its status, its window's name above pi's name for it, and when
// it last had a message, with its cost and context use. One that finished since it was last opened is set
// heavier, its time in teal. A search result says where it runs instead,
// and marks what matched.
class _Row extends StatefulWidget {
  const _Row(this.s, {required this.news, required this.now, required this.open, this.window = true, this.matched, this.selected = false, this.actions = const {}});
  final SessionView s;
  // Its menu's actions, for a screen reader (row_menu.dart).
  final Map<CustomSemanticsAction, VoidCallback> actions;
  // Its chat beside the list: on the accent's wash, with its line at the
  // start, as the web page's.
  final bool selected;
  final bool news;
  final int now;
  final void Function(String id) open;
  final bool window;
  final Set<int>? matched;

  @override
  State<_Row> createState() => _RowState();
}

class _RowState extends State<_Row> {
  var _down = false;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = widget.s;
    final status = statusOf(s, widget.news ? {s.id} : const {});
    final at = s.last?.at;
    final name = marked(look, title(s), 0, widget.matched, look.text(size: TextSize.callout, weight: widget.news ? FontWeight.w600 : FontWeight.w400, height: 1.3));
    // Where it runs: its folder, as a path; a search result says the host
    // and place too, and marks what matched there.
    final path = widget.matched != null
        ? marked(look, where(s), _whereAt(s), widget.matched, look.text(size: TextSize.footnote, color: look.ink3))
        : Text(shortPath(s.cwd), maxLines: 1, overflow: TextOverflow.ellipsis, style: look.mono(size: TextSize.caption, color: look.ink3));
    final time = Text(at == null ? '' : ago(at, widget.now, day),
        style: look.text(size: TextSize.footnote, color: widget.news ? look.ink : look.ink3, weight: widget.news ? FontWeight.w600 : FontWeight.w400).copyWith(fontFeatures: const [FontFeature.tabularFigures()]));
    // pi's question, under an asking row's title.
    final asks = status == Status.asking ? (s.questions ?? const []).firstOrNull?.title.split('\n').first : null;
    // To a screen reader, in the order that matters, not the row's: the
    // title, its status and when, then where it is and a mute.
    final said = [
      title(s),
      statusLook(look, status, compacting: s.compacting).$4,
      if (at != null) _agoSaid(ago(at, widget.now, day)),
      ?asks,
      if (widget.matched != null) where(s) else if (s.cwd.isNotEmpty) shortPath(s.cwd),
      if (s.notificationsMuted == true) 'Notifications muted',
    ].join(', ');
    return Semantics(
      button: true,
      selected: widget.selected,
      label: said,
      excludeSemantics: true,
      customSemanticsActions: widget.actions,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTapDown: (_) => setState(() => _down = true),
        onTapCancel: () => setState(() => _down = false),
        onTapUp: (_) => setState(() => _down = false),
        onTap: () => widget.open(s.id),
        // One line: its state as a small mark, the title, the folder and
        // the time; the question under it when pi asks. The open one on a
        // wash, with a bar in ink at its start.
        child: Container(
          color: _down || widget.selected ? look.wash : null,
          foregroundDecoration: widget.selected ? BoxDecoration(border: Border(left: BorderSide(color: look.ink, width: 2))) : null,
          constraints: const BoxConstraints(minHeight: 44),
          padding: EdgeInsets.fromLTRB(20, 8, 20, asks != null ? 10 : 8),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
            // The title takes what it needs, up to most of the line; the
            // folder the rest, cut short; the time at the line's end.
            LayoutBuilder(builder: (context, line) => Row(crossAxisAlignment: CrossAxisAlignment.center, children: [
              SizedBox(width: 14, child: Center(child: _Mark(status))),
              const SizedBox(width: 10),
              ConstrainedBox(constraints: BoxConstraints(maxWidth: line.maxWidth * 0.62), child: name),
              const SizedBox(width: 8),
              Expanded(child: path),
              if (s.notificationsMuted == true) ...[
                const SizedBox(width: 6),
                Icon(onAndroid ? Icons.notifications_off_outlined : CupertinoIcons.bell_slash, size: 13, color: look.ink3),
              ],
              const SizedBox(width: 10),
              time,
            ])),
            if (asks != null)
              Padding(
                padding: const EdgeInsets.only(left: 24, top: 2),
                child: Text(asks, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink2)),
              ),
          ]),
        ),
      ),
    );
  }
}

// A session's state as a small mark: a dot in the orange when pi asks;
// half a circle while it works; a tick when it finished since last opened;
// nothing when it is idle. Said with the row.
class _Mark extends StatelessWidget {
  const _Mark(this.status);
  final Status status;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return switch (status) {
      Status.asking => Container(width: 8, height: 8, decoration: BoxDecoration(color: look.attn, shape: BoxShape.circle)),
      Status.working => Icon(CupertinoIcons.circle_lefthalf_fill, size: 11, color: look.ink3),
      Status.done => Icon(CupertinoIcons.check_mark, size: 12, color: look.ink3),
      Status.idle => const SizedBox.shrink(),
    };
  }
}

// The list's one coloured line: how many ask, which shows only those; while
// a filter is on, what it shows and the way back to every one.
class _Asking extends StatelessWidget {
  const _Asking({required this.count, required this.filter, required this.onTap});
  final int count;
  final Status? filter;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final shown = switch (filter) { Status.asking => 'Asking', Status.done => 'New', Status.working => 'Working', _ => null };
    final orange = shown == null || shown == 'Asking';
    return Semantics(
      button: true,
      label: shown != null ? 'Showing only $shown: show all' : '$count asking: show only these',
      excludeSemantics: true,
      onTap: onTap,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 36),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 4, 20, 0),
            child: Row(children: [
              if (orange) ...[
                Container(width: 7, height: 7, decoration: BoxDecoration(color: look.attn, shape: BoxShape.circle)),
                const SizedBox(width: 7),
              ],
              Flexible(child: Text(shown ?? '$count asking', maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: orange ? look.attn : look.ink))),
              if (shown != null) Text('  ·  Show all', style: look.text(size: TextSize.footnote, color: look.ink3)),
            ]),
          ),
        ),
      ),
    );
  }
}

// The controls over the list's end: Settings, Search and Filter, and New
// agent, the one in the accent. Filter has a dot in the orange while a
// session asks.
class _Foot extends StatelessWidget {
  const _Foot({this.settings, this.search, this.filter, this.newAgent, this.asking = false, this.filtered = false});
  final VoidCallback? settings;
  final VoidCallback? search;
  final VoidCallback? filter;
  final VoidCallback? newAgent;
  final bool asking;
  final bool filtered;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    BoxDecoration glass(Color c) => BoxDecoration(
          color: c,
          borderRadius: BorderRadius.circular(23),
          border: Border.all(color: look.rule, width: 0.5),
          boxShadow: const [BoxShadow(color: Color(0x1F000000), blurRadius: 12, offset: Offset(0, 2))],
        );
    Widget icon(String label, IconData i, VoidCallback f, {bool dot = false}) => Semantics(
          button: true,
          label: label,
          excludeSemantics: true,
          onTap: f,
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: f,
            child: SizedBox(
              width: 46,
              height: 46,
              child: Stack(alignment: Alignment.center, children: [
                Icon(i, size: 20, color: look.ink),
                if (dot) Positioned(top: 11, right: 10, child: Container(width: 7, height: 7, decoration: BoxDecoration(color: look.attn, shape: BoxShape.circle))),
              ]),
            ),
          ),
        );
    final settings = this.settings, search = this.search, filter = this.filter, newAgent = this.newAgent;
    // Spread across the line, New agent shrinking only when larger text
    // leaves it no room.
    return Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
      if (settings != null) DecoratedBox(decoration: glass(look.card), child: icon('Settings', onAndroid ? Icons.settings_outlined : CupertinoIcons.gear_alt, settings)),
      if (search != null || filter != null)
        DecoratedBox(
          decoration: glass(look.card),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              if (search != null) icon('Search', CupertinoIcons.search, search),
              if (filter != null) icon(filtered ? 'Filter, on' : 'Filter', CupertinoIcons.line_horizontal_3_decrease, filter, dot: asking),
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
            child: Text('Cancel', style: look.text(size: TextSize.body, color: look.accent)),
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
          padding: const EdgeInsets.fromLTRB(44, 4, 20, 6),
          alignment: Alignment.centerLeft,
          child: Text.rich(
            TextSpan(children: [
              TextSpan(text: 'No agents. ', style: look.text(size: TextSize.footnote, color: look.ink3)),
              TextSpan(text: w.off ? _capital(w.state) : 'Start one', style: look.text(size: TextSize.footnote, color: w.off ? look.ink3 : look.accent)),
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
      Text('PiRC shows the pi sessions on your computers. On each one, macOS or Linux:', style: body),
      step(1, [const TextSpan(text: "Install PiRC's extension: "), code('pi install npm:pirc-extension')]),
      step(2, [const TextSpan(text: 'In pi, run '), code('/pirc join'), const TextSpan(text: '. It shows a code.')]),
      step(3, [
        TextSpan(text: add != null ? 'Tap Add a computer, and scan the code.' : "On the account's phone, open Settings, tap Add a device, and scan the code."),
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
              child: Text("What's new", style: style.copyWith(color: look.accent, decoration: TextDecoration.underline, decorationColor: look.accent)),
            ),
          ),
        ),
      ])),
    );
  }
}
