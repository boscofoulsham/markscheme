// CONTRACT stub by the lead; the review builder implements it.
import type { CliIo } from "../types.ts";

const notYet = (io: CliIo): number => {
  io.stderr("markscheme: not implemented yet\n");
  return 2;
};

export async function cmdReview(args: string[], io: CliIo): Promise<number> {
  void args;
  return notYet(io);
}

export async function cmdTaxonomy(args: string[], io: CliIo): Promise<number> {
  void args;
  return notYet(io);
}

export async function cmdExportCases(args: string[], io: CliIo): Promise<number> {
  void args;
  return notYet(io);
}
