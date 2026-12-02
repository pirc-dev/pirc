// A long message from another extension folded to its start (lib/ui/fold.dart),
// as the web page folds it (web/test/fold.test.ts).
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/ui/fold.dart';

void main() {
  final result = ['Background task completed: **scout**', '', 'Found 3 callers:', '', '- a', '- b', '- c', '', 'None checks for 4409.', '', 'Session: ~/x.jsonl', '', 'Parent action: Read the saved results above.'].join('\n');

  test('a short message is whole', () => expect(foldText('Background task completed: **scout**\n\nAll good.'), isNull));

  test('a long one: its first lines, not ending on a blank, and how many more', () {
    final f = foldText(result)!;
    expect(f.head, ['Background task completed: **scout**', '', 'Found 3 callers:', '', '- a', '- b'].join('\n'));
    expect(f.more, 4);
  });

  test('never cut inside a code block', () {
    final f = foldText(['Ran it:', '```', for (var i = 0; i < 12; i++) 'line $i', '```', 'Done.'].join('\n'))!;
    expect(f.head, 'Ran it:');
  });
}
