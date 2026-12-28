// Fuzzy matching for every search box: fzf's (github.com/junegunn/fzf,
// src/algo/algo.go FuzzyMatchV2 and src/result.go at f344eab, MIT,
// Copyright (c) 2013-2026 Junegunn Choi), ported, as web/core/fuzzy.ts
// ports it, line for line; cases/functions/fuzzy.json holds both to the
// same answers, fzf's own test cases among them. Positions index the
// text's UTF-16 code units, as JavaScript's do.
//
// Each word of the query is matched on its own, its letters in order, at
// the place that scores best: points for each letter, more where it starts
// a word (after a space more than after "/", ":" or a sign, then a capital
// or a digit after a letter), double that for the word's first letter, more
// for letters together, less for each gap. A match scores the sum of its
// words'. Ties go to the shorter run of the text around the match between
// spaces (fzf's "chunk": "web-app" before "web-app-ui"), then to the match
// ending sooner (fzf's "begin"), then to the order given. Case is ignored.
import 'dart:math' as math;

class FuzzyMatch {
  const FuzzyMatch(this.score, this.positions);

  final int score;
  // Indexes into the text of the characters that matched.
  final List<int> positions;

  Map<String, Object?> toJson() => {'score': score, 'positions': positions};
}

const _scoreMatch = 16;
const _gapStart = -3;
const _gapExtension = -1;
const _boundary = _scoreMatch ~/ 2;
const _nonWord = _scoreMatch ~/ 2;
const _camel123 = _boundary + _gapExtension;
const _consecutive = -(_gapStart + _gapExtension);
const _firstMultiplier = 2;
const _boundaryWhite = _boundary + 2;
const _boundaryDelimiter = _boundary + 1;

// fzf's character classes, in its order.
const _white = 0, _nonWordClass = 1, _delimiter = 2, _lowerClass = 3, _upper = 4, _letter = 5, _number = 6;

const _delimiters = '/,:;|';
final _ll = RegExp(r'\p{Ll}', unicode: true);
final _lu = RegExp(r'\p{Lu}', unicode: true);
final _n = RegExp(r'\p{N}', unicode: true);
final _l = RegExp(r'\p{L}', unicode: true);
final _s = RegExp(r'\s', unicode: true);

// A UTF-16 unit's class, as fzf's charClassOf; half of a surrogate pair is
// a sign.
int _classOf(String c) {
  if (_ll.hasMatch(c)) return _lowerClass;
  if (_lu.hasMatch(c)) return _upper;
  if (_n.hasMatch(c)) return _number;
  if (_l.hasMatch(c)) return _letter;
  if (_s.hasMatch(c)) return _white;
  if (_delimiters.contains(c)) return _delimiter;
  return _nonWordClass;
}

int _bonusFor(int prev, int c) {
  if (c >= _nonWordClass) {
    if (prev == _white) return _boundaryWhite;
    if (prev == _delimiter) return _boundaryDelimiter;
    if (prev == _nonWordClass) return _boundary;
  }
  if ((prev == _lowerClass && c == _upper) || (prev != _number && c == _number)) return _camel123;
  if (c == _nonWordClass || c == _delimiter) return _nonWord;
  if (c == _white) return _boundaryWhite;
  return 0;
}

// Lowercase letter by letter, keeping the text's length where a whole
// lowercase would change it ("İ"); Greek's final sigma as any other.
String _lower(String text) {
  final out = StringBuffer();
  for (final r in text.runes) {
    final c = String.fromCharCode(r);
    final l = c.toLowerCase();
    out.write(l.length == c.length ? l : c);
  }
  return out.toString().replaceAll('ς', 'σ');
}

