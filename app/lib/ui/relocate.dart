// Restarting a session's agent, and moving it to another Rex session, tmux
// session or herdr workspace (computer.proto: Restart, Move, ListGroups),
// as the web page's Relocate.tsx has them: what the computer's pircd does
// to the terminal the agent runs in. A restart, or a move that starts the
// agent again, answers with a launch's ID; the chat opens the new session
// once it announces it.
import 'dart:async';

import 'package:flutter/cupertino.dart';

import '../app/model.dart';
import 'agent_mark.dart';
import '../core/view.dart';
import 'look.dart';
import 'pending_launch.dart';
import 'sheet.dart';

// How long a restarted agent has to connect again.
const _connectMs = 45000;

const _kinds = {'rex': 'Rex', 'tmux': 'tmux', 'herdr': 'herdr', 'zellij': 'zellij', 'cmux': 'cmux'};

/// Restart, or Move to: `move` lists the groups to pick from.
class RelocateSheet extends StatefulWidget {
  const RelocateSheet({super.key, required this.model, required this.session, required this.move, required this.back, required this.close, required this.open, required this.say});
  final PircModel model;
  final SessionView session;
  final bool move;
  final VoidCallback back;
  final VoidCallback close;
  final void Function(String id) open;
  final void Function(String text) say;

  @override
  State<RelocateSheet> createState() => _RelocateState();
}

class _RelocateState extends State<RelocateSheet> {
  List<GroupHere>? _groups;
  String? _listError;
  bool _working = false;
  String? _failed;
  // The launch ID the new session will announce.
  String? _launchId;
  bool _opened = false;
  Timer? _waiting;

  String get _agent => agentNameOf(widget.session.agent, widget.session.agentName);

  @override
  void initState() {
    super.initState();
    widget.model.addListener(_connected);
    if (widget.move) {
      unawaited(widget.model.client.groupsOn(widget.session.id).then((r) {
        if (!mounted) return;
        setState(() {
          _groups = r.groups;
          _listError = r.error;
        });
      }));
    }
  }

  @override
  void dispose() {
    widget.model.removeListener(_connected);
    _waiting?.cancel();
    super.dispose();
  }

  // The new session, once it has connected: the sheet closes and its chat opens.
  void _connected() {
    final id = _launchId;
    if (_opened || id == null || id.isEmpty) return;
    final started = widget.model.sessions.where((x) => x.launchId == id).firstOrNull;
    if (started == null) {
      // Its terminal, while it waits at startup.
      if (mounted) setState(() {});
      return;
    }
    _opened = true;
    _waiting?.cancel();
    widget.close();
    WidgetsBinding.instance.addPostFrameCallback((_) => widget.open(started.id));
  }

  void _follow(String launchId) {
    setState(() => _launchId = launchId);
    _waiting?.cancel();
    _waiting = Timer(const Duration(milliseconds: _connectMs), () {
      if (!mounted || _opened || _pending != null) return;
      setState(() {
        _working = false;
        _failed = '$_agent was started again but has not connected yet; it shows in the list once it does.';
      });
    });
    _connected();
  }

  Future<void> _restart() async {
    setState(() {
      _working = true;
      _failed = null;
    });
    final r = await widget.model.client.restartOn(widget.session.id);
    if (!mounted) return;
    if (r.error != null) {
      return setState(() {
        _working = false;
        _failed = r.error;
      });
    }
    _follow(r.launchId ?? '');
  }

  Future<void> _moveTo(GroupHere g) async {
    setState(() {
      _working = true;
      _failed = null;
    });
    final r = await widget.model.client.moveOn(widget.session.id, g.id);
    if (!mounted) return;
    if (r.error != null) {
      return setState(() {
        _working = false;
        _failed = r.error;
      });
    }
    final id = r.launchId ?? '';
    if (id.isNotEmpty) return _follow(id);
    widget.close();
    widget.say('Moved to ${_kinds[g.kind] ?? g.kind} ${g.name}');
  }

  // The new agent waiting at startup, from any session of its computer
  // (this one may have gone), with the session requests for it go through.
  ({PendingLaunchView launch, String via})? get _pending {
    final id = _launchId;
    if (id == null || id.isEmpty) return null;
    final host = machineOf(widget.session);
    return pendingOn(widget.model, [widget.session, for (final s in widget.model.sessions) if (machineOf(s) == host) s], young: true).where((x) => x.launch.launchId == id).firstOrNull;
  }

  bool _here(GroupHere g) => g.kind == widget.session.place?.kind && g.name == widget.session.place?.group;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    Widget note(String text, {bool bad = false}) => Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 10),
          child: Text(text, style: look.text(size: TextSize.callout, color: bad ? look.block : look.ink2)),
        );
    if (!widget.move) {
      return Sheet(title: 'Restart $_agent?', children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 20),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 14, children: [
            SheetText([TextSpan(text: 'PiRC stops this $_agent and starts it again on the same session, in its terminal: typed into the shell it ran from, or in its place. A turn under way stops.')]),
            if (_working && _pending == null) Text('Restarting…', style: look.text(size: TextSize.callout, color: look.ink2)),
            if (_pending case final p?) PendingLaunchCard(model: widget.model, launch: p.launch, via: p.via),
            if (_failed != null) Text(_failed!, style: look.text(size: TextSize.callout, color: look.block)),
            Answers(cancel: widget.back, label: 'Restart', disabled: _working, go: () => unawaited(_restart())),
          ]),
        ),
      ]);
    }
    final groups = _groups ?? const <GroupHere>[];
    final kinds = [...{for (final g in groups) g.kind}];
    return Sheet(
      title: 'Move to',
      sub: "Another session for this $_agent's terminal. Where it cannot go running (another multiplexer, a Rex tab it shares), it stops and starts again there on the same session.",
      done: 'Back',
      children: [
        if (_groups == null && _listError == null) note('Listing…'),
        if (_listError != null) note(_listError!, bad: true),
        if (_groups != null && groups.isEmpty) note('No other session to move to.'),
        if (_working && _pending == null) note('Moving…'),
        if (_pending case final p?) PendingLaunchCard(model: widget.model, launch: p.launch, via: p.via),
        if (_failed != null) note(_failed!, bad: true),
        for (final k in kinds)
          SheetGroup(children: [
            for (final g in groups.where((g) => g.kind == k))
              SheetRow(label: g.name.isEmpty ? (_kinds[k] ?? k) : g.name, sub: _here(g) ? 'Here now' : (_kinds[k] ?? k), disabled: _here(g) || _working, onTap: () => unawaited(_moveTo(g))),
          ]),
      ],
    );
  }
}
