import { useState } from "react";
import {
	api,
	type CurrentDto,
	type FileDto,
	type MeDto,
	type OperationDto,
	type TrackDto,
	type VersionResult,
} from "../api";
import {
	Confirm,
	can,
	canOp,
	ErrorBox,
	fmtBytes,
	fmtTime,
	href,
	More,
	OperationLine,
	Pending,
	useIdem,
	useLoad,
	usePages,
} from "../ui";
import { ActivateButton, activationNote } from "./Track";
import Upload from "./Upload";

/** Version state, links, files, upload, finalize, abort and activation (04 §A.7.5). */
export default function Version(p: {
	me: MeDto;
	trackId: string;
	versionId: string;
}) {
	const { me, trackId: t, versionId: id } = p;
	const base = `/tracks/${t}/versions/${id}`;
	const track = useLoad(
		(signal) => api<TrackDto>("GET", `/tracks/${t}`, undefined, { signal }),
		[t],
	);
	const vr = useLoad(
		(signal) => api<VersionResult>("GET", base, undefined, { signal }),
		[base],
	);
	const files = usePages<FileDto>(`${base}/files?limit=100`);
	const ready = vr.data?.version.state === "ready";
	const current = useLoad(
		(signal) =>
			ready
				? api<CurrentDto>("GET", `/tracks/${t}/current`, undefined, { signal })
				: Promise.resolve(undefined),
		[ready],
	);
	const [busy, setBusy] = useState(false);
	const [op, setOp] = useState<OperationDto | null>(null);
	const [aborting, setAborting] = useState(false);
	const [note, setNote] = useState<string>();
	const [error, setError] = useState<unknown>();
	const idem = useIdem();
	if (!track.data || !vr.data)
		return <Pending state={track.data ? vr : track} />;
	const v = vr.data.version;
	const err = v.verifyError;
	const reload = () => {
		vr.reload();
		files.reload();
		current.reload();
	};
	const post = (action: "finalize" | "abort") =>
		idem((key) =>
			api<VersionResult>("POST", `${base}/${action}`, undefined, { idem: key }),
		).then((r) => (r.operation ? setOp(r.operation) : reload()));
	const finalize = () => {
		setError(undefined);
		post("finalize").catch(setError);
	};
	const upload = can(me, t, "upload");
	const running =
		op?.state === "running" || vr.data.operation?.state === "running";
	const canUpload =
		upload &&
		(v.state === "uploading" || (v.state === "verifying" && !!err?.retryable));
	const abortable =
		upload && (v.state === "uploading" || v.state === "verifying");

	return (
		<>
			<h1>
				<a href={href("tracks", t)}>{track.data.name}</a> — version {v.id}
			</h1>
			<dl>
				<dt>State</dt>
				<dd>{v.state}</dd>
				<dt>Origin</dt>
				<dd>{v.origin}</dd>
				<dt>Files</dt>
				<dd>
					{v.fileCount ?? "—"} ({fmtBytes(v.totalBytes)})
				</dd>
				<dt>Created</dt>
				<dd>
					{fmtTime(v.createdAt)} by {v.createdBy.id}
				</dd>
				{v.readyAt && (
					<>
						<dt>Ready</dt>
						<dd>{fmtTime(v.readyAt)}</dd>
					</>
				)}
				{v.abortedAt && (
					<>
						<dt>Aborted</dt>
						<dd>{fmtTime(v.abortedAt)}</dd>
					</>
				)}
				<dt>Version base URL</dt>
				<dd className="mono">
					{v.urls.baseUrl ? (
						<a href={v.urls.baseUrl} target="_blank" rel="noreferrer">
							{v.urls.baseUrl}
						</a>
					) : (
						<>
							{v.urls.pinnedTemplate}{" "}
							<span className="muted">
								This track has no folder URL; open a file below.
							</span>
						</>
					)}
				</dd>
				<dt>Open version</dt>
				<dd>
					{v.urls.previewUrl ? (
						<a href={v.urls.previewUrl} target="_blank" rel="noreferrer">
							{v.urls.previewUrl}
						</a>
					) : (
						"Pick a file below"
					)}
				</dd>
			</dl>

			{vr.data.operation && (
				<OperationLine
					op={vr.data.operation}
					canContinue={canOp(me, vr.data.operation)}
					onDone={reload}
				/>
			)}
			{op && <OperationLine key={op.id} op={op} auto onDone={reload} />}
			{err && (
				<div className="box error">
					<p>
						Verification failed: {err.counts.missing} missing,{" "}
						{err.counts.sizeMismatch} with another size, {err.counts.unexpected}{" "}
						unexpected.
					</p>
					<ul>
						{err.problems.map((x) => (
							<li key={x.path + x.problem}>
								<code>{x.path}</code>: {x.problem}
							</li>
						))}
					</ul>
					{err.truncated && <p>The list is incomplete.</p>}
					<p>
						{err.retryable
							? "Missing files can be uploaded again, then finalize again."
							: "This version cannot be completed. Abort it and publish under a new id."}
					</p>
				</div>
			)}

			{canUpload && (
				<Upload
					me={me}
					track={track.data}
					versionId={id}
					frozen={v.state === "verifying"}
					onBusy={(b) => {
						setBusy(b);
						if (!b) files.reload();
					}}
				/>
			)}
			{error !== undefined && <ErrorBox error={error} />}
			{note && <p>{note}</p>}
			<div className="row">
				{canUpload && !running && (
					<button type="button" disabled={busy} onClick={finalize}>
						{v.state === "uploading" ? "Finalize" : "Finalize again"}
					</button>
				)}
				{abortable && (
					<button type="button" onClick={() => setAborting(true)}>
						Abort version
					</button>
				)}
				<ActivateButton
					me={me}
					track={track.data}
					version={v}
					current={current.data}
					onDone={(o) => {
						if (o) setNote(activationNote(o));
						reload();
					}}
				/>
			</div>
			{aborting && (
				<Confirm
					title={`Abort version ${v.id}`}
					confirmLabel="Abort version"
					onConfirm={() => post("abort")}
					onClose={() => setAborting(false)}
				>
					<p>Stops this version for good. Its id cannot be used again.</p>
				</Confirm>
			)}

			<h2>Files</h2>
			{!files.items ? (
				<Pending state={files} />
			) : files.items.length === 0 ? (
				<p>No files registered yet.</p>
			) : (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Path</th>
								<th>Size</th>
								<th>Type</th>
								<th>Status</th>
							</tr>
						</thead>
						<tbody>
							{files.items.map((f) => (
								<tr key={f.path}>
									<td className="mono">
										{f.urls.pinned ? (
											<a href={f.urls.pinned} target="_blank" rel="noreferrer">
												{f.path}
											</a>
										) : (
											f.path
										)}
									</td>
									<td>{fmtBytes(f.size)}</td>
									<td>{f.contentType ?? "—"}</td>
									<td>{f.status}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			<More list={files} />
		</>
	);
}
