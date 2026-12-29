import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/ui/agent_mark.dart';

void main() {
  test('the paths read whole: absolute, relative, implicit lines, closes', () {
    final square = svgPath('M0 0h3v1H0z').getBounds();
    expect(square, const Rect.fromLTWH(0, 0, 3, 1));
    final rel = svgPath('m19.6 66.5 19.7-11 .3-1').getBounds();
    expect(rel.left, closeTo(19.6, 1e-4));
    expect(rel.right, closeTo(39.6, 1e-4));
    expect(rel.top, closeTo(54.5, 1e-4));
    expect(() => svgPath('M0 0A1 1 0 0 1 2 2'), throwsFormatException);
  });

  testWidgets('every agent known paints, and one not known', (tester) async {
    for (final a in [null, 'pi', 'claude-code', 'codex', 'agy', 'someone-else']) {
      await tester.pumpWidget(Center(child: AgentMark(a, color: const Color(0xFF000000))));
      expect(tester.takeException(), isNull, reason: '$a');
    }
    expect(agentNameOf('claude-code', 'Claude Code'), 'Claude Code');
    expect(agentNameOf(null, null), 'pi');
  });

  test("Claude Code has Claude's orange; pi and the rest the ink tile", () {
    expect(agentColour('claude-code'), const Color(0xFFD97757));
    for (final a in [null, 'pi', 'codex', 'agy', 'someone-else']) {
      expect(agentColour(a), isNull, reason: '$a');
    }
  });
}
