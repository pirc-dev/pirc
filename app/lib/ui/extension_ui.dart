// What other pi extensions keep around pi's input, as the web page shows it
// (web/page/src/Extensions.tsx): their widgets, those pi shows above its
// input above the message box and the others under it, each its own card in
// the terminal's lines, unwrapped (they are drawn 60 columns wide), its
// signs in their status colours (widget_lines.dart), a tree's first line
// the card's heading, which folds it, kept folded while the app runs; and
// their status texts, under the box as pi's footer has them, each its own
// chip. Only what shows now; none of it is in the chat.
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';

import '../core/view.dart';
import 'look.dart';
import 'widget_lines.dart';

class ExtensionWidgets extends StatelessWidget {
  const ExtensionWidgets(this.ui, {super.key, this.below = false});
  final ExtensionUiView ui;
  final bool below;

  @override
  Widget build(BuildContext context) {
    final widgets = [for (final w in ui.widgets) if (w.belowEditor == below && w.lines.any((l) => l.trim().isNotEmpty)) w];
    if (widgets.isEmpty) return const SizedBox.shrink();
    return Semantics(
      container: true,
      label: 'From other extensions',
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 6, children: [
        for (final w in widgets) _WidgetCard(key: ValueKey(w.key), id: w.key, lines: w.lines),
      ]),
    );
  }
}

class ExtensionStatuses extends StatelessWidget {
  const ExtensionStatuses(this.ui, {super.key});
  final ExtensionUiView ui;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final statuses = [for (final x in ui.statuses) if (x.text.trim().isNotEmpty) x];
    if (statuses.isEmpty) return const SizedBox.shrink();
    return Semantics(
      container: true,
      label: "Other extensions' status",
      child: Wrap(spacing: 6, runSpacing: 6, children: [
        for (final x in statuses)
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
            decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(99)),
            child: Text(x.text, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink2)),
          ),
      ]),
    );
  }
}

// The widgets folded, by key, for as long as the app runs.
final _folded = <String>{};

class _WidgetCard extends StatefulWidget {
  const _WidgetCard({super.key, required this.id, required this.lines});
  final String id;
  final List<String> lines;

  @override
  State<_WidgetCard> createState() => _WidgetCardState();
}

class _WidgetCardState extends State<_WidgetCard> {
  late bool _shut = _folded.contains(widget.id);

  void _toggle() => setState(() {
        _shut = !_shut;
        if (_shut) {
          _folded.add(widget.id);
        } else {
          _folded.remove(widget.id);
        }
      });

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final read = readWidget(widget.lines);
    final mono = look.mono(size: TextSize.caption, color: look.ink).copyWith(height: 1.45);
    Color colour(Tone t) => switch (t) {
          Tone.done => look.done,
          Tone.work => look.work,
          Tone.accent => look.accent,
          Tone.block => look.block,
          Tone.text => look.ink,
          Tone.tree || Tone.idle || Tone.dim => look.ink3,
        };
    // A spinner's frame as the working sign: the frame alone is a speck.
    TextSpan line(WidgetLine l, {bool bold = false}) => TextSpan(children: [
          for (final s in l.spans)
            TextSpan(text: s.tone == Tone.work && spinner.hasMatch(s.text) ? '◐' : s.text, style: TextStyle(color: colour(s.tone), fontWeight: bold ? FontWeight.w600 : null)),
        ]);
    final heading = read.heading;
    return Container(
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(10)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (heading != null)
          Semantics(
            button: true,
            expanded: !_shut,
            label: plain(heading),
            excludeSemantics: true,
            onTap: _toggle,
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: _toggle,
              child: ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 36),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  child: Row(spacing: 8, children: [
                    Expanded(child: Text.rich(line(heading, bold: true), style: mono, maxLines: 1, overflow: TextOverflow.ellipsis)),
                    AnimatedRotation(
                      turns: _shut ? 0 : 0.25,
                      duration: const Duration(milliseconds: 150),
                      child: Icon(CupertinoIcons.chevron_right, size: 13, color: look.ink3),
                    ),
                  ]),
                ),
              ),
            ),
          ),
        if (!_shut && read.lines.isNotEmpty)
          ConstrainedBox(
            constraints: BoxConstraints(maxHeight: math.min(152, MediaQuery.sizeOf(context).height * 0.16)),
            child: SingleChildScrollView(
              padding: EdgeInsets.fromLTRB(10, heading == null ? 7 : 0, 10, 8),
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Text.rich(
                  TextSpan(children: [
                    for (final (i, l) in read.lines.indexed) ...[if (i > 0) const TextSpan(text: '\n'), line(l)],
                  ]),
                  style: mono,
                  softWrap: false,
                ),
              ),
            ),
          ),
      ]),
    );
  }
}
