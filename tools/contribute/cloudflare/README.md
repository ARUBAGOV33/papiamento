# tools/contribute/cloudflare/

The contribution tool on Cloudflare: one small server (a Worker) that serves the website, answers everything under `/api/`, and keeps the answers in a database (D1). It replaced Supabase in December 2026, because a free Supabase project is paused after a quiet week. We found no such rule in Cloudflare's documentation.

The repository stays the source of truth. This database holds only work in progress: answers, sentences, ratings and board decisions, until the weekly sync turns decisions into a pull request.

| File | What |
|---|---|
| `src/worker.mjs` | Every address the tool has, and who may use it |
| `src/signin.mjs`, `src/mail.mjs` | Signing in with a 6-digit code, sent by Brevo |
| `src/tool.mjs` | What people may read and save: the rules below |
| `migrations/` | The database's tables. The workflow runs new files once, in order. |
| `wrangler.jsonc` | The settings for Cloudflare |
| `check_up.mjs` | Does the tool work? The **Contribution database check** workflow runs it on Mondays, Wednesdays and Fridays, and opens one issue per outage. |
| `check_access.mjs` | Proves from outside that a visitor can read and save nothing. The **Contribution security check** workflow runs it weekly, and **Contribution site** each time it publishes. |
| `move-from-supabase.sql` | Moves the old data here (step 6). Delete it, `tests/move.mjs` and `tests/old/` once that is done. |
| `tests/` | Runs all of this in Cloudflare's own engine, on your computer or GitHub's |

## What it guarantees

