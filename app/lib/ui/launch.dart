// Opening a new pi beside a running one, as the web page's Launch.tsx, in
// its group (a tmux or Rex session, a herdr workspace), or through a
// computer's launcher (docs/design.md, section 4). Its name first: the
// session's name in the list, given once it connects, and its window's or
// tab's; then its folder and, when there is a choice, where it opens, each
// on one line with Change; on a computer with more than one agent, which
// to start (pi, Claude Code...). Change opens the folder search (the folders the
// computer used last, every one its sessions have used as one types, or a
// path of one's own, checked there) or the places, by computer, each saying
// how it opens. Start opens the new pi; once it connects, its chat opens.
import 'dart:async';

import 'package:flutter/cupertino.dart';

import '../app/model.dart';
import '../core/fuzzy.dart';
import '../core/names.dart' show agentName;
import '../core/protocol.dart';
import '../core/view.dart';
import 'agent_mark.dart';
import 'pending_launch.dart';
import 'look.dart';
import 'sheet.dart';
import 'adaptive.dart';

// How long a new pi has to connect before the sheet stops waiting for it.
const connectMs = 45000;

// How long after the last key a typed folder is checked.
const checkMs = 300;

String _hostOf(SessionView s) => s.hostLabel.isNotEmpty ? s.hostLabel : s.hostname;

// Where a new pi beside s opens, as the sheet says it; through a machine's
// launcher, the machine and how ("laptop · new tmux window").
String besideWhere(SessionView s) {
  if (s.startsAgents == true) return '${_hostOf(s)} · ${s.launcherLabel ?? s.launcher ?? 'a new agent'}';
  final group = s.place?.group ?? '';
  return group.isNotEmpty ? '${_hostOf(s)} › $group' : _hostOf(s);
}

// The session a group's new pi opens beside: the most recent one that can.
SessionView? launchable(List<SessionView> sessions) {
  int at(SessionView s) => s.last?.at ?? s.startedAt ?? 0;
  return ([for (final s in sessions) if (s.launcher != null) s]..sort((a, b) => at(b) - at(a))).firstOrNull;
}

// The one a new pi in an ended session's folder opens beside: one in its
// tmux session or herdr workspace, else one on its machine; none on
// another machine, which has other folders.
SessionView? besideEnded(SessionView was, List<SessionView> sessions) {
  final host = [for (final x in sessions) if (x.id != was.id && _hostOf(x) == _hostOf(was)) x];
  return launchable([for (final x in host) if ((x.place?.group ?? '') == (was.place?.group ?? '')) x]) ?? launchable(host);
}

// Where a new pi can open from a list: in each tmux session or herdr
// workspace (or on its own, outside one) of each machine, beside the most
// recent pi there that can open one; the most recent first; then, last,
// each machine's launcher, the default only where no pi runs that could.
List<SessionView> launchPlaces(List<SessionView> sessions, [List<SessionView> launchers = const []]) {
  final by = <String, List<SessionView>>{};
  for (final s in sessions) {
    (by['${_hostOf(s)}\n${s.place?.group ?? ''}'] ??= []).add(s);
  }
  int at(SessionView s) => s.last?.at ?? s.startedAt ?? 0;
  return [...[for (final v in by.values) ?launchable(v)]..sort((a, b) => at(b) - at(a)), ...launchers];
}

// The machines of these sessions where no pi can open another: none runs
// in tmux or herdr, no extension gives a launcher, and none starts agents.
List<String> unlaunchable(List<SessionView> sessions, [List<SessionView> launchers = const []]) {
  final can = {for (final s in [...sessions.where((s) => s.launcher != null), ...launchers]) _hostOf(s)};
  return ({for (final s in sessions) _hostOf(s)}..removeAll(can)).toList()..sort();
}

