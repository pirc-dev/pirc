// A run of tool calls on its own, out of the chat (web/page/src/Tools.tsx):
// its list, one line for each call saying what it did and how it went, and
// a call opened, its command or arguments, its output and its details one
// under the other, each with Copy. Beside the chat on a wide screen; over
// it from the bottom on a phone, at a little over half its height first,
// dragged up for all of it.
import 'dart:async';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/cupertino.dart';

import '../core/chat.dart' show diffLines, took;
import '../core/tools.dart';
import '../core/view.dart';
import 'chat_screen.dart' show clockOf;
import 'images.dart';
import 'line_icons.dart';
import 'look.dart';
import 'markdown.dart' show CopyButton;
import 'selectable.dart';
import 'sheet.dart' show sheetMaxWidth;
import 'wide.dart' show FullScreen;

const _icons = {ToolKind.run: 'run', ToolKind.read: 'file', ToolKind.find: 'search', ToolKind.edit: 'edit', ToolKind.web: 'web', ToolKind.other: 'tool'};

// A line of output that reads as a failure, or as a pass.
final _failing = RegExp(r'^(--- )?(FAIL|ERROR|Error|error|panic:|fatal:|FAILED)\b');
final _passing = RegExp(r'^(ok|PASS|--- PASS)\b');

// The most lines of output shown; the end of it, where the point mostly is.
const _shownLines = 4000;

class ToolsView extends StatefulWidget {
  const ToolsView({super.key, required this.tools, this.at, required this.setAt, required this.waiting, required this.wide, required this.close, required this.image, required this.now});
  final List<ToolItem> tools;
  // The call shown; none: the list.
  final String? at;
  final void Function(String? at) setAt;
  // Whether pi's question holds a call up.
  final bool Function(ToolItem) waiting;
  final bool wide;
  final VoidCallback close;
  // An image of a result, by key.
  final Uint8List? Function(String? key) image;
  // The host's clock, for how long a running call has run.
  final int Function() now;

  @override
  State<ToolsView> createState() => _ToolsViewState();
}

class _ToolsViewState extends State<ToolsView> {
  final _scroll = ScrollController();
  // The output's part, to show its end.
  // Whether the reader is at the end, where a running call's output stays.
  var _atEnd = true;
  // Over a phone's chat: all of its height, or a little over half; and how
  // far below that a finger has it.
  var _full = false;
  double? _dy;
  Timer? _tick;

  @override
  void initState() {
    super.initState();
    _placed();
  }

