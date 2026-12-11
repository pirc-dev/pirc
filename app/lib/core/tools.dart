// A tool call in a few words, for the list of a run's calls: the kind of
// call, what it did and to what, and what came of it, read from the call's
// arguments and output. The names of pi's tools, Claude Code's and Codex's
// are known; any other tool is its name and main argument. A port of
// web/core/tools.ts.
import 'dart:convert';
import 'dart:math' as math;

import 'chat.dart';
import 'view.dart';

enum ToolKind { run, read, find, edit, web, other }

const _kinds = {
  'bash': ToolKind.run, 'shell': ToolKind.run, 'command': ToolKind.run, 'commandexecution': ToolKind.run, 'exec': ToolKind.run, 'exec_command': ToolKind.run,
  'read': ToolKind.read, 'view': ToolKind.read, 'read_file': ToolKind.read,
  'grep': ToolKind.find, 'find': ToolKind.find, 'glob': ToolKind.find, 'ls': ToolKind.find, 'search': ToolKind.find, 'list': ToolKind.find,
  'edit': ToolKind.edit, 'write': ToolKind.edit, 'multiedit': ToolKind.edit, 'filechange': ToolKind.edit, 'apply_patch': ToolKind.edit, 'notebookedit': ToolKind.edit,
  'webfetch': ToolKind.web, 'websearch': ToolKind.web, 'fetch': ToolKind.web, 'web_search': ToolKind.web,
};

ToolKind kindOf(ToolItem t) => _kinds[t.name.toLowerCase()] ?? ToolKind.other;

Map<String, Object?> argsOf(ToolItem t) {
  try {
    final a = jsonDecode(t.args);
    return a is Map ? {for (final MapEntry(:key, :value) in a.entries) '$key': value} : const {};
  } on FormatException {
    return const {};
  }
}

String? _str(Object? v) => v is String && v.isNotEmpty ? v : null;

String _base(String p) {
  final parts = p.replaceFirst(RegExp(r'/+$'), '').split('/');
  return parts.last.isEmpty ? p : parts.last;
}

String _host(String u) {
  final uri = Uri.tryParse(u);
  if (uri == null || uri.host.isEmpty) return u;
  return uri.hasPort ? '${uri.host}:${uri.port}' : uri.host;
}

// The command a call ran, the whole of it.
String? commandOf(ToolItem t) {
  final a = argsOf(t);
  final c = a['command'] ?? a['cmd'];
  return c is List ? c.map((x) => '$x').join(' ') : _str(c);
}

// A call's path argument.
String? pathOf(ToolItem t) {
  final a = argsOf(t);
  return _str(a['path']) ?? _str(a['file_path']) ?? _str(a['notebook_path']);
}

// Its main argument, for a tool not known: a command, a path, a pattern, a
// URL, else its first text.
String mainArg(ToolItem t) {
  final a = argsOf(t);
  final v = commandOf(t) ?? pathOf(t) ?? _str(a['pattern']) ?? _str(a['url']) ?? _str(a['query']) ?? a.values.whereType<String>().firstOrNull;
  return v ?? (a.isNotEmpty ? '' : t.args);
}

// The output's lines, without pi's closing "Command exited with code n".
List<String> outputLines(String text) {
  final lines = text.replaceFirst(RegExp(r'\n*Command exited with code \d+\s*$'), '').replaceFirst(RegExp(r'\n+$'), '').split('\n');
  return lines.length == 1 && lines.first.isEmpty ? const [] : lines;
}

String _plural(int n, String one, [String? many]) => '$n ${n == 1 ? one : many ?? '${one}s'}';

final _summary = RegExp(r'^\s*(Tests?:?\s+.*|=+ .* in [\d.]+s.*|test result: .*|# (pass|fail) \d+)$', multiLine: true);