// Why each of these machines cannot start agents, where one of its pis or
// its launcher says (SessionView.launcherUnavailable), as the web page's.
Map<String, String> unavailable(List<SessionView> sessions, [List<SessionView> launchers = const []]) {
  final out = <String, String>{};
  for (final s in [...launchers, ...sessions]) {
    final why = s.launcherUnavailable ?? '';
    if (why.isNotEmpty) out.putIfAbsent(_hostOf(s), () => why);
  }
  return out;
}

// The pi a new one opens beside, as the sheet names it: its window, else
// its folder's last part.
String _nameOf(SessionView s) {
  final w = s.place?.window ?? '';
  if (w.isNotEmpty) return w;
  final f = folderName(s.cwd);
  return f.isNotEmpty ? f : s.cwd;
}

// The machines' launchers that are connected.
List<SessionView> connected(Iterable<Launcher> launchers) => [for (final l in launchers) if (l.usable) l.session];

// "no such folder: /x" as the sheet says it.
String _sentence(String t) => t.isEmpty ? t : t[0].toUpperCase() + t.substring(1);

// The line under a place: what the new agent opens as, by the terminal its
// group is in ("A new window in tmux session work", "A new tab in herdr
// workspace ci", "A new tab in Rex session main"), or as the launcher says it opens one; as the web page's.
const _terminals = {'tmux': 'tmux', 'herdr': 'herdr', 'rex': 'Rex', 'zellij': 'zellij', 'cmux': 'cmux'};
String? placeSub(SessionView s) {
  if (s.startsAgents == true) return s.launcherDescription == null ? null : _sentence(s.launcherDescription!);
  final kind = s.place?.kind ?? '';
  final group = s.place?.group ?? '';
  if (group.isEmpty) return 'Beside ${_nameOf(s)}';
  if (kind == 'herdr') return 'A new tab in herdr workspace $group';
  if (kind == 'rex') return 'A new tab in Rex session $group';
  if (kind == 'zellij') return 'A new tab in zellij session $group';
  if (kind == 'cmux') return 'A new tab in cmux workspace $group';
  return 'A new window in ${_terminals[kind] ?? kind} session $group'.replaceAll('  ', ' ');
}

// The window name a folder gives: its last part ("" for ~ or /, which
// leaves it to the multiplexer).
String folderName(String cwd) {
  final last = cwd.replaceFirst(RegExp(r'/+$'), '').split('/').last;
  return last == '~' ? '' : last;
}

class LaunchSheet extends StatefulWidget {
  const LaunchSheet({super.key, required this.model, required this.beside, required this.open, this.cwd, this.resume, this.places, this.unable = const [], this.why = const {}});
  final PircModel model;
  final SessionView beside;
  // From a list, the pis it may open beside instead (launchPlaces), one to
  // each tmux session or herdr workspace; the sheet says which, and the
  // machines where none can (unable).
  final List<SessionView>? places;
  final List<String> unable;
  // Why each of those cannot, where its computer says.
  final Map<String, String> why;
  // An ended session's folder, chosen at first, for a new pi in its place.
  final String? cwd;
  // The ended session, whose conversation the new pi takes up once it
  // connects (pi's /resume), before its chat opens; its folder then is the
  // one. One step for what was New agent, then Resume in its actions, as
  // the web page's (Launch.tsx).
  final SessionView? resume;
  // Opens a session's chat: the new pi's, once it has connected.
  final void Function(String id) open;

  @override
  State<LaunchSheet> createState() => _LaunchSheetState();
}

