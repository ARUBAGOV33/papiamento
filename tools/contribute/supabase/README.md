# tools/contribute/supabase/

The contribution tool's database, in the Supabase project `papiamento-contribute`, which is separate from Skirbi. The repository stays the source of truth: this database only holds work in progress (answers, sentences, ratings and board decisions) until the sync job turns decisions into a pull request.

| File | What |
|---|---|
| `001_contribute.sql` | The migration: tables, access rules (row-level security), the functions the app calls, and privileges. Paste it into the SQL Editor once. |
| `002_pilot.sql` | Run after 001, once. Neutral handles, "I don't know" no longer uses up an answer, limits per day, switching an account off, and a way out when the whole board took part in an item. |
| `rls-test.sql` | Tries every access rule as test people and as an anonymous visitor, then rolls everything back. For a database with 001 and 002. |
| `tests/` | Runs all of the above in a throwaway Postgres (`tests/run.sh`). The **Contribution database tests** workflow uses it. |
| `email-template.html` | The sign-in email that shows the 6-digit code. |
| `check_anon_access.mjs` | Proves from outside that the public key alone reads and writes nothing. The **Contribution security check** workflow runs it, weekly and by hand. During an outage it proves nothing: the weekly run then only warns, a run by hand turns red. |
| `check_database_up.mjs` | Checks that the sign-in service answers and a table can be read. The **Contribution database check** workflow runs it on Mondays, Wednesdays and Fridays. When the database is down it opens one issue with the label `database-down`, and closes it when the database is back. |

## What the access rules guarantee

- **Not signed in:** nothing can be read or written with the public key.
- **Email addresses** stay in Supabase's `auth.users`, which the API does not expose. No table here has an email column.
- **Blind answers:**
  - A contributor reads only their own answers, sentences and ratings.
  - The sentences offered for rating come without their authors.
  - The review board reads everything (no emails).
- **Two answers per word:** after two answers that say something, more are refused, and so is a second answer from the same person. "I don't know this word" and three times "Not sure" don't count, but after five answers of any kind the word goes to the board. The check runs under a lock, so it holds even when two people answer at the same moment.
- **Rating:** nobody rates their own sentence, rates one twice, or rates after the board has decided.
- **Deciding:**
  - Only board members and maintainers decide.
  - They never decide an item they answered, wrote or rated, or one that is not ready: a word needs its answers, a sentence a rating.
  - Maintainers do the board's work only while the board has fewer than two members (GOVERNANCE.md). The database checks this itself: when a second board member is added, maintainers stop deciding, except items that every board member took part in.
- **Names:** a handle is a number (`contributor-12`), never made from the person's name. The name is published only if the person wants credit.
- **Protected columns:** contributors cannot change their role, handle or GitHub name. Those columns aren't writable through the API, so only a maintainer can set them, in the SQL Editor.
- **Exporting:** only the sync job, with the secret key, marks decisions as exported. It does so when the weekly pull request opens. If you close that pull request without merging it, the next sync makes its decisions available again.

## Set it up (once)

In the Supabase dashboard of `papiamento-contribute`:

1. **Run the migration.**
   - **SQL Editor** → New query → paste the whole of [`001_contribute.sql`](001_contribute.sql) → **Run**.
   - It should finish with "Success. No rows returned".
   - It runs in a transaction, so on any error nothing is created.
   - Then do the same with [`002_pilot.sql`](002_pilot.sql).
2. **Paste the sign-in email.**
   - **Authentication → Email Templates → "Magic link or OTP"**:
     - Subject: `Your sign-in code for Papiamento contributions`;
     - Body: everything in [`email-template.html`](email-template.html) below the comment.
   - Do the same in **"Confirm signup"**: a first-time sign-in may use that template.
3. **Check the code settings.**
   - **Authentication → Sign In / Providers → Email:** Email OTP expiration is 3600, as you set in DESIGN.md §11.
   - If the page shows an **Email OTP length**, it must be **6**: the app has six boxes.
