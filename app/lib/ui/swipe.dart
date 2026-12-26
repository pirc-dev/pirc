// A sideways swipe in a chat on a phone, as the web page's (swipe.ts): to
// the next session in its group, in the list's order, or the one before,
// the chat following the finger with the other peeking in; right from the
// first, back to the list. What scrolls sideways (a wide code block or
// table) takes a swipe that starts on it, being deeper in the gesture
// arena; so does the edge's way back on iOS.
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';

import '../core/names.dart';
import '../core/view.dart';
import 'look.dart';

// The list's groups as it last drew them, each its sessions' ids in order:
// the list stays under the chat on a phone.
List<List<String>> listGroups = const [];

List<String> groupOf(String id) => listGroups.firstWhere((g) => g.contains(id), orElse: () => const []);

// Up to max dots for n places, and which is lit for place i.
({int count, int lit}) dotsOf(int n, int i, {int max = 7}) => n <= max ? (count: n, lit: i) : (count: max, lit: (i * (max - 1) / (n - 1)).round());

// Whether a swipe let go at dx, moving at v px/s, goes on.
bool swipeCommits(double dx, double v, double width) {
  if (dx.abs() > width * 0.3) return true;
  return v.abs() > 500 && v.sign == dx.sign && dx.abs() > 30;
}

// Where the chat a pager shows is in its group, for the dots under its
// title; none outside a pager.
class ChatPlace extends InheritedWidget {
  const ChatPlace({super.key, required this.at, required this.count, required super.child});
  final int at;
  final int count;

  static ChatPlace? maybeOf(BuildContext context) => context.dependOnInheritedWidgetOfExactType<ChatPlace>();

  @override
  bool updateShouldNotify(ChatPlace old) => old.at != at || old.count != count;
}

// The dots under the title: where this session is in its group.
class GroupDots extends StatelessWidget {
  const GroupDots({super.key});

  @override
  Widget build(BuildContext context) {
    final place = ChatPlace.maybeOf(context);
    if (place == null || place.count < 2 || place.at < 0) return const SizedBox.shrink();
    final look = Look.of(context);
    final d = dotsOf(place.count, place.at);
    return Semantics(
      container: true,
      label: '${place.at + 1} of ${place.count} in this group',
      child: Padding(
        padding: const EdgeInsets.only(top: 4),
        child: Row(mainAxisSize: MainAxisSize.min, spacing: 5, children: [
          for (var i = 0; i < d.count; i++)
            Container(width: 5, height: 5, decoration: BoxDecoration(shape: BoxShape.circle, color: i == d.lit ? look.ink : look.ink3.withValues(alpha: 0.4))),
        ]),
      ),
    );
  }
}

// The chats of a group, one at a time, a swipe moving between them.
class ChatPager extends StatefulWidget {
  const ChatPager({super.key, required this.first, required this.chat, required this.session, this.shown, this.back});

  final String first;
  final Widget Function(String id) chat;
  // For what peeks in beside the chat.
  final SessionView? Function(String id) session;
  // Told of each chat a swipe brings in.
  final void Function(String id)? shown;
  // Right from the first; else the route is popped.
  final VoidCallback? back;

  @override
  State<ChatPager> createState() => _ChatPagerState();
}

class _ChatPagerState extends State<ChatPager> with SingleTickerProviderStateMixin {
  late String _id = widget.first;
  double _dx = 0;
  late final _settle = AnimationController(vsync: this, duration: const Duration(milliseconds: 180));
  Animation<double>? _to;

  String? _beside(int way) {
    final g = groupOf(_id);
    final i = g.indexOf(_id);
    if (i < 0 || i + way < 0 || i + way >= g.length) return null;
    return g[i + way];
  }

  @override
  void initState() {
    super.initState();
    _settle.addListener(() {
      if (_to != null) setState(() => _dx = _to!.value);
    });
  }

