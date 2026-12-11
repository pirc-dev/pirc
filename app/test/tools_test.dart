// A tool call in a few words, and what Copy takes from a run
// (lib/core/tools.dart), as the web page's (web/test/tools.test.ts).
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/core/tools.dart';
import 'package:pirc/core/view.dart';

ToolItem call(String name, Object args, [ToolResultView? result]) => ToolItem(id: '$name-1', turnId: 't', at: 0, name: name, args: jsonEncode(args), result: result);
ToolResultView done(String text, {bool error = false, int? exitCode, int? durationMs, String? diff}) =>
    ToolResultView(text: text, isError: error, exitCode: exitCode, durationMs: durationMs, diff: diff);

void main() {
  test("a command is its command; its result its exit code and time, or a test runner's count", () {
    expect(
      rowOf(call('bash', {'command': 'npm test -- relay'}, done(' ✓ a\n Tests  42 passed (42)\n Time  41s\n', exitCode: 0, durationMs: 41000))),
      (kind: ToolKind.run, verb: null, what: 'npm test -- relay', mono: true, result: '42 passed · 41s', failed: false, adds: null, dels: null),
    );
    final failed = rowOf(call('Bash', {'command': 'npm test'}, done('FAIL x\nCommand exited with code 1', error: true, exitCode: 1, durationMs: 12000)));
    expect(failed.result, 'failed · exit 1 · 12s');
    expect(failed.failed, isTrue);
    expect(rowOf(call('bash', {'command': 'ls'}, done('a\n', exitCode: 0, durationMs: 20))).result, 'exit 0');
    expect(rowOf(call('bash', {'command': 'sleep 9'})).result, '', reason: 'running: no result yet');
  });

  test("Codex's command is an array, joined", () {
    expect(commandOf(call('commandExecution', {'command': ['git', 'status']})), 'git status');
  });

  test("a read is the file's name and the lines read; from an offset, which lines", () {
    expect(rowOf(call('read', {'path': 'src/relay/socket.ts'}, done('a\nb\nc\n'))), (kind: ToolKind.read, verb: 'Read', what: 'socket.ts', mono: false, result: '3 lines', failed: false, adds: null, dels: null));
    expect(rowOf(call('Read', {'file_path': '/x/y.ts', 'offset': 80}, done('a\nb'))).result, 'lines 80–81');
  });

  test('a search is its pattern and folder, and its matches or nothing', () {
    final r = rowOf(call('grep', {'pattern': '4409', 'path': 'src/relay'}, done('a.ts:1: x\nb.ts:2: y\n')));
    expect('${r.verb} ${r.what} · ${r.result}', 'Searched 4409 in src/relay · 2 matches');
    expect(rowOf(call('Glob', {'pattern': '**/*.ts'}, done('No files found'))).result, 'nothing found');
    expect(rowOf(call('ls', {'path': 'src'}, done('a\nb\n'))).verb, 'Listed');
  });

  test('an edit counts its lines added and removed; a write its lines', () {
    final e = rowOf(call('edit', {'path': 'src/a.ts'}, done('ok', diff: '--- a\n+++ b\n@@ -1 +1,2 @@\n-x\n+y\n+z\n')));
    expect([e.verb, e.what, e.adds, e.dels], ['Edited', 'a.ts', 2, 1]);
    final w = rowOf(call('write', {'path': 'b.md', 'content': '1\n2\n'}, done('ok')));
    expect([w.verb, w.adds, w.result], ['Wrote', 2, '2 lines']);
  });

  test('a tool not known is its name and main argument', () {
    expect(rowOf(call('mcp__db__query', {'sql': 'select 1'}, done('1'))), (kind: ToolKind.other, verb: 'mcp__db__query', what: 'select 1', mono: true, result: '', failed: false, adds: null, dels: null));
    expect(rowOf(call('WebFetch', {'url': 'https://example.com/a'}, done('x'))).what, 'example.com');
  });

  test("a test runner's count from its summary, and none without one", () {
    expect(testsOf('Tests  1 failed | 1 passed (2)\n'), (passed: 1, failed: 1));
    expect(testsOf('===== 3 failed, 10 passed in 2.1s =====\n'), (passed: 10, failed: 3));
    expect(testsOf('# tests 6\n# pass 5\n# fail 1\n'), (passed: 5, failed: 1));
    expect(testsOf('all 3 passed the check\n'), isNull);
  });

  test('a run as Markdown: each call\'s command or arguments, its output, a long one cut to its last 40 lines', () {
    final long = [for (var i = 1; i <= 50; i++) 'line $i'].join('\n');
    final md = runMarkdown([call('bash', {'command': 'make'}, done(long, exitCode: 0)), call('grep', {'pattern': 'x'}, done('a:1: x'))]);
    expect(md, startsWith('### make (exit 0)\n```\n\$ make\n```\n```\n… 10 lines before\nline 11\n'));
    expect(md, endsWith('### Searched x (1 match)\n```\n{\n  "pattern": "x"\n}\n```\n```\na:1: x\n```'));
  });

  test("what the agent said a call is for: its first line; Copy all's heading", () {
    final t = call('Bash', {'command': 'npm test -- --run relay/', 'description': 'Run the relay tests\nsecond line'}, done('ok', exitCode: 0));
    expect(saidOf(t), 'Run the relay tests');
    expect(rowOf(t).what, 'npm test -- --run relay/');
    expect(runMarkdown([t]), startsWith('### Run the relay tests (exit 0)\n```\n\$ npm test -- --run relay/\n```'));
    expect(saidOf(call('Bash', {'command': 'ls', 'description': '  '})), isNull);
  });
}
