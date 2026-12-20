// The "/" menu of the composer: which of a session's commands match what is
// typed, and what choosing one does, as web/core/commands.ts. The session's
// list says how each runs from here (session.proto, Command): as itself, as
// an action, by setting a setting, or only in the terminal.
import 'fuzzy.dart';

class CommandView {
  const CommandView({required this.name, this.description, this.hint, this.atComputer = false, this.action, this.takes, this.setting});

  factory CommandView.fromJson(Map<String, dynamic> j) => CommandView(
        name: j['name'] as String,
        description: j['description'] as String?,
        hint: j['hint'] as String?,
        atComputer: j['atComputer'] as bool? ?? false,
        action: j['action'] as String?,
        takes: j['takes'] as int?,
        setting: j['setting'] as String?,
      );

  // Without the leading slash.
  final String name;
  final String? description;
  // What it takes after its name, as the agent words it ("<instructions>").
  final String? hint;
  final bool atComputer;
  // The action that does the same from here, and what that action takes
  // (1 a message, 2 text, 3 a past session; none else).
  final String? action;
  final int? takes;
  // The setting it sets ("model", "effort").
  final String? setting;
}

final _slash = RegExp(r'^/(\S*)$');

// What is being looked up: the name typed so far after a "/" that starts
// the box, while no space follows it; null else.
String? slashQuery(String text) => _slash.firstMatch(text)?.group(1);

// The commands matching [query]: those that run from here first, then those
// only for the terminal; each part best match first, or by name with no
// query.
List<CommandView> commandMenu(List<CommandView> commands, String query) {
  final sorted = [...commands]..sort((a, b) => a.name.compareTo(b.name));
  final found = [for (final r in rank(query, sorted, (c) => c.name)) r.item];
  return [...found.where((c) => !c.atComputer), ...found.where((c) => c.atComputer)];
}

// What choosing a command does: fill the box with "/name " for its
// arguments, send it as it is, open the picker its action takes, open its
// setting's sheet, or nothing, as it runs only in the terminal.
sealed class Choice {
  const Choice();
  Map<String, Object> toJson();
}

class Fill extends Choice {
  const Fill();
  @override
  Map<String, Object> toJson() => {'kind': 'fill'};
}

class SendIt extends Choice {
  const SendIt();
  @override
  Map<String, Object> toJson() => {'kind': 'send'};
}

class Pick extends Choice {
  const Pick(this.takes);
  final int takes;
  @override
  Map<String, Object> toJson() => {'kind': 'pick', 'takes': takes};
}

class OpenSetting extends Choice {
  const OpenSetting(this.id);
  final String id;
  @override
  Map<String, Object> toJson() => {'kind': 'setting', 'id': id};
}

class Terminal extends Choice {
  const Terminal();
  @override
  Map<String, Object> toJson() => {'kind': 'terminal'};
}

Choice choiceOf(CommandView c) {
  if (c.atComputer) return const Terminal();
  if (c.setting != null && c.setting!.isNotEmpty) return OpenSetting(c.setting!);
  if (c.action != null && c.action!.isNotEmpty) {
    if (c.takes == 1 || c.takes == 3) return Pick(c.takes!);
    return c.takes == 2 ? const Fill() : const SendIt();
  }
  return const Fill();
}
