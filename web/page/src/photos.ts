// A user message's photos that came without their bytes (more than a
// frame holds): fetched from the computer by ref, piece by piece
// (session.proto, ItemDetail part 4), once each, as blob URLs.
import { createContext, useContext, useEffect, useState } from "react";

import { IMAGE_TYPES } from "../../core/api.ts";
import type { PhotoRef } from "../../core/model.ts";
import { readPhoto, type ModelCall } from "../../core/photos.ts";
import { live } from "./live.ts";

/** The chat's session and its photos to fetch, by entry id. */
export const PhotosOf = createContext<{ session: string; photos: Record<string, PhotoRef[]> | undefined; noPerson?: string[] } | undefined>(undefined);

/** Whether no person sent the user message with this entry id. */
export function useNoPerson(entryId: string | undefined): boolean {
  const of = useContext(PhotosOf);
  return !!entryId && !!of?.noPerson?.includes(entryId);
}

const fetched = new Map<string, Promise<string | undefined>>();

/** A photo's blob URL, or undefined when the computer does not give it. */
export function photoUrl(session: string, p: PhotoRef, model: ModelCall = (s, c) => live.model(s, c)): Promise<string | undefined> {
  const key = `${session} ${p.ref}`;
  let had = fetched.get(key);
  if (!had) {
    had = load(session, p, model).catch(() => undefined);
    fetched.set(key, had);
    // A failure is tried again when next shown.
    void had.then((u) => {
      if (u === undefined) fetched.delete(key);
    });
  }
  return had;
}

async function load(session: string, p: PhotoRef, model: ModelCall): Promise<string | undefined> {
  const got = await readPhoto(model, session, p);
  if (!got) return undefined;
  // Only an image type the prompt takes: a blob URL is this page's origin,
  // so anything else could run as it.
  return URL.createObjectURL(new Blob([got.data.slice()], { type: IMAGE_TYPES.includes(got.type) ? got.type : "application/octet-stream" }));
}

// The images sent from this page, by request: shown in place of a copy's
// photo until it is fetched. The latest few.
const sent = new Map<string, string[]>();
const SENT_KEPT = 16;

/** Keeps the images sent with a request, as their URLs. */
export function rememberSent(requestId: string, urls: string[]): void {
  if (!urls.length) return;
  sent.set(requestId, urls);
  while (sent.size > SENT_KEPT) sent.delete(sent.keys().next().value!);
}

/** The [i]th image sent from here with the request, while kept. */
export function sentUrl(requestId: string | undefined, i: number): string | undefined {
  return requestId === undefined ? undefined : sent.get(requestId)?.[i];
}

/** The photos of a user message by its entry id: each a URL once fetched. */
export function usePhotos(entryId: string | undefined): { refs: PhotoRef[]; urls: (string | undefined)[] } {
  const of = useContext(PhotosOf);
  const refs = (entryId && of?.photos?.[entryId]) || [];
  const [urls, setUrls] = useState<(string | undefined)[]>([]);
  const session = of?.session;
  const key = refs.map((r) => r.ref).join(" ");
  useEffect(() => {
    if (!session || !refs.length) return;
    let gone = false;
    void Promise.all(refs.map((r) => photoUrl(session, r))).then((u) => {
      if (!gone) setUrls(u);
    });
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, key]);
  return { refs, urls };
}