class _LaunchSheetState extends State<LaunchSheet> {
  var _past = const <String>[];
  // The folder search's words, or a path typed into it.
  final _query = TextEditingController();
  // The sheet's view: its main one, or Change's folder or place.
  var _view = 'main';
  final _name = TextEditingController();
  // The folder chosen. Through a launcher, which has no folder of its own,
  // the computer's most recent once they come.
  late var _chosen = widget.cwd ?? (widget.beside.startsAgents == true ? '' : widget.beside.cwd);
  // The machine's saved sessions have been asked for and answered (or not).
  var _listed = false;
  // A typed folder as the machine answered it: waiting (ok null, the last
  // answer's message kept meanwhile), taken, or refused and why.
  ({String path, bool? ok, String? message})? _check;
  Timer? _checkSoon;
  var _typedWas = '';
  // The pi it opens beside: the one given, or one of the places.
  late var _beside = widget.beside;
  // Starting: the request and its folder; or why it failed.
  ({String requestId, String cwd})? _starting;
  String? _failed;
  Timer? _waiting;
  var _opened = false;
  // The new pi is taking up the ended conversation.
  var _resuming = false;
  // The agent asked for: a resume's own, else the one beside's.
  late var _picked = widget.resume != null ? agentNameKey(widget.resume!) : widget.beside.startsAgents == true ? 'pi' : agentNameKey(widget.beside);

  // The agents of the computer it opens on, where it speaks the session
  // model; none, and today's launch starts the one beside's.
  List<AgentHere> get _agents => widget.model.client.agentsHere(_beside.id);

  // The agent it starts: the one asked for if the computer can, else the
  // first it can.
  String get _agent {
    final agents = _agents;
    if (widget.resume != null || agents.any((a) => a.id == _picked && a.launch)) return _picked;
    return agents.where((a) => a.launch).firstOrNull?.id ?? _picked;
  }

  // The agent's name, as the sheet says it.
  String get _agentName {
    final a = _agents.where((a) => a.id == _agent).firstOrNull;
    return a != null && a.name.isNotEmpty ? a.name : a?.id ?? agentNameOf(_beside.agent, _beside.agentName);
  }

  @override
  void initState() {
    super.initState();
    _askPast();
    widget.model.addListener(_connected);
    _query.addListener(() {
      if (_query.text != _typedWas) {
        _typedWas = _query.text;
        _askCheck();
      }
      setState(() {});
    });
    _name.addListener(() => setState(() {}));
  }

  // Whether it opens on a computer's own entry that speaks the session
  // model (its agents known), where past sessions are the computer's to list.
  bool get _onComputer => _beside.startsAgents == true && _agents.isNotEmpty;

  // The folders of the host's saved sessions, newest first; quietly.
  void _askPast() {
    final from = _beside.id;
    _past = const [];
    _listed = false;
    // A computer's own entry on the session model has no agent of its own
    // to ask: the agent picked is asked of the computer, which answers with
    // none running.
    if (_onComputer) {
      final agent = _agent;
      widget.model.client.pastFoldersOn(from, agent).then((folders) {
        if (!mounted || _beside.id != from || _agent != agent) return;
        setState(() {
          _listed = true;
          _past = folders ?? const [];
          if (_chosen.isEmpty && _past.isNotEmpty) _chosen = _past.first;
        });
      });
      return;
    }
    widget.model.act(from, (r) => SessionMessage(listPastSessions: ListPastSessions(requestId: r, allFolders: true))).then((o) {
      if (!mounted || _beside.id != from) return;
      if (!o.ok || o.result?['kind'] != 'pastSessions') return setState(() => _listed = true);
      setState(() {
        _listed = true;
        _past = [for (final x in o.result!['sessions'] as List) (x as Json)['cwd'] as String];
        if (_chosen.isEmpty && _past.isNotEmpty) _chosen = _past.first;
      });
    });
  }

  // A path typed into the search, rather than words to find one by.
  String get _typedPath => RegExp(r'^\s*[~/]').hasMatch(_query.text) ? _query.text.trim() : '';

  // Whether the pi it opens through can check a typed folder; one that
  // cannot leaves it to Launch.
  bool get _checks => _beside.requests?.contains('check_folder') ?? false;

