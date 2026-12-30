// Which conversation an Antigravity CLI holds: the CLI keeps a lock on
// presence/<conversation>.lock while a conversation is open in it, and
// takes another's when /clear, /resume or /fork puts one in its place.
import { execFile, execFileSync } from "node:child_process";

const LOCK = /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/;

/** The conversation of the one presence lock lsof's -Fn output lists, or undefined for none or several. */
export function heldIn(lsof: string): string | undefined {
  const ids = new Set(lsof.split("\n").filter((l) => l.startsWith("n")).map((l) => LOCK.exec(l.slice(1))?.[1]).filter((x): x is string => !!x));
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** The conversation the CLI with this pid holds, by its open files. */
export function heldConversation(pid: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    execFile("lsof", ["-n", "-a", "-p", String(pid), "-Fn"], { timeout: 5000 }, (e, out) => {
      // lsof exits 1 when it lists nothing.
      if (e && !out) return (e as { code?: number }).code === 1 ? resolve(undefined) : reject(e);
      resolve(heldIn(out));
    });
  });
}

/** heldConversation, waiting on lsof: for the hook, which loads nothing else. */
export function heldConversationSync(pid: number): string | undefined {
  try {
    return heldIn(execFileSync("lsof", ["-n", "-a", "-p", String(pid), "-Fn"], { timeout: 3000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch (e) {
    const out = (e as { stdout?: string }).stdout;
    return out ? heldIn(out) : undefined;
  }
}

/**
 * Whether a conversation is one of the CLI's own, not a subagent's: the CLI
 * holds the lock of its own, and the CLI's summaries name a subagent's
 * parent about a second after its hooks run. Waits up to `ms` for one or the
 * other; undecided, it counts as the CLI's own.
 */
export async function ownConversation(conv: string, pid: number, parentOf: (conv: string) => string | undefined, ms = 4000, now = Date.now): Promise<boolean> {
  const until = now() + ms;
  for (;;) {
    if ((await heldConversation(pid).catch(() => undefined)) === conv) return true;
    if (parentOf(conv)) return false;
    if (now() >= until) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
}
