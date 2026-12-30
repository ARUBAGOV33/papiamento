#!/usr/bin/env bash
# Does the contribution tool work? One issue per outage: it is opened at the first
# check that fails, and closed at the first that succeeds.
#
# Needs CONTRIBUTE_URL for the check, and GH_TOKEN, GITHUB_REPOSITORY and
# ALARM_ASSIGNEE for the issue.
set -euo pipefail
cd "$(dirname "$0")/../.."
label=database-down

if log=$(node tools/contribute/cloudflare/check_up.mjs); then up=yes; else up=no; fi
echo "$log"
number=$(gh issue list --repo "$GITHUB_REPOSITORY" --label "$label" --state open --json number --jq '.[0].number // empty')

if [ "$up" = yes ]; then
  if [ -n "$number" ]; then
    gh issue close "$number" --repo "$GITHUB_REPOSITORY" --comment "The tool works again."
  fi
elif [ -n "$number" ]; then
  echo "::warning::The tool still does not work. Issue $number is open for it."
else
  reason=$(echo "$log" | sed -n 's/^FAIL  //p' | head -1)
  gh label create "$label" --repo "$GITHUB_REPOSITORY" --color B60205 --description "The contribution tool does not work" --force
  gh issue create --repo "$GITHUB_REPOSITORY" --label "$label" --assignee "$ALARM_ASSIGNEE" \
    --title "The contribution tool does not work" --body "Teachers cannot use the contribution tool, or cannot sign in, while this lasts.

> ${reason:-The check gave no reason.}

What to do: [If the tool does not work](https://github.com/$GITHUB_REPOSITORY/blob/main/tools/contribute/cloudflare/README.md#if-the-tool-does-not-work).

The workflow **Contribution database check** opened this issue. It closes it by itself when the tool works again."
fi
