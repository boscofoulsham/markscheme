# Publishing the report to GitHub Pages

markscheme can publish its HTML report to GitHub Pages, from the same branch that holds your score badge. Nothing new needs write access: the push uses the same job, token and script as the badge.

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
2. Push to the default branch. The action force-pushes one commit to the badges branch with `score.json`, `index.html` (the report) and an empty `.nojekyll` file. With `publish-results`, it also pushes `results.json`.
3. Once, in the repository on GitHub, go to Settings, then Pages.
4. Under Build and deployment, set Source to "Deploy from a branch".
5. Set the branch to `badges` (or your `badge-branch`) and the folder to `/ (root)`. Save.
6. Wait for the Pages deployment to finish. The report is then at `https://<owner>.github.io/<repo>/`. Repositories with a custom domain, or named `<owner>.github.io`, have a different address: Settings, then Pages shows the right one.

## What is published, and when

- Only on a push to the default branch, the same rule as the badge. Pull requests never publish.
- The report is checked before it is pushed. It must be one HTML file with no script and with its Content-Security-Policy, so a file that is not a markscheme report is refused.
- The token reaches git through its environment, never on a command line.
- If the run produced no `report.html`, the step warns and publishes the rest.
- Each publish replaces the branch with one new commit. Turn `publish-report` off and the next publish removes the report.

The action has no output for the Pages address. It cannot be worked out reliably without asking the GitHub API, because custom domains and user sites change it.