- **Not signed in:** nothing can be read or saved. There is no address that lists people or tables.
- **Email addresses** are in one table, used only to send codes. No answer of the server contains one. An address that asked for a code but never used it is not stored, only a hash that is deleted after a day.
- **Signing in:**
  - a code works once, for an hour, with five tries, and only in the browser that asked for it. A stranger who knows somebody's address cannot lock them out;
  - one address gets at most 1 code a minute, 5 an hour and 10 a day from one network, and 30 a day from everywhere. One network gets 60 an hour and 150 a day. Everyone together gets 250 a day, of which 150 for addresses that never signed in (Brevo's free plan sends 300);
  - the sign-in is a cookie that scripts and other websites cannot use. It lasts 90 days from the last visit.
- **Blind answers:** a contributor reads only their own answers, sentences and ratings. Sentences to rate come without their author. The review board reads everything, without email addresses.
- **Two answers per word:** after two answers that say something, more are refused, and so is a second answer from the same person. "I don't know this word" and three times "Not sure" don't count, but after five answers of any kind the word goes to the board. This also holds when people save at the same moment.
- **Rating:** nobody rates their own sentence, rates one twice, or rates after the board has decided.
- **Deciding:**
  - Only board members and maintainers decide.
  - They never decide an item they answered, wrote or rated, or one that is not ready: a word needs its answers, a sentence a rating.
  - Maintainers do the board's work only while the board has fewer than two members (GOVERNANCE.md). After that, they decide only items that every board member took part in.
- **Names:** a handle is a number (`contributor-12`), never made from the person's name, and never given to a second person. The name is published only if the person wants credit.
- **Role, handle, GitHub name and "switched off"** can only be changed by a maintainer, in the database's console.
- **Limits per person per day:** 400 answers, 400 ratings, 200 sentences.
- **Two people on one computer:** a page that was opened for one person saves nothing once somebody else has signed in, in another tab.
- **Exporting:** only the weekly sync marks decisions as exported. If its pull request is closed without merging, the next sync makes its decisions available again.

`tests/api.mjs` tries each of these as a visitor, a teacher, a board member and a maintainer.

## Set it up (once)

A maintainer does these steps. Claude never creates accounts and never sees passwords, keys or codes. Menu names come from each provider's documentation as read on 30 December 2026. **(check)** means the name on the screen may differ.

Merge the pull request that adds this folder first. Until step 7 it changes nothing on the live site.

1. **Cloudflare account.** Sign up at <https://dash.cloudflare.com/sign-up> with the project's email address, on the **Free** plan.
   - Open **Workers & Pages** once. That gives the account its own address, `<name>.workers.dev`.
   - Change `<name>` there if you like **(check: "Your subdomain")**, for example to `arubagov33`. The tool's address becomes `https://papiamento.<name>.workers.dev`. Choose now: people will see it.
   - Write down the **Account ID** on the same page.
2. **Cloudflare API token.** Profile picture → **My Profile → API Tokens → Create Token → Create Custom Token**:
   - Permissions: **Account · Workers Scripts · Edit** and **Account · D1 · Edit**. Nothing else.
   - Account Resources: **Include** · your account.
   - Copy the token straight into GitHub (step 4). It is shown once.
3. **Brevo API key.** In the project's Brevo account:
   - **Settings → SMTP & API → API Keys → Generate a new API key**. This is another key than the SMTP key that Supabase used.
   - **Settings → Security → Authorized IPs**: blocking of unknown IP addresses for API keys must be **off**. Cloudflare sends from many addresses, and Brevo can switch the blocking on by itself after 30 days.
4. **GitHub.** Repository **Settings → Secrets and variables → Actions → Secrets**, four new ones: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `BREVO_API_KEY`, and `MAIL_FROM` with the sender address that Brevo has verified.
5. **Make the database.** **Actions → Contribution site → Run workflow**, tick **First time only**, run. It makes the database `papiamento` in Eastern North America, the closest to Aruba, and publishes nothing. (A database cannot be moved later.)
6. **Move the old data.** Do this before anybody signs in to the new tool.
   - Restore the project in the [Supabase dashboard](https://supabase.com/dashboard) and wait until it is up.
   - Supabase: **SQL Editor** → New query → paste the whole of [`move-from-supabase.sql`](move-from-supabase.sql) → **Run**. It only reads. The result is one cell: copy its full contents **(check: right-click → Copy cell content)**.
   - Cloudflare: **Storage & databases → D1 → papiamento → Console** → paste → run.
   - The last result must say all of all in every column, such as `4 of 4`. If it does not, or an error stops it, paste the same text again: rows that are there are left alone.
   - If the console does not take everything at once, paste a few lines at a time, from the top. Each line is one statement.
   - The text holds email addresses. Keep it out of files, chats and GitHub.
   - Without old data worth keeping, skip this step: people then sign up again.
7. **Publish.** This is the step that opens the tool, so do it after step 6.
   - GitHub: same page as step 4 → **Variables** → new variable `CONTRIBUTE_URL` = `https://papiamento.<name>.workers.dev`.
   - **Actions → Contribution site → Run workflow**, this time without the tick. It publishes the tool, checks that it works and that nothing is open to visitors, and only then makes <https://arubagov33.github.io/papiamento/> send people on to it.
8. **Sign in once** with your own address. If you were a maintainer before, you still are. If not, run this in the D1 console, with your own address:

   ```sql
   update profiles set role = 'maintainer', github = 'victorgomesrt-rgb', handle = 'victorgomesrt-rgb'
   where id = (select id from logins where email = 'your-address@example.com');
   ```

   Reload the tool: the **Review board** appears. If you join the board later, use `role = 'board'`: then you keep deciding after the board grows.
9. **Clean up**, when the tool has worked for a few weeks:
   - GitHub: delete the secret `SUPABASE_SECRET_KEY` and the variables `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`.
   - Supabase: delete the project `papiamento-contribute`. This cannot be undone, and it is what removes the email addresses there.
   - Brevo: delete the old SMTP key.

## Looking after people

All of these go in the D1 console (**Storage & databases → D1 → papiamento → Console**). Handles are on people's Account page.

**Add a board member** who has signed in once (GOVERNANCE.md, "Joining the review board"). The sync adds them to `_meta/contributors.tsv` when it first exports one of their decisions.

```sql
update profiles set role = 'board', github = 'their-github-username' where handle = 'their-handle';
```

**Stop someone.** Their answers stay and they can still read them, but they save nothing more. They can only ask not to be named. `0` undoes it.

```sql
update profiles set disabled = 1 where handle = 'their-handle';
```

**Sign someone out everywhere**, for example after losing a phone.

```sql
delete from sessions where login_id = (select id from profiles where handle = 'their-handle');
```

**Remove someone** who asks for it: their address, profile, answers, sentences and ratings. What is already in the repository stays there, under its licence.

```sql
delete from logins where id = (select id from profiles where handle = 'their-handle');
```

This also opens the words they answered again. It is what to do with somebody who filled in nonsense.

Someone who made board decisions cannot be removed, because the decisions name them. Switch their account off instead, and set `credit = 0` if they no longer want to be named.

## If the tool does not work

The **Contribution database check** opens an issue that says which of these it is. Run it by hand under **Actions** to look again.

- **"Free limit for today is used up".** It starts again at midnight UTC (8 in the evening in Aruba). If it happens more than once, look in the dashboard at what used it, or take Cloudflare's $5 plan.
- **The website loads, the server does not.** See <https://www.cloudflarestatus.com>, and the errors under **Workers & Pages → papiamento → Logs**.
- **It broke after a change.** **Workers & Pages → papiamento → Deployments** puts an earlier version back **(check: "Rollback")**. Then revert the change on GitHub, or the next publish brings it back.

GitHub turns off scheduled workflows after 60 days without activity in the repository. If the checks stop appearing under **Actions**, turn them back on there.

### If nobody gets a code

People who are signed in can go on. In Brevo, check three things: the API key is active (Brevo switches off a key that is not used for 90 days, which our check prevents), unknown IP addresses are not blocked (step 3), and the sender address is still verified. With a new key, change the secret `BREVO_API_KEY` and run **Contribution site** again.

### Going back in time

Cloudflare keeps the last 7 days of the database, minute by minute (30 days on the $5 plan). To put back an earlier moment, on a computer with this repository, signed in with `npx wrangler login`:

```sh
npx wrangler d1 time-travel restore papiamento --timestamp=2027-01-15T14:00:00Z
```

Everything saved after that moment is lost, so switch the tool off first and tell the people who worked in it.

## What it costs

Nothing, on the free plans of Cloudflare and Brevo. `tests/budget.mjs` counts what the tool uses in a database as full as the first round will get: about 28 hours of busy work a day fit in the free plan, added up over all teachers. That is enough for a pilot, but not for a workshop: 20 teachers for two hours is 40. For such a day, take Cloudflare's $5 plan, which has far more room and is paid by the month.

The server slows down a person or network that asks too often. That is a brake, not a wall: a determined attacker can still use up a day's free limit, or the 150 codes for new addresses. Then the tool, or signing up, stops for the rest of the day, and nothing leaks or gets lost. If it ever happens, add Cloudflare's bot check (Turnstile) to the sign-in.

## Changing it

- **Tables:** add a new numbered file in `migrations/` and never edit one that has run. No triggers: Cloudflare can fail to install them on the real service.
- **A new address:** add it to `ROUTES` in `src/worker.mjs`, with who may use it and how often. The checks take the list from there.
- **Test it** on Cloudflare's own engine. Nothing leaves your computer:

  ```sh
  cd tools/contribute/cloudflare
  npm ci --ignore-scripts
  node tests/api.mjs      # every rule
  node tests/budget.mjs   # does it still fit in the free plan?
  ```

  The whole tool in a real browser: `node tools/contribute/tests/e2e.mjs`. The workflow **Contribution tool tests** runs all of them on every pull request that changes this folder.
