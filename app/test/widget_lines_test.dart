// Other extensions' widgets read for showing (lib/ui/widget_lines.dart), as
// the web page reads them (web/test/widgetlines.test.ts).
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/ui/widget_lines.dart';

List<String> tones(String line) => [for (final s in readLine(line).spans) '${s.tone.name}:${s.text}'];

void main() {
  test('a todo list: its heading, and each task\'s tree, sign and aside apart', () {
    final w = readWidget(['● Todos (1/3)', '├─ ✓ read the schema', '├─ ◐ write the migration (Writing the migration)', '└─ ○ update the API types']);
    expect(plain(w.heading!), '● Todos (1/3)');
    expect(w.lines, hasLength(3));
    expect(tones('├─ ✓ read the schema'), ['tree:├─ ', 'done:✓', 'dim: read the schema']);
    expect(tones('├─ ◐ write the migration (Writing the migration)'), ['tree:├─ ', 'work:◐', 'text: write the migration', 'dim: (Writing the migration)']);
    expect(tones('└─ ○ update the API types'), ['tree:└─ ', 'idle:○', 'text: update the API types']);
  });

  test('running agents: a spinner is working, a detail line hangs from the tree', () {
    final w = readWidget(['● Async agents · background', '├─ ⠹ reviewer · 3 tools', '│    ⎿  reading src/relay.ts', '└─ ✓ scout', '     ⎿  found 3 callers']);
    expect(w.heading, isNotNull);
    expect(tones('├─ ⠹ reviewer · 3 tools'), ['tree:├─ ', 'work:⠹', 'text: reviewer · 3 tools']);
    expect(tones('└─ ✗ tester · failed')[1], 'block:✗');
  });

  test('a spacer line drawn at the end for the terminal goes', () {
    final w = readWidget(['● Todos (0/1)', '└─ ○ write it', '']);
    expect(w.heading, isNotNull);
    expect(w.lines, hasLength(1));
  });

  test('one running agent: a heading over lines set in under it', () {
    final w = readWidget(['async subagent · background', '  ⠇ worker · 4 tool uses', '    ⠼ Step 1/1: worker', '      ⎿  active now']);
    expect(plain(w.heading!), 'async subagent · background');
    expect(w.lines, hasLength(3));
  });

  test('lines that are not a tree have no heading', () {
    expect(readWidget(['Plan:', '1. read', '2. write']).heading, isNull);
    expect(readWidget(['just one line']).heading, isNull);
  });
}
