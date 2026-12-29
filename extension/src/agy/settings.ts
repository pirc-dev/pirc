// The CLI's own settings (~/.gemini/antigravity-cli/settings.json).
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";

// `/model` saves the model as the CLI's default too: the default the person
// had is put back once the CLI has written the new one, in the background.
export async function keepDefault<T>(path: string, change: () => Promise<T>, waitMs = 4000): Promise<T> {
  const read = (): Record<string, unknown> | undefined => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  };
  const before = read();
  const out = await change();
  if (before) void putBack(path, before, read, waitMs);
  return out;
}

async function putBack(path: string, before: Record<string, unknown>, read: () => Record<string, unknown> | undefined, waitMs: number): Promise<void> {
  for (let i = 0; i < waitMs / 100; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const now = read();
    if (!now || now.model === before.model) continue;
    const back = { ...now };
    if ("model" in before) back.model = before.model;
    else delete back.model;
    const mode = statSync(path).mode & 0o777;
    writeFileSync(`${path}.pirc-tmp`, JSON.stringify(back, null, 2) + "\n", { mode });
    renameSync(`${path}.pirc-tmp`, path);
    return;
  }
}
