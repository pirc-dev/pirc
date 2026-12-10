// A page of an agent's past sessions, newest change first: the cursor is
// the last one given, by change and id, so that the pages after it shift
// with no session already given changing. A session changed after its page
// was given moves to the top, and a later page does not give it again; one
// changed before its page was reached moves above the cursor and waits for
// the next listing.
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ListPastSessions, PastSessionSchema } from "@pirc/protocol/v2";

export const PAGE_MAX = 100;

type Past = MessageInitShape<typeof PastSessionSchema> & { id: string; modifiedAt: bigint };

const before = (a: Past, b: Past) => (a.modifiedAt !== b.modifiedAt ? a.modifiedAt > b.modifiedAt : a.id < b.id);

export function page<T extends Past>(all: T[], list: Pick<ListPastSessions, "max" | "cursor">): { sessions: T[]; next: string } {
  const sorted = [...all].sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0));
  let rest = sorted;
  const m = /^(\d+):(.*)$/s.exec(list.cursor);
  if (m) {
    const at = { id: m[2], modifiedAt: BigInt(m[1]) } as Past;
    rest = sorted.filter((x) => before(at, x));
  }
  const max = Math.min(list.max || 50, PAGE_MAX);
  const sessions = rest.slice(0, max);
  const last = sessions.at(-1);
  return { sessions, next: rest.length > max && last ? `${last.modifiedAt}:${last.id}` : "" };
}
