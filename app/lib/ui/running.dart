// The background tasks a session's agent started (the session model's
// children: background shells, subagents, teammates, tasks, monitors),
// running or failed. Above its box, one quiet line saying how many; tapped,
// a sheet with each one named readably, what it is and how it stands, its
// full text, and Stop where the agent takes one.
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';

import '../core/view.dart';
import 'look.dart';
import 'sheet.dart';

const _kinds = ['', 'Subagent', 'Teammate', 'Background shell', 'Background task', 'Monitor'];

String _kind(ChildView c) => c.kind > 0 && c.kind < _kinds.length ? _kinds[c.kind] : 'Background task';

String _state(ChildView c) => c.status == 3
    ? 'waiting'
    : c.running
        ? 'running'
        : c.failed
            ? 'failed'
            : 'done';

final _url = RegExp(r'https?://([^/\s]+)\S*');
final _assign = RegExp(r'^[A-Za-z_][A-Za-z0-9_]*=');

// A command as its program and first argument, each by its last part:
// "S=/tmp/x; tail -f /var/log/app.log" is "tail app.log". Leading
// assignments and flags are left out.
String _commandName(String command) {
  final words = command.split(RegExp(r'[\s;&|]+')).where((w) => w.isNotEmpty && !_assign.hasMatch(w) && w != 'cd' && w != 'env').toList();
  if (words.isEmpty) return command;
  String last(String w) {
    final bare = w.replaceAll(RegExp('[\'"]'), '');
    return bare.split('/').where((x) => x.isNotEmpty).lastOrNull ?? bare;
  }
  final program = last(words.first);
  final arg = words.skip(1).where((w) => !w.startsWith('-')).firstOrNull;
  return arg == null ? program : '$program ${last(arg)}';
}

// Whether a detail says more than the title: not when the title is it, or
// the start of it.
bool _more(String detail, String title) {
  if (detail.isEmpty) return false;
  final t = title.endsWith('…') ? title.substring(0, title.length - 1) : title;
  return !detail.startsWith(t);
}

/// A task's name for people: its description, a web address in it as its
/// site; a background shell with no description (its title only the start
/// of its command) as its program and first argument; else what it is.
String taskName(ChildView c) {
  final command = c.kind == 3 && c.detail.isNotEmpty && !_more(c.detail, c.title);
  var name = command ? _commandName(c.detail) : c.title;
  name = name.replaceAllMapped(_url, (m) {
    final before = name.substring(0, m.start).trimRight().split(' ').last.toLowerCase();
    return const {'on', 'at', 'from', 'to', 'in'}.contains(before) ? m[1]! : 'on ${m[1]}';
  }).replaceAll('…', '').trim();
  if (name.isEmpty) return _kind(c);
  return command ? name : name[0].toUpperCase() + name.substring(1);
}

/// How long for, in words: "for 5 min", "for 2 h", "for 4 days".
String forHow(Duration d) {
  if (d.inMinutes < 1) return 'for under a minute';
  if (d.inMinutes < 60) return 'for ${d.inMinutes} min';
  if (d.inHours < 48) return 'for ${d.inHours} h';
  return 'for ${d.inDays} days';
}

/// What it is and how it stands: "Monitor · running for 2 h", how long
/// when known.
String taskStatus(ChildView c, [DateTime? now]) {
  final state = _state(c);
  final how = c.running && c.startedAt > 0 ? '$state ${forHow((now ?? DateTime.now()).difference(DateTime.fromMillisecondsSinceEpoch(c.startedAt)))}' : state;
  return [_kind(c), if (c.model.isNotEmpty) c.model, how].join(' · ');
}

/// The line above the box: how many run, and how many failed.
String tasksLine(List<ChildView> children) {
  final running = children.where((c) => c.running).length;
  final failed = children.where((c) => c.failed).length;
  final n = running > 0 ? running : failed;
  final head = '$n background ${n == 1 ? 'task' : 'tasks'} ${running > 0 ? 'running' : 'failed'}';
  return running > 0 && failed > 0 ? '$head · $failed failed' : head;
}

/// One quiet line above a session's box, when its agent runs tasks beside
/// it; tapped, the sheet of them.
class BackgroundTasksLine extends StatelessWidget {
  const BackgroundTasksLine({super.key, required this.children, required this.open});

  final List<ChildView> children;
  final VoidCallback open;

