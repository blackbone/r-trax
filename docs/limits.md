# Limits

This page lists the limits r-trax enforces itself, the Cloudflare limits and prices that matter for it, and what each action costs in requests, D1 rows and R2 operations. The settings named here are described in [cloudflare-token.md](./cloudflare-token.md#configuration-reference); error codes are in [api.md](./api.md).

## How to read this page

- Platform numbers (Cloudflare) are "as of 2026-12-02", from the Cloudflare pages linked in each table. Cloudflare changes limits and prices; check the linked page before you rely on a number.
- r-trax numbers come from the code (`worker/env.ts`, `worker/inventory.ts`, `worker/snippet.ts`, `wrangler.jsonc`).
- Per-action costs are derived from the code and the design. They are estimates, not measurements, and are labelled so. Nothing here was measured on a live Workers account.
- "Free" and "Paid" mean Workers Free and Workers Paid unless a table says otherwise.

## r-trax limits

### Settings (vars in `wrangler.jsonc`)

| Variable                  | Default             | Allowed range                                    | Meaning                                                                                                                                                               |
| ------------------------- | ------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UPLOAD_SINGLE_MAX_BYTES` | 536870912 (512 MiB) | 1 to 5 GiB minus 5 MiB                           | Largest file sent with one presigned PUT; larger files use multipart                                                                                                  |
| `UPLOAD_PART_BYTES`       | 67108864 (64 MiB)   | 5 MiB to 5 GiB                                   | Part size; all parts but the last have exactly this size                                                                                                              |
| `UPLOAD_URL_TTL_SECONDS`  | 900                 | 60 to 604800                                     | Lifetime of presigned upload URLs                                                                                                                                     |
| `UPLOAD_URLS_PER_REQUEST` | 25                  | 1 to 1000                                        | Files per registration call and part numbers per part-URL call. The effective value is `min(setting, STEP_BUDGET + 15)`; `GET /api/v1/me` reports the effective value |
| `STEP_BUDGET`             | 28                  | 8 to 1000                                        | Work units one request may spend before it returns a resumable operation                                                                                              |
| `VERIFY_PAGES_PER_STEP`   | 1                   | 1 to 100                                         | R2 list pages (1000 keys each) read per finalize or import step                                                                                                       |
| `ROUTE_CACHE_SECONDS`     | 60                  | 0 to 300 (clamped; a non-numeric value means 60) | How long Worker mode keeps a track's route table per isolate. 0 reads D1 on every public request                                                                      |

### Largest file

A file larger than `UPLOAD_PART_BYTES x 1000` is refused with `file_too_large` (the code allows at most 1000 parts per file). With the default part size that is 64,000 MiB (about 62.5 GiB). Raise `UPLOAD_PART_BYTES` to allow bigger files, up to R2's own limit of 5 TiB per object (the Cloudflare limit is 10,000 parts; r-trax uses at most 1000).

### Fixed limits

| Limit                                      | Value                                       |
| ------------------------------------------ | ------------------------------------------- |
| Management API request body                | 2 MiB (`payload_too_large` above that)      |
| List page size                             | default 100, maximum 500                    |
| Object key                                 | 1024 bytes                                  |
| Track name                                 | 100 characters                              |
| Storage prefix                             | 512 bytes                                   |
| Mount                                      | 256 characters                              |
| Suffix                                     | 64 characters                               |
| `pointerTtlSeconds` (Snippet mode)         | 0 to 86400, default 60                      |
| Operation lease                            | 60 seconds; a stale lease can be taken over |
| Idempotency key lifetime                   | 24 hours                                    |
| Cached zone, host and capability inventory | 300 seconds                                 |
| Timeout of one Cloudflare API call         | 10 seconds                                  |
| Zone DNS records read for a host list      | one page of 500                             |
| Problems listed in a failed verification   | 20                                          |
| Snippet package size                       | 32,000 bytes (Cloudflare allows 32 KB)      |
| Snippet name                               | at most 64 characters                       |
| Workers Routes per zone assumed            | 1000                                        |
| Snippets per zone assumed                  | Pro 25, Business 50, Enterprise 300         |

### Budget units per step

A request that does external work spends units from `STEP_BUDGET`: each Cloudflare API call costs 1, each R2 or D1 operation counted by the code costs 1, an activation costs 4, a finalize page costs 2. When the budget runs out the operation stays `running` with a cursor and the response is `202`; the client calls `POST /operations/{id}/continue`. There is no background processing: nothing continues unless a client calls. Upload registration and part-URL calls are bounded by `UPLOAD_URLS_PER_REQUEST` instead. Tests run with smaller numbers (`STEP_BUDGET` 12, `UPLOAD_URLS_PER_REQUEST` 5) to force multi-step operations.

## Cloudflare limits that matter

### Workers

Source: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/).

|                            | Free                                                         | Paid                      |
| -------------------------- | ------------------------------------------------------------ | ------------------------- |
| Requests                   | 100,000 per day (Error 1027 after that; resets at 00:00 UTC) | no limit                  |
| CPU time per HTTP request  | 10 ms                                                        | 30 s default, up to 5 min |
| Subrequests per invocation | 50                                                           | 10,000 default            |
| Worker size                | 64 MiB                                                       | 64 MiB                    |
| Static assets files        | 20,000                                                       | 100,000                   |

R2, KV and D1 calls count as subrequests according to the Cloudflare page. On Free, requests that run the Worker first for static assets (r-trax sets `run_worker_first` for all paths) get 429 once the daily quota is gone, without an asset fallback ([static assets billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)).

### D1

Sources: [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/).

|                               | Free              | Paid                          |
| ----------------------------- | ----------------- | ----------------------------- |
| Rows read                     | 5 million per day | 25 billion per month included |
| Rows written                  | 100,000 per day   | 50 million per month included |
| Database size                 | 500 MB            | 10 GB                         |
| Queries per Worker invocation | 50                | 1,000                         |
| Bound parameters per query    | 100               | 100                           |
| Statement size                | 100,000 bytes     | 100,000 bytes                 |

Free quotas reset at 00:00 UTC; queries fail once exceeded.

### R2

Sources: [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [R2 limits](https://developers.cloudflare.com/r2/platform/limits/), [multipart](https://developers.cloudflare.com/r2/objects/multipart-objects/).

|                                      | Value                                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Free tier per month                  | 10 GB-month storage, 1 million Class A, 10 million Class B                                               |
| Standard storage (beyond free)       | $0.015 per GB-month                                                                                      |
| Class A (beyond free)                | $4.50 per million                                                                                        |
| Class B (beyond free)                | $0.36 per million                                                                                        |
| Egress                               | free                                                                                                     |
| Class A operations                   | PutObject, CreateMultipartUpload, UploadPart, CompleteMultipartUpload, ListObjects, ListParts and others |
| Class B operations                   | GetObject, HeadObject                                                                                    |
| Free operations                      | DeleteObject, AbortMultipartUpload                                                                       |
| Conditional request failing with 412 | billed like a normal request                                                                             |
| Multipart part size                  | 5 MiB to 5 GiB, all parts but the last equal                                                             |
| Object size                          | 5 TiB maximum; single PutObject 5 GiB                                                                    |
| Writes to one key                    | about 1 per second, then 429                                                                             |
| Key length                           | 1,024 bytes                                                                                              |
| Presigned URL lifetime               | 1 s to 7 days                                                                                            |
| Incomplete multipart uploads         | aborted after 7 days by default                                                                          |

### Snippets

Source: [Snippets](https://developers.cloudflare.com/rules/snippets/).

|                            | Free | Pro | Business | Enterprise |
| -------------------------- | ---- | --- | -------- | ---------- |
| Available                  | no   | yes | yes      | yes        |
| Snippets per zone          | 0    | 25  | 50       | 300        |
| Subrequests per invocation | 0    | 2   | 3        | 5          |

On all plans: execution time 5 ms, memory 2 MB, package size 32 KB. DNS records for the hostname must be proxied. A redirect in a fetched chain counts as a subrequest. The generated snippet makes two origin fetches for an alias request and one for a pinned request (checked by the local test suite against a spy, not at the edge). That fits Pro's limit of two with no spare.

> **Not verified against live Cloudflare.** The Snippet limits above come from Cloudflare's documentation and the snippet code was tested against a stubbed `fetch`. Check on your own account before relying on them: request an alias URL and a pinned URL on a Pro zone and confirm there is no Cloudflare error 1201, 1202 or 1203.

### Workers Routes, Access and the API

|                           | Value                                                                                                     | Source                                                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Workers Routes per zone   | 1,000 (Free and Paid)                                                                                     | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)                                          |
| Custom Domains per zone   | 100                                                                                                       | same                                                                                                                  |
| Cloudflare API rate limit | 1,200 requests per 5 minutes per token; 200 per second per IP; 429 after exceeding, blocked for 5 minutes | [API limits](https://developers.cloudflare.com/fundamentals/api/reference/limits/)                                    |
| Access applications       | 500; 50 service tokens                                                                                    | [Access limits](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) |
| Zones list page size      | 5 to 50                                                                                                   | [Zones API](https://developers.cloudflare.com/api/resources/zones/methods/list/)                                      |

## What each action costs

Derived from the code and design for the default settings, per request. They are estimates. D1 calls include the authentication lookup. "Class A/B" are R2 operations billed to your account. File uploads by the client (single PUT, parts) go straight to R2 and are Class A operations that do not pass through the Worker.

| Action                                                 | Worker requests                         | D1 queries                                              | R2 Class A              | R2 Class B                                                                   |
| ------------------------------------------------------ | --------------------------------------- | ------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------- |
| Create version                                         | 1                                       | about 3                                                 | 1 (list, limit 1)       | 0                                                                            |
| Register n new small files                             | ceil(n / 25)                            | 3 per request; n rows written                           | 0                       | 0                                                                            |
| Re-request URLs for k known paths                      | 1                                       | 5                                                       | 0                       | k                                                                            |
| Register k new large files                             | 1                                       | 4                                                       | k (create multipart)    | 0                                                                            |
| Request part URLs                                      | 1                                       | 3                                                       | 0                       | 0                                                                            |
| Complete a multipart file                              | 1                                       | 4                                                       | 2 (ListParts, Complete) | 1 to 2                                                                       |
| Client uploads one small file                          | 0                                       | 0                                                       | 1 (PUT)                 | 0                                                                            |
| Client uploads a file of p parts                       | 0                                       | 0                                                       | p (UploadPart)          | 0                                                                            |
| Finalize n files                                       | ceil(n / (1000 x pages per step)) calls | about 8 + 2 per 1000 files                              | ceil(n / 1000)          | 0                                                                            |
| Abort                                                  | 1 or more                               | about 8 + 1 per 1000 files                              | 0 (aborts are free)     | 1                                                                            |
| Import n objects                                       | per step                                | about 8 + commit                                        | ceil(n / 1000) + 1      | 0                                                                            |
| Read current                                           | 1                                       | 3 to 5                                                  | 0                       | 1                                                                            |
| Activate or roll back                                  | 1                                       | about 10                                                | 1 (the pointer write)   | 1 (2 when rejected)                                                          |
| Create or change a track (Cloudflare calls, see below) | 1 or more                               | several                                                 | 0                       | 0                                                                            |
| Public request, Worker mode, alias URL                 | 1                                       | 0, or 1 when the route table is not in the isolate copy | 0                       | 2 (pointer, then object)                                                     |
| Public request, Worker mode, pinned URL                | 1                                       | same as above                                           | 0                       | 1                                                                            |
| Public request, Snippet mode                           | 0 (no Worker)                           | 0                                                       | 0                       | the origin fetch to the R2 custom domain; edge caching of it is not verified |

Notes:

- An activation or a rollback writes one small pointer object and calls no Cloudflare route API (checked by acceptance scenario 16). Cost does not depend on the size of the release.
- Multipart per file, in total: 1 create + p parts + 1 ListParts + 1 Complete Class A, plus 1 Class B for the key-free check.
- Cloudflare API calls for a track: reads of zone facts, routes (Worker mode) or snippets and rules (Snippet mode), then writes. Each call spends one budget unit and is one subrequest. They run in the management API Worker, not on the public path.
- A failed conditional write (412) is billed.
- Public Worker-mode requests for a missing file or a bad pointer still cost the Class B reads that were attempted.

## Sizing on Workers Free

All numbers are estimates from the figures above.

- **Public traffic, Worker mode.** Every public request is a Worker request: the daily cap is 100,000 requests across the admin API and all public hostnames together. An alias request is 2 R2 Class B operations, a pinned request is 1, so 100,000 alias requests per day is about 6 million Class B per month, below the free 10 million. The Workers request cap is the first limit you reach. For more public traffic use Snippet mode on a Pro-or-higher zone, or Workers Paid.
- **Publishing.** Each registered file writes one D1 row (plus a few per version), so 100,000 rows written per day allows on the order of tens of thousands of files per day, shared with all other writes. One uploaded small file is one R2 Class A operation; the free 1 million Class A per month is the tighter bound over a month (about 33,000 files per day on average, before finalize listing and multipart extras).
- **A 10,000-file release.** About 400 registration calls and a few finalize calls (10 list pages at the default of one page per step; one `continue` call per page), several thousand D1 rows written in total, 10,000 R2 Class A operations from the client.
- **CPU time.** The design estimates about 4 to 5 ms of CPU for a registration call with 25 files (JWT check, validation and 25 signatures) against the 10 ms limit. This is an estimate: it was not measured. Cold-isolate first requests, one verification page of 1000 keys, and whether R2 and D1 calls count towards the subrequest limit were also not measured.

> **Not verified against live Cloudflare.** The CPU and subrequest figures are estimates. Check on your own account before relying on them: upload a folder of 1,000 small files, finalize it, and read `cpuTime` and any "exceeded CPU" or subrequest errors in Workers Logs; lower `UPLOAD_URLS_PER_REQUEST` or `VERIFY_PAGES_PER_STEP` if they appear.

## Raising limits on Workers Paid

The defaults are chosen to fit Workers Free (10 ms CPU, 50 subrequests, 50 D1 queries per invocation). On Workers Paid you can raise them in `wrangler.jsonc`:

- `STEP_BUDGET` and `UPLOAD_URLS_PER_REQUEST` together (the effective URLs per request is capped at `STEP_BUDGET + 15`), for fewer round trips on large uploads.
- `VERIFY_PAGES_PER_STEP`, so finalize and import read more than 1000 keys per call.
- `ROUTE_CACHE_SECONDS` can stay at its default; raise it only to cut D1 reads on public traffic, at the cost of slower pick-up of route changes (at most 300 seconds).

Also on Paid, the per-invocation CPU time and D1 query limits in the tables above are much higher. The r-trax code does not read them; the settings are yours to choose. Nothing about higher values was tested live.

## What people see when a quota is exhausted

| Quota                               | What happens                                                                                                                                                                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workers Free requests per day       | Public and admin requests fail with Cloudflare Error 1027 until 00:00 UTC; worker-first asset requests get 429                                                                                       |
| D1 Free rows read or written        | D1 queries error. Admin API calls answer `internal_error` (500); in Worker mode public requests answer 503 when no route table copy exists (a copy younger than `ROUTE_CACHE_SECONDS` keeps serving) |
| R2 beyond the free tier             | Billed at the rates above; r-trax does not block                                                                                                                                                     |
| Cloudflare API rate limit           | The call fails with HTTP 429; r-trax reports `rate_limited` (retry-after taken from the response, 60 seconds when absent) and the operation stays `running` for a later `continue`                   |
| Snippets or Workers Routes per zone | The apply stops with `quota_exceeded` before writing, naming the limit                                                                                                                               |
| Snippet time or subrequest limit    | Cloudflare error 1202 or 1203 on the public response                                                                                                                                                 |
| Single-key write rate               | R2 answers 429 to a presigned PUT; the client retries                                                                                                                                                |

## See also

- [cloudflare-token.md](./cloudflare-token.md#configuration-reference): where each setting is set
- [operations.md](./operations.md): logs, signals and troubleshooting
- [delivery.md](./delivery.md): Worker and Snippet modes, caching by mode
- [publishing.md](./publishing.md): uploads in detail
- [verification.md](./verification.md): what was measured and what was not
