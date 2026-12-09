// Small HTML building blocks. Every string that comes from a run or a file goes through escapeHtml.

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escapes text for use in element content or a quoted attribute value. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ENTITIES[ch] ?? ch);
}

/** Turns arbitrary text into an id fragment: lower case letters, digits and hyphens only. */
export function slug(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned === "" ? "x" : cleaned;
}

export interface Column<T> {
  header: string;
  /** Returns trusted HTML (build it with escapeHtml). */
  cell: (row: T) => string;
  /** Right-align numbers. */
  numeric?: boolean;
  /** Render the cell as a row header. */
  rowHeader?: boolean;
}

/** A real table with a caption, column headers and row headers where asked. */
export function table<T>(caption: string, columns: Column<T>[], rows: T[]): string {
  const head = columns.map((c) => `<th scope="col"${c.numeric ? ' class="num"' : ""}>${escapeHtml(c.header)}</th>`).join("");
  const body = rows
    .map((row) => {
      const cells = columns
        .map((c) => {
          const cls = c.numeric ? ' class="num"' : "";
          return c.rowHeader ? `<th scope="row"${cls}>${c.cell(row)}</th>` : `<td${cls}>${c.cell(row)}</td>`;
        })
        .join("");
      return `<tr>${cells}</tr>`;
    })
    .join("");
  return `<div class="scroll"><table><caption>${escapeHtml(caption)}</caption><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/** A description list of label and value pairs. Values are trusted HTML. */
export function definitionList(items: Array<[string, string]>): string {
  return `<dl>${items.map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
}

/** A pre block, truncated with a clear marker when the text is longer than maxChars. */
export function preBlock(text: string, maxChars: number, label: string): string {
  const shown = text.length > maxChars ? text.slice(0, maxChars) : text;
  const marker =
    text.length > maxChars
      ? `\n[${label} truncated: showing the first ${maxChars.toLocaleString("en-GB")} of ${text.length.toLocaleString("en-GB")} characters]`
      : "";
  return `<pre tabindex="0">${escapeHtml(shown + marker)}</pre>`;
}
