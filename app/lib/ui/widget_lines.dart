// Another extension's widget, which arrives as the lines pi's terminal would
// draw (session.proto, Widget), read for showing, as the web page reads it
// (web/page/src/widgetlines.ts): its first line a heading when the lines
// under it are a tree ("● Todos (1/4)" over "├─ ✓ …"), as rpiv-todo and
// pi-subagents draw theirs; each line's tree drawing, its status sign and
// any closing "(…)" set apart, to be drawn in the status colours the
// terminal gives them: done ✓, working ◐ and a spinner's braille, waiting
// ○, active ●, failed ✗.

enum Tone { tree, done, work, idle, accent, block, dim, text }

typedef Span = ({String text, Tone tone});
typedef WidgetLine = ({List<Span> spans, bool done});
typedef ReadWidget = ({WidgetLine? heading, List<WidgetLine> lines});

final _tree = RegExp(r'^[\s│├└┌┬┴┼─╭╰╮╯┃┣┗━]+');
final _sign = RegExp(r'^([✓✔☑]|[◐◑◒◓]|[⠀-⣿]|[○◦☐]|[●◉]|[✗✘✕]|⎿)(\s|$)');
final _aside = RegExp(r'\s\([^()]*\)$');
final _hangs = RegExp(r'^(\s+\S|\s*[│├└╰┣┗⎿])');

// A spinner's frame, drawn a second apart.
final spinner = RegExp(r'^[⠀-⣿]$');

Tone _toneOf(String sign) {
  if (RegExp('[✓✔☑]').hasMatch(sign)) return Tone.done;
  if (RegExp('[◐◑◒◓]').hasMatch(sign) || spinner.hasMatch(sign)) return Tone.work;
  if (RegExp('[○◦☐]').hasMatch(sign)) return Tone.idle;
  if (RegExp('[●◉]').hasMatch(sign)) return Tone.accent;
  if (RegExp('[✗✘✕]').hasMatch(sign)) return Tone.block;
  return Tone.tree;
}

WidgetLine readLine(String line) {
  final spans = <Span>[];
  var rest = line;
  final tree = _tree.firstMatch(rest);
  if (tree != null) {
    final t = tree.group(0)!;
    spans.add((text: t, tone: t.trim().isEmpty ? Tone.text : Tone.tree));
    rest = rest.substring(t.length);
  }
  var done = false;
  final sign = _sign.firstMatch(rest);
  if (sign != null) {
    final g = sign.group(1)!;
    final tone = _toneOf(g);
    done = tone == Tone.done;
    spans.add((text: g, tone: tone));
    rest = rest.substring(g.length);
  }
  // A closing aside, such as what a task is doing now: dimmed, as drawn.
  final aside = _aside.firstMatch(rest);
  final body = aside == null ? rest : rest.substring(0, aside.start);
  if (body.isNotEmpty) spans.add((text: body, tone: done ? Tone.dim : Tone.text));
  if (aside != null) spans.add((text: aside.group(0)!, tone: Tone.dim));
  return (spans: spans, done: done);
}

// The heading is the first line when every other line hangs from a tree or
// is set in under it.
// Blank lines at either end, a spacer drawn for the terminal, go.
ReadWidget readWidget(List<String> all) {
  var a = 0;
  var b = all.length;
  while (a < b && all[a].trim().isEmpty) {
    a++;
  }
  while (b > a && all[b - 1].trim().isEmpty) {
    b--;
  }
  final lines = all.sublist(a, b);
  final read = [for (final l in lines) readLine(l)];
  final tree = lines.length > 1 && lines.skip(1).every((l) => l.trim().isEmpty || _hangs.hasMatch(l));
  return tree ? (heading: read.first, lines: read.sublist(1)) : (heading: null, lines: read);
}

String plain(WidgetLine l) => l.spans.map((s) => s.text).join().trim();
