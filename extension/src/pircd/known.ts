// The agents whose adapters have connected to this pircd, each by its
// newest manifest, kept in a file of pircd's: so that a client can start
// one on this computer while none of its sessions runs. One is offered
// only while every full path in its launch command is still there to run.
import { accessSync, constants, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { fromJson, toJson, type JsonValue } from "@bufbuild/protobuf";
import { ManifestSchema, type Manifest } from "@pirc/protocol/local";
import { compareReleases } from "./builds.ts";

/** The file in pircd's state folder. */
export const KNOWN_FILE = "agents.json";

// Whether a part of a launch command that is a full path names a file
// this user can run or read (a script an interpreter runs).
function present(part: string, i: number): boolean {
  if (!isAbsolute(part)) return true;
  try {
    if (!statSync(part).isFile()) return false;
    accessSync(part, i === 0 ? constants.X_OK : constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether an agent can still be started by its manifest's command. */
export function startable(m: Manifest): boolean {
  return m.launchCommand.length > 0 && m.launchCommand.every(present);
}

export class KnownAgents {
  private readonly by = new Map<string, Manifest>();

  /** `file` unset: kept in memory only (tests). */
  constructor(
    private readonly file?: string,
    private readonly log: (line: string) => void = () => {},
  ) {
    if (!file) return;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return;
    }
    try {
      for (const j of JSON.parse(text) as JsonValue[]) {
        const m = fromJson(ManifestSchema, j, { ignoreUnknownFields: true });
        if (m.agent?.id) this.by.set(m.agent.id, m);
      }
    } catch {
      log(`known agents: ${file} did not parse; starting afresh`);
    }
  }

  /** The adapters connected now: each agent's newest manifest is kept. */
  remember(manifests: Manifest[]): void {
    let changed = false;
    for (const m of manifests) {
      const id = m.agent?.id;
      if (!id || !m.launchCommand.length) continue;
      const had = this.by.get(id);
      if (had && compareReleases(m.agent!.adapterVersion, had.agent!.adapterVersion) < 0) continue;
      if (had && JSON.stringify(toJson(ManifestSchema, had)) === JSON.stringify(toJson(ManifestSchema, m))) continue;
      this.by.set(id, m);
      changed = true;
    }
    if (changed) this.write();
  }

  /** The agents known that can still be started here. */
  list(): Manifest[] {
    return [...this.by.values()].filter(startable);
  }

  private write(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.by.values()].map((m) => toJson(ManifestSchema, m))), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (e) {
      this.log(`known agents: not written: ${(e as Error).message}`);
    }
  }
}
