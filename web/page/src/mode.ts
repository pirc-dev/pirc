// Whether the page is the hosted web client (hosted/main.tsx), whose
// account its phone manages: Settings then lists the devices without
// changing them, and offers leaving the account in place of signing out
// and web push, which a hosted account does not have.

export interface Hosted {
  /** Asks whether to leave, then leaves: hosted/Hosted.tsx. */
  leave(): void;
  /** A line for Settings about keeping this browser's keys, if any. */
  note?: string;
}

let hosted: Hosted | undefined;

export function setHosted(h: Hosted): void {
  hosted = h;
}

export function hostedMode(): Hosted | undefined {
  return hosted;
}
