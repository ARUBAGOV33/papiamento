#!/usr/bin/env bash
# Publish the contribution tool on Cloudflare: first the database, then the server
# with the website (_site). The workflow "Contribution site" runs it.
#
# Needs CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, BREVO_API_KEY and MAIL_FROM.
# FIRST_TIME=true makes the database and its tables, and stops there, so the old
# data can be moved in before anybody uses the tool. Without it, a missing
# database is an error: publishing must never quietly start with an empty one.
set -euo pipefail
cd "$(dirname "$0")/../../tools/contribute/cloudflare"
export WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true
wrangler() { npx --no-install wrangler "$@"; }
fail() { echo "::error::$1"; exit 1; }

for name in CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN BREVO_API_KEY MAIL_FROM; do
  [ -n "${!name:-}" ] || fail "The repository secret $name is missing (tools/contribute/cloudflare/README.md, step 4)."
done

database_id() {
  wrangler d1 list --json | node -e '
    let text = ""; process.stdin.on("data", (d) => text += d).on("end", () => {
      const found = JSON.parse(text.match(/^\[[^]*\]\s*$/m)[0]).filter((d) => d.name === "papiamento");
      console.log(found.length ? found[0].uuid : ""); });'
}
id=$(database_id)
if [ -z "$id" ]; then
  [ "${FIRST_TIME:-}" = true ] || fail "This Cloudflare account has no database called papiamento. For the very first time, run this workflow by hand with \"first time\" ticked. Otherwise find out what happened to it first."
  wrangler d1 create papiamento --location enam --update-config=false   # Eastern North America: the closest to Aruba
  id=$(database_id)
fi
[[ "$id" =~ ^[0-9a-f-]{36}$ ]] || fail "Cloudflare gave no id for the database."
sed -i.bak "s/00000000-0000-0000-0000-000000000000/$id/" wrangler.jsonc && rm wrangler.jsonc.bak

# Only files that have not run yet. Cloudflare keeps the last 7 days of the
# database, minute by minute, in case one goes wrong (README.md, "Going back").
wrangler d1 migrations apply papiamento --remote

if [ "${FIRST_TIME:-}" = true ]; then
  echo "::notice::The database is ready. Now move the old data in (tools/contribute/cloudflare/README.md, step 6), then run this workflow again without \"first time\"."
  exit 0
fi

secrets=$(mktemp)
trap 'rm -f "$secrets"' EXIT
node -e 'console.log(JSON.stringify({ BREVO_API_KEY: process.env.BREVO_API_KEY.trim(), MAIL_FROM: process.env.MAIL_FROM.trim() }))' > "$secrets"
wrangler deploy --secrets-file "$secrets"
