// One of pi's questions, in the composer's place while it waits: pi cannot
// read a message until it is answered. A confirm's No and Yes, a select's
// options, each with a note for pi that goes with the answer; an input's
// text, which is the answer; "Dismiss and stop turn", which closes the question
// and stops the turn. A questionnaire's questions, each with the options
// the model wrote and room for the person's own words, then one Send. An editor or an extension's own dialog only pi's
// terminal can answer: where pi runs, and Stop, which ends the turn but
// leaves the dialog open there.
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';

import '../app/model.dart';
import '../core/names.dart';
import '../core/protocol.dart' show QuestionnaireReply;
import '../core/question_text.dart';
import '../core/view.dart';
import 'look.dart';
import 'selectable.dart';
import 'adaptive.dart';
import 'keys.dart';

class QuestionDock extends StatefulWidget {
  const QuestionDock({super.key, required this.q, required this.more, required this.model, required this.session, this.room});
  final QuestionView q;
  // The screen's height above the keyboard, as the chat read it: under its
  // scaffold the keyboard is no longer in the MediaQuery.
  final double? room;
  // Questions waiting after this one.
  final int more;
  final PircModel model;
  final SessionView session;

  @override
  State<QuestionDock> createState() => _QuestionDockState();
}

class _QuestionDockState extends State<QuestionDock> with ScreenKeys {
  final _note = TextEditingController();
  final _text = TextEditingController();
  // A questionnaire's: the options picked and the own words, by question.
  final _picked = <int, Set<int>>{};
  final _own = <int, TextEditingController>{};
  var _sending = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _note.addListener(_changed);
    _text.addListener(_changed);
  }

  @override
  void dispose() {
    _note.dispose();
    _text.dispose();
    for (final c in _own.values) {
      c.dispose();
    }
    super.dispose();
  }

  void _changed() => setState(() {});

  // A hardware keyboard's keys (keys.dart), as in a terminal: a select's
  // number picks that option; not while typing (the note goes with it,
  // written first). A confirm has none: n is the next session waiting.
  @override
  bool onKey(KeyEvent e) {
    final q = widget.q;
    if (_sending || anyModifier || !q.answerable) return false;
    final ch = e.character;
    final n = int.tryParse(ch ?? '');
    if (q.kind == 'select' && n != null && n >= 1 && n <= math.min(9, q.options?.length ?? 0)) {
      _answer(option: n - 1);
      return true;
    }
    return false;
  }

  // Dismiss and stop turn, asked first: it ends pi's turn, which a tap near the
  // header could do by mistake.
  Future<void> _dismiss() async {
    final sure = await showAlert<bool>(
      context,
      title: const Text("Stop the turn?"),
      content: const Padding(padding: EdgeInsets.only(top: 6), child: Text('The question is dismissed, unanswered, and pi stops what it is doing.')),
      actions: const [AlertAction('Cancel', false, primary: true), AlertAction('Dismiss and stop turn', true, destructive: true)],
    );
    if (sure == true && mounted) await _answer(dismissed: true);
  }

  TextEditingController _ownOf(int i) => _own.putIfAbsent(i, () {
        final c = TextEditingController();
        c.addListener(() {
          // A single choice is an option or the person's words, not both.
          if (c.text.trim().isNotEmpty && widget.q.items?[i].multiSelect == false) _picked.remove(i);
          _changed();
        });
        return c;
      });

  void _pick(int i, int option) {
    final multi = widget.q.items?[i].multiSelect ?? false;
    setState(() {
      final p = _picked.putIfAbsent(i, () => {});
      if (multi) {
        if (!p.remove(option)) p.add(option);
      } else {
        p
          ..clear()
          ..add(option);
        _own[i]?.clear();
      }
    });
    HapticFeedback.selectionClick();
  }

  // One reply for each question, once each has an option or words.
  List<QuestionnaireReply>? get _replies {
    final items = widget.q.items ?? const [];
    final out = <QuestionnaireReply>[];
    for (final (i, _) in items.indexed) {
      final picked = (_picked[i] ?? const <int>{}).toList()..sort();
      final text = _own[i]?.text.trim() ?? '';
      if (picked.isEmpty && text.isEmpty) return null;
      out.add(QuestionnaireReply(options: picked, text: text));
    }
    return out;
  }

  Future<void> _answer({int? option, bool? confirmed, String? text, List<QuestionnaireReply>? replies, bool dismissed = false}) async {
    HapticFeedback.lightImpact();
    setState(() => _sending = true);
    final note = dismissed || text != null ? '' : _note.text.trim();
    final o = await widget.model.answer(widget.session.id, widget.q.id, option: option, confirmed: confirmed, text: text, replies: replies, dismissed: dismissed, note: note);
    if (mounted) {
      setState(() {
        _sending = false;
        _error = o.ok ? null : o.message;
      });
    }
  }

  Future<void> _stop() async {
    setState(() => _sending = true);
    final o = await widget.model.stop(widget.session.id);
    if (mounted) {
      setState(() {
        _sending = false;
        _error = o.ok ? null : o.message;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final q = widget.q;
    final items = q.kind == 'questionnaire' ? q.items ?? const <QuestionnaireItemView>[] : const <QuestionnaireItemView>[];
    // A questionnaire's title is its first question, shown with the others.
    final lines = items.isNotEmpty ? [items.length == 1 ? 'pi asks' : 'pi asks ${items.length} questions'] : q.title.split('\n');
    final blocks = questionBlocks(items.isNotEmpty ? q.message ?? '' : [...lines.skip(1), ?q.message].join('\n'));
    final answerable = q.answerable && (const {'confirm', 'select', 'input'}.contains(q.kind) || items.isNotEmpty);

    Widget button(String label, VoidCallback f, {bool primary = false, Widget? lead, bool enabled = true}) => Press(
          padding: const EdgeInsets.symmetric(horizontal: 14),
          minimumSize: const Size(0, 46),
          color: primary ? look.accent : look.wash2,
          borderRadius: BorderRadius.circular(13),
          onPressed: _sending || !enabled ? null : f,
          child: Align(
            alignment: lead != null ? Alignment.centerLeft : Alignment.center,
            widthFactor: lead != null ? null : 1,
            child: Row(mainAxisSize: lead != null ? MainAxisSize.max : MainAxisSize.min, children: [
              ?lead,
              Flexible(child: Text(label, style: look.text(size: 15.5, weight: lead != null ? FontWeight.w500 : FontWeight.w600, color: primary ? look.onAccent : look.ink, spacing: 0))),
            ]),
          ),
        );

    Widget field(TextEditingController c, String placeholder, {ValueChanged<String>? submit, bool prose = false}) => CupertinoTextField(selectionControls: fieldHandles, contextMenuBuilder: fieldMenu, magnifierConfiguration: fieldMagnifier, 
          controller: c,
          placeholder: placeholder,
          minLines: 1,
          maxLines: 4,
          // A note is a sentence; an answer is often a name or a path.
          textCapitalization: prose ? TextCapitalization.sentences : TextCapitalization.none,
          textInputAction: submit != null ? TextInputAction.send : TextInputAction.newline,
          onSubmitted: submit,
          style: look.text(size: 15),
          placeholderStyle: look.text(size: 15, color: look.ink3),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(14), border: Border.all(color: c.text.isNotEmpty ? look.accent : look.rule)),
        );

    final eyebrow = Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
      Container(width: 7, height: 7, decoration: BoxDecoration(color: look.accent, shape: BoxShape.circle)),
      Text(answerable ? 'PI ASKS' : 'PI ASKS IN ITS TERMINAL', style: look.text(size: 12, weight: FontWeight.w600, color: look.accent, spacing: 0.5)),
    ]);

    // The question, scrolled within the dock when it is long, so that its
    // answers stay in view.
    final question = Selectable(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 6, children: [
        Text(lines.first.isNotEmpty ? lines.first : 'pi asks', style: look.text(size: 16, weight: FontWeight.w600, spacing: 0)),
        for (final b in blocks)
          switch (b) {
            QuestionText(:final text) => Text(text, style: look.text(size: 14, color: look.ink2, spacing: 0)),
            QuestionField(:final label, :final value) => Text.rich(TextSpan(children: [
                TextSpan(text: '$label  ', style: look.text(size: 14, color: look.ink3, spacing: 0)),
                TextSpan(text: value, style: look.text(size: 14, color: look.ink, spacing: 0)),
              ])),
            QuestionCode(:final code, :final label) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 4, children: [
                if (label != null) Text(label, style: look.text(size: 14, color: look.ink3, spacing: 0)),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
                  decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(10)),
                  // Wrapped, as the web page's: what is asked about (the
                  // command an action runs) is read whole before Yes, never
                  // cut off at the edge of a box that scrolls sideways.
                  child: Text(code, style: look.mono(size: 12.5, color: look.ink).copyWith(height: 1.45)),
                ),
              ]),
            QuestionGap() => const SizedBox(height: 2),
          },
        if (widget.more > 0) Text('${widget.more} more after this one', style: look.text(size: 13, color: look.ink3, spacing: 0)),
      ]),
    );

    // What is left above the keyboard: everything under the eyebrow scrolls
    // within a share of it, so that on a small phone with the keyboard up
    // no option nor the note is out of reach; the question's own text
    // within a share of that, as before when there is room.
    final media = MediaQuery.of(context);
    final full = media.size.height - media.padding.top;
    final left = widget.room ?? full;
    // Less of it with the keyboard up, so that the chat keeps a little.
    final budget = math.max(120.0, left * (left < full - 1 ? 0.4 : 0.7));
    final questionMax = math.min(media.size.height * 0.38, budget * 0.6);

    return Semantics(
      label: 'pi asks',
      container: true,
      child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          // The eyebrow, with Dismiss at its end as a whole 44 points.
          SizedBox(
            height: 44,
            child: Row(children: [
              eyebrow,
              const Spacer(),
              if (answerable)
                Press(
                  padding: const EdgeInsets.symmetric(horizontal: 4),
                  minimumSize: const Size(44, 44),
                  onPressed: _sending ? null : _dismiss,
                  child: Text('Dismiss and stop turn', style: look.text(size: 14, weight: FontWeight.w500, color: look.block, spacing: 0)),
                ),
            ]),
          ),
          ConstrainedBox(
            constraints: BoxConstraints(maxHeight: budget),
            child: SingleChildScrollView(
              child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 10, children: [
        ConstrainedBox(
          constraints: BoxConstraints(maxHeight: questionMax),
          child: SingleChildScrollView(child: question),
        ),
        if (!answerable) ...[
          Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 4, children: [
            Text("Only pi's terminal can answer this. Once it does, the box to write in comes back here.", style: look.text(size: 14, color: look.ink2, spacing: 0)),
            Text([where(widget.session), widget.session.cwd].where((x) => x.isNotEmpty).join(' · '), style: look.text(size: 12.5, color: look.ink3, spacing: 0)),
          ]),
          Align(
            alignment: Alignment.centerLeft,
            child: Press(
              padding: EdgeInsets.zero,
              minimumSize: const Size(44, 44),
              onPressed: _sending ? null : _stop,
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
                decoration: BoxDecoration(border: Border.all(color: look.block), borderRadius: BorderRadius.circular(14)),
                child: Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
                  Container(width: 9, height: 9, decoration: BoxDecoration(color: look.block, borderRadius: BorderRadius.circular(1.5))),
                  Text('Stop turn', style: look.text(size: 14, weight: FontWeight.w600, color: look.block, spacing: 0)),
                ]),
              ),
            ),
          ),
          Text("Stop ends pi's turn; the dialog stays in the terminal until it is answered there.", style: look.text(size: 12.5, color: look.ink3, spacing: 0)),
        ],
        if (answerable && q.kind == 'select')
          Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 8, children: [
            for (final (i, o) in (q.options ?? const <String>[]).indexed)
              button(o, () => _answer(option: i), lead: SizedBox(width: 22, child: Text('${i + 1}', style: look.text(size: 15.5, color: look.ink3, spacing: 0).copyWith(fontFeatures: const [FontFeature.tabularFigures()])))),
          ]),
        if (answerable)
          for (final (i, item) in items.indexed)
            Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 8, children: [
              if (item.header.isNotEmpty) Text(item.header.toUpperCase(), style: look.text(size: 12, weight: FontWeight.w600, color: look.ink3, spacing: 0.5)),
              Text(item.question, style: look.text(size: 15, weight: FontWeight.w500, spacing: 0)),
              if (item.multiSelect) Text('Pick any', style: look.text(size: 12.5, color: look.ink3, spacing: 0)),
              for (final (j, o) in item.options.indexed)
                _Option(
                  label: o.label,
                  description: o.description,
                  picked: _picked[i]?.contains(j) ?? false,
                  multi: item.multiSelect,
                  onTap: _sending ? null : () => _pick(i, j),
                ),
              field(_ownOf(i), item.multiSelect ? 'Add your own words' : 'Or answer in your own words', prose: true),
            ]),
        if (answerable && q.kind != 'input') ...[
          field(_note, 'Add a note for pi', prose: true),
          if (_note.text.isNotEmpty) Text('pi gets the note with your answer.', style: look.text(size: 12.5, color: look.ink3, spacing: 0)),
        ],
        if (answerable && q.kind == 'confirm')
          Row(spacing: 8, children: [
            Expanded(child: button('No', () => _answer(confirmed: false))),
            Expanded(child: button('Yes', () => _answer(confirmed: true), primary: true)),
          ]),
        if (answerable && items.isNotEmpty) button('Send', () => _answer(replies: _replies), primary: true, enabled: _replies != null),
        if (answerable && q.kind == 'input') ...[
          field(_text, q.placeholder ?? 'Your answer', submit: (v) => _answer(text: v)),
          button('Send', () => _answer(text: _text.text), primary: true),
        ],
        if (_error != null) Text(_error!, style: look.text(size: 13.5, color: look.block, spacing: 0)),
              ]),
            ),
          ),
      ]),
    );
  }
}