// One word (lowercase, not empty) against the text: FuzzyMatchV2 over the
// whole text, forward, with positions.
FuzzyMatch? _matchWord(String p, String text, String low) {
  final m = p.length;
  final n = text.length;
  if (m > n) return null;
  // Phase 2: each place's bonus, the first row, and where each letter is
  // first found in order.
  final b = List<int>.filled(n, 0);
  final h0 = List<int>.filled(n, 0);
  final c0 = List<int>.filled(n, 0);
  final f = List<int>.filled(m, 0);
  var maxScore = 0;
  var maxPos = 0;
  var pidx = 0;
  var last = 0;
  var pchar = p[0];
  var prevH0 = 0;
  var prevClass = _white;
  var inGap = false;
  for (var off = 0; off < n; off++) {
    final cls = _classOf(text[off]);
    final ch = low[off];
    final bonus = _bonusFor(prevClass, cls);
    b[off] = bonus;
    prevClass = cls;
    if (ch == pchar) {
      if (pidx < m) {
        f[pidx] = off;
        pidx++;
        pchar = p[math.min(pidx, m - 1)];
      }
      last = off;
    }
    if (ch == p[0]) {
      final score = _scoreMatch + bonus * _firstMultiplier;
      h0[off] = score;
      c0[off] = 1;
      if (m == 1 && score > maxScore) {
        maxScore = score;
        maxPos = off;
        if (bonus >= _boundary) break;
      }
      inGap = false;
    } else {
      h0[off] = math.max(prevH0 + (inGap ? _gapExtension : _gapStart), 0);
      c0[off] = 0;
      inGap = true;
    }
    prevH0 = h0[off];
  }
  if (pidx != m) return null;
  if (m == 1) return FuzzyMatch(maxScore, [maxPos]);
  // Phase 3: the score of each letter at each place, no letter left out.
  final f0 = f[0];
  final width = last - f0 + 1;
  final h = List<int>.filled(width * m, 0);
  final c = List<int>.filled(width * m, 0);
  for (var j = 0; j < width; j++) {
    h[j] = h0[f0 + j];
    c[j] = c0[f0 + j];
  }
  for (var i = 1; i < m; i++) {
    final fi = f[i];
    final ch = p[i];
    final row = i * width;
    var gap = false;
    var left = 0;
    for (var col = fi; col <= last; col++) {
      final j = col - f0;
      var s1 = 0;
      var consecutive = 0;
      final s2 = left + (gap ? _gapExtension : _gapStart);
      if (low[col] == ch) {
        s1 = h[row - width + j - 1] + _scoreMatch;
        var bb = b[col];
        consecutive = c[row - width + j - 1] + 1;
        if (consecutive > 1) {
          final fb = b[col - consecutive + 1];
          if (bb >= _boundary && bb > fb) {
            consecutive = 1;
          } else {
            bb = math.max(bb, math.max(_consecutive, fb));
          }
        }
        if (s1 + bb < s2) {
          s1 += b[col];
          consecutive = 0;
        } else {
          s1 += bb;
        }
      }
      c[row + j] = consecutive;
      gap = s1 < s2;
      final score = math.max(math.max(s1, s2), 0);
      if (i == m - 1 && score > maxScore) {
        maxScore = score;
        maxPos = col;
      }
      h[row + j] = score;
      left = score;
    }
  }
  // Phase 4: back from the best end to the letters it took.
  final positions = <int>[];
  var i = m - 1;
  var j = maxPos;
  var preferMatch = true;
  for (;;) {
    final ii = i * width;
    final j0 = j - f0;
    final s = h[ii + j0];
    final s1 = i > 0 && j >= f[i] ? h[ii - width + j0 - 1] : 0;
    final s2 = j > f[i] ? h[ii + j0 - 1] : 0;
    final row = i;
    if (s > s1 && (s > s2 || (s == s2 && preferMatch))) {
      positions.add(j);
      if (i == 0) break;
      i--;
    }
    preferMatch = c[ii + j0] > 1 || (row + 1 < m && j < last && j + 1 >= f[row + 1] && c[ii + width + j0 + 1] > 0);
    j--;
  }
  return FuzzyMatch(maxScore, positions.reversed.toList());
}

final _space = RegExp(r'\s+');

// Each word's match, or null when a word is missing; with where the
// first-ending word's match ends, for the tie-break.
({FuzzyMatch m, int end})? _words(String query, String text) {
  final low = _lower(text);
  final seen = <int>{};
  var score = 0;
  int? end;
  for (final word in _lower(query).split(_space).where((w) => w.isNotEmpty)) {
    final m = _matchWord(word, text, low);
    if (m == null) return null;
    score += m.score;
    seen.addAll(m.positions);
    final e = m.positions.last + 1;
    end = end == null ? e : math.min(end, e);
  }
  return (m: FuzzyMatch(score, seen.toList()..sort()), end: end ?? 0);
}

// The query against the text, ignoring case; null when a word is missing.
// An empty query matches everything with no score.
FuzzyMatch? fuzzy(String query, String text) => _words(query, text)?.m;

// fzf's tie-breaks after the score: the length of the run of the text
// between spaces around the match ("chunk"), then where the first word to
// end ends ("begin").
(int, int) _ties(String text, FuzzyMatch m, int end) {
  if (m.positions.isEmpty) return (0, 0);
  var b = m.positions.first;
  var e = m.positions.last + 1;
  while (b > 0 && !_s.hasMatch(text[b - 1])) {
    b--;
  }
  while (e < text.length && !_s.hasMatch(text[e])) {
    e++;
  }
  return (e - b, end);
}

// The items that match, best first, ties as fzf breaks them and then in
// the order given. With `name`, those whose name alone matches come before
// those matched only elsewhere in their text. With no query, every item,
// in order.
List<({T item, FuzzyMatch match})> rank<T>(String query, List<T> items, String Function(T) text, {String Function(T)? name}) {
  final out = <({T item, FuzzyMatch match, int i, (int, int) t, int named})>[];
  for (final (i, item) in items.indexed) {
    final t = text(item);
    final w = _words(query, t);
    if (w == null) continue;
    final named = name != null && query.trim().isNotEmpty && _words(query, name(item)) != null ? 0 : 1;
    out.add((item: item, match: w.m, i: i, t: _ties(t, w.m, w.end), named: named));
  }
  out.sort((a, b) {
    if (a.named != b.named) return a.named - b.named;
    if (a.match.score != b.match.score) return b.match.score - a.match.score;
    if (a.t.$1 != b.t.$1) return a.t.$1 - b.t.$1;
    if (a.t.$2 != b.t.$2) return a.t.$2 - b.t.$2;
    return a.i - b.i;
  });
  return [for (final x in out) (item: x.item, match: x.match)];
}
