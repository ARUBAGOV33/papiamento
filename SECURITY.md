# Security and privacy

## Report a problem privately

Use this for a security hole in the contribution tool (<https://arubagov33.github.io/papiamento/>) or its database, a leaked key, or personal data that should not be public.

1. On GitHub, open the **Security** tab of this repository and choose **Report a vulnerability**. Only the maintainers see it.
2. If that button is not there, [open an issue](https://github.com/ARUBAGOV33/papiamento/issues/new) that only asks for a private contact. **Put no details in the issue**: issues are public.

Please don't try to read, change or delete other people's data to prove a problem. Say what you saw and how to repeat it.

The maintainers are volunteers. There is no fixed reply time and no reward, but a report about personal data comes first.

## What the contribution tool stores

| What | Who can see it |
|---|---|
| Your email address | Used only to send sign-in codes. The website never shows it to anybody. The maintainers can see it in the database's own dashboard. |
| Your name and your school | You, the review board and the maintainers. Your name is published only if you leave "Show my name" on. |
| Your answers | You, the review board and the maintainers. Answers the board accepts are published in this repository. |

Two companies handle this for us: **Cloudflare** runs the tool and its database, in North America, and **Brevo** sends the emails with the codes, so it sees your address.

To correct your name or hide it, use the **Account** page. To have your account and your unpublished answers deleted, ask as described above. What is already published stays published: that is what the licences you agreed to mean.

## What is covered

The tool and its database rules (`tools/contribute/`), the workflows (`.github/workflows/`) and the scripts (`tools/`). Mistakes in the language data are not security problems: see [CONTRIBUTING.md](CONTRIBUTING.md).
