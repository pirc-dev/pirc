// The web page's few line icons (web/page/src/icons.tsx), drawn from the
// same paths on a 24 box, stroked 1.6 with round ends, in the text's
// colour: so the two apps show the same marks.
import 'package:flutter/widgets.dart';

const _paths = {
  'back': 'M15 5l-7 7 7 7',
  'chevron': 'M9 6l6 6-6 6',
  'plus': 'M12 5v14M5 12h14',
  'tool': 'M14.5 4a4.5 4.5 0 00-4.2 6.1l-5.6 5.6a2 2 0 002.8 2.8l5.6-5.6A4.5 4.5 0 0019.5 8.5l-2.6 2.6-2.6-.6-.6-2.6z',
  'think': 'M9.5 18h5M10.5 21h3M12 3a6 6 0 00-3.6 10.8c.6.5 1 1.2 1 2v.2h5.2v-.2c0-.8.4-1.5 1-2A6 6 0 0012 3z',
  'close': 'M6 6l12 12M18 6L6 18',
  'file': 'M14 3.5H7.5a2 2 0 00-2 2v13a2 2 0 002 2h9a2 2 0 002-2V8zM14 3.5V8h4.5',
  // The web's circles, as two arcs each.
  'search': 'M4.5 11a6.5 6.5 0 1 0 13 0a6.5 6.5 0 1 0 -13 0M16 16l4 4',
  'run': 'M4.5 6l5.5 6-5.5 6M12 18.5h7.5',
  'edit': 'M15.5 4.5l4 4L8.5 19.5H4.5v-4z',
  'web': 'M3.5 12a8.5 8.5 0 1 0 17 0a8.5 8.5 0 1 0 -17 0M3.5 12h17M12 3.5c3 3 3 14 0 17M12 3.5c-3 3-3 14 0 17',
};

// Filled dots, the web's "more".
const _dots = [Offset(5.5, 12), Offset(12, 12), Offset(18.5, 12)];

class LineIcon extends StatelessWidget {
  const LineIcon(this.name, {super.key, required this.size, required this.color});
  final String name;
  final double size;
  final Color color;

  @override
  Widget build(BuildContext context) => SizedBox.square(dimension: size, child: CustomPaint(painter: _LinePainter(name, color)));
}

class _LinePainter extends CustomPainter {
  _LinePainter(this.name, this.color);
  final String name;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 24);
    if (name == 'more') {
      final fill = Paint()..color = color;
      for (final c in _dots) {
        canvas.drawCircle(c, 1.2, fill);
      }
      return;
    }
    final stroke = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.6
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    canvas.drawPath(svgPath(_paths[name]!), stroke);
  }

  @override
  bool shouldRepaint(_LinePainter old) => old.name != name || old.color != color;
}

// An SVG path's data, for the commands these icons use: M L H V A C Z,
// absolute and relative.
Path svgPath(String d) {
  final path = Path();
  final tokens = RegExp(r'[MmLlHhVvAaCcZz]|-?(?:\d+\.?\d*|\.\d+)').allMatches(d).map((m) => m.group(0)!).toList();
  var i = 0;
  var cmd = '';
  var x = 0.0, y = 0.0, sx = 0.0, sy = 0.0;
  bool isCmd(String t) => RegExp(r'^[A-Za-z]$').hasMatch(t);
  double n() => double.parse(tokens[i++]);
  // An arc's flags may run together with what follows ("00-4.2"): taken
  // one digit at a time.
  bool flag() {
    final t = tokens[i];
    if (t.length > 1 && (t[0] == '0' || t[0] == '1') && !t.startsWith('0.') && !t.startsWith('1.')) {
      tokens[i] = t.substring(1);
      return t[0] == '1';
    }
    i++;
    return t == '1';
  }

  while (i < tokens.length) {
    if (isCmd(tokens[i])) cmd = tokens[i++];
    final rel = cmd == cmd.toLowerCase();
    switch (cmd.toUpperCase()) {
      case 'M':
        x = n() + (rel ? x : 0);
        y = n() + (rel ? y : 0);
        path.moveTo(x, y);
        sx = x;
        sy = y;
        cmd = rel ? 'l' : 'L';
      case 'L':
        x = n() + (rel ? x : 0);
        y = n() + (rel ? y : 0);
        path.lineTo(x, y);
      case 'H':
        x = n() + (rel ? x : 0);
        path.lineTo(x, y);
      case 'V':
        y = n() + (rel ? y : 0);
        path.lineTo(x, y);
      case 'C':
        final c = [for (var k = 0; k < 6; k++) n()];
        final ox = rel ? x : 0.0, oy = rel ? y : 0.0;
        path.cubicTo(c[0] + ox, c[1] + oy, c[2] + ox, c[3] + oy, c[4] + ox, c[5] + oy);
        x = c[4] + ox;
        y = c[5] + oy;
      case 'A':
        final rx = n(), ry = n(), rot = n();
        final large = flag(), sweep = flag();
        x = n() + (rel ? x : 0);
        y = n() + (rel ? y : 0);
        path.arcToPoint(Offset(x, y), radius: Radius.elliptical(rx, ry), rotation: rot, largeArc: large, clockwise: sweep);
      case 'Z':
        path.close();
        x = sx;
        y = sy;
        if (i < tokens.length && !isCmd(tokens[i])) i++;
    }
  }
  return path;
}
