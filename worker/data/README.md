# Disposable email domains

The blocklist lives in R2 at `data/disposable_email_domains.txt` in the `lens-mail` bucket and is
loaded at runtime by `worker/src/lib/email-rules.ts` (cached for five minutes). It is not committed to
this public repository; keep a local copy at `worker/data/disposable_email_domains.txt` (gitignored)
when uploading updates.

Source: the 2026-09-30 disposable-domain list from `doow-api`
(`src/auth/email-verification/data/disposable_email_domains.txt`, 125,101 domains; upstream licence
not confirmed) plus 22 newer domains added for lens-mail: `primitive.email`, `tempmail.com`,
`tempmail.org`, `temp-mail.cc`, `temp-mail.app`, `tempmail.gg`, `tempmail.so`, `mailtemp.com`,
`tempmailbox.com`, `mtoag.com`, `tempmailhub.com`, `throwaway.email`, `mailslurp.net`, `duck.com`,
`mozmail.com`, `simplelogin.io`, `simplelogin.com`, `anonaddy.me`, `mail.cx`, `forwardemail.net`,
`agenticboxes.email`, `cooperemail.com` (125,123 total).

Upload a new list with:

    wrangler r2 object put "lens-mail/data/disposable_email_domains.txt" --file worker/data/disposable_email_domains.txt --content-type "text/plain; charset=utf-8" --remote

Matching checks the domain and its parent domains, so subdomains of listed domains are blocked too.