// One of a questionnaire's options, with the model's line on it, marked
// when picked: a round mark for a single choice, a square one for any.
class _Option extends StatelessWidget {
  const _Option({required this.label, this.description, required this.picked, required this.multi, required this.onTap});
  final String label;
  final String? description;
  final bool picked;
  final bool multi;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Semantics(
      button: true,
      selected: picked,
      child: Press(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
        minimumSize: const Size(0, 46),
        color: picked ? look.accent.withValues(alpha: 0.12) : look.wash2,
        borderRadius: BorderRadius.circular(13),
        onPressed: onTap,
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Container(
              width: 18,
              height: 18,
              decoration: BoxDecoration(
                color: picked ? look.accent : null,
                border: Border.all(color: picked ? look.accent : look.ink3, width: 1.5),
                borderRadius: BorderRadius.circular(multi ? 4 : 9),
              ),
              child: picked ? Icon(CupertinoIcons.check_mark, size: 12, color: look.onAccent) : null,
            ),
          ),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 2, children: [
              Text(label, style: look.text(size: 15.5, weight: FontWeight.w500, color: look.ink, spacing: 0)),
              if (description != null) Text(description!, style: look.text(size: 13, color: look.ink2, spacing: 0)),
            ]),
          ),
        ]),
      ),
    );
  }
}
