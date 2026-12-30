// Each agent's mark, monochrome, in one colour: pi's pixel P and i, Claude
// Code's burst, Codex's knot, Antigravity's arch, the paths the web draws
// (protocol/agents.json); an agent it does not know gets a prompt mark.
// Which agent a session runs is SessionView.agent; null is pi.
import 'package:flutter/widgets.dart';

import '../core/agents.dart';

// An unknown agent: a prompt, ">_", stroked on a 24 square.
const _prompt = 'M5 7l5 5-5 5M12 18h7';

// An agent with a colour of its own (core/agents.dart), as the web gives
// it: Claude Code's burst is Claude's orange, white on a tile of it, that
// colour beside a title. Others keep the ink tile and the text's colour.

/// The agent's own colour, or null for the ink tile.
Color? agentColour(String? agent) => switch (agentInfo(agent)?.colour) {
  final String c => Color(0xFF000000 | int.parse(c.substring(1), radix: 16)),
  null => null,
};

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
    final m = agentInfo(agent)?.mark;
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
