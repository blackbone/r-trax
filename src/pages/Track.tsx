import { useState } from "react";
import {
	ApiFailure,
	api,
	type CurrentDto,
	type MeDto,
	type OperationDto,
	type TrackDto,
	type VersionDto,
	type VersionResult,
} from "../api";
import {
	ACCEPTED_NOTE,
	Confirm,
	can,
	canOp,
	drive,
	ErrorBox,
	fmtBytes,
	fmtTime,
	href,
	More,
	OperationLine,
	Pending,
	routeLabel,
	useIdem,
	useLoad,
	usePages,
} from "../ui";

export function activationNote(op: OperationDto): string {
	const r = op.result as {
		changed?: boolean;
		propagation?: { maxDelaySeconds: number };
	} | null;
	if (r?.changed === false) return "This version was already active.";
	const d = r?.propagation?.maxDelaySeconds ?? 0;
	return `Pointer written at ${fmtTime(op.finishedAt)}. ${
		d === 0
			? "Public requests use it immediately."
			: `Edge locations may serve the previous version for up to ${d} s.`
	}`;
}

/** Activation confirmation (04 §A.7.4); the pair shown always comes from a fresh GET current. */
function ActivateDialog(p: {
	track: TrackDto;
	version: VersionDto;
	rollback: boolean;
	onClose: () => void;
	onDone: (op: OperationDto | null) => void;
}) {
	const t = p.track.id;
	const v = p.version;
	const fresh = useLoad(
		(signal) =>
			api<CurrentDto>("GET", `/tracks/${t}/current`, undefined, { signal }),
		[],
	);
	const [msg, setMsg] = useState<string>();
	const [closeOnly, setCloseOnly] = useState(false);
	const [retry, setRetry] = useState(false);
	const idem = useIdem();
	const c = fresh.data;
	const already = c?.version === v.id;
	const confirm = async () => {
		if (!c) return false;
		try {
			const r = await idem((key) =>
				api<{ current: CurrentDto; operation: OperationDto }>(
					"POST",
					`/tracks/${t}/activations`,
					{
						version: v.id,
						expectedRevision: c.revision,
						expectedPointerEtag: c.etag,
					},
					{ idem: key },
				),
			);
			let op = r.operation;
			if (op.state === "running") {
				setMsg("Finishing…");
				op = await drive(op, () => {}, new AbortController().signal);
			}
			if (op.state !== "succeeded")
				throw (
					op.error ??
					new Error(`The activation ended as ${op.state}. Submit it again.`)
				);
			p.onDone(op);
		} catch (e) {
			const code = e instanceof ApiFailure ? e.code : null;
			setRetry(e instanceof ApiFailure && e.status === 0);
			if (code === "stale_revision") {
				setMsg(
					"The active version changed while this dialog was open. Check the new pair and confirm again.",
				);
				fresh.reload();
				return false;
			}
			if (code === "pointer_conflict") {
				setCloseOnly(true);
				p.onDone(null);
			}
			throw e;
		}
	};
	const label = p.rollback ? `Roll back to ${v.id}` : `Activate ${v.id}`;
	return (
		<Confirm
			title={`Switch ${p.track.name}`}
			confirmLabel={closeOnly || already ? null : retry ? "Retry" : label}
			onConfirm={confirm}
			onClose={p.onClose}
		>
			{msg && <p>{msg}</p>}
			{already && <p>This version is already active.</p>}
			{!c ? (
				<Pending state={fresh} />
			) : (
				<dl>
					<dt>Current</dt>
					<dd>
						{c.version ?? "none"} (revision {c.revision}, {c.source})
					</dd>
					<dt>Selected</dt>
					<dd>
						{v.id} ({v.fileCount ?? "?"} files, {fmtBytes(v.totalBytes)},{" "}
						{v.origin})
					</dd>
					<dt>Stable URL</dt>
					<dd className="mono">{c.urls.stableTemplate}</dd>
				</dl>
			)}
			<p>Only the pointer object is rewritten. No file is copied or deleted.</p>
		</Confirm>
	);
}

