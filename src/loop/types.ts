// Slice 2, the loop governor: what a round, a diagnosis and a decision look like. Owner: loop builder.

export interface Failure {
  text: string;
  /** When the reviewer names the kind, it wins over any guess from the text. */
  kind?: string;
}

export interface Cost {
  tokens?: number;
  ms?: number;
  usd?: number;
}

export interface LoopRound {
  at: string;
  /** Empty means the round found nothing: the loop has converged. */
  failures: Failure[];
  cost?: Cost;
  /** How much the round was worth, on any scale the caller keeps to. */
  value?: number;
  note?: string;
}

export const DIAGNOSIS_KINDS = ["fix_cause", "redesign", "narrow_promise", "hand_over"] as const;
export type DiagnosisKind = (typeof DIAGNOSIS_KINDS)[number];

export interface DiagnosisInput {
  why: string;
  change: string;
  kind: string;
}

export interface Diagnosis {
  why: string;
  change: string;
  kind: DiagnosisKind;
  /** How many rounds there were when it was recorded. It answers what was wrong at that point. */
  afterRound: number;
  at?: string;
}

export type LoopAction = "continue" | "diagnose" | "redesign" | "stop";

export interface Decision {
  action: LoopAction;
  reasons: string[];
  /** Written to be handed to an agent of any lab as it stands. */
  message: string;
  converged: boolean;
}

export interface LoopLimits {
  /** Stop at this many failing rounds in a row, whatever they say. Default 20. */
  maxRounds?: number;
  /** Ask for a diagnosis when this many failing rounds have not reduced the number of failures. 0 turns it off. Default 6. */
  stallRounds?: number;
  /** Share of words (0..1) two failures must have in common to be of one kind. Default 0.5. */
  similarity?: number;
  /** Named in the message so the next command can be copied. */
  loopId?: string;
  /** Named there too, when the loop is not kept where the reader's own shell would look. */
  home?: string;
}
