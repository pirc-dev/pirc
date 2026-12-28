// Fuzzy matching for every search box: fzf's (github.com/junegunn/fzf,
// src/algo/algo.go FuzzyMatchV2 and src/result.go at f344eab, MIT,
// Copyright (c) 2013-2026 Junegunn Choi), ported. app/lib/core/fuzzy.dart
// is the same port; cases/functions/fuzzy.json holds both to the same
// answers, fzf's own test cases among them.
//
// Each word of the query is matched on its own, its letters in order, at
// the place that scores best: points for each letter, more where it starts
// a word (after a space more than after "/", ":" or a sign, then a capital
// or a digit after a letter), double that for the word's first letter, more
// for letters together, less for each gap. A match scores the sum of its
// words'. Ties go to the shorter run of the text around the match between
// spaces (fzf's "chunk": "web-app" before "web-app-ui"), then to the match
// ending sooner (fzf's "begin"), then to the order given. Case is ignored.

export interface Match {
  score: number;
  // Indexes into the text of the characters that matched, for highlighting.
  positions: number[];
}

const SCORE_MATCH = 16;
const GAP_START = -3;
const GAP_EXTENSION = -1;
const BOUNDARY = SCORE_MATCH / 2;
const NON_WORD = SCORE_MATCH / 2;
const CAMEL_123 = BOUNDARY + GAP_EXTENSION;
const CONSECUTIVE = -(GAP_START + GAP_EXTENSION);
const FIRST_MULTIPLIER = 2;
const BOUNDARY_WHITE = BOUNDARY + 2;
const BOUNDARY_DELIMITER = BOUNDARY + 1;

const enum Class { White, NonWord, Delimiter, Lower, Upper, Letter, Number }

const DELIMITERS = "/,:;|";

// A UTF-16 unit's class, as fzf's charClassOf; half of a surrogate pair is
// a sign.
function classOf(c: string): Class {
  if (/\p{Ll}/u.test(c)) return Class.Lower;
  if (/\p{Lu}/u.test(c)) return Class.Upper;
  if (/\p{N}/u.test(c)) return Class.Number;
  if (/\p{L}/u.test(c)) return Class.Letter;
  if (/\s/u.test(c)) return Class.White;
  if (DELIMITERS.includes(c)) return Class.Delimiter;
  return Class.NonWord;
}

function bonusFor(prev: Class, c: Class): number {
  if (c >= Class.NonWord) {
    if (prev === Class.White) return BOUNDARY_WHITE;
    if (prev === Class.Delimiter) return BOUNDARY_DELIMITER;
    if (prev === Class.NonWord) return BOUNDARY;
  }
  if ((prev === Class.Lower && c === Class.Upper) || (prev !== Class.Number && c === Class.Number)) return CAMEL_123;
  if (c === Class.NonWord || c === Class.Delimiter) return NON_WORD;
  if (c === Class.White) return BOUNDARY_WHITE;
  return 0;
}

// Lowercase unit by unit, keeping the text's length where a whole
// lowercase would change it ("İ"), so that positions index the text as
// given; Greek's final sigma as any other.
const lower = (text: string) => text.replace(/./gsu, (c) => {
  const l = c.toLowerCase();
  return l.length === c.length ? l : c;
}).replaceAll("ς", "σ");

interface Word { score: number; positions: number[] }

