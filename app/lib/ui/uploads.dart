// A message's files on their way to the computer: in its bubble, a video
// or picture as its preview with a ring of how far and a ✕ to stop, any
// other file as a card with its kind, name and size over a thin bar; under
// the bubble, sent of the whole, the time left and to keep PiRC open; on
// the session's row, Sending and how far. web/page/src/Upload.tsx and
// upload.ts are the web's.
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';

import '../core/attachments.dart';
import '../core/pending.dart';
import 'adaptive.dart';
import 'look.dart';

typedef UploadPart = ({String name, int sent, int total});

// A file of the message as the bubble shows it; preview, of a video or
// picture, when there is one.
typedef UploadFile = ({String name, String mimeType, int size, ImageProvider? preview});

const _mb = 1000 * 1000;
const _gb = 1000 * _mb;

int percentOf(int sent, int total) => total > 0 ? math.min(100, (sent * 100) ~/ total) : 0;

// "80 of 210 MB", in the unit of the whole.
String ofTotal(int sent, int total) {
  String one(double n) => n.toStringAsFixed(1).replaceFirst(RegExp(r'\.0$'), '');
  if (total >= _gb) return '${one(sent / _gb)} of ${one(total / _gb)} GB';
  if (total >= _mb) return '${(sent / _mb).round()} of ${(total / _mb).round()} MB';
  return '${(sent / 1000).round()} of ${math.max(1, (total / 1000).round())} KB';
}

// The time left at rate bytes a second; none until there is a rate.
String? timeLeft(int left, double? rate) {
  if (rate == null || rate <= 0) return null;
  final s = left / rate;
  if (s < 45) return 'under a minute';
  final m = (s / 60).round();
  if (m < 90) return 'about ${math.max(1, m)} min';
  return 'about ${(m / 60).round()} h';
}

// The grey line under the bubble while it sends or is paused.
String uploadLine({required int sent, required int total, required bool paused, double? rate}) {
  if (paused) return 'Paused · picks up where it stopped';
  return [ofTotal(sent, total), timeLeft(total - sent, rate), 'Keep PiRC open'].nonNulls.join(' · ');
}

String _what(List<UploadPart> uploads) => uploads.length == 1 ? uploads.single.name : '${uploads.length} files';

// The row's line: the one file's name, or how many, and how far.
String rowSending(List<UploadPart> uploads, int sent, int total, {bool paused = false}) => '${paused ? 'Paused' : 'Sending'} ${_what(uploads)} · ${percentOf(sent, total)}%';

String rowFailed(List<UploadPart> uploads) => "Couldn't send ${_what(uploads)}";

// The kind of file on its card: its extension, else "File".
String kindOf(String name) {
  final dot = name.lastIndexOf('.');
  final ext = dot > 0 ? name.substring(dot + 1) : '';
  return ext.isNotEmpty && ext.length <= 5 ? ext.toUpperCase() : 'File';
}

// The rate from the bytes sent since the first sample of this run (a pause
// starts a new one); null for its first 2 seconds.
class UploadRate {
  ({DateTime at, int sent})? _from;

  double? sample(int sent, DateTime at, {required bool running}) {
    if (!running) {
      _from = null;
      return null;
    }
    final from = _from;
    if (from == null || sent < from.sent) {
      _from = (at: at, sent: sent);
      return null;
    }
    final dt = at.difference(from.at).inMilliseconds / 1000;
    return dt >= 2 ? (sent - from.sent) / dt : null;
  }
}

// The files of a message while they upload. state: "sending", "paused",
// "failed" or "sent".
class UploadFiles extends StatelessWidget {
  const UploadFiles({super.key, required this.files, required this.uploads, required this.state, this.onStop});

  final List<UploadFile> files;
  final List<UploadPart> uploads;
  final String state;
  final VoidCallback? onStop;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.end,
      mainAxisSize: MainAxisSize.min,
      spacing: 6,
      children: [
        for (final (i, f) in files.indexed)
          () {
            final u = i < uploads.length ? uploads[i] : (name: f.name, sent: 0, total: f.size);
            final seen = f.preview != null && (f.mimeType.startsWith('video/') || f.mimeType.startsWith('image/'));
            return seen ? _Preview(file: f, upload: u, state: state, onStop: onStop) : _Card(file: f, upload: u, state: state, onStop: onStop);
          }(),
      ],
    );
  }
}

class _Stop extends StatelessWidget {
  const _Stop({required this.name, required this.onStop, this.light = false});
  final String name;
  final VoidCallback onStop;
  final bool light;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    // Its own node, not merged into the bubble's: a screen reader reaches it.
    return Semantics(
      container: true,
      button: true,
      label: 'Stop sending $name',
      onTap: onStop,
      excludeSemantics: true,
      child: Press(
        padding: EdgeInsets.zero,
        minimumSize: const Size(44, 44),
        onPressed: onStop,
        child: Container(
          width: 28,
          height: 28,
          decoration: BoxDecoration(shape: BoxShape.circle, color: light ? const Color(0x73000000) : null),
          child: Icon(CupertinoIcons.xmark, size: 14, color: light ? const Color(0xFFFFFFFF) : look.ink2),
        ),
      ),
    );
  }
}

