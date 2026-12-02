# R2 CORS for browser uploads

This page gives the exact CORS rule a bucket needs so that the admin UI can upload files from the browser, in both the dashboard format and the Wrangler format, with the commands to apply and check it. Uploads from CI or `curl` do not need any CORS rule.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _apply the rule, then upload a small folder from the admin UI; every file must reach 100 percent without the "browser could not send files to R2" panel._ A live probe against a bucket without a rule confirmed the refusal described below. A browser upload with a rule configured has never been run.

## Why it is needed

The admin page runs on `https://r-trax.<subdomain>.workers.dev`. For each file the Worker issues a presigned URL on the bucket's S3 endpoint (`https://<account id>.r2.cloudflarestorage.com`, or `<account id>.eu.r2.cloudflarestorage.com` for a jurisdiction), and the browser sends the bytes there with `PUT`. That is a cross-origin request. Without a CORS rule R2 refuses the preflight (live probe: 403 "CORS not configured for this bucket"), and a PUT that does go through carries no `Access-Control-Allow-Origin`, so the browser blocks it. The upload then ends without an HTTP status and the UI shows the required rule.

Presigned URLs cannot be used with R2 custom domains, so the rule belongs on the bucket and applies to the S3 endpoint. Public reads of tracks (Worker mode or Snippet mode) are unrelated to this rule.

## The rule

| Setting         | Value                                                                                                           | Why                                                                                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Allowed origin  | `https://r-trax.<subdomain>.workers.dev`                                                                        | The admin origin exactly: scheme and host, no path, no trailing slash. Add one entry per origin that serves the admin UI.                                                                                                       |
| Allowed method  | `PUT`                                                                                                           | Single uploads and multipart parts are both `PUT`.                                                                                                                                                                              |
| Allowed headers | `content-type`, `if-none-match`, `cache-control`, `content-encoding`, `content-disposition`, `content-language` | Every header the browser sends must be listed. `content-type` and `if-none-match` are always sent; the other four are sent only when a file has that metadata. `Content-Length` is set by the browser itself and is not listed. |
| Exposed headers | none                                                                                                            | The browser never reads the response headers; part ETags are read by the server from R2.                                                                                                                                        |
| Max age         | 3600 seconds                                                                                                    | How long the browser may reuse the preflight answer (R2 allows up to 86400).                                                                                                                                                    |

The header list is explicit on purpose: whether R2 accepts `*` for allowed headers is not documented.

## Dashboard format

Dashboard: R2, the bucket, Settings, CORS policy, add a policy in JSON. Menu names may differ between dashboard versions. Paste:

```json
[
	{
		"AllowedOrigins": ["https://r-trax.<subdomain>.workers.dev"],
		"AllowedMethods": ["PUT"],
		"AllowedHeaders": [
			"content-type",
			"if-none-match",
			"cache-control",
			"content-encoding",
			"content-disposition",
			"content-language"
		],
		"MaxAgeSeconds": 3600
	}
]
```

When the UI shows its CORS panel, it prints this same rule with your real origin.

## Wrangler format

The file has a different shape from the dashboard format. Save as `r2-cors.json` (the repository ships `examples/r2-cors.json`; replace the example origin in it with your admin origin):

```json
{
	"rules": [
		{
			"allowed": {
				"origins": ["https://r-trax.<subdomain>.workers.dev"],
				"methods": ["PUT"],
				"headers": [
					"content-type",
					"if-none-match",
					"cache-control",
					"content-encoding",
					"content-disposition",
					"content-language"
				]
			},
			"maxAgeSeconds": 3600
		}
	]
}
```

Apply, read back and remove:

```sh
npx wrangler r2 bucket cors set r-trax-files --file r2-cors.json
npx wrangler r2 bucket cors list r-trax-files
npx wrangler r2 bucket cors delete r-trax-files
```

For a bucket in a jurisdiction add `-J eu` (or `fedramp`, `us`) to each command. Add `-y` to `set` to skip the confirmation. Treat `set` as writing the whole CORS configuration of the bucket: put every rule you want to keep into the file.

## After applying

- A new rule takes up to 30 seconds to take effect. In the UI, press **Try again** after waiting.
- Repeat for every bucket you upload to from the browser ([install.md](./install.md#adding-a-second-bucket)).
- If the admin hostname changes, update the origin in every bucket's rule.

## If an upload still fails

| Sign                                                                   | Likely cause                                                                                                                                                                                                           |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The UI shows the CORS panel (the request ended without an HTTP status) | No rule on this bucket, wrong origin (compare scheme and host character by character), a header missing from the list, or the rule has not propagated yet. An expired upload link and a network failure look the same. |
| Failure with an HTTP status 403                                        | The URL expired or was altered, or a signed header (`Content-Type`, `If-None-Match`, `Content-Length`) differs from what was signed. Start the upload again to get new links.                                          |
| Failure with status 412                                                | The key already exists. R2 never overwrites an uploaded file; this is intended.                                                                                                                                        |

Details of uploads, statuses and retries are in [publishing.md](./publishing.md). The admin page itself may connect only to its own origin and `https://*.r2.cloudflarestorage.com`.

## See also

- [install.md](./install.md): where CORS fits in the install.
- [cloudflare-token.md](./cloudflare-token.md): the R2 signing credentials that issue the upload links.
- [publishing.md](./publishing.md): uploads in the UI and from CI.
- [verification.md](./verification.md): what has not been verified.