4. **Sign in once.** Open the tool at <https://arubagov33.github.io/papiamento/> (after the site pull request is merged and deployed), sign in with your own email and finish the profile step. This creates your profile as a contributor.
5. **Make yourself a maintainer.** Back in the **SQL Editor**, run the query below, with your own email address between the quotes. The address isn't a secret, and it stays in your SQL Editor.

   ```sql
   update public.profiles
   set role = 'maintainer', github = 'victorgomesrt-rgb', handle = 'victorgomesrt-rgb'
   where id = (select id from auth.users where email = 'your-address@example.com');

   select handle, role, github from public.profiles;
   ```

   - The second query should show `victorgomesrt-rgb | maintainer | victorgomesrt-rgb`.
   - Reload the tool: the **Review board** appears.
   - As a maintainer you do the board's work while the board has fewer than two members. If you later join the board yourself, set `role = 'board'` instead: then you keep deciding after the board grows.
6. **Run the access-rule test.**
   - SQL Editor → New query → paste [`rls-test.sql`](rls-test.sql) → **Run**.
   - The **Messages** panel lists the PASS lines and ends with "All access-rule checks passed. Rolling back: nothing was kept."
   - A line starting with FAIL means a rule is broken: don't open the tool to teachers, and report the line.
   - The test people use up a few contributor numbers. That is normal: a rollback does not give numbers back.
   - If the very first statement fails with a permission error on `auth.users`, your project doesn't let the SQL Editor create test users. Then test with two real sign-ins in the app instead.
7. **Run the outside check.** GitHub → **Actions → Contribution security check → Run workflow**. Every line should be PASS.

## Adding a board member

When someone joins the review board (GOVERNANCE.md, "Joining the review board"), they sign in to the tool once. Then a maintainer runs this in the SQL Editor, with their handle (shown on their Account page) and their GitHub username:

```sql
update public.profiles set role = 'board', github = 'their-github-username' where handle = 'their-handle';
```

Add them to `_meta/contributors.tsv` with role `board`. The sync job does this when it first exports one of their decisions.

When the second board member is added, maintainers with `role = 'maintainer'` stop seeing the review board in the tool, as GOVERNANCE.md says. One exception: when every board member took part in an item, nobody on the board may decide it, so it is shown to the maintainers.

## Stopping someone

If an account is misused, switch it off. Its answers stay, and the person can still read them, but they can save nothing more:

```sql
update public.profiles set disabled = true where handle = 'their-handle';
```

Set it to `false` to undo this. Everyone also has a limit per day: 400 answers, 400 ratings and 200 sentences.

## Removing someone

Go to **Authentication → Users → … → Delete user**. That deletes their profile, answers, sentences and ratings in this database. Anything already merged into the repository stays there, under its licence.

Someone who made board decisions cannot be deleted, because the decisions name them. Switch their account off instead (above), and set their `credit` to `false` if they no longer want to be named.

## If the website loads but nobody can sign in

The project is probably paused. The website is hosted on GitHub, so it keeps loading, but a paused project's address stops working. This happened on 5 November 2026, three days after the weekly sync had read the database, so a weekly read does not keep it awake.

1. Open the project in the [Supabase dashboard](https://supabase.com/dashboard). If it says it is paused, restore it.
2. Wait about two minutes. While the database wakes up, the checks can report that they got no answer. That is not a leak.
3. GitHub → **Actions → Contribution database check → Run workflow**, then the same for **Contribution security check**. Both should end green.
4. Sign in once on the website to confirm the code email arrives.

GitHub turns off scheduled workflows after 60 days without activity in the repository. If these checks stop appearing under **Actions**, turn them back on there.

## Changing the database later

Add a new numbered file (`003_….sql`) and never edit one that has been run. The workflow **Contribution database tests** runs all of them, and [`rls-test.sql`](rls-test.sql), in a throwaway Postgres on every pull request that changes this folder ([`tests/`](tests/)). After you run a new file in the real project, run `rls-test.sql` there too.

A new function is closed to everyone until its file grants it: `grant execute on function … to authenticated;`.
