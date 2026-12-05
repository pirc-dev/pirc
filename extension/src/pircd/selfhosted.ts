// pircd on a self-hosted relay (v1alpha1, docs/design.md, section 4): it
// runs there only with the launcher on, and only to offer the computer's
// starts_agents session, under the host's key as every pi of the computer
// connects; the pis keep their own connections and launch beside
// themselves with the same launching code and setting.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { errorReply, ErrorCode, FrameSchema, messageRequestId, sameBytes, SessionAnnouncementSchema, SessionMessageSchema, type Frame, type SessionMessage, type SessionRef } from "@pirc/protocol";
import { loadOrCreateKey, RelayConnection, type ConnectionState } from "@pirc/relay-client";

import type { HostConfig } from "../config.ts";
import type { Machine } from "./machine.ts";

export class SelfHosted {
  private conn?: RelayConnection;
  private key?: ReturnType<typeof loadOrCreateKey>;

  constructor(
    private readonly o: {
      config: HostConfig;
      instanceId: string;
      version: string;
      machine: Machine;
      log: (line: string) => void;
    },
  ) {}

  private get ref(): Pick<SessionRef, "hostKey" | "sessionId" | "instanceId"> {
    return { hostKey: this.key!.publicKey, sessionId: this.o.machine.sessionId, instanceId: this.o.instanceId };
  }

  start(): void {
    const c = this.o.config;
    if (!c.relay) throw new Error("no relay in host.json");
    this.key = loadOrCreateKey(c.keyFile);
    this.conn = new RelayConnection({
      url: c.relay,
      role: "host",
      key: this.key,
      token: c.token,
      label: c.label,
      software: `pirc-extension/${this.o.version}`,
      onFrame: (f) => this.onFrame(f),
      onState: (s) => this.onState(s),
      onRegistered: () => this.o.log("connected with the registration token"),
      onError: (where, e) => this.o.log(`${where}: ${(e as Error)?.message ?? e}`),
    });
    this.conn.start();
  }

  stop(): void {
    if (this.conn && this.key) this.conn.send(create(FrameSchema, { body: { case: "sessionEnd", value: { session: this.ref } } }));
    this.conn?.stop();
  }

  /** Announces the session again: the launch setting or the update line changed. */
  announce(): void {
    if (!this.conn || this.conn.current.kind !== "ready") return;
    const payload = toBinary(SessionAnnouncementSchema, this.o.machine.announcement(undefined));
    this.conn.send(create(FrameSchema, { body: { case: "sessionAnnounce", value: { session: this.ref, payload, push: false } } }));
  }

  private onState(s: ConnectionState): void {
    this.o.log(`relay ${s.kind}${"reason" in s ? `: ${s.reason}` : ""}`);
    if (s.kind === "ready") this.announce();
  }

  private onFrame(f: Frame): void {
    const body = f.body;
    if (body.case === "error") return this.o.log(`relay: ${body.value.message}`);
    if (body.case !== "routed") return;
    const { session, clientKey, payload } = body.value;
    if (!session || !this.key || !sameBytes(session.hostKey, this.key.publicKey)) return;
    const reply = (m: SessionMessage) => void this.conn?.send(create(FrameSchema, { body: { case: "routed", value: { session, clientKey, payload: toBinary(SessionMessageSchema, m) } } }));
    let m: SessionMessage;
    try {
      m = fromBinary(SessionMessageSchema, payload);
    } catch {
      return reply(errorReply("", ErrorCode.INVALID, "undecodable message"));
    }
    if (session.instanceId !== this.o.instanceId || session.sessionId !== this.o.machine.sessionId) {
      return reply(errorReply(messageRequestId(m), ErrorCode.SESSION_GONE, "session is no longer live in this process"));
    }
    this.o.machine.take({ own: true, pis: [], clientKey, m, deliver: reply, toPi: (_p, msg, d) => d(errorReply(messageRequestId(msg), ErrorCode.SESSION_GONE, "no pi")) });
  }
}
