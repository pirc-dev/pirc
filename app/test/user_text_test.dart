// The user's own message as shown: code blocks and inline code, every
// other mark as typed (lib/ui/user_text.dart), as the web page's
// usertext.ts reads it.
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/ui/user_text.dart';

List<(String, String, String?, String?)> parts(String s) => [for (final p in userParts(s)) (p.kind.name, p.text, p.lang, p.meta)];

void main() {
  test('text without code is one part, as typed, Markdown marks included', () {
    expect(parts('*not* _emphasis_\n# not a heading\n1. not a list'), [('text', '*not* _emphasis_\n# not a heading\n1. not a list', null, null)]);
  });

  test('a fenced block between words is code, the line breaks beside it its edges', () {
    expect(parts('It fails:\n\n```ts src/a.ts\nError: no\n  at x\n```\n\nWhy?'), [
      ('text', 'It fails:', null, null),
      ('block', 'Error: no\n  at x', 'ts', 'src/a.ts'),
      ('text', 'Why?', null, null),
    ]);
  });

  test('a block not closed runs to the end; a longer fence closes only on as many', () {
    expect(parts('````\na\n```\nb'), [('block', 'a\n```\nb', null, null)]);
    expect(parts('```\n```'), [('block', '', null, null)]);
  });

  test('inline code: a run of backticks to the next as long, one space inside each end trimmed', () {
    expect(parts('run `ls -la` or `` a`b `` now'), [
      ('text', 'run ', null, null),
      ('code', 'ls -la', null, null),
      ('text', ' or ', null, null),
      ('code', 'a`b', null, null),
      ('text', ' now', null, null),
    ]);
    expect(parts('```x``` inline'), [('code', 'x', null, null), ('text', ' inline', null, null)]);
  });

  test('a backtick with no partner stays as typed', () {
    expect(parts("it's `odd and ``this"), [('text', "it's `odd and ``this", null, null)]);
  });

  test('words are counted in each piece apart', () {
    expect(countInUserText('a `ab` b\n```\nab\n```', 'ab'), 2);
    expect(countInUserText('a`b`', 'ab'), 0, reason: 'not across inline code');
  });
}
