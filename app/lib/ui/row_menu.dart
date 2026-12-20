// What can be done to a session from the list, without opening its chat
// (web/page/src/RowMenu.tsx): a short menu of its row, held, right-clicked,
// or from a screen reader's actions, and swipes. Each is a shortcut: the
// chat's own menu (actions.dart) has all of them but the read mark.
import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';

import '../core/view.dart';
import 'actions.dart' show hides, mutes, pins, takes;
import 'agent_mark.dart';
import 'look.dart';

enum RowAct { read, unread, mute, unmute, pin, unpin, up, down, hide, unhide, rename, launch, abort, stop }

typedef RowItem = ({RowAct act, String label, bool danger, bool disabled});

// The menu of a session: its read mark, its notifications muted or not,
// pinning and hiding, Rename, a new agent beside it where its machine can
// open one, and stopping its turn or quitting pi. Among the pinned
// (moves), moving it up or down.
List<RowItem> rowItems(SessionView s, {required bool news, required bool launches, ({bool up, bool down})? moves}) {
  final busy = s.working || s.compacting;
  return [
    if (news)
      (act: RowAct.read, label: 'Mark as read', danger: false, disabled: false)
    // Working, it has nothing to read yet.
    else if (s.last != null && !busy)
      (act: RowAct.unread, label: 'Mark as unread', danger: false, disabled: false),
    // Muted on every device (session.proto, SetMuted), where pi takes it.
    if (mutes(s))
      s.notificationsMuted == true
          ? (act: RowAct.unmute, label: 'Unmute notifications', danger: false, disabled: false)
          : (act: RowAct.mute, label: 'Mute notifications', danger: false, disabled: false),
    // Pinned and hidden on every device (session.proto, SetPinned and
    // SetHidden), where the agent takes them.
    if (pins(s))
      s.pinned != null
          ? (act: RowAct.unpin, label: 'Unpin', danger: false, disabled: false)
          : (act: RowAct.pin, label: 'Pin', danger: false, disabled: false),
    if (moves?.up ?? false) (act: RowAct.up, label: 'Move up', danger: false, disabled: false),
    if (moves?.down ?? false) (act: RowAct.down, label: 'Move down', danger: false, disabled: false),
    if (hides(s))
      s.hidden == true
          ? (act: RowAct.unhide, label: 'Show in the list', danger: false, disabled: false)
          : (act: RowAct.hide, label: 'Hide', danger: false, disabled: false),
    (act: RowAct.rename, label: 'Rename…', danger: false, disabled: false),
    if (s.launcher != null && launches) (act: RowAct.launch, label: 'New agent beside it…', danger: false, disabled: false),
    if (busy) (act: RowAct.abort, label: 'Stop turn', danger: false, disabled: false),
    if (takes(s, 'stop')) (act: RowAct.stop, label: busy ? 'Quit ${agentNameOf(s.agent, s.agentName)}: stop the turn first' : 'Quit ${agentNameOf(s.agent, s.agentName)}…', danger: true, disabled: busy),
  ];
}

typedef SwipeAction = ({String label, Color color, Color ink, VoidCallback go});

// A row that swipes, as a mail app's: towards the end, its [leading] action
// shows, and a swipe past half the row does it; towards the start, its
// [trailing] actions show, to be tapped, never done by the swipe alone. One
// row is open at a time; a tap on an open row, or a scroll, closes it.
class RowSwipe extends StatefulWidget {
  const RowSwipe({super.key, required this.child, this.leading, this.trailing = const []});
  final Widget child;
  final SwipeAction? leading;
  final List<SwipeAction> trailing;

  @override
  State<RowSwipe> createState() => _RowSwipeState();
}

// The row open now, if any.
final _open = ValueNotifier<_RowSwipeState?>(null);

class _RowSwipeState extends State<RowSwipe> with SingleTickerProviderStateMixin {
  static const _button = 80.0;
  late final _dx = AnimationController.unbounded(vsync: this);
  var _width = 0.0;
  var _past = false;
  ScrollPosition? _scroll;

