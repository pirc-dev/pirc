// The plugin's lines, as the bridge reads them: split at "\n" alone. Node's
// readline also ends a line at "\r", U+2028 and U+2029, which JSON leaves
// unescaped inside strings, so a line holding one would reach the bridge in
// pieces that do not parse.
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export function readLines(input: Readable, line: (text: string) => void, end: () => void): void {
  const utf8 = new StringDecoder("utf8");
  let rest = "";
  const take = (text: string) => {
    rest += text;
    let i: number;
    while ((i = rest.indexOf("\n")) >= 0) {
      const one = rest.slice(0, i);
      rest = rest.slice(i + 1);
      if (one !== "") line(one);
    }
  };
  input.on("data", (chunk: Buffer) => take(utf8.write(chunk)));
  let ended = false;
  const done = () => {
    if (ended) return;
    ended = true;
    take(utf8.end());
    if (rest !== "") line(rest);
    rest = "";
    end();
  };
  input.on("end", done);
  input.on("close", done);
}
