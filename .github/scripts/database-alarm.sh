#!/usr/bin/env bash
# Is the contribution tool's database up? One issue per outage: it is opened at
# the first check that fails, and closed at the first that succeeds.
#
# Needs SUPABASE_URL and SUPABASE_SECRET_KEY for the check, and GH_TOKEN,
# GITHUB_REPOSITORY and ALARM_ASSIGNEE for the issue.
set -euo pipefail
cd "$(dirname "$0")/../.."
label=database-down

if log=$(node tools/contribute/supabase/check_database_up.mjs); then up=yes; else up=no; fi
echo "$log"
number=$(gh issue list --repo "$GITHUB_REPOSITORY" --label "$label" --state open --json number --jq '.[0].number // empty')

if [ "$up" = yes ]; then
  if [ -n "$number" ]; then
    gh issue close "$number" --repo "$GITHUB_REPOSITORY" --comment "The database answers again."
  fi
elif [ -n "$number" ]; then
  echo "::warning::The database is still down. Issue $number is open for it."
else
  reason=$(echo "$log" | sed -n 's/^FAIL  //p' | head -1)
  gh label create "$label" --repo "$GITHUB_REPOSITORY" --color B60205 --description "The contribution tool's database does not answer" --force
  gh issue create --repo "$GITHUB_REPOSITORY" --label "$label" --assignee "$ALARM_ASSIGNEE" \
    --title "The contribution tool's database does not answer" --body "Nobody can sign in to the contribution tool or save answers while this lasts.

> ${reason:-The check gave no reason.}

What to do: [If the website loads but nobody can sign in](https://github.com/$GITHUB_REPOSITORY/blob/main/tools/contribute/supabase/README.md#if-the-website-loads-but-nobody-can-sign-in).

The workflow **Contribution database check** opened this issue. It closes it by itself when the database answers again."
fi
