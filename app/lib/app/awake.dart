// While a join is open, time in the background for it, where the platform
// gives some (iOS: a background task, packages/pirc_platform's
// Awake.swift): the person leaves this app for the account's phone app to
// add it, and this one has to answer meanwhile.
import 'package:flutter/services.dart';

const _channel = MethodChannel('dev.pirc.app/awake');

/// Runs [step] with the app kept awake in the background while it does.
Future<T> keptAwake<T>(Future<T> Function() step) async {
  await _call('begin');
  try {
    return await step();
  } finally {
    await _call('end');
  }
}

Future<void> _call(String method) async {
  try {
    await _channel.invokeMethod<void>(method);
  } on MissingPluginException {
    // Android and the tests: nothing to ask for.
  } on PlatformException {
    // Not given: the join runs as before.
  }
}