  @override
  void didUpdateWidget(ToolsView old) {
    super.didUpdateWidget(old);
    if (old.at != widget.at) {
      _placed();
    } else if (_call?.result == null && _call != null && _atEnd) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || !_scroll.hasClients) return;
        final p = _scroll.position;
        if (p.pixels != p.maxScrollExtent) _scroll.jumpTo(p.maxScrollExtent);
      });
    }
  }

  @override
  void dispose() {
    _tick?.cancel();
    _scroll.dispose();
    super.dispose();
  }

  ToolItem? get _call => widget.at == null ? null : widget.tools.where((t) => t.id == widget.at).firstOrNull;

  // A call or the list opens at its start: a call's command in full, then
  // its output. A running call read at its end stays at its end as its
  // output grows.
  void _placed() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scroll.hasClients) return;
      _scroll.jumpTo(0);
      final p = _scroll.position;
      _atEnd = p.maxScrollExtent - p.pixels < 24;
    });
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final tools = widget.tools;
    final running = tools.any((t) => t.result == null);
    if (running && _tick == null) {
      _tick = Timer.periodic(const Duration(seconds: 1), (_) => setState(() {}));
    } else if (!running) {
      _tick?.cancel();
      _tick = null;
    }
    final t = _call;
    final ground = widget.wide ? look.page : look.sheet;
    final head = t == null ? _listHead(look) : _callHead(look, t);
    final body = NotificationListener<ScrollNotification>(
      onNotification: (n) {
        if (n.depth == 0) _atEnd = n.metrics.maxScrollExtent - n.metrics.pixels < 24;
        return false;
      },
      child: CustomScrollView(
        // One for the list and one for each call: a scroll view kept from
        // one to the next misses the long press that selects in it.
        key: ValueKey(t?.id),
        controller: _scroll,
        slivers: t == null
            ? [
                SliverPadding(
                  padding: const EdgeInsets.fromLTRB(6, 0, 6, 12),
                  sliver: SliverList.list(children: [
                    for (final x in tools) _Line(x, waiting: widget.waiting(x), now: widget.now, open: () => widget.setAt(x.id)),
                  ]),
                ),
              ]
            : _parts(look, ground, t),
      ),
    );
    if (widget.wide) {
      return Semantics(
        label: 'Tool calls',
        explicitChildNodes: true,
        child: Container(
          decoration: BoxDecoration(color: ground, border: Border(left: BorderSide(color: look.rule, width: 0.5))),
          padding: EdgeInsets.only(top: 8 + MediaQuery.paddingOf(context).top),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [head, Expanded(child: body)]),
        ),
      );
    }
    return _over(look, head, body);
  }

  // A round button of the header's.
  // [turns]: the icon turned, in quarter turns (the calls before and after
  // as up and down, apart from the way back to the list).
  Widget _button(Look look, String icon, String label, VoidCallback? onTap, {double size = 16, int turns = 0}) => Semantics(
        button: true,
        enabled: onTap != null,
        label: label,
        excludeSemantics: true,
        onTap: onTap,
        child: Opacity(opacity: onTap == null ? 0.3 : 1, child: Reach(onTap: onTap, child: RotatedBox(quarterTurns: turns, child: LineIcon(icon, size: size, color: look.ink2)))),
      );

  Widget _listHead(Look look) {
    final tools = widget.tools;
    final failed = tools.where(failedOf).length;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 6, 4),
      child: Row(children: [
        Text(tools.length == 1 ? '1 tool' : toolsSaid(tools.length), style: look.text(size: TextSize.callout, weight: FontWeight.w600)),
        if (failed > 0) ...[const SizedBox(width: 8), Text('$failed failed', style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: look.del))],
        const Spacer(),
        CopyButton(text: runMarkdown(tools), label: 'Copy all the calls'),
        _button(look, 'close', 'Close', widget.close),
      ]),
    );
  }

  Widget _callHead(Look look, ToolItem t) {
    final tools = widget.tools;
    final i = tools.indexOf(t);
    final row = rowOf(t);
    final many = tools.length > 1;
    return Padding(
      padding: const EdgeInsets.fromLTRB(6, 0, 6, 4),
      child: Row(children: [
        if (many) _button(look, 'back', 'All ${tools.length} calls', () => widget.setAt(null), size: 20) else const SizedBox(width: 8),
        Expanded(
          child: Column(children: [
            Text(
              saidOf(t) ?? (row.kind == ToolKind.run ? (t.name.isEmpty ? 'Command' : t.name) : row.mono ? row.what : '${row.verb} ${row.what}'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: row.mono && saidOf(t) == null ? look.mono(size: TextSize.footnote, weight: FontWeight.w600) : look.text(size: TextSize.callout, weight: FontWeight.w600),
            ),
            const SizedBox(height: 2),
            Row(mainAxisSize: MainAxisSize.min, children: [
              Flexible(child: _Result(t, row: row, waiting: widget.waiting(t), now: widget.now)),
              if (many) Text(' · ${i + 1} of ${tools.length}', style: look.text(size: TextSize.footnote, color: look.ink3)),
            ]),
          ]),
        ),
        if (many) ...[
          _button(look, 'chevron', 'The call before', i == 0 ? null : () => widget.setAt(tools[i - 1].id), turns: 3),
          _button(look, 'chevron', 'The call after', i == tools.length - 1 ? null : () => widget.setAt(tools[i + 1].id), turns: 1),
        ],
        _button(look, 'close', 'Close', widget.close),
      ]),
    );
  }

  // A part of an opened call: a heading with Copy, scrolling with it, left
  // out of what is selected; under it, its text, selectable.
  Widget _part(Look look, Color ground, String title, {bool first = false, String? note, String? copy, VoidCallback? full, Key? key, required Widget child}) => SliverMainAxisGroup(slivers: [
        SliverToBoxAdapter(
          child: Container(
            constraints: const BoxConstraints(minHeight: 36),
            padding: const EdgeInsets.symmetric(horizontal: 16),
            decoration: BoxDecoration(color: ground, border: first ? null : Border(top: BorderSide(color: look.rule, width: 0.5))),
            child: Row(children: [
              Text(title, style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: look.ink2)),
              const SizedBox(width: 8),
              Expanded(child: note == null ? const SizedBox() : Text(note, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink3))),
              if (full != null) _TextButton('Full screen', full),
              if (copy != null) CopyButton(text: copy, label: 'Copy the ${title.toLowerCase()}'),
            ]),
          ),
        ),
        SliverToBoxAdapter(child: Padding(key: key, padding: const EdgeInsets.fromLTRB(16, 0, 16, 12), child: Selectable(child: child))),
      ]);

  List<Widget> _parts(Look look, Color ground, ToolItem t) {
    final r = t.result;
    final row = rowOf(t);
    final command = row.kind == ToolKind.run ? commandOf(t) : null;
    final diff = r?.diff != null && !r!.isError ? r.diff : null;
    final lines = outputLines(r?.text ?? t.progress ?? '');
    final shown = lines.length > _shownLines ? ['…', ...lines.sublist(lines.length - _shownLines)] : lines;
    final a = argsOf(t);
    final cwd = a['cwd'] is String ? a['cwd'] as String : a['workdir'] is String ? a['workdir'] as String : null;
    final pre = look.mono(size: TextSize.footnote, color: look.ink2).copyWith(height: 1.55);
    final waiting = widget.waiting(t);
    final output = Text.rich(TextSpan(children: [
      for (final (i, l) in shown.indexed)
        TextSpan(
          text: '${l.isEmpty ? ' ' : l}${i < shown.length - 1 ? '\n' : ''}',
          style: TextStyle(color: (r?.isError == true && command == null) || _failing.hasMatch(l.trim()) ? look.del : _passing.hasMatch(l.trim()) ? look.add : look.ink2),
        ),
    ]), style: pre);
    final details = <(String, Widget)>[
      ('Tool', Text(t.name.isEmpty ? 'tool' : t.name, style: look.mono(size: TextSize.footnote))),
      if (r?.exitCode != null) ('Exit code', Text('${r!.exitCode}', style: look.text(size: TextSize.footnote, color: r.exitCode != 0 ? look.del : look.ink))),
      if (r?.durationMs != null && r!.durationMs! >= 1000) ('Took', Text(took(r.durationMs!), style: look.text(size: TextSize.footnote))),
      ('Started', Text(clockOf(context, t.at, widget.now()), style: look.text(size: TextSize.footnote))),
      ('State', Text(waiting ? 'waiting for you' : r == null ? 'running' : r.isError ? 'failed' : 'done', style: look.text(size: TextSize.footnote))),
    ];
    return [
      if (command != null)
        _part(look, ground, 'Command', first: true, note: cwd, copy: command, child: Text(command, style: pre.copyWith(color: look.ink)))
      else if (diff != null)
        _part(look, ground, 'Changes', first: true, child: _Diff(diff, style: pre))
      else
        _part(look, ground, 'Arguments', first: true, copy: argsText(t), child: Text(argsText(t), style: pre)),
      if (diff == null)
        _part(
          look,
          ground,
          r != null ? 'Output' : 'Output so far',
          note: lines.isEmpty ? null : '${lines.length} ${lines.length == 1 ? 'line' : 'lines'}',
          copy: lines.isEmpty ? null : outputText(t),
          full: !_long(lines)
              ? null
              : () {
                  final end = ScrollController();
                  final title = r != null ? 'Output' : 'Output so far';
                  FullScreen.open(context, look, Selectable(child: output), title: title, wraps: true, controller: end, actions: [CopyButton(text: outputText(t), label: 'Copy the output')]);
                  // It opens at the output's end.
                  WidgetsBinding.instance.addPostFrameCallback((_) {
                    if (end.hasClients) end.jumpTo(end.position.maxScrollExtent);
                  });
                },
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            if (lines.isEmpty)
              Text(r != null ? 'No output.' : 'Nothing yet.', style: look.text(size: TextSize.footnote, color: look.ink3))
            else
              output,
            if (r != null && r.images.isNotEmpty)
              Padding(padding: const EdgeInsets.only(top: 8), child: Align(alignment: Alignment.centerLeft, child: Thumbs(images: [for (final i in r.images) widget.image(i.key)]))),
          ]),
        ),
      _part(
        look,
        ground,
        'Details',
        child: Table(
          columnWidths: const {0: IntrinsicColumnWidth(), 1: FlexColumnWidth()},
          defaultVerticalAlignment: TableCellVerticalAlignment.baseline,
          textBaseline: TextBaseline.alphabetic,
          children: [
            for (final (k, v) in details)
              TableRow(children: [
                Padding(padding: const EdgeInsets.only(right: 16, bottom: 4), child: Text(k, style: look.text(size: TextSize.footnote, color: look.ink3))),
                Padding(padding: const EdgeInsets.only(bottom: 4), child: v),
              ]),
          ],
        ),
      ),
      // Room to scroll a short output's end to the bottom.
      SliverToBoxAdapter(child: SizedBox(height: widget.wide ? 16 : 8)),
    ];
  }

  // Over the chat from the bottom: a little over half the screen, or all of
  // it. The handle switches; a finger drags the top up for all of it, down
  // for half, or from half, away. A tap on the scrim closes it.
  Widget _over(Look look, Widget head, Widget body) {
    final media = MediaQuery.of(context);
    final height = _full ? media.size.height - math.max(12, media.padding.top) : media.size.height * 0.55;
    void moved(DragUpdateDetails d) => setState(() => _dy = (_dy ?? 0) + (d.primaryDelta ?? 0));
    void let() {
      final dy = _dy ?? 0;
      setState(() {
        _dy = null;
        if (dy < -30) {
          _full = true;
        } else if (dy > 60) {
          if (_full) {
            _full = false;
          } else {
            widget.close();
          }
        }
      });
    }

    return BlockSemantics(
      child: Stack(children: [
        Positioned.fill(child: GestureDetector(excludeFromSemantics: true, onTap: widget.close, child: ColoredBox(color: look.scrim))),
        Align(
          alignment: Alignment.bottomCenter,
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: sheetMaxWidth),
            child: Semantics(
              scopesRoute: true,
              namesRoute: true,
              label: 'Tool calls',
              explicitChildNodes: true,
              child: AnimatedContainer(
                duration: _dy != null || media.disableAnimations ? Duration.zero : const Duration(milliseconds: 200),
                curve: Curves.easeOut,
                height: height,
                transform: Matrix4.translationValues(0, math.max(0, _dy ?? 0), 0),
                clipBehavior: Clip.antiAlias,
                decoration: BoxDecoration(
                  color: look.sheet,
                  borderRadius: const BorderRadius.vertical(top: Radius.circular(22)),
                  boxShadow: const [BoxShadow(color: Color(0x24000000), offset: Offset(0, -10), blurRadius: 40)],
                ),
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  GestureDetector(
                    onVerticalDragStart: (_) => setState(() => _dy = 0),
                    onVerticalDragUpdate: moved,
                    onVerticalDragEnd: (_) => let(),
                    onVerticalDragCancel: let,
                    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                      Semantics(
                        button: true,
                        label: _full ? 'Half height' : 'Full height',
                        excludeSemantics: true,
                        onTap: () => setState(() => _full = !_full),
                        child: GestureDetector(
                          behavior: HitTestBehavior.opaque,
                          onTap: () => setState(() => _full = !_full),
                          child: Padding(
                            padding: const EdgeInsets.only(top: 8, bottom: 6),
                            child: Center(child: Container(width: 36, height: 4, decoration: BoxDecoration(color: look.wash2, borderRadius: BorderRadius.circular(2)))),
                          ),
                        ),
                      ),
                      head,
                    ]),
                  ),
                  Expanded(child: body),
                  SizedBox(height: media.padding.bottom),
                ]),
              ),
            ),
          ),
        ),
      ]),
    );
  }
}

