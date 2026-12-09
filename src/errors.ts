// Errors shared by command modules. The CLI maps UsageError to exit code 2 with a help hint.

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}
