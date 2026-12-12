// What runs beside a session on the session model, above its box: the
// subagents, teammates, background shells, tasks and monitors it started,
// running or failed, each with Stop where the agent takes it. The web's is
// web/page/src/Running.tsx.
import 'package:flutter/material.dart';

import '../core/view.dart';
import 'look.dart';

const _kinds = ['', 'Subagent', 'Teammate', 'Background shell', 'Background task', 'Monitor'];

// Whether a detail says more than the title: not when the title is it, or
// the start of it.
bool _more(String detail, String title) {
  if (detail.isEmpty) return false;
  final t = title.endsWith('…') ? title.substring(0, title.length - 1) : title;
  return !detail.startsWith(t);
}

String _kind(ChildView c) => c.kind > 0 && c.kind < _kinds.length ? _kinds[c.kind] : '';

String _said(ChildView c) => c.status == 3
    ? 'waiting'
    : c.running
        ? 'running'
        : c.failed
            ? 'failed'
            : 'done';

// The panels hidden, by session, for as long as the app runs.
final _hidden = <String>{};

class RunningBeside extends StatefulWidget {
  const RunningBeside({super.key, required this.session, required this.children, required this.stop});

  /// The session's view ID.
  final String session;
  final List<ChildView> children;

  /// Stops a child by its ID: why not, or null once done.
  final Future<String?> Function(String childId) stop;

  @override
  State<RunningBeside> createState() => _RunningBesideState();
}

class _RunningBesideState extends State<RunningBeside> {
  // Those asked to stop and not answered yet, so a second tap sends none.
  final _stopping = <String>{};
  String? _problem;

  Future<void> _stop(ChildView c) async {
    if (!_stopping.add(c.id)) return;
    setState(() => _problem = null);
    final why = await widget.stop(c.id);
    if (!mounted) return;
    setState(() {
      _stopping.remove(c.id);
      if (why != null) _problem = '${c.title.isEmpty ? _kind(c) : c.title} was not stopped: $why';
    });
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final children = widget.children;
    if (children.isEmpty) return const SizedBox.shrink();
    final hidden = _hidden.contains(widget.session);
    final running = children.where((c) => c.running).length;
    return Semantics(
      container: true,
      explicitChildNodes: true,
      label: 'Running beside it',
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, spacing: 4, children: [
        Container(
          clipBehavior: Clip.antiAlias,
          decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(10)),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 36),
              child: Padding(
                padding: const EdgeInsets.only(left: 10),
                child: Row(children: [
                  Text('Running beside it', style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: look.ink)),
                  const SizedBox(width: 8),
                  Text('$running running', style: look.text(size: TextSize.footnote, color: look.ink3)),
                  const Spacer(),
                  TextButton(
                    onPressed: () => setState(() => hidden ? _hidden.remove(widget.session) : _hidden.add(widget.session)),
                    child: Text(hidden ? 'Show' : 'Hide', style: look.text(size: TextSize.footnote, color: look.ink3)),
                  ),
                ]),
              ),
            ),
            if (!hidden)
              for (final c in children) _Row(child: c, stopping: _stopping.contains(c.id), onStop: () => _stop(c)),
          ]),
        ),
        if (_problem case final p?)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Semantics(liveRegion: true, child: Text(p, style: look.text(size: TextSize.footnote, color: look.block))),
          ),
      ]),
    );
  }
}

class _Row extends StatelessWidget {
  const _Row({required this.child, required this.stopping, required this.onStop});

  final ChildView child;
  final bool stopping;
  final VoidCallback onStop;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final c = child;
    final title = c.title.isEmpty ? _kind(c) : c.title;
    // What it is and how it stands first, so a long command after it never
    // hides them; the detail only when it says more than the title.
    final sub = [_kind(c), c.model, _said(c), if (_more(c.detail, title)) c.detail].where((x) => x.isNotEmpty).join(' · ');
    return Container(
      decoration: BoxDecoration(border: Border(top: BorderSide(color: look.rule, width: 0.5))),
      padding: const EdgeInsets.fromLTRB(10, 6, 6, 6),
      child: Row(children: [
        Container(width: 8, height: 8, decoration: BoxDecoration(shape: BoxShape.circle, color: c.failed ? look.block : c.status == 3 ? look.attn : look.work)),
        const SizedBox(width: 8),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
            Text(title, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.ink)),
            Text(sub, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.caption, color: look.ink3)),
          ]),
        ),
        if (c.canStop && c.running)
          Semantics(
            button: true,
            label: 'Stop $title',
            excludeSemantics: true,
            child: TextButton(
              onPressed: stopping ? null : onStop,
              child: Text(stopping ? 'Stopping' : 'Stop', style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: stopping ? look.ink3 : look.block)),
            ),
          ),
      ]),
    );
  }
}
