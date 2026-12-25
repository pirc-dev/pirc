// On an iPhone or iPad, a finger dragging the screen down into the keyboard
// takes the keyboard with it, as in Messages: let go moving down and it goes,
// otherwise it comes back.
//
// Flutter's iOS engine does the moving: told where the finger is
// (TextInput.onPointerMoveForInteractiveKeyboard), once the finger is over
// the keyboard it hides the keyboard and moves a picture of it with the
// finger; let go (TextInput.onPointerUpForInteractiveKeyboard), it slides the
// picture away and closes the text field's connection, which unfocuses it, or
// slides it back and shows the keyboard again. Flutter's widgets never send
// it those, so this does. While the picture stands in for the keyboard, the
// real keyboard is hidden and the screen would drop to the bottom under the
// picture: this keeps the room the picture takes, under [child].

import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart' show PointerDeviceKind;
import 'package:flutter/scheduler.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

/// Whether dragging into the keyboard moves it here: iOS, not the web page.
bool get keyboardFollowsDrag => !kIsWeb && defaultTargetPlatform == TargetPlatform.iOS;

/// How a scroll view under [KeyboardDrag] treats the keyboard as it is
/// dragged: where the keyboard follows the finger, it stays until the finger
/// reaches it; elsewhere, a drag puts it away.
ScrollViewKeyboardDismissBehavior get dragDismisses => keyboardFollowsDrag ? ScrollViewKeyboardDismissBehavior.manual : ScrollViewKeyboardDismissBehavior.onDrag;

class KeyboardDrag extends StatefulWidget {
  const KeyboardDrag({super.key, required this.child});
  final Widget child;

  @override
  State<KeyboardDrag> createState() => _KeyboardDragState();
}

class _KeyboardDragState extends State<KeyboardDrag> with SingleTickerProviderStateMixin {
  // The finger being followed, and the keyboard's height when it went down.
  int? _pointer;
  double _keyboard = 0;
  double _lastY = 0;
  // Moving down, at the last move.
  bool _down = false;
  // The room kept for the keyboard's picture, while it stands in.
  double? _held;
  late final AnimationController _settle = AnimationController(vsync: this, duration: const Duration(milliseconds: 300));
  Animation<double>? _to;

  @override
  void initState() {
    super.initState();
    _settle.addListener(() {
      if (_to case final to?) setState(() => _held = to.value);
    });
  }

  @override
  void dispose() {
    _settle.dispose();
    super.dispose();
  }

  // The focused text field, if any, and where it is on screen.
  Rect? _field() {
    final context = FocusManager.instance.primaryFocus?.context;
    if (context == null || context.findAncestorStateOfType<EditableTextState>() == null) return null;
    final box = context.findRenderObject();
    if (box is! RenderBox || !box.attached) return null;
    return box.localToGlobal(Offset.zero) & box.size;
  }

  void _start(PointerDownEvent e) {
    if (!keyboardFollowsDrag || e.kind != PointerDeviceKind.touch || _pointer != null || _settle.isAnimating) return;
    final keyboard = MediaQuery.viewInsetsOf(context).bottom;
    final field = _field();
    // A finger in the text field selects; outside one, or with no keyboard,
    // there is nothing to take.
    if (keyboard <= 0 || field == null || field.contains(e.position)) return;
    _pointer = e.pointer;
    _keyboard = keyboard;
    _lastY = e.position.dy;
    _down = false;
  }

  void _move(PointerMoveEvent e) {
    if (e.pointer != _pointer) return;
    final y = e.position.dy;
    _down = y > _lastY ? true : y < _lastY ? false : _down;
    _lastY = y;
    SystemChannels.textInput.invokeMethod<void>('TextInput.onPointerMoveForInteractiveKeyboard', {'pointerY': y});
    final height = MediaQuery.sizeOf(context).height;
    // Over the keyboard, the picture is at the finger; above it, where the
    // keyboard was.
    if (y >= height - _keyboard || _held != null) {
      setState(() => _held = (height - y).clamp(0.0, _keyboard));
    }
  }

  void _end(PointerEvent e) {
    if (e.pointer != _pointer) return;
    _pointer = null;
    SystemChannels.textInput.invokeMethod<void>('TextInput.onPointerUpForInteractiveKeyboard', {'pointerY': e.position.dy});
    final held = _held;
    if (held == null) return;
    // As the engine: moving down, the keyboard goes; otherwise it comes back,
    // shown again a moment after its picture is in place.
    final to = _down ? 0.0 : _keyboard;
    _to = Tween(begin: held, end: to).animate(CurvedAnimation(parent: _settle, curve: Curves.easeInOut));
    _settle.forward(from: 0).whenComplete(() {
      if (!mounted) return;
      if (_down) {
        setState(() => _held = null);
      } else {
        // The real keyboard is back once the room under it is.
        _release(DateTime.now().add(const Duration(seconds: 1)));
      }
    });
  }

  void _release(DateTime by) {
    if (!mounted || _pointer != null) return;
    if (MediaQuery.viewInsetsOf(context).bottom >= _keyboard - 1 || DateTime.now().isAfter(by)) {
      setState(() => _held = null);
    } else {
      SchedulerBinding.instance.addPostFrameCallback((_) => _release(by));
      SchedulerBinding.instance.scheduleFrame();
    }
  }

  @override
  Widget build(BuildContext context) {
    final q = MediaQuery.of(context);
    return Listener(
      behavior: HitTestBehavior.translucent,
      onPointerDown: _start,
      onPointerMove: _move,
      onPointerUp: _end,
      onPointerCancel: _end,
      child: MediaQuery(data: _held == null ? q : q.copyWith(viewInsets: q.viewInsets.copyWith(bottom: _held)), child: widget.child),
    );
  }
}
