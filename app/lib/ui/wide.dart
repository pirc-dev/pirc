// Blocks wider than the chat's column (web/page/src/Wide.tsx): code, a
// tool call's output, tables. The column keeps a reading measure (640); on
// a wide screen each row of the chat spans the room beside it too, its
// words kept in the column (InColumn), and such a block grows into the room
// as far as its widest line needs, up to widest, centred on the column.
// What is still too wide scrolls sideways, and can open full screen.
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';

import 'adaptive.dart';
import 'look.dart';

const widest = 1152.0;

// The column's width, where the rows span more than it; none on a phone,
// and none within a block already in the column.
class Measure extends InheritedWidget {
  const Measure({super.key, required this.column, required super.child});
  final double? column;

  static double? of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<Measure>()?.column;

  @override
  bool updateShouldNotify(Measure old) => old.column != column;
}

// In the column, as wide as it: words, a message, a note. [loose] leaves its
// child its own width at the column's start (a button).
class InColumn extends StatelessWidget {
  const InColumn({super.key, required this.child, this.loose = false});
  final Widget child;
  final bool loose;

  @override
  Widget build(BuildContext context) {
    final column = Measure.of(context);
    final inner = loose ? Align(alignment: Alignment.centerLeft, child: child) : child;
    if (column == null) return inner;
    return Measure(
      column: null,
      child: Align(alignment: Alignment.topCenter, child: SizedBox(width: column, child: inner)),
    );
  }
}

// A block that grows beside the column as far as what scrolls sideways in
// it needs; [builder] is told whether something still does, to offer full
// screen.
class WideBlock extends StatefulWidget {
  const WideBlock({super.key, required this.builder});
  final Widget Function(BuildContext context, bool wide) builder;

  @override
  State<WideBlock> createState() => _WideBlockState();
}

class _WideBlockState extends State<WideBlock> {
  // How much wider than the column each sideways scroll in it needs the
  // block to be, by its scrollable: what it overflowed by, with the growth
  // it was laid out with.
  final _need = <Object, double>{};
  var _extra = 0.0;
  // As laid out last.
  var _laid = 0.0;
  var _room = 0.0;
  var _base = 0.0;

  double get _wanted => _need.values.fold(0.0, math.max);

  bool _measured(ScrollMetricsNotification n) {
    if (n.metrics.axis != Axis.horizontal) return false;
    final need = n.metrics.maxScrollExtent + _laid;
    if (_need[n.context] == need) return false;
    _need[n.context] = need;
    final extra = math.min(_wanted, math.max(0.0, _room - _base));
    setState(() => _extra = extra);
    return false;
  }

  @override
  Widget build(BuildContext context) {
    final column = Measure.of(context);
    return LayoutBuilder(builder: (context, c) {
      _room = math.min(c.maxWidth, widest);
      _base = math.min(column ?? c.maxWidth, c.maxWidth);
      final extra = _laid = math.min(math.max(_extra, math.min(_wanted, _room - _base)), math.max(0.0, _room - _base));
      return NotificationListener<ScrollMetricsNotification>(
        onNotification: _measured,
        child: Measure(
          column: null,
          child: Align(
            alignment: Alignment.topCenter,
            // Still too wide once grown: full screen is offered.
            child: SizedBox(width: _base + extra, child: widget.builder(context, _wanted > extra + 1)),
          ),
        ),
      );
    });
  }
}

// "Full screen", under a table or by a block's heading.
class FullScreenButton extends StatelessWidget {
  const FullScreenButton({super.key, required this.open, this.small = false});
  final VoidCallback open;
  // By a heading, in its size.
  final bool small;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final color = small ? look.ink2 : look.ink;
    return Semantics(
      button: true,
      label: 'Full screen',
      excludeSemantics: true,
      onTap: open,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: open,
        child: ConstrainedBox(
          constraints: BoxConstraints(minHeight: small ? 32 : 32, minWidth: 44),
          child: Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
            Icon(CupertinoIcons.arrow_up_left_arrow_down_right, size: small ? 13 : 15, color: color),
            Text('Full screen', style: look.text(size: small ? TextSize.footnote : TextSize.callout, weight: small ? FontWeight.w500 : FontWeight.w400, color: color)),
          ]),
        ),
      ),
    );
  }
}

// A block on a page of its own; turned sideways, the phone shows more. Its
// [title] (a file's path, a tool's name) in the bar when the phone is not
// upright.
class FullScreen extends StatelessWidget {
  const FullScreen({super.key, required this.look, required this.child, this.title, this.wraps = false, this.actions = const [], this.controller});
  final Look look;
  final Widget child;
  final String? title;
  // Text that wraps needs no hint to turn the phone, and shows its title.
  final bool wraps;
  // In the bar, before Close.
  final List<Widget> actions;
  final ScrollController? controller;

  static void open(BuildContext context, Look look, Widget child, {String? title, bool wraps = false, List<Widget> actions = const [], ScrollController? controller}) =>
      Navigator.of(context).push(pageRoute<void>(fullscreenDialog: true, builder: (_) => FullScreen(look: look, title: title, wraps: wraps, actions: actions, controller: controller, child: child)));

  @override
  Widget build(BuildContext context) {
    final media = MediaQuery.of(context);
    final portrait = media.orientation == Orientation.portrait;
    return CupertinoPageScaffold(
      backgroundColor: look.page,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Container(
          padding: EdgeInsets.only(top: media.padding.top, left: media.padding.left + 20, right: media.padding.right + 8),
          decoration: BoxDecoration(border: Border(bottom: BorderSide(color: look.rule))),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 52),
            child: Row(children: [
              if (portrait && !wraps) ...[
                Transform.rotate(
                  angle: -0.52,
                  child: Container(width: 18, height: 26, decoration: BoxDecoration(borderRadius: BorderRadius.circular(4), border: Border.all(color: look.ink2, width: 1.3))),
                ),
                const SizedBox(width: 10),
                Expanded(child: Text('Turn the phone sideways to see more', style: look.text(size: TextSize.footnote, color: look.ink2))),
              ] else
                Expanded(child: Text(title ?? '', style: look.mono(size: TextSize.footnote, color: look.ink2), maxLines: 1, overflow: TextOverflow.ellipsis)),
              ...actions,
              Semantics(
                button: true,
                label: 'Close',
                excludeSemantics: true,
                onTap: () => Navigator.of(context).maybePop(),
                child: GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onTap: () => Navigator.of(context).maybePop(),
                  child: Container(
                    width: 44,
                    height: 44,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(color: look.wash, shape: BoxShape.circle),
                    child: Icon(CupertinoIcons.xmark, size: 18, color: look.ink),
                  ),
                ),
              ),
            ]),
          ),
        ),
        Expanded(
          child: SingleChildScrollView(
            controller: controller,
            padding: EdgeInsets.fromLTRB(media.padding.left + 20, 20, media.padding.right + 20, media.padding.bottom + 20),
            child: child,
          ),
        ),
      ]),
    );
  }
}
