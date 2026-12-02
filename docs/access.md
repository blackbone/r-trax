# Access, users and service tokens

This page covers who can reach r-trax and what they may do: the Cloudflare Access application on the admin hostname, the two Worker variables that tie the Worker to it, how the first administrator is created, per-track user permissions, and Access service tokens for CI. Login happens only through Cloudflare Access. r-trax has no passwords and no sessions of its own.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _sign in through your Access application, then call `GET /api/v1/me` once with a browser session and once with a service token; both must answer 200._ Access end to end (JWT delivery behind Static Assets, strict service-token mode, 401 for background requests) has been tested against mocks only; see [verification.md](./verification.md).

## Who is who

| Principal     | How it arrives                                                                                                 | What r-trax does                                                                                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Person        | Access login; the Access token carries an email                                                                | Looks the email up in the users table. Registered: acts with that user's rights. Not registered and the table is empty: becomes the first administrator. Otherwise `403 user_not_registered`. |
| Service token | Two headers `CF-Access-Client-Id` and `CF-Access-Client-Secret`; the Access token has a client id and no email | Acts as an administrator, identified by the client id. See [Service tokens](#service-tokens).                                                                                                 |
| Public reader | Plain `GET` or `HEAD` on a public hostname                                                                     | No login. Never reaches the admin API.                                                                                                                                                        |

The admin UI, the admin API (`/api/v1/...`) and the static admin files exist only on the admin hostname: the Worker's own `*.workers.dev` address, or `ADMIN_HOSTNAME` when it is set ([advanced.md](./advanced.md#custom-admin-hostname)). Every other hostname goes to public delivery.

## How the Worker checks a request

For every admin request the Worker itself verifies the Access token; it does not trust any header that merely says who the caller is.

- The token is read from the `Cf-Access-Jwt-Assertion` header, or else the `CF_Authorization` cookie.
- It is verified with the keys at `<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`: algorithm RS256, issuer `ACCESS_TEAM_DOMAIN`, audience `ACCESS_AUD`, not expired.
- Static admin files get the token check only. API calls additionally look the person up in D1.
- No valid token: the API answers `401 unauthenticated`, a static file answers plain `401`. Unregistered person: `403 user_not_registered`. `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` empty: `503 setup_incomplete` naming the missing variable. The error table is in [api.md](./api.md).
- `GET /api/v1/health` answers without a token at the Worker. Access still stands in front of it.
- The browser UI sends `X-Requested-With: XMLHttpRequest`, so an expired Access session gives a 401 instead of a redirect; the UI then reloads the page to log in again and returns to the screen you were on.
- A browser request that changes state (POST, PUT, PATCH, DELETE) must come from the admin origin itself, otherwise `403 cross_origin_forbidden`. Clients that send neither `Origin` nor `Sec-Fetch-Site`, such as `curl` and CI, are not affected.

## Create the Access application

### On the workers.dev address (default)

After the first deploy open the Worker in the dashboard: **Settings → Domains & Routes**, and turn on **Cloudflare Access** for `workers.dev`. Cloudflare creates the Access application for `r-trax.<subdomain>.workers.dev` and shows its AUD tag.

1. Copy the AUD tag.
2. In Zero Trust, Access, Applications, open the application Cloudflare created and make its Allow policy include only the people who may open the admin page. Start with your own address alone. Add a Service Auth policy if you use CI (step 3 below).
3. In the Worker, **Settings → Variables and Secrets**, add the text variable `ACCESS_AUD` with the tag and deploy. `wrangler.jsonc` has `keep_vars: true`, so deploys from the repository keep this variable.

### On ADMIN_HOSTNAME, or by hand

Dashboard: Zero Trust, Access controls, Applications, Add an application, Self-hosted. Menu names change between dashboard versions; the settings below are what matters.

1. **Application domain:** `r-trax.<subdomain>.workers.dev` (or your `ADMIN_HOSTNAME`, if you set one), no path.
2. **Policy 1, action Allow:** include only the email addresses of the people who may open the admin page. Start with your own address alone.
3. **Policy 2, action Service Auth** (only if you use CI): include the service token (see below). A Service Auth policy must have the action Service Auth; an Allow policy does not accept a service token.
4. Save, then open the application's settings and copy the **Audience tag (AUD)**. The AUD does not change unless you delete and recreate the application; if you recreate it, update `ACCESS_AUD` and deploy again.
5. Your **team domain** is `https://<team>.cloudflareaccess.com`.
6. Put both values into `vars` in `wrangler.jsonc`, or `ACCESS_AUD` into the Worker's dashboard variables:

```jsonc
"ACCESS_TEAM_DOMAIN": "https://<team>.cloudflareaccess.com",
"ACCESS_AUD": "0000000000000000000000000000000000000000000000000000000000000000"
```

Do not:

- Attach Access to the Worker itself with scope "All traffic". It would also cover the public delivery hostnames of the same Worker and lock out your readers.
- Add a Bypass policy to the admin application. Bypass switches Access off for the matched requests.
- Create an application on a wildcard or on a hostname that a track uses.

Until `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are both set, the admin page and API refuse every request with a setup message (`503`); they never open without a verified Access token. `preview_urls` stays `false`.

Two more facts to know:

- The session length is set in Access (24 hours by default). Sign out with `https://r-trax.<subdomain>.workers.dev/cdn-cgi/access/logout`; the UI shows a Sign out link.
- Cloudflare Access applies a limit on applications, domains per application and service tokens per account (as of 2026-12-02: 500 applications, 50 domains per application, 50 service tokens; source: <https://developers.cloudflare.com/cloudflare-one/account-limits/>).

## First administrator

While the users table is empty, the first person who passes Access becomes an administrator. The rules:

- Only a person counts (a token with an email). A service token never creates the first administrator, but it works at once as a master administrator.
- The insert is atomic. If two people log in at the same moment, exactly one becomes the administrator and the other gets `403 user_not_registered`.
- The new record is written to the history as `user.upsert` by `system`, with `"bootstrap": true`.
- There is no lookup of the account owner. Whoever Access lets in first wins. So keep the Allow policy at your own address until you have opened the page once, then add others.
- A change that would leave r-trax without an administrator is refused (`409 last_admin`), so the table cannot become empty again through the UI or API.

## Users and permissions

After the first login, administrators manage people on the **Users** screen or through the API. A person who passes Access but has no record sees `403 user_not_registered` with their email. Adding someone is therefore two steps: allow their email in the Access policy, then register them in r-trax.

A user record is an email (stored in lower case), an `admin` flag, and a list of per-track permissions.

| Permission | Allows on that track                                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `read`     | See the track, its versions and files, the live version, the history and operations of the track. The track appears in the track list. |
| `upload`   | Create a version, register files, get upload links, finalize and abort versions. Implies `read`.                                       |
| `activate` | Switch the live version (activate and roll back). Implies `read`.                                                                      |

An administrator has every permission on every track, so an administrator's track list is empty and ignored.

Administrators only (no per-track permission covers these):

- create, edit, disable and reconcile tracks; import a version from existing files;
- see Setup, zones, hosts and buckets;
- create, change and delete users; read the user history.

Operations (long-running steps) can be viewed with `read` and continued with the permission of the action that started them: `upload` for finalize and abort, `activate` for activation, administrator for route changes and imports.

The API:

```sh
export RTRAX=https://r-trax.<subdomain>.workers.dev/api/v1
rtrax() { curl -fsS -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
               -H 'Content-Type: application/json' "$@"; }

# list users
rtrax "$RTRAX/users"

# create or replace a user: the whole record is replaced
rtrax -X PUT "$RTRAX/users/alex%40example.org" -d '{
  "admin": false,
  "tracks": [ { "trackId": "site-prod", "read": true, "upload": true, "activate": false } ]
}'

# delete a user
rtrax -X DELETE "$RTRAX/users/alex%40example.org"
```

Rules of the API (schemas in [openapi.json](./openapi.json)):

- `PUT` creates or replaces the whole record, including the track list. Send every permission you want to keep.
- Naming an unknown track gives `404 track_not_found`.
- A change that would leave no administrator (deleting or demoting the last one) gives `409 last_admin`.
- Deleting a user removes their r-trax rights only. Remove the address from the Access policy as well, otherwise they can still pass Access and see `403 user_not_registered`.
- Changes to users are recorded in the user history (Users screen, or `GET /users/history`) with the actor.

## Service tokens

Use an Access service token for CI, scripts and tools: [publishing.md](./publishing.md) has a CI example.

1. Zero Trust, Access controls, Service credentials, Service Tokens: create a token. Choose its duration and copy the Client ID and Client Secret; the secret is shown once.
2. Add the token to a **Service Auth** policy of the admin application (step 3 above).
3. Send both headers on every request:

```sh
curl -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
     -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
     https://r-trax.<subdomain>.workers.dev/api/v1/me
```

In v1 every service token is one master administrator:

- It has every right of an administrator, including managing users and tracks. There is no per-track or read-only service token. Treat the secret as an administrator credential and keep it in your CI secret store.
- r-trax identifies it by its client id. History entries show actor type `service` and that id.
- A token that expires stops working with 401 or 403 from Access. Renew it in Access and update your CI secret.
- Newer Zero Trust organisations enforce strict service-token authentication: the headers must be sent with every request because no cookie is returned. Send both headers every time in any case.
- To revoke a token, delete it in Access or remove it from the policy. r-trax keeps no list of tokens.

## Local development

`npm run dev` serves the UI on `localhost`. On a loopback hostname in the Vite dev server the caller is `dev@example.org`, always an administrator, with no Access. This identity exists only in a development build: no variable, header or setting enables it in a deployed Worker. See [development.md](./development.md).

## Not verified

Verified only against mocks: the Access token checks, the first-administrator bootstrap against D1 in the test pool, strict service-token mode, and the 401 behaviour of background requests. Not known from Cloudflare's documentation: whether the `Cf-Access-Jwt-Assertion` header always reaches the Worker in strict service-token mode. If it does not, service-token requests fail with `401 unauthenticated`.

## See also

- [install.md](./install.md): where Access fits in the install order.
- [cloudflare-token.md](./cloudflare-token.md): `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in the variable reference.
- [publishing.md](./publishing.md): CI with a service token.
- [api.md](./api.md): error codes `unauthenticated`, `user_not_registered`, `admin_required`, `track_forbidden`, `last_admin`.
- [verification.md](./verification.md): what has not been verified.
