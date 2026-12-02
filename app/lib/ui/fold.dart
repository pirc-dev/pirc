// A long message from another extension, folded to its start, as the web
// page folds it (web/page/src/fold.ts): a background agent's result can run
// to pages, and ends with what it tells the model. Its first lines, up to
// [foldHead] of them and never inside a code block, then how many more;
// null when it is short.
import 'dart:math' as math;

const foldHead = 6;
const _longLines = 10;
const _longChars = 700;

({String head, int more})? foldText(String text) {
  final lines = text.trim().split('\n');
  if (lines.length <= _longLines && text.length <= _longChars) return null;
  var end = 0;
  var fenced = false;
  var chars = 0;
  final fence = RegExp(r'^\s*(```|~~~)');
  for (var i = 0; i < math.min(lines.length, foldHead); i++) {
    if (fence.hasMatch(lines[i])) fenced = !fenced;
    chars += lines[i].length;
    if (!fenced) end = i + 1;
    if (chars > _longChars / 2 && !fenced) break;
  }
  if (end == 0) end = 1;
  // Not ending on a blank line or a heading alone.
  final heading = RegExp(r'^#{1,6}\s');
  while (end > 1 && (lines[end - 1].trim().isEmpty || heading.hasMatch(lines[end - 1]))) {
    end--;
  }
  final more = lines.skip(end).where((l) => l.trim().isNotEmpty).length;
  return more > 0 ? (head: lines.take(end).join('\n'), more: more) : null;
}