// A call on the run's list: its kind's mark, what it did, and how it went.
class _Line extends StatelessWidget {
  const _Line(this.t, {required this.waiting, required this.now, required this.open});
  final ToolItem t;
  final bool waiting;
  final int Function() now;
  final VoidCallback open;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final row = rowOf(t);
    final said = saidOf(t);
    final what = row.mono
        ? Text.rich(
            TextSpan(children: [
              if (row.verb != null && row.kind == ToolKind.other) TextSpan(text: '${row.verb} ', style: const TextStyle(fontWeight: FontWeight.w600)),
              TextSpan(text: row.what),
            ]),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: look.mono(size: TextSize.footnote),
          )
        : Text.rich(
            TextSpan(children: [TextSpan(text: '${row.verb} '), TextSpan(text: row.what, style: look.mono(size: TextSize.footnote))]),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: look.text(size: TextSize.footnote),
          );
    return Semantics(
      button: true,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: open,
        child: Container(
          constraints: const BoxConstraints(minHeight: 44),
          padding: const EdgeInsets.symmetric(horizontal: 10),
          child: Row(children: [
            LineIcon(_icons[row.kind]!, size: 16, color: row.failed ? look.del : look.ink3),
            const SizedBox(width: 10),
            Expanded(
              child: said == null
                  ? what
                  : Padding(
                      padding: const EdgeInsets.symmetric(vertical: 6),
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text(said, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote)),
                        DefaultTextStyle.merge(style: TextStyle(color: look.ink3), child: what),
                      ]),
                    ),
            ),
            const SizedBox(width: 10),
            _Result(t, row: row, waiting: waiting, now: now),
          ]),
        ),
      ),
    );
  }
}

