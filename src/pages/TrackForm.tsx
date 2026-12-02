import { type ReactNode, useEffect, useState } from "react";
import {
	ApiFailure,
	api,
	type BucketInfo,
	type Issue,
	type OperationDto,
	type Page,
	type TrackDto,
	type TrackInput,
	type TrackResult,
	type TrackValidation,
	type ZoneDetailResponse,
	type ZonesResponse,
} from "../api";
import { routeExamples } from "../plan";
import {
	ADVANCED_BUCKETS,
	ErrorBox,
	href,
	OperationLine,
	Pending,
	planLine,
	useIdem,
	useLoad,
} from "../ui";

const EMPTY: TrackInput = {
	id: "",
	name: "",
	storage: { binding: "", prefix: "", pointerFile: "" },
	route: {
		zoneId: "",
		hostname: "",
		mount: "/",
		suffix: "",
		stripSuffix: true,
	},
	delivery: {
		mode: "worker",
		pointerTtlSeconds: 60,
		indexFile: null,
		pinnedPaths: "tagged",
	},
};
const SECTIONS = ["storage", "route", "delivery"] as const;

function F(p: { label: string; hint?: string; children: ReactNode }) {
	return (
		<>
			{/* biome-ignore lint/a11y/noLabelWithoutControl: the control is passed as children */}
			<label>
				{p.label} {p.children}
			</label>
			{p.hint && <div className="muted">{p.hint}</div>}
		</>
	);
}

function IssueLine({ i }: { i: Issue }) {
	return (
		<li>
			{i.field && `${i.field}: `}
			{i.message}
			{i.conflictsWith?.map((t) => (
				<a key={t} href={href("tracks", t)}>
					{" "}
					{t}
				</a>
			))}
		</li>
	);
}

/** Create (`#/new`) or edit (`#/tracks/{t}/edit`) a track. */
export default function TrackForm({ id }: { id?: string }) {
	const track = useLoad(
		(signal) =>
			id
				? api<TrackDto>("GET", `/tracks/${id}`, undefined, { signal })
				: Promise.resolve(null),
		[id],
	);
	const buckets = useLoad(
		(signal) => api<Page<BucketInfo>>("GET", "/buckets", undefined, { signal }),
		[],
	);
	if (track.data === undefined || !buckets.data)
		return <Pending state={track.error !== undefined ? track : buckets} />;
	return (
		<Form
			key={track.data?.revision ?? 0}
			track={track.data}
			buckets={buckets.data.items}
			reload={track.reload}
		/>
	);
}

