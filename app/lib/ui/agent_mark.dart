// Each agent's mark, monochrome, in one colour: pi's pixel P and i, Claude
// Code's burst, Codex's knot, Antigravity's arch, the paths the web draws
// (web/page/src/agents.tsx); an agent it does not know gets a prompt mark.
// Which agent a session runs is SessionView.agent; null is pi.
import 'package:flutter/widgets.dart';

const _marks = <String, ({double w, double h, String d, bool crisp})>{
  'pi': (w: 4.0, h: 4.0, d: 'M0 0h3v1H0zM0 1h1v3H0zM2 1h1v1H2zM1 2h1v1H1zM3 2h1v2H3z', crisp: true),
  'claude-code': (w: 100.0, h: 100.0, d: 'm19.6 66.5 19.7-11 .3-1-.3-.5h-1l-3.3-.2-11.2-.3L14 53l-9.5-.5-2.4-.5L0 49l.2-1.5 2-1.3 2.9.2 6.3.5 9.5.6 6.9.4L38 49.1h1.6l.2-.7-.5-.4-.4-.4L29 41l-10.6-7-5.6-4.1-3-2-1.5-2-.6-4.2 2.7-3 3.7.3.9.2 3.7 2.9 8 6.1L37 36l1.5 1.2.6-.4.1-.3-.7-1.1L33 25l-6-10.4-2.7-4.3-.7-2.6c-.3-1-.4-2-.4-3l3-4.2L28 0l4.2.6L33.8 2l2.6 6 4.1 9.3L47 29.9l2 3.8 1 3.4.3 1h.7v-.5l.5-7.2 1-8.7 1-11.2.3-3.2 1.6-3.8 3-2L61 2.6l2 2.9-.3 1.8-1.1 7.7L59 27.1l-1.5 8.2h.9l1-1.1 4.1-5.4 6.9-8.6 3-3.5L77 13l2.3-1.8h4.3l3.1 4.7-1.4 4.9-4.4 5.6-3.7 4.7-5.3 7.1-3.2 5.7.3.4h.7l12-2.6 6.4-1.1 7.6-1.3 3.5 1.6.4 1.6-1.4 3.4-8.2 2-9.6 2-14.3 3.3-.2.1.2.3 6.4.6 2.8.2h6.8l12.6 1 3.3 2 1.9 2.7-.3 2-5.1 2.6-6.8-1.6-16-3.8-5.4-1.3h-.8v.4l4.6 4.5 8.3 7.5L89 80.1l.5 2.4-1.3 2-1.4-.2-9.2-7-3.6-3-8-6.8h-.5v.7l1.8 2.7 9.8 14.7.5 4.5-.7 1.4-2.6 1-2.7-.6-5.8-8-6-9-4.7-8.2-.5.4-2.9 30.2-1.3 1.5-3 1.2-2.5-2-1.4-3 1.4-6.2 1.6-8 1.3-6.4 1.2-7.9.7-2.6v-.2H49L43 72l-9 12.3-7.2 7.6-1.7.7-3-1.5.3-2.8L24 86l10-12.8 6-7.9 4-4.6-.1-.5h-.3L17.2 77.4l-4.7.6-2-2 .2-3 1-1 8-5.5Z', crisp: false),
  'codex': (w: 48.0, h: 48.0, d: 'M18.41,17.316 L18.41,12.796 C18.41,12.416 18.554,12.13 18.886,11.94 L27.972,6.708 C29.21,5.994 30.684,5.662 32.206,5.662 C37.914,5.662 41.53,10.086 41.53,14.794 C41.53,15.128 41.53,15.508 41.482,15.888 L32.062,10.37 C31.5397542,10.0375415 30.8722458,10.0375415 30.35,10.37 L18.41,17.316 L18.41,17.316 Z M39.628,34.916 L39.628,24.12 C39.628,23.454 39.342,22.98 38.77,22.646 L26.83,15.7 L30.73,13.464 C31.0188733,13.2739334 31.3931267,13.2739334 31.682,13.464 L40.768,18.698 C43.386,20.218 45.146,23.454 45.146,26.594 C45.146,30.21 43.006,33.54 39.626,34.92 L39.628,34.916 Z M15.604,25.406 L11.704,23.122 C11.37,22.932 11.226,22.646 11.226,22.266 L11.226,11.798 C11.226,6.708 15.126,2.854 20.408,2.854 C22.408,2.854 24.262,3.52 25.832,4.71 L16.46,10.134 C15.89,10.466 15.604,10.942 15.604,11.608 L15.604,25.404 L15.604,25.406 Z M24,30.256 L18.41,27.116 L18.41,20.456 L24,17.316 L29.59,20.456 L29.59,27.116 L24,30.256 Z M27.592,44.716 C25.592,44.716 23.738,44.052 22.168,42.862 L31.54,37.438 C32.11,37.106 32.396,36.63 32.396,35.964 L32.396,22.168 L36.344,24.452 C36.678,24.642 36.82,24.928 36.82,25.308 L36.82,35.774 C36.82,40.864 32.872,44.718 27.592,44.718 L27.592,44.716 Z M16.318,34.11 L7.23,28.876 C4.614,27.354 2.85394606,24.12 2.85394606,20.98 C2.84138414,17.3303634 5.04271676,14.0374609 8.42,12.654 L8.42,23.5 C8.42,24.166 8.706,24.642 9.276,24.976 L21.17,31.874 L17.27,34.11 C16.9812848,34.3005936 16.6067152,34.3005936 16.318,34.11 Z M15.794,41.91 C10.418,41.91 6.47,37.868 6.47,32.872 C6.47,32.492 6.518,32.112 6.564,31.732 L15.936,37.152 C16.508,37.486 17.078,37.486 17.648,37.152 L29.588,30.256 L29.588,34.776 C29.588,35.156 29.448,35.442 29.114,35.632 L20.028,40.864 C18.79,41.578 17.316,41.91 15.794,41.91 L15.794,41.91 Z M27.592,47.57 C33.2430671,47.5704567 38.1142662,43.5945819 39.246,38.058 C44.574,36.678 48,31.68 48,26.592 C48,23.262 46.574,20.028 44.004,17.696 C44.242,16.696 44.384,15.698 44.384,14.7 C44.384,7.898 38.866,2.806 32.492,2.806 C31.208,2.806 29.972,2.996 28.732,3.426 C26.5119959,1.24081719 23.5250149,0.0111371972 20.41,0 C14.7583195,0 9.8869063,3.97662306 8.756,9.514 C3.426,10.894 0,15.89 0,20.98 C0,24.312 1.426,27.546 3.996,29.876 C3.758,30.876 3.616,31.876 3.616,32.874 C3.616,39.676 9.134,44.766 15.508,44.766 C16.792,44.766 18.028,44.576 19.268,44.148 C21.4882591,46.3340282 24.476207,47.5638107 27.592,47.574 L27.592,47.57 Z', crisp: false),
  'agy': (w: 24.0, h: 24.0, d: 'M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z', crisp: false),
};

