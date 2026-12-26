import 'package:flutter/cupertino.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/ui/uploads.dart';

import 'screens_test.dart' show frame, loadFonts;

const mb = 1000 * 1000;

void main() {
  test("an upload's line: sent of the whole, the time left once known, and to keep PiRC open", () {
    expect(uploadLine(sent: 80 * mb, total: 210 * mb, paused: false), '80 of 210 MB · Keep PiRC open');
    expect(uploadLine(sent: 80 * mb, total: 210 * mb, paused: false, rate: 2.0 * mb), '80 of 210 MB · about 1 min · Keep PiRC open');
    expect(uploadLine(sent: 80 * mb, total: 210 * mb, paused: true), 'Paused · picks up where it stopped');
    expect(ofTotal(mb, 3100 * mb), '0 of 3.1 GB');
    expect(ofTotal(100 * 1000, 300 * 1000), '100 of 300 KB');
    expect(timeLeft(10 * mb, 1.0 * mb), 'under a minute');
    expect(timeLeft(600 * mb, 0.05 * mb), 'about 3 h');
  });

  test('a row while its message uploads: the file, or how many, and how far', () {
    expect(rowSending([(name: 'ScreenRecording.mp4', sent: 80, total: 210)], 80, 210), 'Sending ScreenRecording.mp4 · 38%');
    expect(rowSending([(name: 'a', sent: 1, total: 2), (name: 'b', sent: 0, total: 2)], 1, 4, paused: true), 'Paused 2 files · 25%');
    expect(rowFailed([(name: 'a.mp4', sent: 1, total: 2)]), "Couldn't send a.mp4");
    expect(percentOf(5, 0), 0);
    expect(kindOf('sales-2026.xlsx'), 'XLSX');
    expect(kindOf('Makefile'), 'File');
  });

  test('the rate counts from the start of a run, and a pause starts a new one', () {
    final r = UploadRate();
    final t0 = DateTime(2027);
    DateTime at(int ms) => t0.add(Duration(milliseconds: ms));
    expect(r.sample(0, at(0), running: true), isNull);
    expect(r.sample(mb, at(1000), running: true), isNull);
    expect(r.sample(4 * mb, at(2000), running: true), 2.0 * mb);
    expect(r.sample(4 * mb, at(3000), running: false), isNull);
    expect(r.sample(4 * mb, at(4000), running: true), isNull);
    expect(r.sample(6 * mb, at(6000), running: true), 1.0 * mb);
  });

  testWidgets("a file's card says its kind, name and size, and stops with its ✕ while it sends", (tester) async {
    await loadFonts();
    var stopped = 0;
    for (final state in ['sending', 'paused', 'failed']) {
      await tester.pumpWidget(frame(Center(
        child: UploadFiles(
          files: const [(name: 'sales-2026.xlsx', mimeType: 'application/vnd.ms-excel', size: 180 * mb, preview: null)],
          uploads: const [(name: 'sales-2026.xlsx', sent: 64 * mb, total: 180 * mb)],
          state: state,
          onStop: () => stopped++,
        ),
      )));
      expect(find.text('XLSX'), findsOneWidget);
      expect(find.text('sales-2026.xlsx'), findsOneWidget);
      expect(find.bySemanticsLabel('Stop sending sales-2026.xlsx'), state == 'failed' ? findsNothing : findsOneWidget);
      if (state == 'sending') await tester.tap(find.bySemanticsLabel('Stop sending sales-2026.xlsx'));
    }
    expect(stopped, 1);
  });
}
