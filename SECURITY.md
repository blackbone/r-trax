# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub Security Advisories: open the **Security** tab of this repository, choose **Report a vulnerability**, and fill in the form. Only the maintainers can see the report. No email address is published for this purpose.

Please include:

- what is affected (a file, an endpoint, a configuration) and the r-trax commit or version;
- the steps to reproduce, or a proof of concept using placeholder names such as `example.org`;
- the impact you see, for example reading files of a track you cannot read, activating without permission, or reaching the admin API without Access.

r-trax is a small project maintained on a best-effort basis. There is no guaranteed response time. Reports that come with a reproduction are handled first.

## Scope

In scope, for the code in this repository:

- the Worker: admin API, admin UI, public delivery and the generated Snippet code;
- authentication and authorisation (Access token checks, users, per-track permissions, service tokens);
- upload signing and the rules that keep files from being overwritten or the pointer from being written through an upload URL;
- path and version id handling, and conflicts between tracks;
- the examples and scripts shipped in `examples/` and the commands in `docs/`.

Out of scope:

- vulnerabilities in Cloudflare services themselves (report them to Cloudflare);
- vulnerabilities in third-party dependencies with no effect on r-trax (report them upstream; tell us if r-trax is affected);
- a deployment that does not follow the documentation, for example Access attached to the whole Worker, a Bypass policy on the admin hostname, `workers_dev` or preview URLs turned on, or a bucket with a public origin that holds files you wanted private;
- anything that needs write access to your R2 bucket, D1 database, Cloudflare account or Access configuration;
- the known gaps and unverified areas listed in [docs/verification.md](docs/verification.md), unless you show a security impact.

Things that are by design and not vulnerabilities:

- Everything stored under a track's prefix is readable by anyone who knows the URL.
- An Access service token is a master administrator in v1.
- The first person who passes Access while there are no users becomes an administrator.

## What not to post publicly

Do not open a public issue, pull request or discussion for a vulnerability. Never post, anywhere:

- the Cloudflare API token, R2 access keys or secret access keys, Access service token client ids and secrets, or any value of `CF_API_TOKEN` or `R2_SIGNER_*`;
- presigned upload URLs (the query string is a credential until it expires);
- the contents of `.dev.vars`;
- real account ids, zone ids, hostnames, Access team domains or AUD tags from your deployment, in logs, screenshots or `wrangler.jsonc`.

If you find that you have committed or posted a credential, revoke it in Cloudflare first, then create a new one. A credential that was public for any time must be treated as compromised.
