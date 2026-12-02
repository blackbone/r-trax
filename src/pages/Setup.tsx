import { useState } from "react";
import {
	ApiFailure,
	api,
	type BucketInfo,
	type MeDto,
	type Page,
	type ZoneDetailResponse,
	type ZoneDto,
	type ZonesResponse,
} from "../api";
import { ADVANCED_BUCKETS, ErrorBox, fmtBytes, Pending, useLoad } from "../ui";

// Addendum A3: the owner creates the token in the dashboard and stores it as a Worker secret.
const TOKEN_URL = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(
	JSON.stringify([
		{ key: "zone", type: "read" },
		{ key: "dns", type: "read" },
		{ key: "workers_routes", type: "edit" },
		{ key: "workers_scripts", type: "read" },
	]),
)}&accountId=*&zoneId=all&name=r-trax`;

// No account id needed: the dashboard asks for the account, then opens R2 → Create User API Token.
const R2_TOKEN_URL =
	"https://dash.cloudflare.com/?to=/:account/r2/api-tokens/create%3Ftype%3Duser";

const SIGNER_COMMANDS = `npx wrangler secret put R2_SIGNER_DEFAULT_ACCESS_KEY_ID
npx wrangler secret put R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY`;

const ACCESS: Record<string, string> = {
	reachable: "reachable",
	not_in_token: "not in the R2 token",
	unknown: "unknown",
};

// What to do when r-trax could not learn the bucket behind an R2 binding (GET /buckets reasons).
const DISCOVERY: Record<string, string> = {
	no_api_token:
		"No API token is configured, so r-trax cannot learn which bucket is behind each R2 binding. Create the token above, or name the bucket in BUCKETS.",
	no_account_id:
		"CF_ACCOUNT_ID is not set, so r-trax cannot ask Cloudflare which bucket is behind each R2 binding. Set it in wrangler.jsonc and deploy again, or name the bucket in BUCKETS.",
	token_permission_missing:
		"The API token lacks Account → Workers Scripts → Read for this Worker's account. Add it to the token (the Create the API token link pre-selects it), or name the bucket in BUCKETS.",
	worker_not_found:
		"Cloudflare has no Worker named WORKER_NAME in CF_ACCOUNT_ID. Set WORKER_NAME to the deployed Worker's name and deploy again, or name the bucket in BUCKETS.",
	cloudflare_unavailable:
		"The Cloudflare API did not answer, so the bucket names could not be learned. r-trax tries again in a minute; press Refresh then.",
};

const DNS: Record<string, string> = {
	ok: "ok",
	permission_missing: "permission missing",
	unavailable: "unavailable",
};

function ZoneRow(p: { zone: ZoneDto; auto: boolean; refresh: number }) {
	const [on, setOn] = useState(p.auto);
	const q = p.refresh ? "?refresh=true" : "";
	const d = useLoad(
		(signal) =>
			on
				? api<ZoneDetailResponse>(
						"GET",
						`/zones/${p.zone.id}/hosts${q}`,
						undefined,
						{
							signal,
						},
					)
				: Promise.resolve(null),
		[on, q],
	);
	const z = p.zone;
	const cap = (c: { status: string; message: string }) => (
		<td>
			{c.status}
			<div className="muted">{c.message}</div>
		</td>
	);
	return (
		<tr>
			<td>
				{z.name}
				{!z.sameAccount && <div className="muted">other account</div>}
			</td>
			<td>{z.account.name}</td>
			<td>{z.status}</td>
			{d.data ? (
				<>
					<td>{DNS[d.data.dns.status]}</td>
					{cap(d.data.capabilities.worker)}
					{cap(d.data.capabilities.snippet)}
				</>
			) : (
				<td colSpan={3}>
					{d.data === null ? (
						<button type="button" onClick={() => setOn(true)}>
							Check
						</button>
					) : d.error !== undefined ? (
						<ErrorBox error={d.error} onRetry={d.reload} />
					) : (
						"Loading…"
					)}
				</td>
			)}
		</tr>
	);
}

export default function Setup({ me }: { me: MeDto }) {
	const [refresh, setRefresh] = useState(0);
	const q = refresh ? "?refresh=true" : "";
	const zones = useLoad(
		(signal) => api<ZonesResponse>("GET", `/zones${q}`, undefined, { signal }),
		[refresh],
	);
	const buckets = useLoad(
		(signal) =>
			api<Page<BucketInfo>>(
				"GET",
				`/buckets?access=true${refresh ? "&refresh=true" : ""}`,
				undefined,
				{ signal },
			),
		[refresh],
	);
	const ze = zones.error;
	const noToken =
		ze instanceof ApiFailure &&
		ze.code === "setup_incomplete" &&
		String(ze.body?.details?.missing).includes("CF_API_TOKEN");
	const z = zones.data;
	return (
		<>
			<h1>Setup</h1>
			<button type="button" onClick={() => setRefresh((n) => n + 1)}>
				Refresh
			</button>

			<h2>Cloudflare API token</h2>
			<p>
				The main token lets r-trax read zones and DNS, manage Worker routes and
				Snippets, and learn bucket names. It gets no R2 permission: uploads use
				the separate R2 token below.
			</p>
			{noToken ? (
				<p>No API token is configured.</p>
			) : ze !== undefined ? (
				<ErrorBox error={ze} />
			) : !z ? (
				<p>Loading…</p>
			) : (
				<p>
					Accepted by Cloudflare. {z.items.length} zones are readable.
					{z.error && ` ${z.error.message}`}
				</p>
			)}
			<p>
				<a href={TOKEN_URL} target="_blank" rel="noreferrer">
					Create the API token
				</a>
			</p>
			<p>
				Permissions the token needs: Zone → Zone → Read; Zone → DNS → Read; Zone
				→ Workers Routes → Edit; Zone → Snippets → Edit (only for zones that
				will use Snippet mode — add it by hand, the link cannot pre-select it).
			</p>
			<p>
				Optional: Account → Workers Scripts → Read lets r-trax learn which
				bucket is behind each R2 binding, so a bucket bound to this Worker needs
				no <code>BUCKETS</code> entry. It also lets the token read the code and
				settings (not secret values) of every Worker in the account. Under
				Account Resources include this Worker's account.
			</p>
			<p>
				Under Zone Resources choose your specific zones. The link cannot
				pre-select them.
			</p>
			<p>Store the token as a Worker secret, in the project folder:</p>
			<pre>npx wrangler secret put CF_API_TOKEN</pre>
			<p>Then press Refresh.</p>
			<p>
				r-trax never asks for the token value here and never stores it anywhere
				but that secret.
			</p>

			<h2>R2 token</h2>
			<p>
				Browsers and CI upload files straight to R2 through short-lived signed
				links. They are signed with an R2 API token, and its bucket list decides
				which buckets accept uploads.
			</p>
			<p>
				<a href={R2_TOKEN_URL} target="_blank" rel="noreferrer">
					Create the R2 token
				</a>
			</p>
			<ol>
				<li>Pick this Worker's account if the dashboard asks.</li>
				<li>Under Permissions choose Object Read &amp; Write.</li>
				<li>
					Choose Apply to specific buckets only and tick the buckets r-trax may
					upload to.
				</li>
				<li>
					Create the token and copy the Access Key ID and the Secret Access Key.
					The secret is shown only once.
				</li>
				<li>Store both as Worker secrets, in the project folder:</li>
			</ol>
			<pre>{SIGNER_COMMANDS}</pre>
			<p>
				Then press Refresh. To add or remove a bucket later, edit the token's
				bucket list in the dashboard; no redeploy is needed. The Upload key
				column below shows the result after Refresh.
			</p>
			<p>
				A bucket can use its own key instead: give it a <code>signer</code> in{" "}
				<code>BUCKETS</code> and store{" "}
				<code>R2_SIGNER_&lt;PROFILE&gt;_ACCESS_KEY_ID</code> and{" "}
				<code>R2_SIGNER_&lt;PROFILE&gt;_SECRET_ACCESS_KEY</code>.
			</p>

			<h2>Zones</h2>
			{!z ? (
				<p className="muted">Zones are listed once the token is accepted.</p>
			) : z.items.length === 0 ? (
				<p>The API token sees no zones.</p>
			) : (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Zone</th>
								<th>Account</th>
								<th>Status</th>
								<th>DNS read</th>
								<th>Worker mode</th>
								<th>Snippet mode</th>
							</tr>
						</thead>
						<tbody>
							{z.items.map((zone, i) => (
								<ZoneRow
									key={zone.id}
									zone={zone}
									auto={i < 5}
									refresh={refresh}
								/>
							))}
						</tbody>
					</table>
				</div>
			)}

			<h2>Buckets</h2>
			{!buckets.data ? (
				<Pending state={buckets} />
			) : buckets.data.items.length === 0 ? (
				<p>
					No R2 bucket is bound to this Worker yet. Bind one in the dashboard or
					in <code>r2_buckets</code> in <code>wrangler.jsonc</code> and deploy
					again: see{" "}
					<a href={ADVANCED_BUCKETS} target="_blank" rel="noreferrer">
						Advanced setup → R2 buckets
					</a>
					.
				</p>
			) : (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Binding</th>
								<th>Bucket</th>
								<th>Jurisdiction</th>
								<th>Status</th>
								<th>Upload signing</th>
								<th>Upload key</th>
								<th>Public origin</th>
								<th>Reasons</th>
							</tr>
						</thead>
						<tbody>
							{buckets.data.items.map((b) => (
								<tr key={b.binding}>
									<td className="mono">{b.binding}</td>
									<td>{b.bucket ?? "—"}</td>
									<td>{b.jurisdiction ?? "—"}</td>
									<td>{b.status}</td>
									<td>{b.signer}</td>
									<td>{b.uploadAccess ? ACCESS[b.uploadAccess] : "—"}</td>
									<td className="mono">{b.publicOrigin ?? "—"}</td>
									<td>{b.reasons.join(", ")}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{[
				...new Set(
					buckets.data?.items.flatMap((b) =>
						b.status === "unmapped" ? b.reasons : [],
					),
				),
			]
				.filter((r) => r in DISCOVERY)
				.map((r) => (
					<p key={r}>{DISCOVERY[r]}</p>
				))}

			<h2>Upload limits</h2>
			<dl>
				<dt>Files per upload request</dt>
				<dd>{me.limits.urlsPerRequest}</dd>
				<dt>Largest single-request file</dt>
				<dd>{fmtBytes(me.limits.singleMaxBytes)}</dd>
				<dt>Multipart part size</dt>
				<dd>{fmtBytes(me.limits.partBytes)}</dd>
				<dt>Upload link lifetime</dt>
				<dd>{me.limits.urlTtlSeconds} s</dd>
			</dl>
		</>
	);
}
