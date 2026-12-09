#!/usr/bin/env bash
# Publishes markscheme's badge files to a branch that holds nothing else: one new commit with only those files,
# force-pushed. Used by the action (publish-badge, and mode: publish) and by this repository's workflows.
#
# Inputs come from the environment, never from arguments:
#   MS_FILES           the files to publish, one path per line: score.json, and results.json or report.html if wanted
#                      (report.html is pushed as index.html, with an empty .nojekyll, so GitHub Pages can serve the branch)
#   MS_BADGE_BRANCH    the branch to push, for example badges
#   MS_TOKEN           a token that may push to the repository (contents: write)
#   GITHUB_SERVER_URL, GITHUB_REPOSITORY   set by GitHub Actions; the push goes to $GITHUB_SERVER_URL/$GITHUB_REPOSITORY.git
#
# The files may come from a job that ran agent code, so they are checked first: score.json must be a shields.io
# endpoint badge, results.json a markscheme results file and report.html a markscheme report (one file, no script,
# with its Content-Security-Policy). The token reaches git through its environment
# (GIT_CONFIG_*), never on a command line, where other processes could see it. Global and system git config are
# ignored, so a hook or proxy written there earlier in the job has no effect.
set -euo pipefail

: "${MS_FILES:?MS_FILES must list the files to publish, one per line}"
: "${MS_BADGE_BRANCH:?MS_BADGE_BRANCH must name the branch to push}"
: "${MS_TOKEN:?MS_TOKEN must hold a token that may push to the repository}"
: "${GITHUB_SERVER_URL:?GITHUB_SERVER_URL is not set}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"

if ! git check-ref-format --branch "$MS_BADGE_BRANCH" > /dev/null 2>&1; then
  echo "::error::\"$MS_BADGE_BRANCH\" is not a valid branch name."
  exit 1
fi

# Work in a separate temporary repository so the checked-out working tree, if any, is never touched.
tmp="$(mktemp -d)"
while IFS= read -r file; do
  if [ -z "$file" ]; then continue; fi
  name="$(basename -- "$file")"
  case "$name" in
    score.json | results.json | report.html) ;;
    *)
      echo "::error::Only score.json and results.json are published, not $name (and report.html, for Pages)."
      exit 1
      ;;
  esac
  if [ ! -f "$file" ]; then
    echo "::error::$file does not exist."
    exit 1
  fi
  # The report is served as index.html, the page GitHub Pages opens for the site root.
  if [ "$name" = "report.html" ]; then name="index.html"; fi
  cp -- "$file" "$tmp/$name"
done <<< "$MS_FILES"
if [ ! -f "$tmp/score.json" ]; then
  echo "::error::MS_FILES must include score.json."
  exit 1
fi

MS_DIR="$tmp" node -e '
  const { existsSync, readFileSync, statSync } = require("node:fs");
  const { join } = require("node:path");
  const dir = process.env.MS_DIR;
  const read = (name) => {
    try {
      return JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      return undefined;
    }
  };
  const badge = read("score.json");
  const isBadge = statSync(join(dir, "score.json")).size <= 4096 && badge !== null && typeof badge === "object"
    && badge.schemaVersion === 1 && ["label", "message", "color"].every((key) => typeof badge[key] === "string");
  if (!isBadge) {
    console.log("::error::score.json is not a markscheme badge, so nothing was published.");
    process.exit(1);
  }
  if (existsSync(join(dir, "results.json")) && read("results.json")?.schema !== "markscheme.run/v1") {
    console.log("::error::results.json is not a markscheme results file, so nothing was published.");
    process.exit(1);
  }
  if (existsSync(join(dir, "index.html"))) {
    const html = readFileSync(join(dir, "index.html"), "utf8");
    const isReport = statSync(join(dir, "index.html")).size <= 20 * 1024 * 1024 && /^<!DOCTYPE html>/i.test(html)
      && html.includes("<meta http-equiv=\"Content-Security-Policy\" content=\"default-src \x27none\x27;") && !/<script/i.test(html);
    if (!isReport) {
      console.log("::error::report.html is not a markscheme report, so nothing was published.");
      process.exit(1);
    }
  }
'

cd "$tmp"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init --quiet
git switch --quiet --orphan "$MS_BADGE_BRANCH"
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git add -- score.json
if [ -f results.json ]; then git add -- results.json; fi
if [ -f index.html ]; then
  # An empty .nojekyll tells GitHub Pages to serve the files as they are.
  : > .nojekyll
  git add -- index.html .nojekyll
fi
git commit --quiet -m "Update markscheme badge"
auth="$(printf 'x-access-token:%s' "$MS_TOKEN" | base64 | tr -d '\n')"
echo "::add-mask::$auth"
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL}/.extraheader" GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth" \
  git push --quiet --force "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git" "HEAD:refs/heads/$MS_BADGE_BRANCH"
echo "Published to branch $MS_BADGE_BRANCH."
