// Every case in cases/v2alpha1/session/, as protocol/test/session-cases.test.ts
// runs them against the TypeScript: the reducer applied to its events must
// hold exactly the state each "state" step gives, and show the rows each
// "rows" step gives. A "snapshot" step is a client taking a Snapshot's
// state, a "page" step a Page, a "childLog" step a ChildLog, a
// "dropChildLog" step a client that stops expanding a child. `filler: n` in
// any object stands for n letters x before its `text`.
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/session_state.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart';

SessionState state(Object? j) => SessionState()..mergeFromProto3Json(j);

Object? fill(Object? v) {
  if (v is List) return [for (final x in v) fill(x)];
  if (v is! Map) return v;
  final o = <String, Object?>{
    for (final MapEntry(:key, :value) in v.entries)
      if (key != 'filler') key as String: fill(value),
  };
  if (v['filler'] case final int n) o['text'] = 'x' * n + ((v['text'] as String?) ?? '');
  return o;
}

// Proto3 JSON as the TypeScript gives it: Dart's writes an empty map that
// TypeScript leaves out.
Object? bare(Object? v) => switch (v) {
      Map() => {
          for (final MapEntry(:key, :value) in v.entries)
            if (bare(value) case final b when !(b is Map && b.isEmpty)) key: b,
        },
      List() => [for (final x in v) bare(x)],
      _ => v,
    };

void main() {
  final files = Directory('../cases/v2alpha1/session').listSync().whereType<File>().where((f) => f.path.endsWith('.json')).toList()
    ..sort((a, b) => a.path.compareTo(b.path));
  for (final f in files) {
    final c = fill(jsonDecode(f.readAsStringSync())) as Map<String, Object?>;
    test('session case ${f.uri.pathSegments.last}: ${c['about']}', () {
      final all = (c['holder'] ?? 'all') == 'all';
      var s = SessionState();
      final steps = c['steps'] as List;
      for (var i = 0; i < steps.length; i++) {
        final st = steps[i] as Map<String, Object?>;
        final at = '${f.path} step $i';
        if (st['start'] != null) {
          s = state(st['start']);
        } else if (st['event'] != null) {
          applyEvent(s, SessionEvent()..mergeFromProto3Json(st['event']), allChildren: all);
        } else if (st['snapshot'] != null) {
          s = applySnapshot(s, state(st['snapshot']));
        } else if (st['page'] != null) {
          applyPage(s, Page()..mergeFromProto3Json(st['page']), allChildren: all);
        } else if (st['dropChildLog'] case final String c) {
          dropChildLog(s, c);
        } else if (st['childLog'] case final Map<String, Object?> l) {
          applyChildLog(s, l['childId'] as String, [for (final e in l['entries'] as List) Entry()..mergeFromProto3Json(e)], l['leaf'] as String);
        } else if (st['rows'] case final Map<String, Object?> r) {
          final got = rows(s, (r['childId'] as String?) ?? '');
          expect([
            for (final x in got.rows)
              {'id': x.entry.id, if (x.result != null) 'result': x.result!.id, if (x.running) 'running': true},
          ], r['rows'], reason: '$at: rows');
          expect(got.missing, r['missing'], reason: '$at: missing');
        } else if (st['state'] != null) {
          expect(bare(s.toProto3Json()), bare(state(st['state']).toProto3Json()), reason: at);
        } else {
          fail('$at: unknown step');
        }
      }
    });
  }
}
