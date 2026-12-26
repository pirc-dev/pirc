// Files on a session's computer for links in replies (lib/core/files.dart,
// as web/core/files.ts), and their page (lib/ui/file_view.dart): read in
// pieces, a few at a time, read again once when the file changes, refusals
// in words; which links are files; how each kind of file is shown.
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/cupertino.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/files.dart';
import 'package:pirc/ui/file_view.dart';
import 'package:pirc/ui/look.dart';

Uint8List bytes(int n) => Uint8List.fromList([for (var i = 0; i < n; i++) i % 251]);

void main() {
  test('a file whole, its pieces a few at a time; a shorter piece filled after', () async {
    final data = bytes(10000);
    var inFlight = 0;
    var most = 0;
    final asked = <int>[];
    Future<FilePiece> read(int offset) async {
      asked.add(offset);
      inFlight++;
      if (inFlight > most) most = inFlight;
      await Future<void>.delayed(const Duration(milliseconds: 1));
      inFlight--;
      final n = offset == 3000 ? 500 : 1000;
      final end = offset + n > data.length ? data.length : offset + n;
      return FilePiece(Uint8List.sublistView(data, offset, end), data.length, 'text/plain', end < data.length);
    }

    final r = await readFile(read, max: 1 << 20);
    expect(r.data, data);
    expect(most, fileFlight);
    expect(asked, contains(3500));
  });

  test('a file that keeps changing fails; one that changed once is read again', () async {
    Future<FilePiece> growing(int offset) async {
      final s = offset == 0 ? 3000 : 3001;
      return FilePiece(Uint8List(1000), s, '', offset + 1000 < s);
    }

    expect((await readFile(growing, max: 1 << 20, flight: 1)).why, 'The file changed while it was read.');
    var n = 0;
    Future<FilePiece> once(int offset) async {
      final s = n++ == 0 ? 2000 : 2500;
      final len = s - offset < 1000 ? s - offset : 1000;
      return FilePiece(Uint8List(len), s, '', offset + 1000 < s);
    }

    final r = await readFile(once, max: 1 << 20, flight: 1);
    expect(r.data?.length, 2500);
  });

  test('rewritten at the same size while read: read again, every byte from one version', () async {
    var rewritten = false;
    Future<FilePiece> rewrites(int offset) async {
      final t = rewritten ? 9 : 1;
      if (offset == 0) rewritten = true;
      final len = 2000 - offset < 1000 ? 2000 - offset : 1000;
      return FilePiece(Uint8List(len)..fillRange(0, len, t), 2000, '', offset + 1000 < 2000, modifiedAt: t);
    }

    final r = await readFile(rewrites, max: 1 << 20, flight: 1);
    expect(r.data!.toSet(), {9});
  });

  test('a busy computer is asked again; a view closed stops asking', () async {
    var n = 0;
    Future<FilePiece> busy(int offset) async => n++ < 3 ? const FilePiece.refused(2, 'the computer is reading other files') : FilePiece(Uint8List.fromList([7]), 1, '', false);
    expect((await readFile(busy, max: 10, busy: Duration.zero)).data, [7]);
    var asked = 0;
    var gone = false;
    Future<FilePiece> slow(int offset) async {
      asked++;
      if (offset > 0) gone = true;
      return FilePiece(Uint8List(100), 10000, '', true);
    }

    final r = await readFile(slow, max: 1 << 20, flight: 1, stopped: () => gone);
    expect(r.why, 'Stopped.');
    expect(asked, 2);
  });

  test('big text in parts cut at lines', () {
    final text = List.filled(20000, 'a line of text').join('\n');
    final parts = textParts(text);
    expect(parts.length, greaterThan(1));
    expect(parts.join('\n'), text);
    expect(parts.every((p) => p.length <= textPart), isTrue);
    expect(baseName('/w/src/a.ts:10-20'), 'a.ts');
  });

  test('refusals in words: an older computer is told to update; too big', () async {
    expect((await readFile((_) async => const FilePiece.refused(4, 'no such file: /a'), max: 10)).why, 'No such file: /a');
    expect(fileRefusal(8, 'not offered by this agent'), contains('older than file links: update it'));
    expect((await readFile((_) async => FilePiece(Uint8List(1), 100, '', true), max: 10)).why, contains('at most here'));
  });

  test('which links are files', () {
    expect(linkedFile('/Users/me/src/game/MERGE-INSTRUCTIONS-README-AND-DELETE.md'), '/Users/me/src/game/MERGE-INSTRUCTIONS-README-AND-DELETE.md');
    expect(linkedFile('file:///a/b%20c.md'), '/a/b c.md');
    expect(linkedFile('src/a.ts:12'), 'src/a.ts:12');
    expect(linkedFile('/a/b.ts#L10'), '/a/b.ts');
    for (final web in ['https://pirc.dev', 'mailto:a@b.c', '#top', '?q=1', '//example.com/x', null, '']) {
      expect(linkedFile(web), isNull, reason: '$web');
    }
  });

  test('how a file is shown; fenced; beside', () {
    final text = Uint8List.fromList(utf8.encode('hello\n'));
    expect(fileKind('README.md', 'text/markdown', text), FileKind.markdown);
    expect(fileKind('x.ts', 'application/octet-stream', text), FileKind.text);
    expect(fileKind('blob', 'application/octet-stream', Uint8List.fromList([0, 1])), FileKind.other);
    expect(fileKind('bad', 'application/octet-stream', Uint8List.fromList([0xff, 0xfe, 0x41])), FileKind.other);
    expect(fileKind('p.png', 'image/png', Uint8List(1)), FileKind.image);
    expect(fileKind('notes', 'application/octet-stream', Uint8List.fromList(utf8.encode('é' * 5000))), FileKind.text);
    expect(fenced('x ````` y', null), '``````\nx ````` y\n``````\n');
    expect(beside('/w/docs/a.md:3', '../src/c.ts'), '/w/src/c.ts');
    expect(beside('docs/a.md', '../../b.md'), '../b.md');
    expect(beside('~/n/a.md', '../b.md'), '~/b.md');
    expect(beside('/a.md', '../../x'), '/x');
  });

  Widget page(Widget child) => Directionality(textDirection: TextDirection.ltr, child: LookScope(look: Look.light, child: child));

  testWidgets('a Markdown file drawn, its links to files beside it', (tester) async {
    final md = Uint8List.fromList(utf8.encode('# Merge notes\n\nSee [the plan](plan.md).\n'));
    final asked = <String>[];
    await tester.pumpWidget(page(FileBody(
      path: '/w/MERGE.md',
      read: (path, offset) async {
        asked.add(path);
        return FilePiece(md, md.length, 'text/markdown', false);
      },
    )));
    await tester.pumpAndSettle();
    expect(find.textContaining('Merge notes'), findsOneWidget);
    expect(asked, ['/w/MERGE.md']);
  });

  testWidgets('a refusal and a file the app does not show say so', (tester) async {
    await tester.pumpWidget(page(FileBody(path: '/w/gone.md', read: (_, _) async => const FilePiece.refused(4, 'no such file: /w/gone.md'))));
    await tester.pumpAndSettle();
    expect(find.text('No such file: /w/gone.md'), findsOneWidget);
    await tester.pumpWidget(page(FileBody(key: const ValueKey('pdf'), path: '/w/a.pdf', read: (_, _) async => FilePiece(Uint8List(10), 10, 'application/pdf', false))));
    await tester.pumpAndSettle();
    expect(find.textContaining("open the chat in PiRC's web app to download it"), findsOneWidget);
  });
}
