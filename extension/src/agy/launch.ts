// How pircd starts the Antigravity CLI.

/**
 * A shell that starts a pending bridge for itself, then becomes the CLI
 * (exec keeps its pid): a CLI started from PiRC shows as a session before
 * its first prompt. pircd's arguments (a name, a conversation to resume)
 * follow and reach the CLI; the bridge has the launch's environment and
 * folder.
 */
export function launchCommand(agy: string, node: string, bridge: string): string[] {
  const script = '"$1" "$2" --pending "$$" "$PWD" </dev/null >/dev/null 2>&1 & a=$3; shift 3; exec "$a" "$@"';
  return ["/bin/sh", "-c", script, "agy", node, bridge, agy];
}