  // A typed folder, asked of the machine checkMs after the last key, as
  // Launch would take it.
  void _askCheck() {
    _checkSoon?.cancel();
    final path = _typedPath;
    if (path.isEmpty || !_checks) {
      _check = null;
      return;
    }
    _check = (path: path, ok: null, message: _check?.message);
    final from = _beside.id;
    _checkSoon = Timer(const Duration(milliseconds: checkMs), () {
      widget.model.act(from, (r) => SessionMessage(checkFolder: CheckFolder(requestId: r, path: path))).then((o) {
        if (!mounted || _beside.id != from || _check?.path != path) return;
        setState(() => _check = (path: path, ok: o.ok, message: o.ok ? null : _sentence(o.message)));
      });
    });
  }

  @override
  void dispose() {
    widget.model.removeListener(_connected);
    _waiting?.cancel();
    _checkSoon?.cancel();
    _query.dispose();
    _name.dispose();
    super.dispose();
  }

  // The new pi, once it has connected: the sheet closes and its chat opens.
  // Until then the host's live folders change as sessions come and go.
  void _connected() {
    final starting = _starting;
    if (_opened) return;
    if (starting == null) return setState(() {});
    final started = widget.model.sessions.where((x) => x.launchId == starting.requestId).firstOrNull;
    // Not connected yet: it may be waiting at startup, its card shown.
    if (started == null) return setState(() {});
    _opened = true;
    _waiting?.cancel();
    if (widget.resume != null) {
      _resumeIn(started.id, widget.resume!);
      return;
    }
    // The name asked for, as pi's name for the session (Rename).
    final name = _name.text.trim();
    if (name.isNotEmpty) widget.model.act(started.id, (r) => SessionMessage(rename: Rename(requestId: r, name: name)));
    _openChat(started.id);
  }

  void _openChat(String id) {
    Navigator.of(context).pop();
    WidgetsBinding.instance.addPostFrameCallback((_) => widget.open(id));
  }

  // The ended conversation among the new pi's saved sessions, by pi's ID
  // for it, resumed there; then its chat.
  Future<void> _resumeIn(String id, SessionView was) async {
    setState(() {
      _starting = null;
      _resuming = true;
    });
    void failed(String why) {
      if (!mounted) return;
      setState(() {
        _resuming = false;
        _failed = 'The new agent is open, but this conversation was not resumed in it: $why. Resume, in its actions, picks it up.';
      });
    }

    final past = await widget.model.act(id, (r) => SessionMessage(listPastSessions: ListPastSessions(requestId: r, allFolders: true)));
    if (!mounted) return;
    if (!past.ok || past.result?['kind'] != 'pastSessions') return failed(past.message);
    final saved = [for (final x in past.result!['sessions'] as List) x as Json].where((x) => x['sessionId'] == was.sessionId).firstOrNull;
    if (saved == null) return failed('${agentName(was) ?? 'the agent'} has no saved session by its ID');
    final done = await widget.model.act(id, (r) => SessionMessage(resume: Resume(requestId: r, path: saved['path'] as String)));
    if (!mounted) return;
    if (!done.ok) return failed(done.message);
    _openChat(id);
  }

  Future<void> _launch(String cwd) async {
    final name = _name.text.trim();
    if (_agents.isNotEmpty) return _launchModel(cwd, name.isEmpty ? folderName(cwd) : name);
    // Set by the time act returns: act builds the request before its first
    // await.
    late final String requestId;
    final answer = widget.model.act(_beside.id, (id) {
      requestId = id;
      return SessionMessage(launch: Launch(requestId: id, cwd: cwd, name: name.isEmpty ? folderName(cwd) : name));
    });
    // The request made, its ID known: waiting for the new pi, from now, as
    // the web page's sheet does.
    setState(() {
      _starting = (requestId: requestId, cwd: cwd);
      _failed = null;
    });
    _waiting?.cancel();
    _waiting = Timer(const Duration(milliseconds: connectMs), () {
      if (!mounted || _opened) return;
      setState(() {
        _starting = null;
        _failed = '$_agentName opened in $cwd but has not connected yet; it shows in the list once it does.';
      });
    });
    final r = await answer;
    if (!mounted || _opened || _starting?.requestId != requestId) return;
    if (!r.ok) {
      _waiting?.cancel();
      setState(() {
        _starting = null;
        _failed = r.message;
      });
      return;
    }
    // It may have connected before the answer came.
    _connected();
  }

