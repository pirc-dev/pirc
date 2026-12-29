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

/// How a subagent stands, for its chat's header: "Running for 2 min".
({String text, bool running, bool bad}) childState(ChildView c, [DateTime? now]) {
  if (c.running) {
    final since = c.startedAt > 0 ? ' ${forHow((now ?? DateTime.now()).difference(DateTime.fromMillisecondsSinceEpoch(c.startedAt)))}' : '';
    return (text: 'Running$since', running: true, bad: false);
  }
  if (c.failed) return (text: 'Failed', running: false, bad: true);
  if (c.stopped) return (text: 'Stopped', running: false, bad: false);
  return (text: 'Finished', running: false, bad: false);
}

/// Whether a task opens as a chat of its own: a subagent or teammate whose
/// log is carried.
bool opensAsChat(ChildView c) => c.hasEntries && (c.kind == 1 || c.kind == 2);

/// How its box and notes call it: its name when short, else what it is.
String callOf(ChildView c, String name) => name.length <= 24 ? name : c.kind == 2 ? 'the teammate' : 'the subagent';

/// A subagent's name: what it was asked to do, else what it is addressed by.
String childName(ChildView c) => c.title.trim().isNotEmpty || c.handle.isEmpty ? taskName(c) : c.handle;

/// What its box says while it runs and takes messages; null otherwise.
({String placeholder, String hint})? boxWords(ChildView c, String call) {
  if (!c.running || !c.canMessage) return null;
  return (placeholder: 'Message $call', hint: 'It reads it after the step it is on');
}

/// In the box's place once it has ended, or while it takes no messages.
String endedWords(ChildView c, String call, String parent) {
  final it = call[0].toUpperCase() + call.substring(1);
  if (c.running) return '$it is working. It takes no messages.';
  if (c.failed) return '$it failed${c.error.isNotEmpty ? ': ${c.error}' : ''}. $parent was told.';
  if (c.stopped) return '$it was stopped. $parent was told.';
  return '$it has finished. Its answer went to $parent.';
}

/// The fold over a session's ended subagents: how many, by how they ended.
String foldWords(List<ChildView> ended) {
  final failed = ended.where((c) => c.failed).length;
  final stopped = ended.where((c) => c.stopped).length;
  final done = ended.length - failed - stopped;
  return [if (done > 0) '$done finished', if (stopped > 0) '$stopped stopped', if (failed > 0) '$failed failed'].join(' · ');
}

/// Sessions whose ended subagents are unfolded, while the app runs.
final unfolded = <String>{};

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
  void Function(String childId)? open,
  String session = '',
}) =>
    showSheet<void>(
      context,
      (context) => ListenableBuilder(
        listenable: changes,
        builder: (context, _) => BackgroundTasks(children: children(), agent: agent, stop: stop, open: open, session: session),
      ),
    );

class BackgroundTasks extends StatefulWidget {
  const BackgroundTasks({super.key, required this.children, required this.agent, required this.stop, this.open, this.session = ''});

  final List<ChildView> children;
  // Whose they are: its ended subagents stay unfolded once unfolded.
  final String session;
  final String agent;
  final Future<String?> Function(String childId) stop;
  // Opens a task's own chat, where the app can show one: those with a log
  // of their own open as chats.
  final void Function(String childId)? open;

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
    final all = widget.children;
    // One stopped is no longer asked to stop once it has ended.
    _stopping.removeWhere((id) => !all.any((c) => c.id == id && c.running));
    final open = widget.open;
    // Those with chats, running first, then the newest; then the rest.
    final chats = open == null ? const <ChildView>[] : ([...all.reversed.where(opensAsChat)]..sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0)));
    // The ended ones fold behind one line, as beside the chat.
    final ended = [for (final c in chats) if (!c.running) c];
    final unfold = unfolded.contains(widget.session);
    final shown = [for (final c in chats) if (c.running || unfold) c];
    // Other tasks while they run or once failed; ended ones are gone.
    final tasks = [for (final c in all) if (!chats.contains(c) && (c.running || c.failed)) c];
    Widget heading(String text) => Padding(
          padding: const EdgeInsets.symmetric(horizontal: 4),
          child: Text(text.toUpperCase(), style: look.text(size: TextSize.caption, weight: FontWeight.w600, color: look.ink3, spacing: 0.5)),
        );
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
          if (chats.isNotEmpty) ...[
            if (tasks.isNotEmpty) heading('Subagents'),
            Container(
              clipBehavior: Clip.antiAlias,
              decoration: BoxDecoration(color: look.sheetCard, borderRadius: BorderRadius.circular(12)),
              child: Column(children: [
                for (final (i, c) in shown.where((c) => c.running).indexed) ...[
                  if (i > 0) Container(height: 1, margin: const EdgeInsets.only(left: 34), color: look.rule),
                  _ChildRow(child: c, onTap: () {
                    Navigator.of(context).pop();
                    open!(c.id);
                  }),
                ],
                if (ended.isNotEmpty) ...[
                  if (chats.any((c) => c.running)) Container(height: 1, color: look.rule),
                  _Fold(words: foldWords(ended), open: unfold, onTap: () => setState(() => unfold ? unfolded.remove(widget.session) : unfolded.add(widget.session))),
                ],
                for (final c in shown.where((c) => !c.running)) ...[
                  Container(height: 1, margin: const EdgeInsets.only(left: 34), color: look.rule),
                  _ChildRow(child: c, onTap: () {
                    Navigator.of(context).pop();
                    open!(c.id);
                  }),
                ],
              ]),
            ),
            if (tasks.isNotEmpty) heading('Other tasks'),
          ],
          if (tasks.isEmpty && chats.isEmpty)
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

// The line the ended subagents fold behind: how many, and a chevron that
// turns as it opens.
class _Fold extends StatelessWidget {
  const _Fold({required this.words, required this.open, required this.onTap});

  final String words;
  final bool open;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Semantics(
      button: true,
      expanded: open,
      label: words,
      excludeSemantics: true,
      onTap: onTap,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 48),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 10, 12, 10),
            child: Row(spacing: 12, children: [
              Expanded(child: Text(words, style: look.text(size: TextSize.callout, color: look.ink2))),
              Icon(open ? CupertinoIcons.chevron_up : CupertinoIcons.chevron_down, size: 14, color: look.ink3),
            ]),
          ),
        ),
      ),
    );
  }
}

// A task with a chat of its own: its name, what it is and how it stands;
// tapped, its chat.
class _ChildRow extends StatelessWidget {
  const _ChildRow({required this.child, required this.onTap});

  final ChildView child;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final c = child;
    final state = childState(c);
    final name = taskName(c);
    final facts = [_kind(c), if (c.model.isNotEmpty) c.model, state.text, if (c.cost case final cost?) '\$${cost.toStringAsFixed(2)}'].join(' · ');
    return Semantics(
      button: true,
      label: '$name, $facts. Open its chat',
      excludeSemantics: true,
      onTap: onTap,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 60),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 10, 12, 10),
            child: Row(spacing: 12, children: [
              Container(width: 8, height: 8, decoration: BoxDecoration(shape: BoxShape.circle, color: state.running ? look.accent : state.bad ? look.block : look.ink3.withValues(alpha: 0.5))),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 2, children: [
                  Text(name, maxLines: 2, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.ink)),
                  Text(facts, style: look.text(size: TextSize.footnote, color: look.ink3)),
                ]),
              ),
              Icon(CupertinoIcons.chevron_right, size: 14, color: look.ink3),
            ]),
          ),
        ),
      ),
    );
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
