// Activity: the list as what needs the person, across every computer, as
// the web page's (activity.ts). Each session is in one place: asking, then
// a turn that failed and is not yet read, then working, then finished and
// not yet read (new); or quiet. Its choices, how it groups and whether
// quiet sessions show, are kept until changed.
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../core/view.dart';

enum Need { asking, failed, working, done }

// The error of a session's last turn, when that turn failed (its notice);
// empty when the agent gave none. Null while it works or once a turn did
// not fail.
String? failureOf(SessionView s) => s.working || s.compacting || s.notice?.kind != 'failed' ? null : s.notice!.text;

Need? needOf(SessionView s, bool news) {
  if ((s.questions ?? const []).isNotEmpty) return Need.asking;
  if (s.working || s.compacting) return Need.working;
  if (!news) return null;
  return failureOf(s) != null ? Need.failed : Need.done;
}

@immutable
class ActivityChoice {
  const ActivityChoice({this.on = false, this.byPlace = false, this.quiet = false});

  final bool on;
  // Under computers and groups, rather than by what needs the person.
  final bool byPlace;
  // Quiet sessions listed too, after the rest.
  final bool quiet;

  ActivityChoice copyWith({bool? on, bool? byPlace, bool? quiet}) => ActivityChoice(on: on ?? this.on, byPlace: byPlace ?? this.byPlace, quiet: quiet ?? this.quiet);

  factory ActivityChoice.fromJson(String? text) {
    if (text == null) return const ActivityChoice();
    try {
      final j = jsonDecode(text);
      if (j is! Map) return const ActivityChoice();
      return ActivityChoice(on: j['on'] == true, byPlace: j['by'] == 'place', quiet: j['quiet'] == true);
    } on FormatException {
      return const ActivityChoice();
    }
  }

  String toJson() => jsonEncode({'on': on, 'by': byPlace ? 'place' : 'need', 'quiet': quiet});

  @override
  bool operator ==(Object other) => other is ActivityChoice && other.on == on && other.byPlace == byPlace && other.quiet == quiet;

  @override
  int get hashCode => Object.hash(on, byPlace, quiet);
}

// What a working session is doing now, in a line, as the web page's: a
// command after "\$", a file changed after "✎", anything else as said.
String doingSaid(DoingView d) => switch (d.kind) {
      6 => '\$ ${d.summary}',
      2 || 3 || 4 => '✎ ${d.summary}',
      _ => d.summary,
    };