// A test runner's count, from its summary near the end of the output:
// vitest's and jest's "Tests  1 failed | 2 passed", pytest's "3 failed, 10
// passed in", node's "# pass 5" and "# fail 1", cargo's "test result: ok. 5
// passed; 0 failed".
({int passed, int failed})? testsOf(String text) {
  final all = text.split('\n');
  final tail = all.sublist(math.max(0, all.length - 40)).join('\n');
  int? num(RegExp re) => switch (re.firstMatch(tail)) { final m? => int.parse(m.group(1)!), null => null };
  if (!_summary.hasMatch(tail)) return null;
  final failed = num(RegExp(r'(\d+) failed')) ?? num(RegExp(r'^# fail (\d+)$', multiLine: true)) ?? 0;
  final passed = num(RegExp(r'(\d+) passed')) ?? num(RegExp(r'^# pass (\d+)$', multiLine: true)) ?? 0;
  return passed > 0 || failed > 0 ? (passed: passed, failed: failed) : null;
}

bool failedOf(ToolItem t) => t.result != null && (t.result!.isError || (t.result!.exitCode ?? 0) != 0);

// A call on its line. What it did: the verb, then the object; mono when it
// is a command. How it went, once finished: "120 lines", "42 passed · 41s",
// "failed · exit 1 · 12s". An edit's lines added and removed.
typedef ToolRow = ({ToolKind kind, String? verb, String what, bool mono, String result, bool failed, int? adds, int? dels});

ToolRow _row(ToolKind kind, String what, {String? verb, bool mono = false, required String result, required bool failed, int? adds, int? dels}) =>
    (kind: kind, verb: verb, what: what, mono: mono, result: result, failed: failed, adds: adds, dels: dels);

({int adds, int dels}) _counted(String diff) {
  var adds = 0, dels = 0;
  for (final l in diff.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) {
      adds++;
    } else if (l.startsWith('-') && !l.startsWith('---')) {
      dels++;
    }
  }
  return (adds: adds, dels: dels);
}

// What the agent said the call is for, when it says: Claude Code's and
// opencode's `description` ("Run the unit tests"), its first line.
String? saidOf(ToolItem t) {
  final d = argsOf(t)['description'];
  final said = d is String ? d.trim().split('\n').first : '';
  return said.isEmpty ? null : said;
}

