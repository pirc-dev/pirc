// Spread on a text field that is not a login, so a password manager offers
// nothing there: 1Password reads data-1p-ignore, LastPass data-lpignore,
// Bitwarden data-bwignore, and the browser's own suggestions autocomplete.
// Every field but an agent's secret question takes it; a password manager
// may be just where that answer is kept.
export const noFill = { autoComplete: "off", "data-1p-ignore": "", "data-lpignore": "true", "data-bwignore": "" } as const;
