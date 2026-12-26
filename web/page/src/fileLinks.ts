// The way a chat opens a file a link in a reply names (FileView.tsx):
// absent, links to files are their words.
import { createContext, useContext } from "react";

export const FileLinks = createContext<((path: string) => void) | undefined>(undefined);

export function useFileLinks(): ((path: string) => void) | undefined {
  return useContext(FileLinks);
}

/**
 * Inside a file shown whole (FileView.tsx): its headings are anchors, and a
 * link to "#heading" goes to one.
 */
export const InFile = createContext(false);

export function useInFile(): boolean {
  return useContext(InFile);
}

/** A heading's anchor, as GitHub names it: lower case, words joined by "-". */
export function anchorOf(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}
