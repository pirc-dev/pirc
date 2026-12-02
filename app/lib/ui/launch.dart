// Opening a new pi beside a running one, as the web page's Launch.tsx, in
// its tmux session or herdr workspace, or through a machine's launcher
// (docs/design.md, section 4): in that pi's folder, one this machine's
// sessions have used, or one typed in behind "Other folder…", which the
// machine checks; its window named after the folder unless named here. A
// folder tapped is only chosen (this pi's at first, else the machine's most
// recent); Start opens the new pi. Once it connects, its chat opens.
import 'dart:async';

import 'package:flutter/cupertino.dart';

import '../app/model.dart';
import '../core/protocol.dart';
import '../core/view.dart';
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

// The pi a new one opens beside, as the sheet names it: its window, else
// its folder's last part.
String _nameOf(SessionView s) {
  final w = s.place?.window ?? '';
  if (w.isNotEmpty) return w;
  final f = folderName(s.cwd);
  return f.isNotEmpty ? f : s.cwd;
}

// The machines' launchers that are connected.
List<SessionView> connected(Iterable<Launcher> launchers) => [for (final l in launchers) if (l.offlineSince == null) l.session];

// The line under a place: the pi it opens beside, or how the launcher
// opens it ("a window in tmux session pirc").
String? _placeSub(SessionView s) => s.startsAgents == true ? s.launcherDescription : 'Beside ${_nameOf(s)}';

// "no such folder: /x" as the sheet says it.
String _sentence(String t) => t.isEmpty ? t : t[0].toUpperCase() + t.substring(1);

// "a", "a and b", "a, b and c".
String _list(List<String> xs) => xs.length < 2 ? xs.join() : '${xs.sublist(0, xs.length - 1).join(', ')} and ${xs.last}';

// The window name a folder gives: its last part ("" for ~ or /, which
// leaves it to the multiplexer).
String folderName(String cwd) {
  final last = cwd.replaceFirst(RegExp(r'/+$'), '').split('/').last;
  return last == '~' ? '' : last;
}

class LaunchSheet extends StatefulWidget {
  const LaunchSheet({super.key, required this.model, required this.beside, required this.open, this.cwd, this.resume, this.places, this.unable = const []});
  final PircModel model;
  final SessionView beside;
  // From a list, the pis it may open beside instead (launchPlaces), one to
  // each tmux session or herdr workspace; the sheet says which, and the
  // machines where none can (unable).
  final List<SessionView>? places;
  final List<String> unable;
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
  final _typed = TextEditingController();
  final _name = TextEditingController();
  // The folder chosen from the list; one typed in wins while there is one.
  // Through a launcher, which has no folder of its own, the machine's most
  // recent once they come.
  late var _chosen = widget.cwd ?? (widget.beside.startsAgents == true ? '' : widget.beside.cwd);
  // "Other folder…" chosen: the field to type one in.
  var _other = false;
  // The machine's saved sessions have been asked for and answered (or not).
  var _listed = false;
  // A typed folder as the machine answered it: waiting (ok null, the last
  // answer's message kept meanwhile), taken, or refused and why.
  ({String path, bool? ok, String? message})? _check;
  Timer? _checkSoon;
  var _typedWas = '';
  // The pi it opens beside: the one given, or one of the places.
  late var _beside = widget.beside;
  var _picking = false;
  // Starting: the request and its folder; or why it failed.
  ({String requestId, String cwd})? _starting;
  String? _failed;
  Timer? _waiting;
  var _opened = false;
  // The new pi is taking up the ended conversation.
  var _resuming = false;

  @override
  void initState() {
    super.initState();
    _askPast();
    widget.model.addListener(_connected);
    _typed.addListener(() {
      if (_typed.text != _typedWas) {
        _typedWas = _typed.text;
        _askCheck();
      }
      setState(() {});
    });
    _name.addListener(() => setState(() {}));
  }