class _Preview extends StatelessWidget {
  const _Preview({required this.file, required this.upload, required this.state, this.onStop});
  final UploadFile file;
  final UploadPart upload;
  final String state;
  final VoidCallback? onStop;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final pc = percentOf(upload.sent, upload.total);
    final going = upload.sent < upload.total && state != 'failed';
    return ClipRRect(
      borderRadius: BorderRadius.circular(14),
      child: SizedBox(
        width: 220,
        height: 150,
        child: Stack(
          fit: StackFit.expand,
          children: [
            ColoredBox(
              color: look.ink,
              child: Image(image: file.preview!, fit: BoxFit.cover, excludeFromSemantics: true),
            ),
            if (going)
              ColoredBox(
                color: const Color(0x40000000),
                child: Center(
                  child: Semantics(
                    container: true,
                    label: 'Sending ${file.name}',
                    value: '$pc%',
                    child: SizedBox.square(
                      dimension: 52,
                      child: CustomPaint(
                        painter: _Ring(pc / 100),
                        child: Center(
                          child: state == 'paused'
                              ? const Icon(CupertinoIcons.pause_fill, size: 16, color: Color(0xFFFFFFFF))
                              : Text(
                                  '$pc%',
                                  style: look.text(size: TextSize.caption, weight: FontWeight.w600, color: const Color(0xFFFFFFFF)).copyWith(fontFeatures: const [FontFeature.tabularFigures()]),
                                ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            if (onStop != null && (state == 'sending' || state == 'paused'))
              Positioned(
                top: 0,
                right: 0,
                child: _Stop(name: file.name, onStop: onStop!, light: true),
              ),
          ],
        ),
      ),
    );
  }
}

class _Ring extends CustomPainter {
  _Ring(this.done);
  final double done;

  @override
  void paint(Canvas canvas, Size size) {
    final r = Rect.fromLTWH(2, 2, size.width - 4, size.height - 4);
    final pen = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 4
      ..strokeCap = StrokeCap.round;
    canvas.drawArc(r, 0, 2 * math.pi, false, pen..color = const Color(0x4DFFFFFF));
    if (done > 0) canvas.drawArc(r, -math.pi / 2, 2 * math.pi * done, false, pen..color = const Color(0xFFFFFFFF));
  }

  @override
  bool shouldRepaint(_Ring old) => old.done != done;
}

class _Card extends StatelessWidget {
  const _Card({required this.file, required this.upload, required this.state, this.onStop});
  final UploadFile file;
  final UploadPart upload;
  final String state;
  final VoidCallback? onStop;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final pc = percentOf(upload.sent, upload.total);
    final done = upload.sent >= upload.total;
    final bar = state == 'failed'
        ? look.block
        : state == 'paused'
        ? look.ink3
        : look.accent;
    return Container(
      width: 260,
      padding: const EdgeInsets.fromLTRB(10, 10, 4, 10),
      decoration: BoxDecoration(
        color: look.card,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: look.rule),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        spacing: 8,
        children: [
          Row(
            spacing: 10,
            children: [
              Container(
                constraints: const BoxConstraints(minWidth: 36, minHeight: 36),
                padding: const EdgeInsets.symmetric(horizontal: 4),
                alignment: Alignment.center,
                decoration: BoxDecoration(color: look.wash2, borderRadius: BorderRadius.circular(8)),
                child: Text(
                  kindOf(file.name),
                  style: look.text(size: TextSize.caption, weight: FontWeight.w700, color: look.ink2),
                ),
              ),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      file.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: look.text(size: TextSize.callout, weight: FontWeight.w500),
                    ),
                    Text(
                      sizeText(file.size),
                      style: look.text(size: TextSize.footnote, color: look.ink3),
                    ),
                  ],
                ),
              ),
              if (onStop != null && (state == 'sending' || state == 'paused')) _Stop(name: file.name, onStop: onStop!) else const SizedBox(width: 6),
            ],
          ),
          if (!done)
            Padding(
              padding: const EdgeInsets.only(right: 6),
              child: Semantics(
                container: true,
                label: 'Sending ${file.name}',
                value: '$pc%',
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(2),
                  child: SizedBox(
                    height: 4,
                    child: Stack(
                      children: [
                        Positioned.fill(child: ColoredBox(color: look.wash2)),
                        FractionallySizedBox(
                          widthFactor: pc / 100,
                          heightFactor: 1,
                          child: ColoredBox(color: bar),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

// The 3 px bar along the bottom of a session's row while its message
// uploads; grey while paused.
class RowUploadBar extends StatelessWidget {
  const RowUploadBar({super.key, required this.percent, this.paused = false});
  final int percent;
  final bool paused;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return ExcludeSemantics(
      child: Align(
        alignment: Alignment.bottomLeft,
        child: FractionallySizedBox(
          widthFactor: percent / 100,
          child: SizedBox(height: 3, child: ColoredBox(color: paused ? look.ink3 : look.accent)),
        ),
      ),
    );
  }
}

// What a session's row says of its messages' files on their way: the
// first that is sending, paused or failed.
typedef RowUpload = ({String text, int percent, bool paused, bool bad});

RowUpload? rowUploadOf(List<Pending<Object?>> pending) {
  for (final p in pending) {
    final u = p.uploads;
    if (u == null || u.isEmpty) continue;
    switch (p.upload) {
      case 'failed':
        return (text: rowFailed(u), percent: percentOf(p.sent, p.total), paused: false, bad: true);
      case 'sending' || 'paused':
        final paused = p.upload == 'paused';
        return (text: rowSending(u, p.sent, p.total, paused: paused), percent: percentOf(p.sent, p.total), paused: paused, bad: false);
    }
  }
  return null;
}
