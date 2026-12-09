// Shared cleaning for text that came from a model and may reach a terminal, a file or a prompt.

// Control characters except tab and newline, format characters (zero-width, bidirectional and tag characters, which can
// hide or reorder text in a terminal or editor) and the Unicode line and paragraph separators. The zero-width joiner
// stays, as emoji need it.
const UNSAFE_CHARS = /(?![\n\t\u200D])[\p{Cc}\p{Cf}]|[\u2028\u2029]/gu;

/** Removes control, invisible formatting and line-separator characters. Tab, newline and the zero-width joiner stay. */
export function stripUnsafeChars(text: string): string {
  return text.replace(UNSAFE_CHARS, "");
}

/** Cleans one line of model text: control characters and line breaks become spaces, invisible characters go, spaces collapse. */
export function cleanOneLine(text: string): string {
  return stripUnsafeChars(text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ")).replace(/\s+/g, " ").trim();
}