  // The folders of the host's saved sessions, newest first; quietly.
  void _askPast() {
    final from = _beside.id;
    _past = const [];
    _listed = false;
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

  // Whether the pi it opens through can check a typed folder; one that
  // cannot leaves it to Launch.
  bool get _checks => _beside.requests?.contains('check_folder') ?? false;

  // A typed folder, asked of the machine checkMs after the last key, as
  // Launch would take it.
  void _askCheck() {
    _checkSoon?.cancel();
    final path = _typed.text.trim().isNotEmpty ? _typed.text : '';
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
    _typed.dispose();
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
    if (started == null) return;
    _opened = true;
    _waiting?.cancel();
    if (widget.resume != null) {
      _resumeIn(started.id, widget.resume!);
      return;
    }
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
    if (saved == null) return failed('pi has no saved session by its ID');
    final done = await widget.model.act(id, (r) => SessionMessage(resume: Resume(requestId: r, path: saved['path'] as String)));
    if (!mounted) return;
    if (!done.ok) return failed(done.message);
    _openChat(id);
  }

  Future<void> _launch(String cwd) async {
    final name = _name.text.trim();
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
        _failed = 'pi opened in $cwd but has not connected yet; it shows in the list once it does.';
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

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = _beside;
    final places = widget.places;
    final choosing = (places?.length ?? 0) > 1;
    final here = [for (final x in widget.model.sessions) if (_hostOf(x) == _hostOf(s) && x.id != s.id) x.cwd];
    final own = s.startsAgents == true ? const <String>[] : [s.cwd];
    final folders = {for (final f in [?(widget.cwd ?? own.firstOrNull), ...own, ...here, ..._past]) if (f.isNotEmpty) f}.toList();
    // With no folder to choose (a machine with no saved sessions), the field
    // to type one in is open at once.
    final typing = _other || (_listed && folders.isEmpty);
    final starting = _starting != null || _resuming;
    final resume = widget.resume;
    Widget say(String text, {bool bad = false}) => Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
          child: Semantics(liveRegion: true, child: Text(text, style: look.text(size: 14.5, color: bad ? look.block : look.ink2, spacing: 0))),
        );
    // The name is the request's; another folder may be typed meanwhile.
    Widget field(TextEditingController c, String placeholder, {bool mono = false, bool autofocus = false, ValueChanged<String>? submitted}) => CupertinoTextField(selectionControls: fieldHandles, contextMenuBuilder: fieldMenu, magnifierConfiguration: fieldMagnifier, 
          controller: c,
          enabled: c != _name || !starting,
          autofocus: autofocus,
          placeholder: placeholder,
          autocorrect: false,
          enableSuggestions: false,
          smartDashesType: SmartDashesType.disabled,
          smartQuotesType: SmartQuotesType.disabled,
          textCapitalization: TextCapitalization.none,
          textInputAction: submitted == null ? TextInputAction.done : TextInputAction.go,
          onSubmitted: submitted,
          style: mono ? look.mono(size: 15) : look.text(size: 16, spacing: 0),
          placeholderStyle: (mono ? look.mono(size: 15) : look.text(size: 16, spacing: 0)).copyWith(color: look.ink3),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          decoration: BoxDecoration(color: look.sheetCard, borderRadius: BorderRadius.circular(12), border: Border.all(color: look.rule)),
        );
    final cwd = _typed.text.trim().isNotEmpty ? _typed.text.trim() : _chosen;
    // A typed folder waits for the machine's answer, and a no.
    final held = _typed.text.trim().isNotEmpty && _checks && _check?.ok != true;
    final can = cwd.isNotEmpty && !held && !starting;
    final check = _check;
    void start() {
      if (can) _launch(cwd);
    }

    final sub = resume != null
        ? 'In ${besideWhere(s)}'
        : places != null
        ? (choosing ? null : s.startsAgents == true ? 'In ${besideWhere(s)}' : 'In ${besideWhere(s)}, beside ${_nameOf(s)}')
        : widget.cwd == null
            ? 'Beside this one, in ${besideWhere(s)}'
            : 'In ${besideWhere(s)}';
    return Sheet(title: resume != null ? 'Resume in a new agent' : 'New agent', sub: sub, done: 'Cancel', children: [
      if (resume != null && !starting && _failed == null) say('A new pi opens in ${resume.cwd} and picks up this conversation.'),
      if (_starting != null) say('Opening pi in ${_starting!.cwd}…'),
      if (_resuming) say('Resuming the conversation…'),
      if (_failed != null) say(_failed!, bad: true),
      if (choosing)
        SheetGroup(children: [
          if (_picking)
            for (final x in places!)
              SheetRow(
                label: besideWhere(x),
                sub: _placeSub(x),
                disabled: starting,
                checked: x.id == s.id,
                onTap: () => setState(() {
                  _beside = x;
                  _chosen = x.startsAgents == true ? '' : x.cwd;
                  _picking = false;
                  _askPast();
                  _askCheck();
                }),
              )
          else
            SheetRow(
              label: 'Opens in ${besideWhere(s)}',
              sub: _placeSub(s),
              disabled: starting,
              value: Text('Change', style: look.text(size: 15, color: look.accent, spacing: 0)),
              onTap: () => setState(() => _picking = true),
            ),
        ]),
      if (resume == null) SheetGroup(children: [
        for (final (i, f) in folders.indexed)
          SheetRow(
            label: f,
            sub: i == 0 && s.startsAgents != true ? (widget.cwd != null ? "The ended session's folder" : places != null ? "${_nameOf(s)}'s folder" : "This agent's folder") : null,
            disabled: starting,
            checked: !typing && f == _chosen,
            onTap: () => setState(() {
              _chosen = f;
              _other = false;
              _typed.clear();
            }),
          ),
        SheetRow(label: 'Other folder…', disabled: starting, checked: typing, onTap: () => setState(() => _other = true)),
      ]),
      Padding(
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 0),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 12, children: [
          if (typing) ...[
            Semantics(label: 'Other folder', child: field(_typed, '~/src/…', mono: true, autofocus: true)),
            // Waiting, the last answer's words or "Checking…"; refused, why.
            Semantics(
              liveRegion: true,
              child: Text(
                check == null || check.ok == true ? '' : check.ok == null ? check.message ?? 'Checking…' : check.message ?? '',
                style: look.text(size: 13, color: check?.ok == false ? look.block : look.ink2, spacing: 0),
              ),
            ),
          ],
          // Its name in the list; the folder's, unless another is typed.
          Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 4, children: [
            ExcludeSemantics(child: Text('Name', style: look.text(size: 13, color: look.ink2, spacing: 0))),
            Semantics(label: 'Name', child: field(_name, folderName(cwd), submitted: (_) => start())),
          ]),
          if (widget.unable.isNotEmpty) Text('${_list(widget.unable)} cannot start one: no pi there runs in tmux or herdr. Running /pirc launcher on there lets it start agents with none running.', style: look.text(size: 13, color: look.ink2, spacing: 0)),
          Semantics(
            button: true,
            enabled: can,
            label: resume != null ? 'Resume' : 'Start agent',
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
                  child: Text(resume != null ? 'Resume' : 'Start agent', style: look.text(size: 16, weight: FontWeight.w600, color: look.onAccent, spacing: 0)),
                ),
              ),
            ),
          ),
        ]),
      ),
    ]);
  }
}