  @override
  Widget build(BuildContext context) {
    if (children.isEmpty) return const SizedBox.shrink();
    final look = Look.of(context);
    final failed = !children.any((c) => c.running);
    final text = tasksLine(children);
    return Semantics(
      button: true,
      label: '$text. Show them',
      excludeSemantics: true,
      onTap: open,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: open,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 36),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Row(spacing: 6, children: [
              Icon(failed ? CupertinoIcons.exclamationmark_circle : CupertinoIcons.arrow_2_circlepath, size: 15, color: failed ? look.block : look.ink2),
              Flexible(child: Text(text, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: failed ? look.block : look.ink2))),
              Icon(CupertinoIcons.chevron_right, size: 13, color: look.ink3),
            ]),
          ),
        ),
      ),
    );
  }
}

/// The sheet of a session's background tasks, kept current as [changes]
/// says; [stop] stops one by its ID: why not, or null once asked.
Future<void> showBackgroundTasks(
  BuildContext context, {
  required Listenable changes,
  required List<ChildView> Function() children,
  required String agent,
  required Future<String?> Function(String childId) stop,
}) =>
    showSheet<void>(
      context,
      (context) => ListenableBuilder(
        listenable: changes,
        builder: (context, _) => BackgroundTasks(children: children(), agent: agent, stop: stop),
      ),
    );

class BackgroundTasks extends StatefulWidget {
  const BackgroundTasks({super.key, required this.children, required this.agent, required this.stop});

  final List<ChildView> children;
  final String agent;
  final Future<String?> Function(String childId) stop;

  @override
  State<BackgroundTasks> createState() => _BackgroundTasksState();
}

class _BackgroundTasksState extends State<BackgroundTasks> {
  // Asked to stop, not ended yet; and why one was not.
  final _stopping = <String>{};
  final _refused = <String, String>{};

  Future<void> _stop(ChildView c) async {
    if (!_stopping.add(c.id)) return;
    setState(() => _refused.remove(c.id));
    final why = await widget.stop(c.id);
    if (!mounted) return;
    setState(() {
      if (why != null) {
        _stopping.remove(c.id);
        _refused[c.id] = why;
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final tasks = widget.children;
    // One stopped is no longer asked to stop once it has ended.
    _stopping.removeWhere((id) => !tasks.any((c) => c.id == id && c.running));
    return Sheet(title: 'Background tasks', done: 'Done', children: [
      Padding(
        padding: EdgeInsets.fromLTRB(16, 0, 16, math.max(20, MediaQuery.paddingOf(context).bottom)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 12, children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Text(
              '${widget.agent} started these beside this chat. They keep going between its replies until they end or you stop them.',
              style: look.text(size: TextSize.footnote, height: 1.4, color: look.ink2),
            ),
          ),
          if (tasks.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 12),
              child: Text('None now.', style: look.text(size: TextSize.callout, color: look.ink3)),
            ),
          for (final c in tasks) _Task(child: c, stopping: _stopping.contains(c.id), refused: _refused[c.id], onStop: () => _stop(c)),
        ]),
      ),
    ]);
  }
}

class _Task extends StatelessWidget {
  const _Task({required this.child, required this.stopping, required this.refused, required this.onStop});

  final ChildView child;
  final bool stopping;
  final String? refused;
  final VoidCallback onStop;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final c = child;
    final name = taskName(c);
    // The whole of what it runs or does, when the name is not it.
    final full = c.detail.isNotEmpty ? c.detail : c.title;
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      decoration: BoxDecoration(color: look.sheetCard, borderRadius: BorderRadius.circular(12)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 4, children: [
        Text(name, maxLines: 2, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.ink)),
        Text(
          stopping ? '${_kind(c)} · stopping' : taskStatus(c),
          style: look.text(size: TextSize.footnote, weight: c.failed ? FontWeight.w600 : FontWeight.w400, color: c.failed ? look.block : look.ink2),
        ),
        if (full != name)
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Text(full, maxLines: 3, overflow: TextOverflow.ellipsis, style: look.mono(size: TextSize.caption, color: look.ink3).copyWith(height: 1.4)),
          ),
        if (refused case final why?) Text('Not stopped: $why', style: look.text(size: TextSize.footnote, color: look.block)),
        if (c.canStop && c.running)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Align(
              alignment: Alignment.centerLeft,
              child: Semantics(
                button: true,
                label: 'Stop $name',
                excludeSemantics: true,
                child: CupertinoButton(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  minimumSize: const Size(0, 36),
                  color: look.blockWash,
                  borderRadius: BorderRadius.circular(18),
                  onPressed: stopping ? null : onStop,
                  child: Text(stopping ? 'Stopping…' : 'Stop', style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: stopping ? look.ink3 : look.block)),
                ),
              ),
            ),
          ),
      ]),
    );
  }
}