function Form(p: {
	track: TrackDto | null;
	buckets: BucketInfo[];
	reload: () => void;
}) {
	const { track } = p;
	const [f, setF] = useState<TrackInput>(() =>
		track ? { name: track.name, ...track.config } : EMPTY,
	);
	const [check, setCheck] = useState<TrackValidation | null>(null);
	const [error, setError] = useState<unknown>();
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<TrackResult | null>(null);
	const [final, setFinal] = useState<OperationDto | null>(null);
	const [file, setFile] = useState("");
	const [version, setVersion] = useState(track?.pointer.value ?? "1");
	const [refresh, setRefresh] = useState(0);
	const idem = useIdem();
	const q = refresh ? "?refresh=true" : "";
	const zones = useLoad(
		(signal) => api<ZonesResponse>("GET", `/zones${q}`, undefined, { signal }),
		[q, refresh],
	);
	const zoneId = f.route.zoneId;
	const hosts = useLoad(
		(signal) =>
			/^[0-9a-f]{32}$/.test(zoneId)
				? api<ZoneDetailResponse>(
						"GET",
						`/zones/${zoneId}/hosts${q}`,
						undefined,
						{
							signal,
						},
					)
				: Promise.resolve(null),
		[zoneId, q, refresh],
	);
	const up = (change: (d: TrackInput) => void) => {
		setF((prev) => {
			const d = structuredClone(prev);
			change(d);
			return d;
		});
		setCheck(null);
		setError(undefined);
	};
	const caps = hosts.data?.capabilities;
	// biome-ignore lint/correctness/useExhaustiveDependencies: only when the capabilities of a new zone arrive
	useEffect(() => {
		if (!track && caps)
			up((d) => {
				d.delivery.mode = caps.recommendedMode ?? "worker";
			});
	}, [caps]);

	const config = { storage: f.storage, route: f.route, delivery: f.delivery };
	const changed = (k: (typeof SECTIONS)[number]) =>
		!!track && JSON.stringify(f[k]) !== JSON.stringify(track.config[k]);
	const call = async (send: () => Promise<void>) => {
		setBusy(true);
		setError(undefined);
		try {
			await send();
		} catch (e) {
			setError(e);
		} finally {
			setBusy(false);
		}
	};
	const doCheck = () =>
		call(async () => {
			const body = track
				? {
						...config,
						name: f.name,
						trackId: track.id,
						enabled: track.config.enabled,
					}
				: { ...config, name: f.name || undefined, id: f.id || undefined };
			setCheck(await api<TrackValidation>("POST", "/tracks/validate", body));
		});
	const submit = () =>
		call(async () => {
			const r = await idem((key) => {
				if (!track)
					return api<TrackResult>(
						"POST",
						"/tracks",
						{ ...config, name: f.name, id: f.id || undefined },
						{ idem: key },
					);
				const patch: Record<string, unknown> = {
					expectedRevision: track.revision,
				};
				if (f.name !== track.name) patch.name = f.name;
				for (const k of SECTIONS) if (changed(k)) patch[k] = f[k];
				return api<TrackResult>("PATCH", `/tracks/${track.id}`, patch, {
					idem: key,
				});
			});
			if (r.operation) setResult(r);
			else location.hash = href("tracks", r.track.id);
		});

	if (result?.operation) {
		const t = result.track.id;
		return (
			<>
				<h1>{result.track.name}</h1>
				<OperationLine op={result.operation} auto onDone={setFinal} />
				{final?.state === "succeeded" && (
					<p>
						Applied. <a href={href("tracks", t)}>Open track</a>
						{f.delivery.mode === "worker" &&
							" A new or changed route can take up to about a minute to take effect."}
					</p>
				)}
				{final && final.state !== "succeeded" && (
					<>
						<ErrorBox error={final.error ?? { message: final.state }} />
						<p>
							<a href={href("tracks", t)}>Open track</a> ·{" "}
							<a href={href("tracks", t, "history")}>History and diagnostics</a>
						</p>
					</>
				)}
			</>
		);
	}

	const bucket = p.buckets.find((b) => b.binding === f.storage.binding);
	const locked = !!track?.storageLocked;
	const zoneList = zones.data?.items ?? [];
	const zoneName = (id: string) => zoneList.find((z) => z.id === id)?.name;
	const hostItems = hosts.data?.items ?? [];
	const dns = hosts.data?.dns;
	const sfx = f.route.suffix;
	const defaultFile =
		sfx && !f.route.stripSuffix
			? `example${sfx}`
			: (f.delivery.indexFile ?? "example.txt");
	const moves =
		!!track &&
		((["zoneId", "hostname", "mount", "suffix"] as const).some(
			(k) => f.route[k] !== track.config.route[k],
		) ||
			f.delivery.mode !== track.config.delivery.mode);
	const nameOnly = !!track && f.name !== track.name && !SECTIONS.some(changed);
	const stale = error instanceof ApiFailure && error.code === "stale_revision";

	return (
		<>
			<h1>{track ? `Edit ${track.name}` : "New track"}</h1>
			{!track && (
				<F
					label="Track id"
					hint="Leave empty to generate. Cannot be changed later."
				>
					<input
						type="text"
						className="mono"
						pattern="[a-z0-9][a-z0-9_-]{0,31}"
						value={f.id}
						onChange={(e) => up((d) => (d.id = e.target.value))}
					/>
				</F>
			)}
			<F label="Name">
				<input
					type="text"
					required
					maxLength={100}
					value={f.name}
					onChange={(e) => up((d) => (d.name = e.target.value))}
				/>
			</F>

			<fieldset disabled={locked}>
				<legend>Storage</legend>
				{locked && <p className="muted">Fixed once the track has versions.</p>}
				<F label="Bucket">
					<select
						value={f.storage.binding}
						onChange={(e) => up((d) => (d.storage.binding = e.target.value))}
					>
						<option value="">Choose a bucket</option>
						{p.buckets.map((b) => (
							<option
								key={b.binding}
								value={b.binding}
								disabled={b.status !== "ok"}
							>
								{b.binding} — {b.bucket ?? "?"}
								{b.status !== "ok" && ` (${b.reasons.join(", ")})`}
							</option>
						))}
					</select>
				</F>
				{p.buckets.length === 0 && (
					<p>
						No R2 bucket is bound to this Worker, so a track cannot be saved
						yet. Bind one in <code>wrangler.jsonc</code> and deploy again: see{" "}
						<a href={ADVANCED_BUCKETS} target="_blank" rel="noreferrer">
							Advanced setup → R2 buckets
						</a>
						.
					</p>
				)}
				{p.buckets.some((b) => b.status !== "ok") && (
					<p className="muted">
						Some buckets cannot be chosen yet: see <a href="#/setup">Setup</a>{" "}
						for what to do.
					</p>
				)}
				{bucket && (
					<div className="muted">
						Upload signing: {bucket.signer}. Public origin:{" "}
						{bucket.publicOrigin ?? "none"}.
						{bucket.signer !== "configured" &&
							" Uploads to this bucket will fail until a signing profile is configured (see Setup)."}
					</div>
				)}
				<F label="Storage prefix" hint="Empty, or a path ending with /">
					<input
						type="text"
						className="mono"
						placeholder="site/prod/"
						value={f.storage.prefix}
						onChange={(e) => up((d) => (d.storage.prefix = e.target.value))}
					/>
				</F>
				<F label="Pointer file">
					<input
						type="text"
						className="mono"
						required
						placeholder="release"
						value={f.storage.pointerFile}
						onChange={(e) =>
							up((d) => (d.storage.pointerFile = e.target.value))
						}
					/>
				</F>
			</fieldset>

			<fieldset>
				<legend>Public route</legend>
				<F label="Zone">
					{zoneList.length > 0 ? (
						<select
							value={zoneId}
							onChange={(e) => up((d) => (d.route.zoneId = e.target.value))}
						>
							<option value="">Choose a zone</option>
							{zoneList.map((z) => (
								<option key={z.id} value={z.id} disabled={!z.selectable}>
									{z.name}
									{zoneList.some((o) => o !== z && o.name === z.name) &&
										` (${z.account.name})`}
									{!z.selectable && ` (${z.reasons.join(", ")})`}
								</option>
							))}
						</select>
					) : (
						<input
							type="text"
							className="mono"
							placeholder="Zone id"
							value={zoneId}
							onChange={(e) =>
								up((d) => (d.route.zoneId = e.target.value.trim()))
							}
						/>
					)}
				</F>
				<button type="button" onClick={() => setRefresh((n) => n + 1)}>
					Refresh
				</button>
				{zones.error !== undefined && <ErrorBox error={zones.error} />}
				{hosts.error !== undefined && <ErrorBox error={hosts.error} />}
				<F label="Hostname">
					<input
						type="text"
						list="hosts"
						value={f.route.hostname}
						onChange={(e) =>
							up((d) => (d.route.hostname = e.target.value.trim()))
						}
					/>
				</F>
				<datalist id="hosts">
					{hostItems
						.filter((h) => h.usable)
						.map((h) => (
							<option key={h.hostname} value={h.hostname} />
						))}
				</datalist>
				{hostItems
					.filter((h) => !h.usable)
					.map((h) => (
						<div key={h.hostname} className="muted">
							<code>{h.hostname}</code> —{" "}
							{h.kind === "wildcard" ? "type a concrete hostname" : h.status}
						</div>
					))}
				{dns && dns.status !== "ok" && (
					<div className="bad">
						DNS records cannot be read: {dns.error?.message ?? dns.status}
					</div>
				)}
				<F label="Mount" hint="Starts and ends with /">
					<input
						type="text"
						className="mono"
						value={f.route.mount}
						onChange={(e) => up((d) => (d.route.mount = e.target.value))}
					/>
				</F>
				<F label="Suffix">
					<input
						type="text"
						className="mono"
						value={sfx}
						onChange={(e) => up((d) => (d.route.suffix = e.target.value))}
					/>
				</F>
				{sfx && (
					<label className="inline">
						<input
							type="checkbox"
							checked={f.route.stripSuffix}
							onChange={(e) =>
								up((d) => (d.route.stripSuffix = e.target.checked))
							}
						/>{" "}
						Strip suffix
					</label>
				)}
			</fieldset>

			<fieldset>
				<legend>Delivery</legend>
				{(["worker", "snippet"] as const).map((m) => {
					const c = caps?.[m];
					const noOrigin = m === "snippet" && !!bucket && !bucket.publicOrigin;
					return (
						<div key={m}>
							<label className="inline">
								<input
									type="radio"
									name="mode"
									checked={f.delivery.mode === m}
									disabled={c?.status === "unavailable" || noOrigin}
									onChange={() => up((d) => (d.delivery.mode = m))}
								/>{" "}
								{m === "worker" ? "Worker" : "Snippet"}
							</label>
							<span className="muted">
								{noOrigin
									? `Bucket ${bucket.binding} has no publicOrigin in BUCKETS`
									: c?.message}
							</span>
						</div>
					);
				})}
				<F
					label="Pointer TTL (s)"
					hint={
						f.delivery.mode === "worker"
							? "Worker mode reads the pointer on every request."
							: undefined
					}
				>
					<input
						type="number"
						min={0}
						max={86400}
						disabled={f.delivery.mode !== "snippet"}
						value={f.delivery.pointerTtlSeconds}
						onChange={(e) =>
							up((d) => (d.delivery.pointerTtlSeconds = Number(e.target.value)))
						}
					/>
				</F>
				<F label="Index file">
					<input
						type="text"
						className="mono"
						placeholder="index.html"
						value={f.delivery.indexFile ?? ""}
						onChange={(e) =>
							up((d) => (d.delivery.indexFile = e.target.value || null))
						}
					/>
				</F>
				<p>Version links</p>
				{(["tagged", "numeric"] as const).map((v) => (
					<label key={v} className="inline">
						<input
							type="radio"
							name="pinned"
							disabled={locked}
							checked={f.delivery.pinnedPaths === v}
							onChange={() => up((d) => (d.delivery.pinnedPaths = v))}
						/>{" "}
						{v} <code>{v === "tagged" ? "~v/<id>/…" : "<N>/…"}</code>
					</label>
				))}
			</fieldset>

			<h2>Example: URL → R2 key</h2>
			<div className="row">
				<label className="inline">
					Example file{" "}
					<input
						type="text"
						className="mono"
						placeholder={defaultFile}
						value={file}
						onChange={(e) => setFile(e.target.value)}
					/>
				</label>
				<label className="inline">
					Example version{" "}
					<input
						type="text"
						className="mono"
						value={version}
						onChange={(e) => setVersion(e.target.value)}
					/>
				</label>
			</div>
			<div className="scroll">
				<table>
					<tbody>
						{routeExamples(f, file || defaultFile, version || "1").map((r) => (
							<tr key={r.label}>
								<td>{r.label}</td>
								<td className="mono">{r.url ?? ""}</td>
								<td className="mono">{r.result}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>

			{moves && (
				<p>
					This moves the public URL. The current URL keeps working until the new
					route is applied and then stops. There can be a short window where
					both or neither respond.
				</p>
			)}
			{nameOnly && <p>Only the display name changes.</p>}
			{check && (
				<div className="box">
					{check.ok && <p className="ok">Check passed.</p>}
					{check.issues.length > 0 && (
						<ul className="bad">
							{check.issues.map((i) => (
								<IssueLine key={i.code + i.message} i={i} />
							))}
						</ul>
					)}
					{check.warnings.length > 0 && (
						<ul>
							{check.warnings.map((i) => (
								<IssueLine key={i.code + i.message} i={i} />
							))}
						</ul>
					)}
					<ul>
						{check.plan.map((c) => (
							<li key={c.action + c.kind + c.key}>
								{planLine(c, zoneName(c.zoneId))}
							</li>
						))}
					</ul>
				</div>
			)}
			{error !== undefined && <ErrorBox error={error} />}
			<div className="row">
				<button type="button" disabled={busy} onClick={doCheck}>
					Check
				</button>
				<button type="button" disabled={busy || !check?.ok} onClick={submit}>
					{track ? "Save" : "Create track"}
				</button>
				{stale && (
					<button type="button" onClick={p.reload}>
						Reload form
					</button>
				)}
			</div>
		</>
	);
}