ToolRow rowOf(ToolItem t) {
  final kind = kindOf(t);
  final a = argsOf(t);
  final r = t.result;
  final failed = failedOf(t);
  final ms = r?.durationMs != null && r!.durationMs! >= 1000 ? took(r.durationMs!) : null;
  final out = r == null ? const <String>[] : outputLines(r.text);
  String timed([List<String?> parts = const []]) => [...parts, ms].whereType<String>().where((s) => s.isNotEmpty).join(' · ');
  String failure() => timed(['failed', r?.exitCode != null && r!.exitCode != 0 ? 'exit ${r.exitCode}' : null]);
  final path = pathOf(t);
  final name = t.name.toLowerCase();
  final command = commandOf(t);
  if (kind == ToolKind.run && command != null) {
    final tests = r == null ? null : testsOf(r.text);
    final result = r == null
        ? ''
        : failed
            ? failure()
            : tests != null
                ? timed([tests.failed > 0 ? '${tests.failed} failed' : '${tests.passed} passed'])
                : timed([r.exitCode != null ? 'exit ${r.exitCode}' : null]);
    return _row(kind, command, mono: true, result: result, failed: failed);
  }
  if (kind == ToolKind.read && path != null) {
    final from = a['offset'] is int ? a['offset'] as int : null;
    final result = r == null ? '' : failed ? failure() : from != null ? 'lines $from–${from + math.max(out.length - 1, 0)}' : _plural(out.length, 'line');
    return _row(kind, _base(path), verb: 'Read', result: result, failed: failed);
  }
  if (kind == ToolKind.find) {
    final pattern = _str(a['pattern']) ?? _str(a['query']) ?? _str(a['glob']);
    final n = out.where((l) => l.trim().isNotEmpty && !RegExp(r'^No (files|matches) found', caseSensitive: false).hasMatch(l)).length;
    final grep = name == 'grep';
    final result = r == null ? '' : failed ? failure() : n == 0 ? 'nothing found' : _plural(n, grep ? 'match' : 'found', grep ? 'matches' : 'found');
    if (pattern != null) return _row(kind, path != null ? '$pattern in $path' : pattern, verb: 'Searched', result: result, failed: failed);
    return _row(kind, path ?? '.', verb: 'Listed', result: result, failed: failed);
  }
  if (kind == ToolKind.edit && path != null) {
    final wrote = name == 'write';
    final diff = r?.diff != null && !r!.isError ? _counted(r.diff!) : null;
    final content = _str(a['content']);
    final lines = content == null ? 0 : content.replaceFirst(RegExp(r'\n$'), '').split('\n').length;
    final result = r == null ? '' : failed ? failure() : diff != null ? '' : wrote && lines > 0 ? _plural(lines, 'line') : '';
    final counts = diff ?? (wrote && r != null && !failed ? (adds: lines, dels: 0) : null);
    return _row(kind, _base(path), verb: wrote ? 'Wrote' : 'Edited', result: result, failed: failed, adds: counts?.adds, dels: counts?.dels);
  }
  if (kind == ToolKind.web) {
    final result = r == null ? '' : failed ? failure() : timed();
    final url = _str(a['url']);
    if (url != null) return _row(kind, _host(url), verb: 'Fetched', result: result, failed: failed);
    final q = _str(a['query']);
    if (q != null) return _row(kind, q, verb: 'Searched the web for', result: result, failed: failed);
  }
  return _row(
    kind == ToolKind.run ? kind : ToolKind.other,
    mainArg(t).split('\n').first,
    verb: t.name.isEmpty ? 'tool' : t.name,
    mono: true,
    result: r == null ? '' : failed ? failure() : timed(),
    failed: failed,
  );
}

// A run in one line: "5 tools", "a tool".
String toolsSaid(int n) => n == 1 ? 'a tool' : '$n tools';

// What Copy takes from a call: the command or the arguments as the agent
// sent them, and the output whole.
String argsText(ToolItem t) {
  try {
    return const JsonEncoder.withIndent('  ').convert(jsonDecode(t.args));
  } on FormatException {
    return t.args;
  }
}

String outputText(ToolItem t) => outputLines(t.result?.text ?? t.progress ?? '').join('\n');

String _fence(String s) {
  final longest = RegExp('`+').allMatches(s).fold(2, (n, m) => math.max(n, m.group(0)!.length));
  final ticks = '`' * math.max(3, longest + 1);
  return '$ticks\n$s\n$ticks';
}

// A whole run as Markdown, to paste elsewhere: each call's command or
// arguments and its output, an output past its last 40 lines cut, saying so.
String runMarkdown(List<ToolItem> tools) => [
      for (final t in tools)
        () {
          final row = rowOf(t);
          final command = commandOf(t);
          final head = '### ${saidOf(t) ?? [row.verb, row.what].whereType<String>().where((s) => s.isNotEmpty).join(' ')}${row.result.isNotEmpty ? ' (${row.result})' : ''}';
          final diff = t.result?.diff;
          final lines = diff != null ? diff.replaceFirst(RegExp(r'\n$'), '').split('\n') : outputLines(t.result?.text ?? t.progress ?? '');
          return [
            head,
            row.kind != ToolKind.run || command == null ? _fence(argsText(t)) : _fence('\$ $command'),
            if (lines.isNotEmpty) _fence(lines.length > 40 ? ['… ${lines.length - 40} lines before', ...lines.sublist(lines.length - 40)].join('\n') : lines.join('\n')),
          ].join('\n');
        }(),
    ].join('\n\n');
