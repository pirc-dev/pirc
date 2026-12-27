// One of pi's questions, in the composer's place while it waits: pi cannot
// read a message until it is answered. A confirm's No and Yes, a select's
// options, each with a note for pi that goes with the answer; an input's
// text, which is the answer; "Dismiss and stop turn", which closes the question
// and stops the turn, or with no turn running "Dismiss", which closes it
// alone, as the terminal's Escape. A questionnaire is asked a question at a time, as
// the web page's (Ask.tsx): a step for each, Back and Next, Send on the
// last saying what is unanswered; each question with the options the
// model wrote and room for the person's own words. An editor or an
// extension's own dialog only pi's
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
import 'agent_mark.dart' show agentNameOf;
import 'keys.dart';
import 'keyboard_drag.dart';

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
  // The question shown, a step at a time.
  var _at = 0;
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
    // A questionnaire's number picks an option of the question shown.
    final items = q.kind == 'questionnaire' ? q.items ?? const <QuestionnaireItemView>[] : const <QuestionnaireItemView>[];
    if (items.isNotEmpty && _at < items.length && n != null && n >= 1 && n <= math.min(9, items[_at].options.length)) {
      _pick(_at, n - 1);
      return true;
    }
    return false;
  }

  // Dismiss and stop turn, asked first: it ends pi's turn, which a tap near the
  // header could do by mistake. With no turn running (a command's dialog,
  // such as /mcp's) there is nothing to stop: Dismiss alone, at once.
  Future<void> _dismiss() async {
    if (!widget.session.working) return _answer(dismissed: true);
    final sure = await showAlert<bool>(
      context,
      title: const Text("Stop the turn?"),
      content: Padding(padding: const EdgeInsets.only(top: 6), child: Text('The question is dismissed, unanswered, and ${agentNameOf(widget.session.agent, widget.session.agentName)} stops what it is doing.')),
      actions: const [AlertAction('Cancel', false, primary: true), AlertAction('Dismiss and stop turn', true, destructive: true)],
    );
    if (sure == true && mounted) await _answer(dismissed: true);
  }

  TextEditingController _ownOf(int i) => _own.putIfAbsent(i, () {
        final c = TextEditingController();
        c.addListener(() {
          // A single choice is an option or the person's words, not both;
          // asked alone, its words go with a picked option as a note.
          if (c.text.trim().isNotEmpty && widget.q.items?[i].multiSelect == false && !_single) _picked.remove(i);
          _changed();
        });
        return c;
      });

  // One question taking one choice: a single box, the answer itself with no
  // option picked, the note with one.
  bool get _single => (widget.q.items?.length ?? 0) == 1 && widget.q.items!.single.multiSelect == false;

  bool _answered(int i) => (_picked[i]?.isNotEmpty ?? false) || (_own[i]?.text.trim().isNotEmpty ?? false);

  void _pick(int i, int option) {
    final items = widget.q.items ?? const <QuestionnaireItemView>[];
    final multi = i < items.length && items[i].multiSelect;
    setState(() {
      final p = _picked.putIfAbsent(i, () => {});
      if (multi) {
        if (!p.remove(option)) p.add(option);
      } else if (_single && p.contains(option)) {
        // Asked alone, a choice picked again is let go, the box the
        // answer again.
        p.clear();
      } else {
        p
          ..clear()
          ..add(option);
        if (!_single) _own[i]?.clear();
      }
    });
    HapticFeedback.selectionClick();
    // A single choice, picked, moves on to the next question not yet
    // answered, as a form's single choice does.
    if (!multi) {
      final next = [for (var j = i + 1; j < items.length; j++) if (!_answered(j)) j].firstOrNull;
      if (next != null) {
        Future.delayed(const Duration(milliseconds: 220), () {
          if (mounted && _at == i) setState(() => _at = next);
        });
      }
    }
  }

  // What Send sends, for a question asked alone: the choice, with a note
  // or not, or the person's own words.
  String _sendLabel(List<QuestionnaireItemView> items) {
    if (!_single) return 'Send';
    final picked = _picked[0]?.firstOrNull;
    final words = _own[0]?.text.trim() ?? '';
    if (picked == null) return words.isEmpty ? 'Pick one or write an answer' : 'Send your answer';
    final label = items.single.options[picked].label.replaceFirst(_recommended, '');
    return words.isEmpty ? 'Send “$label”' : 'Send “$label” with your note';
  }

  // What Send waits for, in words.
  String _unanswered(List<QuestionnaireItemView> items) {
    final left = [for (final (i, it) in items.indexed) if (!_answered(i)) it.header.isNotEmpty ? it.header : 'question ${i + 1}'];
    return left.length == 1 ? 'Answer ${left.first} to send.' : 'Answer ${left.take(left.length - 1).join(', ')} and ${left.last} to send.';
  }

  // One reply for each question, once each has an option or words.
  List<QuestionnaireReply>? get _replies {
    final items = widget.q.items ?? const [];
    final out = <QuestionnaireReply>[];
    for (final (i, _) in items.indexed) {
      final picked = (_picked[i] ?? const <int>{}).toList()..sort();
      final text = _own[i]?.text.trim() ?? '';
      if (picked.isEmpty && text.isEmpty) return null;
      // Asked alone with a choice picked, the words are its note (_answer).
      out.add(QuestionnaireReply(options: picked, text: _single && picked.isNotEmpty ? '' : text));
    }
    return out;
  }

  Future<void> _answer({int? option, bool? confirmed, String? text, List<QuestionnaireReply>? replies, bool dismissed = false}) async {
    HapticFeedback.lightImpact();
    setState(() => _sending = true);
    final single = _single && (_picked[0]?.isNotEmpty ?? false) ? _own[0]?.text.trim() ?? '' : null;
    final note = dismissed || text != null ? '' : single ?? _note.text.trim();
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
    // A questionnaire's questions are its title, each in its step.
    final lines = q.title.split('\n');
    final blocks = questionBlocks(items.isNotEmpty ? q.message ?? '' : [...lines.skip(1), ?q.message].join('\n'));
    final answerable = q.answerable && (const {'confirm', 'select', 'input'}.contains(q.kind) || items.isNotEmpty);

    Widget button(String label, VoidCallback f, {bool primary = false, Widget? lead, bool enabled = true}) => Press(
          padding: const EdgeInsets.symmetric(horizontal: 14),
          minimumSize: const Size(0, 46),
          color: primary ? look.accent : look.wash,
          borderRadius: BorderRadius.circular(13),
          onPressed: _sending || !enabled ? null : f,
          child: Align(
            alignment: lead != null ? Alignment.centerLeft : Alignment.center,
            widthFactor: lead != null ? null : 1,
            child: Row(mainAxisSize: lead != null ? MainAxisSize.max : MainAxisSize.min, children: [
              ?lead,
              Flexible(child: Text(label, style: look.text(size: TextSize.callout, weight: lead != null ? FontWeight.w400 : FontWeight.w600, color: primary && enabled ? look.onAccent : enabled ? look.ink : look.ink3))),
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
          style: look.text(size: TextSize.callout),
          placeholderStyle: look.text(size: TextSize.callout, color: look.ink3),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(14), border: Border.all(color: c.text.isNotEmpty ? look.ink : look.rule)),
        );

    final agent = agentNameOf(widget.session.agent, widget.session.agentName);
    final eyebrow = Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
      Container(width: 7, height: 7, decoration: BoxDecoration(color: look.asks, shape: BoxShape.circle)),
      Text((answerable ? '$agent asks' : '$agent asks in its terminal').toUpperCase(), style: look.text(size: TextSize.caption, weight: FontWeight.w600, color: look.asks, spacing: 0.5)),
    ]);

    // The question, scrolled within the dock when it is long, so that its
    // answers stay in view.
    final question = Selectable(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 6, children: [
        Text(lines.first.isNotEmpty ? lines.first : '${agentNameOf(widget.session.agent, widget.session.agentName)} asks', style: look.text(size: TextSize.body, weight: FontWeight.w600)),
        for (final b in blocks)
          switch (b) {
            QuestionText(:final text) => Text(text, style: look.text(size: TextSize.callout, color: look.ink2)),
            QuestionField(:final label, :final value) => Text.rich(TextSpan(children: [
                TextSpan(text: '$label  ', style: look.text(size: TextSize.callout, color: look.ink3)),
                TextSpan(text: value, style: look.text(size: TextSize.callout, color: look.ink)),
              ])),
            QuestionCode(:final code, :final label) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 4, children: [
                if (label != null) Text(label, style: look.text(size: TextSize.callout, color: look.ink3)),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
                  decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(10)),
                  // Wrapped, as the web page's: what is asked about (the
                  // command an action runs) is read whole before Yes, never
                  // cut off at the edge of a box that scrolls sideways.
                  child: Text(code, style: look.mono(size: TextSize.footnote, color: look.ink).copyWith(height: 1.45)),
                ),
              ]),
            QuestionGap() => const SizedBox(height: 2),
          },
        if (widget.more > 0) Text('${widget.more} more after this one', style: look.text(size: TextSize.footnote, color: look.ink3)),
      ]),
    );

    // What is left above the keyboard: everything under the eyebrow scrolls
    // within a share of it, so that on a small phone with the keyboard up
    // no option nor the note is out of reach; the question's own text
    // within a share of that, as before when there is room.
    final media = MediaQuery.of(context);
    final full = media.size.height - media.padding.top;
    final left = widget.room ?? full;
    // With the keyboard up the card is what is being answered: all that is
    // left but the eyebrow, and 156 for the chat's bar and a strip of the
    // chat above the card.
    final up = left < full - 1;
    final budget = up ? math.max(120.0, left - 200) : math.max(160.0, left * 0.7);
    final last = items.isNotEmpty && _at == items.length - 1;
    final footer = <Widget>[
      if (answerable && q.kind == 'confirm') ...[
        Expanded(child: button('No', () => _answer(confirmed: false))),
        Expanded(child: button('Yes', () => _answer(confirmed: true), primary: true)),
      ],
      if (answerable && items.isNotEmpty) ...[
        if (_at > 0) button('Back', () => setState(() => _at--)),
        Expanded(
          child: !last
              ? button('Next', () => setState(() => _at++), primary: _answered(_at))
              : button(_sendLabel(items), () => _answer(replies: _replies), primary: true, enabled: _replies != null),
        ),
      ],
      if (answerable && q.kind == 'input') Expanded(child: button('Send', () => _answer(text: _text.text), primary: true)),
    ];
    final questionMax = math.min(media.size.height * 0.38, budget * 0.6);

    return Semantics(
      label: '${agentNameOf(widget.session.agent, widget.session.agentName)} asks',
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
                  child: widget.session.working
                      ? Text('Dismiss and stop turn', style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.block))
                      : Text('Dismiss', style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.ink2)),
                ),
            ]),
          ),
          ConstrainedBox(
            constraints: BoxConstraints(maxHeight: budget),
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            // A question asked alone stays at the top as its options scroll,
            // so that what is asked is in view while answering.
            if (answerable && items.length == 1)
              Padding(
                padding: const EdgeInsets.only(bottom: 10),
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 2, children: [
                  Text(items.single.question, maxLines: up ? 2 : 5, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.body, weight: FontWeight.w600)),
                  Text(items.single.multiSelect ? 'Pick any' : 'Pick one, or answer in your own words', style: look.text(size: TextSize.footnote, color: look.ink3)),
                ]),
              ),
            Flexible(
            child: SingleChildScrollView(
              keyboardDismissBehavior: dragDismisses,
              child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 10, children: [
        if (items.isEmpty)
          ConstrainedBox(
            constraints: BoxConstraints(maxHeight: questionMax),
            child: SingleChildScrollView(child: question),
          )
        else if (widget.more > 0)
          Text('${widget.more} more after this one', style: look.text(size: TextSize.footnote, color: look.ink3)),
        if (!answerable) ...[
          Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 4, children: [
            Text("Only $agent's terminal can answer this. Once it does, the box to write in comes back here.", style: look.text(size: TextSize.callout, color: look.ink2)),
            Text([where(widget.session), widget.session.cwd].where((x) => x.isNotEmpty).join(' · '), style: look.text(size: TextSize.footnote, color: look.ink3)),
          ]),
          // Stop only while there is a turn to stop: a command's dialog
          // (pi's /mcp) runs with none, and the session refuses abort.
          if (widget.session.requests?.contains('abort') ?? widget.session.working) ...[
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
                  Text('Stop turn', style: look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.block)),
                ]),
              ),
            ),
          ),
          Text("Stop turn ends $agent's turn; the dialog stays in the terminal until it is answered there.", style: look.text(size: TextSize.footnote, color: look.ink3)),
          ],
        ],
        if (answerable && q.kind == 'select')
          Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 8, children: [
            for (final (i, o) in (q.options ?? const <String>[]).indexed)
              button(o, () => _answer(option: i), lead: SizedBox(width: 22, child: Text('${i + 1}', style: look.mono(size: TextSize.footnote, weight: FontWeight.w600, color: look.ink3)))),
          ]),
        // A questionnaire, a question at a time: a step for each, by its
        // label, marked once answered and chosen with a tap; the question,
        // its options, and room for the person's own words.
        if (answerable && items.length > 1)
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(spacing: 6, children: [
              for (final (i, item) in items.indexed)
                Semantics(
                  button: true,
                  selected: i == _at,
                  label: 'Question ${i + 1} of ${items.length}${item.header.isNotEmpty ? ', ${item.header}' : ''}${_answered(i) ? ', answered' : ''}',
                  excludeSemantics: true,
                  onTap: () => setState(() => _at = i),
                  child: Press(
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                    minimumSize: const Size(0, 36),
                    color: i == _at ? look.ink : look.wash,
                    borderRadius: BorderRadius.circular(99),
                    onPressed: () => setState(() => _at = i),
                    child: Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
                      if (_answered(i))
                        Icon(CupertinoIcons.check_mark, size: 13, color: i == _at ? look.page : look.ink2)
                      else
                        Text('${i + 1}', style: look.text(size: TextSize.footnote, color: (i == _at ? look.page : look.ink2).withValues(alpha: 0.7))),
                      Text(item.header.isNotEmpty ? item.header : 'Question ${i + 1}', style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: i == _at ? look.page : look.ink2)),
                    ]),
                  ),
                ),
            ]),
          ),
        if (answerable && items.isNotEmpty && _at < items.length)
          Column(key: ValueKey('step $_at'), crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 8, children: [
            if (items.length > 1) ...[
              Text(items[_at].question, style: look.text(size: TextSize.body, weight: FontWeight.w600)),
              Transform.translate(offset: const Offset(0, -4), child: Text(items[_at].multiSelect ? 'Pick any' : 'Pick one', style: look.text(size: TextSize.footnote, color: look.ink3))),
            ],
            for (final (j, o) in items[_at].options.indexed)
              _Option(
                label: o.label,
                description: o.description,
                picked: _picked[_at]?.contains(j) ?? false,
                multi: items[_at].multiSelect,
                onTap: _sending ? null : () => _pick(_at, j),
              ),
            field(_ownOf(_at), items[_at].multiSelect ? 'Add your own words' : _single && (_picked[0]?.isNotEmpty ?? false) ? 'Add a note for $agent (optional)' : 'Or answer in your own words', prose: true),
          ]),
        // A questionnaire's note is for the whole: on its last step.
        if (answerable && q.kind != 'input' && !_single && (items.isEmpty || _at == items.length - 1)) ...[
          field(_note, 'Add a note for ${agentNameOf(widget.session.agent, widget.session.agentName)}', prose: true),
          if (_note.text.isNotEmpty) Text('$agent gets the note with your answer.', style: look.text(size: TextSize.footnote, color: look.ink3)),
        ],
        if (answerable && q.kind == 'input') field(_text, q.placeholder ?? 'Your answer', submit: (v) => _answer(text: v)),
        if (answerable && items.length > 1 && _at == items.length - 1 && _replies == null) Text(_unanswered(items), style: look.text(size: TextSize.footnote, color: look.ink3)),
        if (_error != null) Text(_error!, style: look.text(size: TextSize.footnote, color: look.block)),
              ]),
            ),
            ),
            // What answers the question, at the card's foot, in view however
            // the rest scrolls, the keyboard up or not.
            if (footer.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: Row(spacing: 8, children: footer),
              ),
            ]),
          ),
      ]),
    );
  }
}

