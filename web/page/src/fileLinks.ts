// The way a chat opens a file a link in a reply names (FileView.tsx):
// absent, links to files are their words.
import { createContext, useContext } from "react";

export const FileLinks = createContext<((path: string) => void) | undefined>(undefined);

export function useFileLinks(): ((path: string) => void) | undefined {
  return useContext(FileLinks);
}
