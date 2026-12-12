// Whether the list's rows show a session's context and cost: off unless
// turned on in Settings, kept on this phone (PhoneSettings). The chat's
// header always shows them, and so do the session's actions.
import 'package:flutter/foundation.dart';

final spendShown = ValueNotifier<bool>(false);
