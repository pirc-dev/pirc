// When the app asks for a rating (lib/app/rating.dart): after a turn that
// ends well with its chat on screen, on the third day of use or later, once
// a version.
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/app/rating.dart';
import 'package:pirc/hosted/account.dart';

void main() {
  late MemoryValues prefs;
  late int asked;
  late int now;
  var version = '1.0.9 (35)';
  RatingAsk rating() => RatingAsk(prefs: prefs, version: () async => version, ask: () async => asked++, now: () => now);
  const day = 24 * 60 * 60 * 1000;

  setUp(() {
    prefs = MemoryValues();
    asked = 0;
    now = DateTime(2026, 12, 22, 10).millisecondsSinceEpoch;
    version = '1.0.9 (35)';
  });

  test('never on the first day, nor the second', () async {
    final r = rating();
    await r.used();
    await r.goodTurn();
    now += day;
    await r.goodTurn();
    expect(asked, 0);
  });

  test('on the third day of use, once a version', () async {
    final r = rating();
    for (var i = 0; i < 3; i++) {
      await r.used();
      await r.used();
      now += day;
    }
    now -= day;
    await r.goodTurn();
    expect(asked, 1);
    await r.goodTurn();
    now += 5 * day;
    await rating().goodTurn();
    expect(asked, 1, reason: 'asked for this version already');
    version = '1.0.10 (36)';
    await rating().goodTurn();
    expect(asked, 2, reason: 'a new version asks again');
  });

  test('days, not uses: many on one day count once', () async {
    final r = rating();
    for (var i = 0; i < 10; i++) {
      await r.used();
      now += 60 * 1000;
    }
    await r.goodTurn();
    expect(asked, 0);
  });
}