// One word (lowercase, not empty) against the text: FuzzyMatchV2 over the
// whole text, forward, with positions.
function matchWord(p: string, text: string, low: string): Word | undefined {
  const M = p.length;
  const N = text.length;
  if (M > N) return undefined;
  // Phase 2: each place's bonus, the first row, and where each letter is
  // first found in order.
  const B = new Array<number>(N);
  const H0 = new Array<number>(N);
  const C0 = new Array<number>(N);
  const F = new Array<number>(M);
  let maxScore = 0;
  let maxPos = 0;
  let pidx = 0;
  let last = 0;
  let pchar = p[0];
  let prevH0 = 0;
  let prevClass = Class.White;
  let inGap = false;
  for (let off = 0; off < N; off++) {
    const cls = classOf(text[off]);
    const ch = low[off];
    const bonus = bonusFor(prevClass, cls);
    B[off] = bonus;
    prevClass = cls;
    if (ch === pchar) {
      if (pidx < M) {
        F[pidx] = off;
        pidx++;
        pchar = p[Math.min(pidx, M - 1)];
      }
      last = off;
    }
    if (ch === p[0]) {
      const score = SCORE_MATCH + bonus * FIRST_MULTIPLIER;
      H0[off] = score;
      C0[off] = 1;
      if (M === 1 && score > maxScore) {
        maxScore = score;
        maxPos = off;
        if (bonus >= BOUNDARY) break;
      }
      inGap = false;
    } else {
      H0[off] = Math.max(prevH0 + (inGap ? GAP_EXTENSION : GAP_START), 0);
      C0[off] = 0;
      inGap = true;
    }
    prevH0 = H0[off];
  }
  if (pidx !== M) return undefined;
  if (M === 1) return { score: maxScore, positions: [maxPos] };
  // Phase 3: the score of each letter at each place, no letter left out.
  const f0 = F[0];
  const width = last - f0 + 1;
  const H = new Array<number>(width * M).fill(0);
  const C = new Array<number>(width * M).fill(0);
  for (let j = 0; j < width; j++) {
    H[j] = H0[f0 + j];
    C[j] = C0[f0 + j];
  }
  for (let i = 1; i < M; i++) {
    const f = F[i];
    const ch = p[i];
    const row = i * width;
    let gap = false;
    let left = 0;
    for (let col = f; col <= last; col++) {
      const j = col - f0;
      let s1 = 0;
      let consecutive = 0;
      const s2: number = left + (gap ? GAP_EXTENSION : GAP_START);
      if (low[col] === ch) {
        s1 = H[row - width + j - 1] + SCORE_MATCH;
        let b = B[col];
        consecutive = C[row - width + j - 1] + 1;
        if (consecutive > 1) {
          const fb = B[col - consecutive + 1];
          if (b >= BOUNDARY && b > fb) consecutive = 1;
          else b = Math.max(b, CONSECUTIVE, fb);
        }
        if (s1 + b < s2) {
          s1 += B[col];
          consecutive = 0;
        } else {
          s1 += b;
        }
      }
      C[row + j] = consecutive;
      gap = s1 < s2;
      const score = Math.max(s1, s2, 0);
      if (i === M - 1 && score > maxScore) {
        maxScore = score;
        maxPos = col;
      }
      H[row + j] = score;
      left = score;
    }
  }
  // Phase 4: back from the best end to the letters it took.
  const positions: number[] = [];
  let i = M - 1;
  let j = maxPos;
  let preferMatch = true;
  for (;;) {
    const I = i * width;
    const j0 = j - f0;
    const s = H[I + j0];
    const s1 = i > 0 && j >= F[i] ? H[I - width + j0 - 1] : 0;
    const s2 = j > F[i] ? H[I + j0 - 1] : 0;
    const row = i;
    if (s > s1 && (s > s2 || (s === s2 && preferMatch))) {
      positions.push(j);
      if (i === 0) break;
      i--;
    }
    preferMatch = C[I + j0] > 1 || (row + 1 < M && j < last && j + 1 >= F[row + 1] && C[I + width + j0 + 1] > 0);
    j--;
  }
  return { score: maxScore, positions: positions.reverse() };
}

// Each word's match, or none when a word is missing; with where the
// first-ending word's match ends, for the tie-break.
function words(query: string, text: string): { m: Match; end: number } | undefined {
  const low = lower(text);
  const seen = new Set<number>();
  let score = 0;
  let end = Infinity;
  for (const word of lower(query).split(/\s+/).filter(Boolean)) {
    const m = matchWord(word, text, low);
    if (!m) return undefined;
    score += m.score;
    for (const p of m.positions) seen.add(p);
    end = Math.min(end, m.positions.at(-1)! + 1);
  }
  return { m: { score, positions: [...seen].sort((a, b) => a - b) }, end: end === Infinity ? 0 : end };
}

// The query against the text, ignoring case; none when a word is missing.
// An empty query matches everything with no score.
export function fuzzy(query: string, text: string): Match | undefined {
  return words(query, text)?.m;
}

// fzf's tie-breaks after the score: the length of the run of the text
// between spaces around the match ("chunk"), then where the first word to
// end ends ("begin").
function ties(text: string, m: Match, end: number): [number, number] {
  if (!m.positions.length) return [0, 0];
  let b = m.positions[0];
  let e = m.positions.at(-1)! + 1;
  while (b > 0 && !/\s/u.test(text[b - 1])) b--;
  while (e < text.length && !/\s/u.test(text[e])) e++;
  return [e - b, end];
}

// The items that match, best first, ties as fzf breaks them and then in
// the order given. With `name`, those whose name alone matches come before
// those matched only elsewhere in their text. With no query, every item,
// in order.
export function rank<T>(query: string, items: T[], text: (item: T) => string, name?: (item: T) => string): { item: T; match: Match }[] {
  const out: { item: T; match: Match; i: number; t: [number, number]; named: number }[] = [];
  items.forEach((item, i) => {
    const t = text(item);
    const w = words(query, t);
    if (!w) return;
    const named = name && query.trim() && words(query, name(item)) ? 0 : 1;
    out.push({ item, match: w.m, i, t: ties(t, w.m, w.end), named });
  });
  return out
    .sort((a, b) => a.named - b.named || b.match.score - a.match.score || a.t[0] - b.t[0] || a.t[1] - b.t[1] || a.i - b.i)
    .map(({ item, match }) => ({ item, match }));
}
