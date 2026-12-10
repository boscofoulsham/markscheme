# Contributing

Thanks for taking an interest. markscheme is deliberately small, so the bar for new features is "does this keep the core readable and the scores honest?".

## Set up

```sh
git clone https://github.com/boscofoulsham/markscheme.git
cd markscheme
npm ci
npm run check   # typecheck, lint and tests (about 2 minutes)
```

You need Node 22.18 or newer. The CLI is TypeScript run directly with Node's native type stripping, so there is no build step. That means only erasable syntax: no `enum`, no parameter properties, no `namespace`, and imports use the `.ts` extension.

## Ground rules

- Skipped never counts as a pass. A check that did not run must be reported as `skipped`, and the badge must say so.
- Deterministic and judged scores stay separate.
- Judge input is untrusted data. Do not build prompts that let it act as instructions.
- Keep dependencies at a minimum. Adding one needs a reason in the pull request.
- British English in prose, comments and examples. No em dashes anywhere (CI checks for U+2014); use commas, colons or brackets.
- Examples use fictional data only. Never commit real personal data, keys or private repository details.
- Every behaviour change needs a test.

## Pull requests

Keep them focused. Describe what changed and why, and say how you tested it. If you change `action.yml`, remember that every input reaches shell scripts through environment variables, never through `${{ inputs.* }}` inside a `run:` block.

By contributing you agree that your work is released under the MIT licence.