// How a call went: its result, its time while it runs, or that pi's
// question holds it up.
class _Result extends StatelessWidget {
  const _Result(this.t, {required this.row, required this.waiting, required this.now});
  final ToolItem t;
  final ToolRow row;
  final bool waiting;
  final int Function() now;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final style = look.text(size: TextSize.footnote, color: look.ink3).copyWith(fontFeatures: const [FontFeature.tabularFigures()]);
    if (waiting) return Text('Waiting for you', style: style.copyWith(color: look.asks, fontWeight: FontWeight.w600));
    if (t.result == null) {
      final ms = now() - t.at;
      return Text(ms >= 1000 ? took(ms) : 'running', style: style);
    }
    return Text.rich(
      TextSpan(children: [
        if (row.adds != null) ...[
          TextSpan(text: '+${row.adds}', style: TextStyle(color: look.add)),
          const TextSpan(text: ' '),
          TextSpan(text: '−${row.dels}', style: TextStyle(color: look.del)),
          if (row.result.isNotEmpty) const TextSpan(text: ' · '),
        ],
        TextSpan(text: row.result),
      ]),
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: row.failed ? style.copyWith(color: look.del, fontWeight: FontWeight.w600) : style,
    );
  }
}

// An edit's changes: its lines added and removed on their washes, the lines
// around them plain.
class _Diff extends StatelessWidget {
  const _Diff(this.diff, {required this.style});
  final String diff;
  final TextStyle style;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      for (final l in diffLines(diff))
        Container(
          color: switch (l.kind) { 'add' => look.addWash, 'del' => look.delWash, _ => null },
          padding: const EdgeInsets.symmetric(horizontal: 4),
          child: Text(l.text.isEmpty ? ' ' : l.text, style: style.copyWith(color: switch (l.kind) { 'add' => look.add, 'del' => look.del, 'hunk' => look.ink3, _ => look.ink2 })),
        ),
    ]);
  }
}

// Output long enough to want the whole screen: more lines, or more text,
// than the sheet shows at half height.
bool _long(List<String> lines) => lines.length > 12 || lines.join('\n').length > 1000;

// A word in the size of Copy, as a button, left out of a selection.
class _TextButton extends StatelessWidget {
  const _TextButton(this.label, this.onTap);
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return SelectionContainer.disabled(
      child: Semantics(
        button: true,
        label: label,
        excludeSemantics: true,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: onTap,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 32),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 8),
              child: Text(label, style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.ink3)),
            ),
          ),
        ),
      ),
    );
  }
}
