// tools/live-namespace/do-work/growing-file-problem.ts
//
// How a request to the person's Files went wrong, and the Files a sender of a growing file needs. The browser uploader
// (tools/workspace-screens/web/src/workspace/upload.ts `growingFiles`) is that client and throws these problems; the
// recorders send through it (tools/record-audio/do-work/send-while-recording.ts) and read them. Both import this one
// file, so the uploader loads no recorder and the recorders and the uploader agree on one SendProblem class.

/** How a request to the person's Files went wrong: send it `again` later, `restart` the upload from the device copy,
 *  or `refused` (say why and stop until the person asks again). */
export type SendProblemKind = 'again' | 'restart' | 'refused';
export class SendProblem extends Error {
  readonly kind: SendProblemKind;
  constructor(kind: SendProblemKind, message: string) { super(message); this.name = 'SendProblem'; this.kind = kind; }
}

/** How a failed Files request should continue: retry in passing, restart after a conflict, or stop on refusal. */
export function sendProblemKind(status: unknown): SendProblemKind {
  if (status === 409) return 'restart';
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 422 && status !== 429) return 'refused';
  return 'again';
}

/** The person's Files, as the sender needs them. Each call throws a SendProblem when it does not go through. */
export type GrowingClient = {
  /** Starts a file named `name` whose length is not known yet; answers its upload id. */
  start: (input: { name: string; media_type: string; modified_at_ms: number }) => Promise<string>;
  /** Adds span `piece` (numbered from 0) starting at byte `offset`. Sending the same span again changes nothing. */
  piece: (upload: string, input: { piece: number; offset: number; bytes: Uint8Array }) => Promise<void>;
  /** Finishes the file at `byte_length` bytes under `identity`; answers the identity it is kept under. */
  finish: (upload: string, input: { identity: string; byte_length: number }) => Promise<string>;
  /** Throws the upload away (its name goes, its room is given back). */
  cancel: (upload: string) => Promise<void>;
  /** The content identity of these bytes in order. */
  identity: (pieces: Blob[]) => Promise<string>;
};