/** `Activate` / `Roll back` / `active` for a ready version; also used by the version page. */
export function ActivateButton(p: {
	me: MeDto;
	track: TrackDto;
	version: VersionDto;
	current: CurrentDto | undefined;
	onDone: (op: OperationDto | null) => void;
}) {
	const [open, setOpen] = useState(false);
	const c = p.current;
	if (p.version.state !== "ready" || !c || !can(p.me, p.track.id, "activate"))
		return null;
	if (p.version.id === c.version) return <span>active</span>;
	const rollback = p.version.id === c.previousVersion;
	return (
		<>
			<button type="button" onClick={() => setOpen(true)}>
				{rollback ? "Roll back" : "Activate"}
			</button>
			{open && (
				<ActivateDialog
					track={p.track}
					version={p.version}
					rollback={rollback}
					onClose={() => setOpen(false)}
					onDone={p.onDone}
				/>
			)}
		</>
	);
}

/** A running operation known only by id. */
function OperationById(p: { id: string; onDone: () => void }) {
	const op = useLoad(
		(signal) =>
			api<{ operation: OperationDto }>(
				"GET",
				`/operations/${p.id}`,
				undefined,
				{ signal },
			),
		[p.id],
	);
	return op.data ? (
		<OperationLine op={op.data.operation} onDone={p.onDone} />
	) : (
		<Pending state={op} />
	);
}

