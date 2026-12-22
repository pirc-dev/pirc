// Joining a relay: a QR code or a pirc://join link from another client's
// "Add an app" (docs/web.md, section 5), scanned here, pasted, or opened
// from outside the app.
import 'package:flutter/cupertino.dart';

import '../join.dart';
import 'look.dart';
import 'adaptive.dart';
import 'leave.dart' show hostOf;

// A link opened from outside the app, and whether the person has already
// said to join with it ("Leave and join").
typedef IncomingLink = ({String link, bool confirmed});

class JoinScreen extends StatefulWidget {
  const JoinScreen({super.key, required this.join, this.scan, this.incoming, this.back});

  // Joins with the link; throws JoinFailed with what to tell the person.
  final Future<void> Function(JoinLink link) join;
  // Opens the camera for a QR code; null where there is none.
  final Future<String?> Function()? scan;
  // A link opened from outside the app (lib/app/links.dart): its relay
  // named, asking to join it with a tap, as an invite link to a group does
  // in a messaging app, so that no page or app joins the phone to a relay
  // of its choosing; one already confirmed is joined. Taken from here; one
  // that comes while joining waits for the outcome.
  final ValueNotifier<IncomingLink?>? incoming;
  // Back to the paywall, where it was opened from; none when it is the
  // app's first screen.
  final VoidCallback? back;

  @override
  State<JoinScreen> createState() => _JoinScreenState();
}

class _JoinScreenState extends State<JoinScreen> {
  final _link = TextEditingController();
  var _busy = false;
  String? _error;
  // A link opened from outside, asking to be joined with: as it came, and
  // what it says.
  (String, JoinLink)? _offered;

  @override
  void initState() {
    super.initState();
    widget.incoming?.addListener(_incoming);
    _incoming();
  }

  @override
  void dispose() {
    widget.incoming?.removeListener(_incoming);
    _link.dispose();
    super.dispose();
  }

  void _incoming() {
    final came = widget.incoming?.value;
    if (came == null || _busy) return;
    widget.incoming!.value = null;
    final link = parseJoinLink(came.link);
    // Not a link that can be joined: in the field, saying why.
    if (link == null) _link.text = came.link;
    setState(() {
      _offered = link == null ? null : (came.link, link);
      _error = link == null ? 'That is not a PiRC join link. It starts with pirc://join.' : null;
    });
    if (link != null && came.confirmed) _go(came.link);
  }

  Future<void> _go(String text) async {
    final link = parseJoinLink(text);
    if (link == null) {
      setState(() => _error = 'That is not a PiRC join link. It starts with pirc://join.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.join(link);
    } on JoinFailed catch (e) {
      if (mounted) setState(() => _error = e.reason);
    } finally {
      if (mounted) {
        setState(() => _busy = false);
        _incoming();
      }
    }
  }

  // Asking to join the relay of a link opened from outside.
  Widget _offer(Look look, String text, JoinLink link) => CupertinoPageScaffold(
        backgroundColor: look.page,
        child: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(24, 48, 24, 24),
            children: [
              Center(
                child: Container(
                  width: 72,
                  height: 72,
                  decoration: BoxDecoration(color: look.wash, shape: BoxShape.circle),
                  child: Icon(CupertinoIcons.link, size: 34, color: look.ink),
                ),
              ),
              const SizedBox(height: 20),
              Text('Join this relay?', textAlign: TextAlign.center, style: look.text(size: TextSize.large, weight: FontWeight.w700)),
              const SizedBox(height: 10),
              Text(
                'The link adds this phone to the relay at ${hostOf(link.relay)}. This phone makes its own key, which never leaves it.',
                textAlign: TextAlign.center,
                style: look.text(size: TextSize.callout, color: look.secondary),
              ),
              const SizedBox(height: 28),
              Press.filled(
                onPressed: _busy ? null : () => _go(text),
                child: _busy ? Spinner(color: look.onAccent) : Text('Join', style: look.text(color: look.onAccent, weight: FontWeight.w600)),
              ),
              const SizedBox(height: 10),
              Press(
                onPressed: _busy ? null : _cancel,
                child: Text('Cancel', style: look.text(color: look.ink)),
              ),
              if (_error != null) Text(_error!, textAlign: TextAlign.center, style: look.text(size: TextSize.callout, color: look.failed)),
            ],
          ),
        ),
      );

  void _cancel() => setState(() {
        _offered = null;
        _error = null;
      });

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final back = widget.back;
    final offered = _offered;
    if (offered != null) {
      // Android's back cancels it.
      return PopScope(
        canPop: false,
        onPopInvokedWithResult: (popped, _) {
          if (!popped && !_busy) _cancel();
        },
        child: _offer(look, offered.$1, offered.$2),
      );
    }
    final page = CupertinoPageScaffold(
      backgroundColor: look.page,
      child: SafeArea(
        child: ListView(
          padding: EdgeInsets.fromLTRB(24, back == null ? 48 : 4, 24, 24),
          children: [
            if (back != null)
              Align(
                alignment: Alignment.centerLeft,
                child: BackLink(label: 'Back', onPressed: _busy ? null : back),
              ),
            Center(
              child: Container(
                width: 72,
                height: 72,
                decoration: BoxDecoration(color: look.wash, shape: BoxShape.circle),
                child: Icon(CupertinoIcons.link, size: 34, color: look.ink),
              ),
            ),
            const SizedBox(height: 20),
            Text('Add this phone', textAlign: TextAlign.center, style: look.text(size: TextSize.large, weight: FontWeight.w700)),
            const SizedBox(height: 10),
            Text(
              'In the PiRC web app, or on a phone that\'s already set up, open Settings and tap "Add an app" under Clients. '
              'Then scan the code it shows, or paste its link below. This phone makes its own key, which never leaves it.',
              textAlign: TextAlign.center,
              style: look.text(size: TextSize.callout, color: look.secondary),
            ),
            const SizedBox(height: 28),
            if (widget.scan != null) ...[
              Press.filled(
                onPressed: _busy
                    ? null
                    : () async {
                        final text = await widget.scan!();
                        if (text != null) await _go(text);
                      },
                child: Text('Scan the code', style: look.text(color: look.onAccent, weight: FontWeight.w600)),
              ),
              const SizedBox(height: 20),
            ],
            CupertinoTextField(selectionControls: fieldHandles, contextMenuBuilder: fieldMenu, magnifierConfiguration: fieldMagnifier, 
              controller: _link,
              placeholder: 'pirc://join?…',
              placeholderStyle: look.text(color: look.secondary),
              style: look.text(),
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(10)),
              autocorrect: false,
              enabled: !_busy,
            ),
            const SizedBox(height: 10),
            Press(
              onPressed: _busy ? null : () => _go(_link.text),
              // A button, as the field's own action; Scan, where there is one, is the main.
              color: look.wash,
              borderRadius: BorderRadius.circular(12),
              minimumSize: const Size.fromHeight(50),
              child: _busy ? const Spinner() : Text('Join with the link', style: look.text(color: look.ink, weight: FontWeight.w600)),
            ),
            if (_error != null) Text(_error!, textAlign: TextAlign.center, style: look.text(size: TextSize.callout, color: look.failed)),
          ],
        ),
      ),
    );
    if (back == null) return page;
    // Android's back too, here the app's first screen.
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (popped, _) {
        if (!popped && !_busy) back();
      },
      child: page,
    );
  }
}