// The model marks the option it would choose by its label: a badge here.
final _recommended = RegExp(r'\s*\(recommended\)\s*$', caseSensitive: false);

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
        color: look.wash,
        borderRadius: BorderRadius.circular(13),
        onPressed: onTap,
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Container(
              width: 18,
              height: 18,
              decoration: BoxDecoration(
                color: picked ? look.ink : null,
                border: Border.all(color: picked ? look.ink : look.ink3, width: 1.5),
                borderRadius: BorderRadius.circular(multi ? 4 : 9),
              ),
              child: picked ? Icon(CupertinoIcons.check_mark, size: 12, color: look.page) : null,
            ),
          ),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 2, children: [
              Wrap(spacing: 8, runSpacing: 2, crossAxisAlignment: WrapCrossAlignment.center, children: [
                Text(label.replaceFirst(_recommended, ''), style: look.text(size: TextSize.callout, weight: FontWeight.w500, color: look.ink)),
                if (_recommended.hasMatch(label))
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 1),
                    decoration: BoxDecoration(color: look.doneWash, borderRadius: BorderRadius.circular(99)),
                    child: Text('Recommended', style: look.text(size: TextSize.caption, weight: FontWeight.w600, color: look.done)),
                  ),
              ]),
              if (description != null) Text(description!, style: look.text(size: TextSize.footnote, color: look.ink2)),
            ]),
          ),
        ]),
      ),
    );
  }
}