export default function Track({ me, id }: { me: MeDto; id: string }) {
	const track = useLoad(
		(signal) => api<TrackDto>("GET", `/tracks/${id}`, undefined, { signal }),
		[id],
	);
	const current = useLoad(
		(signal) =>
			api<CurrentDto>("GET", `/tracks/${id}/current`, undefined, { signal }),
		[id],
	);
	const versions = usePages<VersionDto>(`/tracks/${id}/versions?limit=50`);
	const [note, setNote] = useState<string>();
	const [newId, setNewId] = useState("");
	const [importId, setImportId] = useState("");
	const [importOp, setImportOp] = useState<OperationDto | null>(null);
	const [error, setError] = useState<unknown>();
	const createIdem = useIdem();
	const importIdem = useIdem();
	if (!track.data) return <Pending state={track} />;
	const t = track.data;
	const cfg = t.config;
	const refresh = () => {
		current.reload();
		versions.reload();
	};
	const activated = (op: OperationDto | null) => {
		if (op) setNote(activationNote(op));
		refresh();
	};
	const create = () => {
		setError(undefined);
		createIdem((key) =>
			api<{ version: VersionDto }>(
				"POST",
				`/tracks/${id}/versions`,
				newId ? { version: newId } : {},
				{ idem: key },
			),
		).then((r) => {
			location.hash = href("tracks", id, "versions", r.version.id);
		}, setError);
	};
	const runImport = (version: string) => {
		setError(undefined);
		importIdem((key) =>
			api<VersionResult>(
				"POST",
				`/tracks/${id}/imports`,
				{ version },
				{ idem: key },
			),
		).then((r) => setImportOp(r.operation), setError);
	};
	const c = current.data;
	const unregistered = c && c.versionState === null && (
		<>
			{" "}
			— not registered in r-trax.{" "}
			{me.admin && c.version && (
				<button type="button" onClick={() => runImport(c.version ?? "")}>
					Import {c.version}
				</button>
			)}
		</>
	);
	const observed = c && c.versionState !== null && (
		<>
			{" "}
			— revision {c.revision}, observed {fmtTime(c.observedAt)}
		</>
	);

	return (
		<>
			<h1>{t.name}</h1>
			<p>
				<code>{t.id}</code> · {routeLabel({ ...t, enabled: t.config.enabled })}
				{t.routeError && <span className="bad"> {t.routeError.message}</span>} ·{" "}
				{cfg.delivery.mode} mode
			</p>
			{t.ready && t.routeStatus === "accepted" && (
				<p className="muted">{ACCEPTED_NOTE}</p>
			)}
			{t.storageStatus !== "ok" && (
				<p className="bad">Bucket binding problem: {t.storageStatus}</p>
			)}
			{cfg.delivery.mode === "snippet" &&
				(t.routeStatus === "applying" || t.routeStatus === "uncertain") && (
					<p>The served configuration may already be the new revision.</p>
				)}
			<p>
				{me.admin && (
					<>
						<a href={href("tracks", id, "edit")}>Edit</a> ·{" "}
					</>
				)}
				<a href={href("tracks", id, "history")}>History and diagnostics</a>
			</p>

			{t.unfinishedOperations.length > 0 && <h2>Unfinished operations</h2>}
			{t.unfinishedOperations.map((op) => (
				<OperationLine
					key={op.id}
					op={op}
					canContinue={canOp(me, op)}
					onDone={() => track.reload()}
				/>
			))}

			<h2>Addresses</h2>
			<dl>
				<dt>Stable URL</dt>
				<dd className="mono">
					{t.urls.stableTemplate.includes("{path}") ? (
						t.urls.stableTemplate
					) : (
						<a href={t.urls.stableTemplate} target="_blank" rel="noreferrer">
							{t.urls.stableTemplate}
						</a>
					)}
				</dd>
				<dt>Version links</dt>
				<dd className="mono">{t.urls.pinnedTemplate}</dd>
				<dt>Pointer object</dt>
				<dd className="mono">
					{cfg.storage.binding}: {t.pointerKey}
				</dd>
			</dl>

			<h2>Active version</h2>
			{note && <p>{note}</p>}
			{!c ? (
				<Pending state={current} />
			) : c.version === null ? (
				<p>
					No active version. Public requests get 503 until a version is
					activated.
				</p>
			) : !c.valid ? (
				<p>
					The pointer holds <code>{c.version}</code>, which is not a valid
					version id. Public requests get 503.
				</p>
			) : c.pendingOperationId ? (
				<>
					<p>
						<code>{c.version}</code> — an activation is being confirmed.
					</p>
					<OperationById id={c.pendingOperationId} onDone={refresh} />
				</>
			) : (
				<p>
					<code>{c.version}</code>
					{c.drift &&
						" — set outside r-trax. History records it as an external change."}
					{unregistered}
					{observed}
				</p>
			)}

			<h2>Versions</h2>
			{!versions.items ? (
				<Pending state={versions} />
			) : versions.items.length === 0 ? (
				<p>No versions yet.</p>
			) : (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Id</th>
								<th>State</th>
								<th>Origin</th>
								<th>Files</th>
								<th>Size</th>
								<th>Created</th>
								<th>Links</th>
								<th>Action</th>
							</tr>
						</thead>
						<tbody>
							{versions.items.map((v) => (
								<tr key={v.id}>
									<td className="mono">
										<a href={href("tracks", id, "versions", v.id)}>{v.id}</a>
									</td>
									<td>{v.state}</td>
									<td>{v.origin}</td>
									<td>{v.fileCount ?? "—"}</td>
									<td>{fmtBytes(v.totalBytes)}</td>
									<td>
										{fmtTime(v.createdAt)}
										<div className="muted">{v.createdBy.id}</div>
									</td>
									<td>
										{v.urls.previewUrl ? (
											<a
												href={v.urls.previewUrl}
												target="_blank"
												rel="noreferrer"
											>
												Open
											</a>
										) : (
											<a href={href("tracks", id, "versions", v.id)}>Open</a>
										)}
									</td>
									<td>
										<ActivateButton
											me={me}
											track={t}
											version={v}
											current={c}
											onDone={activated}
										/>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			<More list={versions} />

			{error !== undefined && <ErrorBox error={error} />}
			{can(me, id, "upload") && (
				<>
					<h2>New version</h2>
					<div className="row">
						<input
							type="text"
							className="mono"
							placeholder="Version id"
							value={newId}
							onChange={(e) => setNewId(e.target.value)}
						/>
						<button type="button" onClick={create}>
							Create
						</button>
					</div>
					<div className="muted">Leave empty to generate</div>
				</>
			)}
			{me.admin && (
				<>
					<h2>Import existing version</h2>
					<div className="row">
						<input
							type="text"
							className="mono"
							placeholder="Version id"
							value={importId}
							onChange={(e) => setImportId(e.target.value)}
						/>
						<button type="button" onClick={() => runImport(importId)}>
							Import
						</button>
					</div>
					<div className="muted">
						Registers objects that already exist under{" "}
						<code>
							{cfg.storage.prefix}
							{importId || "{id}"}/
						</code>
						. Nothing is written to the bucket and the pointer is not changed.
					</div>
					{importOp && (
						<OperationLine
							key={importOp.id}
							op={importOp}
							auto
							onDone={refresh}
						/>
					)}
				</>
			)}
		</>
	);
}