  // Over the session model: the computer starts the agent chosen and gives
  // the launch ID the new session announces.
  Future<void> _launchModel(String cwd, String name) async {
    final agent = _agent;
    final asking = Object().hashCode.toString();
    setState(() {
      _starting = (requestId: asking, cwd: cwd);
      _failed = null;
    });
    // Beside the session chosen, in its group; a computer's own entry
    // names none.
    final r = await widget.model.client.launchOn(_beside.id, agent, cwd, name, beside: _beside.startsAgents != true);
    if (!mounted || _opened || _starting?.requestId != asking) return;
    final id = r.launchId;
    if (id == null || id.isEmpty) {
      setState(() {
        _starting = null;
        _failed = r.error ?? 'it did not start';
      });
      return;
    }
    setState(() => _starting = (requestId: id, cwd: cwd));
    _waiting?.cancel();
    _waiting = Timer(const Duration(milliseconds: connectMs), () {
      // One waiting at startup shows its terminal instead.
      if (!mounted || _opened || pendingFor(widget.model, _beside.id, id) != null) return;
      setState(() {
        _starting = null;
        _failed = '$_agentName opened in $cwd but has not connected yet; it shows in the list once it does.';
      });
    });
    // It may have connected before the answer came.
    _connected();
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = _beside;
    final places = widget.places;
    final choosing = (places?.length ?? 0) > 1;
    final here = [for (final x in widget.model.sessions) if (_hostOf(x) == _hostOf(s) && x.id != s.id) x.cwd];
    final own = s.startsAgents == true ? const <String>[] : [s.cwd];
    final folders = {for (final f in [?(widget.cwd ?? own.firstOrNull), ...own, ...here, ..._past]) if (f.isNotEmpty) f}.toList();
    final starting = _starting != null || _resuming;
    final resume = widget.resume;
    final host = _hostOf(s);
    Widget say(String text, {bool bad = false}) => Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
          child: Semantics(liveRegion: true, child: Text(text, style: look.text(size: TextSize.callout, color: bad ? look.block : look.ink2))),
        );
    Widget label(String text) => Padding(
          padding: const EdgeInsets.fromLTRB(20, 12, 20, 6),
          child: Semantics(header: true, child: Text(text.toUpperCase(), style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.ink2, spacing: 0.4))),
        );
    Widget note(String text, {bool bad = false, bool live = false}) => Padding(
          padding: const EdgeInsets.fromLTRB(20, 8, 20, 0),
          child: Semantics(liveRegion: live, child: Text(text, style: look.text(size: TextSize.footnote, color: bad ? look.block : look.ink2))),
        );
    final change = Text('Change', style: look.text(size: TextSize.callout, color: look.ink));
    Widget field(TextEditingController c, String placeholder, {bool autofocus = false, ValueChanged<String>? submitted, bool prose = false}) => CupertinoTextField(selectionControls: fieldHandles, contextMenuBuilder: fieldMenu, magnifierConfiguration: fieldMagnifier,
          controller: c,
          enabled: c != _name || !starting,
          autofocus: autofocus,
          placeholder: placeholder,
          autocorrect: prose,
          enableSuggestions: prose,
          smartDashesType: SmartDashesType.disabled,
          smartQuotesType: SmartQuotesType.disabled,
          textCapitalization: prose ? TextCapitalization.sentences : TextCapitalization.none,
          textInputAction: submitted == null ? TextInputAction.done : TextInputAction.go,
          onSubmitted: submitted,
          style: look.text(size: TextSize.callout),
          placeholderStyle: look.text(size: TextSize.callout).copyWith(color: look.ink3),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          decoration: BoxDecoration(color: look.sheetCard, borderRadius: BorderRadius.circular(12), border: Border.all(color: look.rule)),
        );
    // Those that cannot start one, and why.
    final unable = [for (final h in widget.unable) (host: h, why: widget.why[h] ?? 'nothing there can start one: pi starts agents while it runs in Rex, herdr, zellij, tmux or cmux, or with none running once /pirc launcher has run there; Claude Code, only while one of its sessions is open there')];
    // Back, in Change's views: the sheet's own way out goes back to it.
    Widget back(Widget sheet) => PopScope(canPop: false, onPopInvokedWithResult: (popped, _) {
          if (!popped) setState(() => _view = 'main');
        }, child: sheet);

    if (_view == 'folder') {
      final query = _query.text.trim();
      final typed = _typedPath;
      final found = query.isEmpty ? folders.take(5).toList() : [for (final m in rank(query, folders, (f) => f).take(20)) m.item];
      final check = _check;
      final ok = typed.isNotEmpty && (!_checks || (check?.path == typed && check?.ok == true));
      void choose(String f) => setState(() {
            _chosen = f;
            _query.clear();
            _view = 'main';
          });
      return back(Sheet(title: 'Folder', done: 'Back', children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 4),
          child: Semantics(
            label: 'Search folders, or type a path',
            child: field(_query, 'Search folders, or type a path', autofocus: true, submitted: (_) {
              if (ok) {
                choose(typed);
              } else if (typed.isEmpty && found.isNotEmpty) {
                choose(found.first);
              }
            }),
          ),
        ),
        if (found.isNotEmpty) label(query.isEmpty ? 'Recent on $host' : '${found.length} of ${folders.length} folders on $host'),
        if (found.isNotEmpty)
          SheetGroup(children: [
            for (final f in found) SheetRow(label: folderName(f).isNotEmpty ? folderName(f) : f, sub: f, checked: f == _chosen, onTap: () => choose(f)),
          ]),
        if (query.isNotEmpty && typed.isEmpty && found.isEmpty) note('No folder on $host matches “$query”. A path starting with ~ or / can be any folder there.'),
        if (typed.isNotEmpty) ...[
          label('A path of your own'),
          SheetGroup(children: [SheetRow(label: 'Use this folder', sub: typed, disabled: !ok, onTap: () => choose(typed))]),
          note(
            !_checks
                ? 'Checked on $host when the agent starts.'
                : check?.path != typed || check?.ok == null
                    ? 'Checking on $host…'
                    : check!.ok!
                        ? 'On $host.'
                        : check.message ?? '',
            bad: check?.path == typed && check?.ok == false,
            live: true,
          ),
        ],
        if (query.isEmpty) note('The ones $host used last. Type to search every folder its sessions have used, or a path of your own.'),
        const SizedBox(height: 16),
      ]));
    }

    if (_view == 'where') {
      final hosts = {for (final x in places!) _hostOf(x)}.toList();
      return back(Sheet(title: 'Opens in', done: 'Back', children: [
        for (final h in hosts) ...[
          label(h),
          SheetGroup(children: [
            for (final x in places.where((x) => _hostOf(x) == h))
              SheetRow(
                label: x.startsAgents == true ? 'On its own' : (x.place?.group ?? '').isNotEmpty ? x.place!.group! : h,
                sub: placeSub(x),
                checked: x.id == s.id,
                onTap: () => setState(() {
                  _beside = x;
                  _chosen = x.startsAgents == true ? '' : x.cwd;
                  _view = 'main';
                  _askPast();
                  _askCheck();
                }),
              ),
          ]),
        ],
        for (final u in unable) ...[
          label(u.host),
          SheetGroup(children: [SheetRow(label: "Can't start one here", sub: u.why, disabled: true)]),
        ],
        const SizedBox(height: 16),
      ]));
    }

    final cwd = _chosen;
    final agents = _agents;
    final agent = agents.where((a) => a.id == _agent).firstOrNull;
    final can = cwd.isNotEmpty && !starting && (agents.isEmpty || (agent?.launch ?? false));
    final startText = resume != null ? 'Resume' : agent != null ? 'Start ${agent.name.isNotEmpty ? agent.name : agent.id}' : 'Start agent';
    void start() {
      if (can) _launch(cwd);
    }

    return Sheet(title: resume != null ? 'Resume in a new agent' : 'New agent', sub: resume != null ? 'In ${besideWhere(s)}' : null, done: 'Cancel', children: [
      if (resume != null && !starting && _failed == null) say('A new $_agentName opens in ${resume.cwd} and picks up this conversation.'),
      if (_starting != null && pendingFor(widget.model, s.id, _starting!.requestId) == null) say('Opening $_agentName in ${_starting!.cwd}…'),
      if (pendingFor(widget.model, s.id, _starting?.requestId) case final waiting?) PendingLaunchCard(model: widget.model, launch: waiting, via: s.id),
      if (_resuming) say('Resuming the conversation…'),
      if (_failed != null) say(_failed!, bad: true),
      if (resume == null)
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 4, children: [
            ExcludeSemantics(child: Text('Name', style: look.text(size: TextSize.footnote, color: look.ink2))),
            Semantics(label: 'Name', child: field(_name, 'What is it for?', prose: true, submitted: (_) => start())),
            Text("The session's name in the list, and its window's. Empty, the first message names it.", style: look.text(size: TextSize.footnote, color: look.ink2)),
          ]),
        ),
      if (resume == null && agents.length > 1) ...[
        label('Agent'),
        SheetGroup(children: [
          for (final a in agents)
            SheetRow(
              label: a.name.isNotEmpty ? a.name : a.id,
              sub: a.launch ? null : 'Cannot start here: ${a.why}',
              checked: a.id == _agent,
              disabled: starting || !a.launch,
              onTap: () {
                final was = _agent;
                setState(() => _picked = a.id);
                if (_onComputer && _agent != was) _askPast();
              },
            ),
        ]),
        const SizedBox(height: 12),
      ],
      if (resume == null)
        SheetGroup(children: [
          SheetRow(
            label: 'Folder',
            disabled: starting,
            value: Row(mainAxisSize: MainAxisSize.min, spacing: 12, children: [
              ConstrainedBox(
                constraints: BoxConstraints(maxWidth: MediaQuery.sizeOf(context).width * 0.45),
                child: Text(cwd.isNotEmpty ? cwd : _listed ? 'None yet' : '…', maxLines: 1, overflow: TextOverflow.ellipsis, style: look.mono(size: TextSize.callout, color: look.ink2)),
              ),
              change,
            ]),
            onTap: () => setState(() => _view = 'folder'),
          ),
          // Where it opens, always; Change only when there is a choice.
          choosing
              ? SheetRow(label: 'Opens in ${besideWhere(s)}', sub: placeSub(s), value: change, disabled: starting, onTap: () => setState(() => _view = 'where'))
              : SheetRow(label: 'Opens in ${besideWhere(s)}', sub: placeSub(s)),
        ]),
      if (!choosing) for (final u in unable) note('${u.host} cannot start one: ${u.why}.'),
      Padding(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 0),
        child: Semantics(
          button: true,
          enabled: can,
          label: startText,
          excludeSemantics: true,
          onTap: can ? start : null,
          child: GestureDetector(
            onTap: start,
            child: Opacity(
              opacity: can ? 1 : 0.4,
              child: Container(
                height: 50,
                alignment: Alignment.center,
                decoration: BoxDecoration(color: look.accent, borderRadius: BorderRadius.circular(14)),
                child: Text(startText, style: look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.onAccent)),
              ),
            ),
          ),
        ),
      ),
    ]);
  }
}

// The agent a session runs, by its id; pi where it does not say.
String agentNameKey(SessionView s) => s.agent ?? 'pi';
