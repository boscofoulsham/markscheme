// Reads a shell command line well enough to say what it runs. It is not a shell: what it does not follow is noted below.
//
// Limits: arrays, arithmetic, globs and most expansions are left as they are written.

export interface Segment {
  text: string;
  /** The operator before this segment: "" for the first. */
  op: "" | "&&" | "||" | ";" | "|" | "&";
  heredoc: string;
}

/** Splits a command line at the operators outside quotes and $( ), with heredoc bodies set aside. */
export function segments(command: string): Segment[] {
  const bodies: string[] = [];
  const kept: string[] = [];
  const lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    kept.push(line);
    for (const match of line.matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)\\?([A-Za-z_]\w*)\1/g)) {
      const body: string[] = [];
      while (++i < lines.length && (lines[i] as string).trim() !== match[2]) body.push(lines[i] as string);
      bodies.push(body.join("\n"));
    }
  }
  const text = kept.join("\n");
  const out: Segment[] = [];
  let current = "";
  let op: Segment["op"] = "";
  let quote = "";
  let depth = 0;
  const push = (next: Segment["op"]): void => {
    const trimmed = current.trim();
    if (trimmed !== "") out.push({ text: trimmed, op, heredoc: /(?<!<)<<(?!<)/.test(trimmed) ? (bodies.shift() ?? "") : "" });
    if (trimmed !== "" || next !== ";") op = next;
    current = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const next = text[i + 1] ?? "";
    if (c === "\\" && quote !== "'") {
      if (next !== "\n") current += c + next;
      i++;
    } else if (quote !== "") {
      if (c === quote) quote = "";
      else if (quote === '"' && c === "$" && next === "(") depth++;
      else if (quote === '"' && c === ")" && depth > 0) depth--;
      current += c;
    } else if (c === "'" || c === '"' || c === "`") {
      quote = c;
      current += c;
    } else if (c === "(") {
      depth++;
      current += c;
    } else if (c === ")") {
      if (depth > 0) depth--;
      current += c;
    } else if (depth > 0) current += c;
    else if (c === "#" && /(^|\s)$/.test(current)) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (c === "&" && next === "&") { push("&&"); i++; }
    else if (c === "|" && next === "|") { push("||"); i++; }
    else if (c === "|" && !current.endsWith(">")) { push("|"); if (next === "&") i++; }
    else if (c === "&" && next !== ">" && !/[<>]$/.test(current)) push("&");
    else if (c === ";" || c === "\n") push(";");
    else current += c;
  }
  push(";");
  return out;
}

export interface Parsed {
  name: string;
  args: string[];
  /** Run only if something before it succeeded or failed, or inside an if or a loop. */
  conditional: boolean;
  redirected: boolean;
  /** Its output is thrown away. */
  silent: boolean;
}

export function words(text: string): Array<{ value: string; quoted: boolean }> {
  const out: Array<{ value: string; quoted: boolean }> = [];
  for (const match of text.matchAll(/(?:'[^']*'?|"(?:\\.|[^"\\])*"?|\$\((?:[^()]|\([^()]*\))*\)|\\.|[^\s'"])+/g)) {
    const raw = match[0];
    out.push({ value: raw.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_m, single: string | undefined, double: string | undefined) => single ?? (double ?? "").replace(/\\(["\\$`])/g, "$1")), quoted: /^['"]/.test(raw) });
  }
  return out;
}

export function parse(segment: Segment): Parsed {
  let conditional = segment.op === "&&" || segment.op === "||";
  const list = words(segment.text.replace(/^[({\s]+/, ""));
  while (list.length > 0 && !list[0]?.quoted) {
    const word = (list[0] as { value: string }).value;
    if (/^(then|else|elif|do|if|while|until)$/.test(word)) conditional = true;
    else if (!/^(!|\{|time|[A-Za-z_]\w*=.*)$/.test(word)) break;
    list.shift();
  }
  const args: string[] = [];
  let redirected = false;
  let silent = false;
  for (let i = 1; i < list.length; i++) {
    const { value, quoted } = list[i] as { value: string; quoted: boolean };
    const redirect = quoted ? null : /^(\d*|&)(>>?|<<-?|<<<|<)(&?)(.*)$/.exec(value);
    if (!redirect) args.push(value);
    else {
      if (redirect[2]?.startsWith(">") && redirect[1] !== "2" && redirect[3] !== "&") {
        if ((redirect[4] || list[i + 1]?.value) === "/dev/null") silent = true;
        else redirected = true;
      }
      if (redirect[4] === "") i++;
    }
  }
  return { name: (list[0]?.value ?? "").replace(/^.*\//, ""), args, conditional, redirected, silent };
}

export interface Script {
  text: string;
  /** Options given to the shell itself: stop at the first failure, and count a failure inside a pipe. */
  strict: boolean;
  pipefail: boolean;
}

/** What `sh -c '...'` runs. */
export function shellScript(p: Parsed): Script | undefined {
  if (!/^(?:ba|da|z|k)?sh$/.test(p.name)) return undefined;
  const at = p.args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
  if (at < 0) return undefined;
  const options = p.args.slice(0, at + 1);
  return { text: p.args[at + 1] ?? "", strict: options.some((a) => /^-[a-z]*e/.test(a)), pipefail: options.includes("pipefail") };
}
