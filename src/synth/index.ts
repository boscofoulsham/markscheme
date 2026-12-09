// Stub owned by the S1 builder: markscheme synth (dimension-based synthetic inputs).
import { UsageError } from "../errors.ts";
import type { CliIo } from "../types.ts";

export async function cmdSynth(_args: string[], _io: CliIo): Promise<number> {
  throw new UsageError("synth is not built yet");
}