  @override
  void dispose() {
    _settle.dispose();
    super.dispose();
  }

  void _slide(double to, {VoidCallback? then}) {
    if (MediaQuery.disableAnimationsOf(context)) {
      setState(() => _dx = to);
      then?.call();
      return;
    }
    _to = Tween(begin: _dx, end: to).animate(CurvedAnimation(parent: _settle, curve: Curves.easeOut));
    _settle.forward(from: 0).then((_) {
      _to = null;
      then?.call();
    });
  }

  void _end(double v, double width) {
    final way = _dx < 0 ? 1 : -1;
    final to = _beside(way);
    final can = way == -1 || to != null;
    if (!can || !swipeCommits(_dx, v, width)) return _slide(0);
    _slide(-way * width, then: () {
      if (!mounted) return;
      if (to == null) {
        _dx = 0;
        widget.back != null ? widget.back!() : Navigator.of(context).maybePop();
        return;
      }
      setState(() {
        _id = to;
        // The next comes in from where the finger left.
        _dx = way * width * 0.3;
      });
      widget.shown?.call(to);
      _slide(0);
    });
  }

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(builder: (context, box) {
      final width = box.maxWidth;
      final peekId = _dx < 0 ? _beside(1) : _dx > 0 ? _beside(-1) : null;
      return GestureDetector(
        behavior: HitTestBehavior.translucent,
        onHorizontalDragStart: (_) => _settle.stop(),
        onHorizontalDragUpdate: (d) => setState(() {
          // Past the last there is nothing: the chat gives a little.
          final stuck = _dx + d.delta.dx < 0 && _beside(1) == null;
          _dx = stuck ? math.max(-width * 0.2, _dx + d.delta.dx / 3) : _dx + d.delta.dx;
        }),
        onHorizontalDragEnd: (d) => _end(d.primaryVelocity ?? 0, width),
        onHorizontalDragCancel: () => _slide(0),
        child: Stack(children: [
          if (_dx != 0)
            Positioned.fill(
              child: Transform.translate(
                offset: Offset(_dx < 0 ? width + _dx : _dx - width, 0),
                child: _Peek(session: peekId == null ? null : widget.session(peekId)),
              ),
            ),
          Transform.translate(
            offset: Offset(_dx, 0),
            child: DecoratedBox(
              decoration: BoxDecoration(boxShadow: _dx == 0 ? null : const [BoxShadow(color: Color(0x1F000000), blurRadius: 24)]),
              child: ChatPlace(at: groupOf(_id).indexOf(_id), count: groupOf(_id).length, child: KeyedSubtree(key: ValueKey(_id), child: widget.chat(_id))),
            ),
          ),
        ]),
      );
    });
  }
}

// What a swipe brings in: the session there, its title and its latest
// words; or, with none, the list it goes back to.
class _Peek extends StatelessWidget {
  const _Peek({this.session});
  final SessionView? session;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = session;
    final pad = MediaQuery.paddingOf(context);
    return ExcludeSemantics(
      child: ColoredBox(
        color: look.page,
        child: Padding(
          padding: EdgeInsets.fromLTRB(pad.left + 20, pad.top + 8, pad.right + 20, 0),
          child: s == null
              ? Align(alignment: Alignment.topLeft, child: Text('Sessions', style: look.text(size: TextSize.large, weight: FontWeight.w700)))
              : Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  Center(
                    child: Container(
                      padding: const EdgeInsets.fromLTRB(16, 6, 16, 8),
                      decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(22)),
                      child: Text(title(s), maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.callout, weight: FontWeight.w600)),
                    ),
                  ),
                  if (s.last case final last?)
                    Padding(
                      padding: const EdgeInsets.only(top: 20),
                      child: Text('${last.who == 'user' ? 'You: ' : ''}${last.text}', maxLines: 6, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.body, color: look.ink2, height: 1.4)),
                    ),
                ]),
        ),
      ),
    );
  }
}