// An unknown agent: a prompt, ">_", stroked on a 24 square.
const _prompt = 'M5 7l5 5-5 5M12 18h7';

// An agent with a colour of its own, as the web gives it: Claude Code's
// burst is Claude's orange, white on a tile of it, that colour beside a
// title. Others keep the ink tile and the text's colour.
const _colours = <String, Color>{'claude-code': Color(0xFFD97757)};

/// The agent's own colour, or null for the ink tile.
Color? agentColour(String? agent) => _colours[agent];

/// What to call a session's agent.
String agentNameOf(String? agent, String? name) => (name != null && name.isNotEmpty) ? name : (agent ?? 'pi');

/// The agent's mark in [color], [size] square; none while it is not known.
class AgentMark extends StatelessWidget {
  const AgentMark(this.agent, {super.key, required this.color, this.size = 14});
  final String? agent;
  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) {
    final agent = this.agent;
    return agent == null ? SizedBox.square(dimension: size) : CustomPaint(size: Size.square(size), painter: _MarkPainter(agent, color));
  }
}

class _MarkPainter extends CustomPainter {
  _MarkPainter(this.agent, this.color);
  final String agent;
  final Color color;

  static final _paths = <String, Path>{};

  @override
  void paint(Canvas canvas, Size size) {
    final m = _marks[agent];
    final w = m?.w ?? 24.0, h = m?.h ?? 24.0;
    final path = _paths.putIfAbsent(m == null ? '' : agent, () => svgPath(m?.d ?? _prompt));
    final scale = size.width / (w > h ? w : h);
    canvas.save();
    canvas.translate((size.width - w * scale) / 2, (size.height - h * scale) / 2);
    canvas.scale(scale);
    final paint = Paint()
      ..color = color
      ..isAntiAlias = !(m?.crisp ?? false);
    if (m == null) {
      paint
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2.2
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round;
    }
    canvas.drawPath(path, paint);
    canvas.restore();
  }

  @override
  bool shouldRepaint(_MarkPainter old) => old.agent != agent || old.color != color;
}

/// An SVG path's data as a Path: M L H V C S Q T Z, absolute and relative,
/// as the marks use (no arcs).
Path svgPath(String d) {
  final tokens = RegExp(r'[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?').allMatches(d).map((m) => m.group(0)!).toList();
  final path = Path();
  var i = 0;
  var cmd = '';
  double x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0;
  var lastCubic = false;
  bool isCmd(String t) => RegExp(r'^[A-Za-z]$').hasMatch(t);
  double n() => double.parse(tokens[i++]);
  while (i < tokens.length) {
    if (isCmd(tokens[i])) cmd = tokens[i++];
    final rel = cmd == cmd.toLowerCase();
    final ox = rel ? x : 0.0, oy = rel ? y : 0.0;
    var cubic = false;
    switch (cmd.toUpperCase()) {
      case 'M':
        x = ox + n();
        y = oy + n();
        path.moveTo(x, y);
        sx = x;
        sy = y;
        // Numbers after a move are lines.
        cmd = rel ? 'l' : 'L';
      case 'L':
        x = ox + n();
        y = oy + n();
        path.lineTo(x, y);
      case 'H':
        x = ox + n();
        path.lineTo(x, y);
      case 'V':
        y = oy + n();
        path.lineTo(x, y);
      case 'C':
        final x1 = ox + n(), y1 = oy + n();
        cx = ox + n();
        cy = oy + n();
        x = ox + n();
        y = oy + n();
        path.cubicTo(x1, y1, cx, cy, x, y);
        cubic = true;
      case 'S':
        final x1 = lastCubic ? 2 * x - cx : x, y1 = lastCubic ? 2 * y - cy : y;
        cx = ox + n();
        cy = oy + n();
        x = ox + n();
        y = oy + n();
        path.cubicTo(x1, y1, cx, cy, x, y);
        cubic = true;
      case 'Q':
        final x1 = ox + n(), y1 = oy + n();
        x = ox + n();
        y = oy + n();
        path.quadraticBezierTo(x1, y1, x, y);
      case 'Z':
        path.close();
        x = sx;
        y = sy;
        if (i < tokens.length && !isCmd(tokens[i])) throw FormatException('a number after Z', d);
      default:
        throw FormatException('path command $cmd', d);
    }
    lastCubic = cubic;
  }
  return path;
}
