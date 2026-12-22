// When to ask for a rating, with the system's own prompt (StoreKit's,
// Play's in-app review): after a turn that ends well while its chat is on
// screen, once the app has been used on three separate days, at most once
// for each version of the app. The system decides whether the prompt shows:
// at most three times a year, and never in TestFlight.
import 'dart:convert';

import 'package:flutter/services.dart';

import '../hosted/account.dart' show KeyValues;

const reviewChannel = MethodChannel('dev.pirc.app/review');

Future<String?> _version() async {
  try {
    return await const MethodChannel('dev.pirc.app/about').invokeMethod<String>('version');
  } on Object {
    return null;
  }
}

Future<void> requestReview() async {
  try {
    await reviewChannel.invokeMethod<bool>('request');
  } on Object {
    // No prompt: nothing lost.
  }
}

class RatingAsk {
  RatingAsk({required this.prefs, this.version = _version, this.ask = requestReview, int Function()? now}) : _now = now ?? (() => DateTime.now().millisecondsSinceEpoch);

  final KeyValues prefs;
  // The app's version, "1.0.9 (35)": one ask for each.
  final Future<String?> Function() version;
  final Future<void> Function() ask;
  final int Function() _now;

  static const daysKey = 'rating.days.v1';
  static const askedKey = 'rating.asked.v1';
  static const daysNeeded = 3;

  bool _asking = false;

  String _today() {
    final d = DateTime.fromMillisecondsSinceEpoch(_now());
    return '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
  }

  Future<({String last, int days})> _days() async {
    try {
      final j = jsonDecode(await prefs.get(daysKey) ?? '') as Map<String, Object?>;
      return (last: j['last'] as String, days: j['days'] as int);
    } on Object {
      return (last: '', days: 0);
    }
  }

  /// The app was used: today counts as one of its days.
  Future<void> used() async {
    final d = await _days();
    final today = _today();
    if (d.last == today) return;
    await prefs.set(daysKey, jsonEncode({'last': today, 'days': d.days + 1}));
  }

  /// A turn ended well with its chat on screen: asks if it is time.
  Future<void> goodTurn() async {
    if (_asking) return;
    _asking = true;
    try {
      await used();
      if ((await _days()).days < daysNeeded) return;
      final v = await version() ?? '';
      if (await prefs.get(askedKey) == v) return;
      await prefs.set(askedKey, v);
      await ask();
    } finally {
      _asking = false;
    }
  }
}
