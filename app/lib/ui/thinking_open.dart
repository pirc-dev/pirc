// Whether a reply's thinking shows open: folded under "Thinking" unless
// turned on in Settings, kept on this phone (PhoneSettings). Each reply's
// own tap still opens or closes it.
import 'package:flutter/foundation.dart';

final thinkingOpen = ValueNotifier<bool>(false);
