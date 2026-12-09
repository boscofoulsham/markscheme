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
# endpoint badge and results.json a markscheme results file. report.html must begin with the exact header markscheme
# writes (with its Content-Security-Policy). After that header, every tag must be one markscheme's renderer
# (src/report) writes: an allowed element, allowed attributes, plain values, and links only to the report's own
# sections. The action renders the report again from results.json before it calls this script, so these checks are a
# second line of defence.
# The token reaches git through its environment (GIT_CONFIG_*), never on a command line, where other processes could
# see it. Global and system git config are ignored, so a hook or proxy written there earlier in the job has no effect.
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

# A markscheme report escapes every "<", ">", "&" and quote in the run data it shows, and its own text and stylesheet
# have no "<", so after its fixed header each raw "<" starts a tag markscheme wrote. The checks below look at those
# tags only. Case text is shown as text, and a report whose cases mention "onclick=", or hold a whole report as
# markscheme's own self-eval does, must still be accepted.
REPORT_MAX_BYTES=$((20 * 1024 * 1024))
# Allowlists: what src/report writes after the header, and nothing else. tests/publish-report.test.ts renders real
# reports and fails if the renderer writes an element, attribute or link that is not listed here, or if a name listed
# here is never written. Keep them in step with src/report.
#   Elements, opening or closing. After the header, markscheme writes head and html only as closing tags.
REPORT_ELEMENTS='a|body|caption|dd|details|div|dl|dt|footer|h1|h2|h3|head|header|html|li|main|meta|nav|p|pre|section|span|strong|style|summary|table|tbody|td|th|thead|title|tr|ul'
#   Attribute names. No event attributes, src, style, action, srcdoc, http-equiv or charset.
REPORT_ATTRIBUTES='aria-label|aria-labelledby|class|content|href|id|name|open|scope|tabindex'
#   The only links markscheme writes: the skip link and the section menu, all to a section of the same page.
REPORT_LINK_TARGETS='main|summary|reliability|retrieval|calibration|cases|methodology'
# One tag on one line, written as markscheme writes it: a lower-case name, then attributes, each after one space,
# either bare or with a value in double quotes that holds no quote, "<" or ">"; a closing tag has no attributes. A
# browser ends such a tag at the same ">", so no attribute can hide from the later checks inside a value.
REPORT_TAG_SHAPE='<[a-z][a-z0-9]*( [a-z][a-z-]*(="[^"<>]*")?)*>|</[a-z][a-z0-9]*>'
# One attribute as the shape allows it, so grep -o lists a tag's attributes one per line.
REPORT_ATTRIBUTE=' [a-z][a-z-]*(="[^"]*")?'
# Every attribute value markscheme writes is a class, an id, a number, a section link or the viewport setting, so it
# holds only letters, digits, spaces, "-", ",", "=" and "#": no ":", "/", "&", "(" or quote of any kind.
REPORT_PLAIN_ATTRIBUTE=' [a-z][a-z-]*(="[A-Za-z0-9 ,=#-]*")?'

refuse_report() {
  echo "::error::report.html is not a markscheme report ($1), so nothing was published."
  exit 1
}

# Runs grep with the given arguments in the C locale, reading every file as text (-a, so a NUL byte cannot make grep
# report "binary file" instead of lines), and succeeds if a line was selected. Stops the script if grep fails, so a
# file that cannot be read is never taken as clean.
report_grep() {
  local status=0
  LC_ALL=C grep -a "$@" > /dev/null || status=$?
  if [ "$status" -gt 1 ]; then refuse_report "it could not be read"; fi
  return "$status"
}

# Like report_grep, but writes the selected lines (or the matched parts, with -o) to the file named first.
report_extract() {
  local out="$1" status=0
  shift
  LC_ALL=C grep -a "$@" > "$out" || status=$?
  if [ "$status" -gt 1 ]; then refuse_report "it could not be read"; fi
}

# Refuses $1 unless it is a markscheme report. Bounded work: the size is checked before any read, and every other
# check is one grep pass over the file, its tags or their attributes, each no larger than the file. Called outside any
# condition, so set -e stops the script on any failed command.
check_report() {
  local html="$1" work header_bytes
  if [ "$(wc -c < "$html")" -gt "$REPORT_MAX_BYTES" ]; then refuse_report "it is larger than 20 MB"; fi
  work="$(mktemp -d)"
  # The exact first bytes of every markscheme report: REPORT_HEADER in src/report/index.ts. Keep the two in step.
  cat > "$work/header" <<'REPORT_HEADER'
<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta http-equiv="Content-Security-Policy" content="form-action 'none'; base-uri 'none'; frame-src 'none'">
REPORT_HEADER
  header_bytes=$(($(wc -c < "$work/header")))
  head -c "$header_bytes" -- "$html" > "$work/start"
  if ! cmp -s -- "$work/start" "$work/header"; then
    refuse_report "it does not begin with the exact header markscheme writes, Content-Security-Policy included"
  fi
  tail -c +"$((header_bytes + 1))" -- "$html" > "$work/body"
  # Every "<" to the next ">" on its line, one per line. A tag left open at the end of a line has no ">" and so fails
  # the shape check, which stops a tag from hiding attributes on the lines after it.
  report_extract "$work/tags" -oE '<[^>]*>?' -- "$work/body"
  # In the C locale, [:print:] is the space and the visible ASCII characters, so this finds tabs, carriage returns,
  # NUL and other control bytes, and every byte of a no-break space or any other non-ASCII character.
  if report_grep -- '[^[:print:]]' "$work/tags"; then
    refuse_report "a tag holds a control character, a no-break space or another character outside printable ASCII"
  fi
  if report_grep -vxE -- "$REPORT_TAG_SHAPE" "$work/tags"; then
    refuse_report "a tag does not have the shape markscheme writes, for example an unquoted value, a comment or a tag split over lines"
  fi
  if report_grep -vE -- "^</?(${REPORT_ELEMENTS})[ >]" "$work/tags"; then
    refuse_report "it has an element markscheme never writes, for example a link element, a frame, a form or a script"
  fi
  report_extract "$work/attributes" -oE -- "$REPORT_ATTRIBUTE" "$work/tags"
  if report_grep -vE -- "^ (${REPORT_ATTRIBUTES})(=|$)" "$work/attributes"; then
    refuse_report "a tag has an attribute markscheme never writes, for example an event attribute, src or style"
  fi
  report_extract "$work/links" -E -- '^ href(=|$)' "$work/attributes"
  if report_grep -vxE -- " href=\"#(${REPORT_LINK_TARGETS})\"" "$work/links"; then
    refuse_report "a link goes somewhere other than a section of the report, the only links markscheme writes"
  fi
  if report_grep -F -- '&' "$work/attributes"; then
    refuse_report "an attribute value holds a character reference such as &#58;, which markscheme never writes in a tag"
  fi
  if report_grep -vxE -- "$REPORT_PLAIN_ATTRIBUTE" "$work/attributes"; then
    refuse_report "an attribute value holds a character other than the letters, digits, spaces, \"-\", \",\", \"=\" and \"#\" markscheme writes there"
  fi
}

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
'

if [ -f "$tmp/index.html" ]; then check_report "$tmp/index.html"; fi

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
