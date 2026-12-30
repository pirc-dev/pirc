// lib/core/agents.dart is a copy of protocol/agents.json, the one list of
// the agents PiRC knows: it must say the same, agent by agent and in order
// (extension/test/agents-list.test.ts holds the rest to that file).
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/agents.dart';

void main() {
  test('the copy says what protocol/agents.json says', () {
    final list = (jsonDecode(File('../protocol/agents.json').readAsStringSync()) as List).cast<Map<String, dynamic>>();
    expect(agents.map((a) => a.id).toList(), list.map((a) => a['id']).toList());
    for (final (i, a) in agents.indexed) {
      final j = list[i], m = j['mark'] as Map<String, dynamic>;
      expect(a.name, j['name'], reason: a.id);
      expect(a.bridged, j['bridged'], reason: a.id);
      expect(a.mark.w, (m['w'] as num).toDouble(), reason: a.id);
      expect(a.mark.h, (m['h'] as num).toDouble(), reason: a.id);
      expect(a.mark.d, m['d'], reason: a.id);
      expect(a.mark.crisp, m['crisp'], reason: a.id);
      expect(a.colour, j['colour'], reason: a.id);
      expect(a.reload, j['reload'], reason: a.id);
    }
  });

  test('bridges and reloads come from it', () {
    expect(bridgedAgents, {'Claude Code': 'claude-code', 'Codex': 'codex', 'Antigravity': 'agy'});
    expect(reloadActions, ['pi/reload', 'claude-code/reload']);
  });
}
