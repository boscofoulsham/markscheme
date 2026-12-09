# Publishing the report to GitHub Pages

markscheme can publish its HTML report to GitHub Pages, from the same branch that holds your score badge. Nothing new needs write access: the push uses the same job, token and script as the badge. The report is rendered again from `results.json` in that job, so a `report.html` written earlier, perhaps by the agent, is never published.

## Read this first

The report holds every case input and output, like `results.json`. On a public repository, GitHub Pages makes it public. Secret values from the environment are redacted, but check that your outputs hold nothing private before you turn this on. On a private repository, Pages is public by default on most plans unless you restrict access to the repository's readers, so check the Pages settings too.

## Turn it on

1. Set `publish-report: "true"` on the step that publishes. In the three-job template, that is the `publish` job:

   ```yaml
   - uses: boscofoulsham/markscheme@v2
     with:
       mode: publish
       publish-report: "true"
   ```

   You can also set it with `publish-badge: "true"` in mode `run` or `rejudge`, for a job that holds no untrusted agent.
2. Push to the default branch. The action renders the report from `.markscheme/results.json`, then force-pushes one commit to the badges branch with `score.json`, `index.html` (the report) and an empty `.nojekyll` file. With `publish-results`, it also pushes `results.json`. In mode `publish` the action installs its own dependencies for this, as the other modes do; it still runs no suite.
3. Once, in the repository on GitHub, go to Settings, then Pages.
4. Under Build and deployment, set Source to "Deploy from a branch".
5. Set the branch to `badges` (or your `badge-branch`) and the folder to `/ (root)`. Save.
6. Wait for the Pages deployment to finish. The report is then at `https://<owner>.github.io/<repo>/`. Repositories with a custom domain, or named `<owner>.github.io`, have a different address: Settings, then Pages shows the right one.

## What is published, and when

- Only on a push to the default branch, the same rule as the badge. Pull requests never publish.
- The report is rendered again with `markscheme report` from `.markscheme/results.json`. That command checks every field it renders, numbers as numbers, and escapes all text. If `results.json` is not a valid results file, the step fails and nothing is published. If there is no `results.json`, the step warns and publishes the rest.
- The report's header sets two Content-Security-Policy rules. Together they block every script and every load (only the page's own inline styles are allowed), frames, form submission and a change of base address. They do not stop a link to another site, but the report has none of its own.
- Before the push, `scripts/publish-badge.sh` checks the report again, with `grep`, not an HTML parser. It refuses the report, and the step fails with nothing published (the badge included), unless:
  - it is at most 20 MB;
  - it begins, byte for byte, with the header markscheme writes: the doctype, `html`, `head`, the charset and both Content-Security-Policy elements;
  - after that header, every tag (each `<` to the next `>`) is on one line, with each attribute value in double quotes and no quote, `<` or `>` inside it;
  - no tag contains, in any case, `<script`, `<iframe`, `<object`, `<embed`, `<form`, `<base`, `srcdoc`, `http-equiv`, `javascript:` or an event attribute such as `onerror=`.
- These checks look at tags only. A real report escapes every `<`, `>`, `&` and quote in the case text it shows, so text that only mentions `onclick=` or `<script>` is shown as text and is not refused.
- The token reaches git through its environment, never on a command line.
- Each publish replaces the branch with one new commit. Turn `publish-report` off and the next publish removes the report.

The action has no output for the Pages address. It cannot be worked out reliably without asking the GitHub API, because custom domains and user sites change it.

## With an agent you do not trust

In the three-job template ([`examples/workflows/agent-repo-v2.yml`](../examples/workflows/agent-repo-v2.yml)), the agent runs in the `eval` job, which writes `results.json`. The agent can change its own outputs there, so it can choose some of the text on the page. That text is escaped, so it shows as text and never becomes markup.

- Mode `rejudge` deletes `score.json`, `summary.md` and `report.html` from its output folder before it does anything else. A rejudge that stops early leaves no score for the `publish` job, so nothing is published.
- The template's `publish` job runs only when the `judge` job wrote its judged results, even if it then failed on the threshold or the comparison.
- GitHub Pages serves the report from `<owner>.github.io`, which every Pages site of the same owner shares. That is why the report must hold no script and load nothing: a page that ran script there could read or change what the owner's other sites keep in the browser.
