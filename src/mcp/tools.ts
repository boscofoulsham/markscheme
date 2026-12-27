// The tool table of "markscheme mcp". Later parts add their own tools with registerTool, so the protocol
// code never has to change for a new one.

export interface ToolContext {
  env: Record<string, string | undefined>;
  /** The server's working directory: where a relative or missing repo argument starts from. */
  cwd: string;
  /** Aborted when the client cancels the call or the server is shutting down. */
  signal: AbortSignal;
  /** The name the client gave at initialize, for example to work out which app is calling. */
  client?: string;
  /** Sends a progress notification. Does nothing when the client gave no progress token. */
  progress(message: string): void;
}

export interface ToolOutput {
  text: string;
  structured?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments. Keep to plain types, with no union at the root: not every app takes more. */
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  call(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput>;
}

export class ToolTable {
  readonly #tools = new Map<string, McpTool>();

  register(tool: McpTool): void {
    // Two parts claiming one name is a programming mistake: failing loudly beats one silently winning.
    if (this.#tools.has(tool.name)) throw new Error(`MCP tool "${tool.name}" is already registered`);
    this.#tools.set(tool.name, tool);
  }

  get(name: string): McpTool | undefined {
    return this.#tools.get(name);
  }

  list(): McpTool[] {
    return [...this.#tools.values()];
  }
}

const extra: McpTool[] = [];

/** Adds a tool to every server "markscheme mcp" starts after this call. */
export function registerTool(tool: McpTool): void {
  if (extra.some((t) => t.name === tool.name)) throw new Error(`MCP tool "${tool.name}" is already registered`);
  extra.push(tool);
}

export function registeredTools(): readonly McpTool[] {
  return extra;
}
