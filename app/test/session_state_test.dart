// Every case in cases/v2alpha1/session/, as protocol/test/session-cases.test.ts
// runs them against the TypeScript: the reducer applied to its events, each
// snapshot taken whole, and each older page by the client's rule, must hold
// exactly the state each "state" step gives.
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/session_state.dart';
import 'package:pirc/gen/pirc/v2alpha1/channel.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart';

SessionState state(Object? j) => SessionState()..mergeFromProto3Json(j);

// Proto3 JSON as the TypeScript gives it: Dart's writes an empty map (a
// state's child_items) that TypeScript leaves out.
Object? bare(Object? v) => switch (v) {
      Map() => {for (final MapEntry(:key, :value) in v.entries) if (!(value is Map && value.isEmpty)) key: bare(value)},
      List() => [for (final x in v) bare(x)],
      _ => v,
    };

void main() {
  final files = Directory('../cases/v2alpha1/session').listSync().whereType<File>().where((f) => f.path.endsWith('.json')).toList()
    ..sort((a, b) => a.path.compareTo(b.path));
  for (final f in files) {
    final c = jsonDecode(f.readAsStringSync()) as Map<String, Object?>;
    test('session case ${f.uri.pathSegments.last}: ${c['about']}', () {
      final all = (c['holder'] ?? 'all') == 'all';
      var s = SessionState();
      final steps = c['steps'] as List;
      for (var i = 0; i < steps.length; i++) {
        final st = steps[i] as Map<String, Object?>;
        if (st['start'] != null) {
          s = state(st['start']);
        } else if (st['snapshot'] case final Map<String, Object?> snap) {
          // The client takes a snapshot's state whole.
          s = state(snap['state']);
        } else if (st['older'] case final Map<String, Object?> o) {
          final page = OlderPage()..mergeFromProto3Json(o['page']);
          expect(applyOlder(s, page, o['changed'] == true), o['taken'] == true, reason: '${f.path} step $i: taken');
        } else if (st['event'] != null) {
          applyEvent(s, SessionEvent()..mergeFromProto3Json(st['event']), allChildren: all);
        } else if (st['state'] != null) {
          expect(bare(s.toProto3Json()), bare(state(st['state']).toProto3Json()), reason: '${f.path} step $i');
        }
      }
    });
  }
}