  @override
  void initState() {
    super.initState();
    _open.addListener(_others);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _scroll?.isScrollingNotifier.removeListener(_scrolled);
    _scroll = Scrollable.maybeOf(context)?.position;
    _scroll?.isScrollingNotifier.addListener(_scrolled);
  }

  @override
  void dispose() {
    _open.removeListener(_others);
    _scroll?.isScrollingNotifier.removeListener(_scrolled);
    if (_open.value == this) _open.value = null;
    _dx.dispose();
    super.dispose();
  }

  void _others() {
    if (_open.value != this && _dx.value != 0) _settle(0);
  }

  void _scrolled() {
    if (_scroll?.isScrollingNotifier.value == true && _dx.value != 0) close();
  }

  void close() {
    if (_open.value == this) _open.value = null;
    _settle(0);
  }

  void _settle(double to) => _dx.animateTo(to, duration: const Duration(milliseconds: 220), curve: Curves.easeOutCubic);

  double get _trailingWidth => widget.trailing.length * _button;

  void _update(DragUpdateDetails d) {
    var x = _dx.value + d.delta.dx;
    if (widget.leading == null) x = x.clamp(-double.infinity, 0);
    if (widget.trailing.isEmpty) x = x.clamp(0, double.infinity);
    // Past its buttons, the row resists.
    if (x < -_trailingWidth) x = -_trailingWidth + (x + _trailingWidth) * 0.3;
    _dx.value = x;
    final past = x > _width / 2;
    if (past != _past) {
      _past = past;
      HapticFeedback.selectionClick();
    }
  }

  void _end(DragEndDetails d) {
    final x = _dx.value;
    final v = d.primaryVelocity ?? 0;
    if (_past) {
      _past = false;
      widget.leading!.go();
      return close();
    }
    if (x > 40 || v > 600 && x > 0) {
      _open.value = this;
      return _settle(_button);
    }
    if (x < -40 || v < -600 && x < 0) {
      _open.value = this;
      return _settle(-_trailingWidth);
    }
    close();
  }

  Widget _action(SwipeAction a, double width) => GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: () {
          close();
          a.go();
        },
        child: Container(
          width: width,
          color: a.color,
          alignment: Alignment.center,
          padding: const EdgeInsets.symmetric(horizontal: 6),
          child: Text(a.label, maxLines: 2, textAlign: TextAlign.center, overflow: TextOverflow.clip, style: Look.of(context).text(size: TextSize.callout, weight: FontWeight.w600, color: a.ink)),
        ),
      );

  @override
  Widget build(BuildContext context) => LayoutBuilder(builder: (context, box) {
        _width = box.maxWidth;
        return GestureDetector(
          onHorizontalDragUpdate: _update,
          onHorizontalDragEnd: _end,
          onHorizontalDragCancel: close,
          child: AnimatedBuilder(
            animation: _dx,
            builder: (context, child) {
              final x = _dx.value;
              return Stack(children: [
                // The actions under the row are for a finger: a screen
                // reader has the row's own (sessions_screen.dart).
                if (x > 0 && widget.leading != null)
                  Positioned(left: 0, top: 0, bottom: 0, width: x, child: ExcludeSemantics(child: _action(widget.leading!, x))),
                if (x < 0)
                  Positioned(
                    right: 0,
                    top: 0,
                    bottom: 0,
                    width: -x,
                    child: ExcludeSemantics(child: Row(children: [for (final a in widget.trailing) _action(a, -x / widget.trailing.length)])),
                  ),
                Transform.translate(
                  offset: Offset(x, 0),
                  // Open, a tap on the row closes it rather than opening it.
                  child: GestureDetector(behavior: HitTestBehavior.opaque, onTap: x == 0 ? null : close, child: AbsorbPointer(absorbing: x != 0, child: child)),
                ),
              ]);
            },
            child: widget.child,
          ),
        );
      });
}
