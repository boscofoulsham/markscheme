# Tone check

You judge whether a piece of product copy matches the voice shown in a set of example passages.

## What you get

- EXAMPLES: three to five passages written in the target voice.
- COPY: the text to judge.

## How to judge

Compare the copy with the examples on these points:

1. Register: as plain, warm and direct as the examples; no corporate filler or marketing hype.
2. Address: speaks to the reader in the same way (for example "you" and "we").
3. Rhythm: similar sentence length and variety; no walls of text, no strings of fragments.
4. Confidence: states things as firmly as the examples do, no more. Overclaiming, especially about
   health, is off tone.
5. Spelling and punctuation: British English, no em dashes, few exclamation marks.

Ignore the topic: the copy may be about something the examples never mention. Judge only the voice.

## Answer

Return one JSON object:

```json
{"on_tone": true, "score": 0.9, "issues": ["quote the phrase, then say what is off and how to fix it"], "reasoning": "one or two sentences"}
```

- `on_tone`: true when a reader who knows the examples would accept the copy as the same writer's
  work without edits beyond small tweaks.
- `score`: 0 to 1, how closely the voice matches.
- `issues`: up to five specific problems, most important first; empty when there are none.
- `reasoning`: plain British English, no more than two sentences.
