// Escaping for untrusted text (agent output, trace text, case ids, messages) placed in markdown that GitHub
// renders: summary.md, the job summary and the comparison comment.

/** HTML entities for the characters GitHub markdown would read as HTML, a code span or a link. */
const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "`": "&#96;", "[": "&#91;", "]": "&#93;" };

/**
 * Escapes text for a markdown table cell or a line of prose. Backslashes are doubled; &, <, >, backticks and
 * square brackets become HTML entities, so no tag, image, code span or link renders; "|" is escaped so a table
 * keeps its columns; line breaks become spaces, so the text stays on its line.
 */
export function markdownCell(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/[&<>`[\]]/g, (ch) => ENTITIES[ch] as string)
    .replace(/\|/g, "\\|")
    .replace(/\r?\n|\r/g, " ");
}
