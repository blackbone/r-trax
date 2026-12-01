import { useState } from "react";
import {
	api,
	type HistoryDto,
	type MeDto,
	type Method,
	type OperationDto,
	type TrackDto,
	type TrackResult,
	type TrackValidation,
} from "../api";
import {
	ACCEPTED_NOTE,
	Confirm,
	canOp,
	ErrorBox,
	fmtTime,
	href,
	More,
	OperationLine,
	Pending,
	planLine,
	routeLabel,
	useIdem,
	useLoad,
	usePages,
} from "../ui";

function DisableDialog(p: {
	t: TrackDto;
	onConfirm: () => Promise<void>;
	onClose: () => void;
}) {
	const plan = useLoad(
		(signal) =>
			api<TrackValidation>(
				"POST",
				"/tracks/validate",
				{ ...p.t.config, name: p.t.name, trackId: p.t.id, enabled: false },
				{ signal },
			),
		[],
	);
	return (
		<Confirm
			title={`Disable ${p.t.name}`}
			confirmLabel="Disable track"
			onConfirm={p.onConfirm}
			onClose={p.onClose}
		>
			{plan.data ? (
				<ul>
					{plan.data.plan.map((c) => (
						<li key={c.action + c.kind + c.key}>{planLine(c)}</li>
					))}
				</ul>
			) : (
				<Pending state={plan} />
			)}
			<p>
				Files and the pointer stay in the bucket. In Worker mode the URL can
				keep answering for up to about a minute.
			</p>
		</Confirm>
	);
}

/** Per-track history, route diagnostics, unfinished operations, reconcile, disable and enable. */
export default function History({ me, id }: { me: MeDto; id: string }) {
	const track = useLoad(
		(signal) => api<TrackDto>("GET", `/tracks/${id}`, undefined, { signal }),
		[id],
	);
	const hist = usePages<HistoryDto>(`/tracks/${id}/history?limit=50`);
	const [op, setOp] = useState<OperationDto | null>(null);
	const [dialog, setDialog] = useState<"overwrite" | "disable" | null>(null);
	const [error, setError] = useState<unknown>();
	const idem = useIdem();
	if (!track.data) return <Pending state={track} />;
	const t = track.data;
	const done = () => {
		track.reload();
		hist.reload();
	};
	const act = (method: Method, path: string, body: unknown) =>
		idem((key) => api<TrackResult>(method, path, body, { idem: key })).then(
			(r) => (r.operation ? setOp(r.operation) : done()),
		);
	const button = (label: string, run: () => void) => (
		<button
			type="button"
			disabled={!!op && op.state === "running"}
			onClick={() => {
				setError(undefined);
				run();
			}}
		>
			{label}
		</button>
	);

	return (
		<>
			<h1>
				<a href={href("tracks", id)}>{t.name}</a> — history and diagnostics
			</h1>

			<h2>Route</h2>
			<dl>
				<dt>Status</dt>
				<dd>{routeLabel({ ...t, enabled: t.config.enabled })}</dd>
				<dt>Revision</dt>
				<dd>
					desired {t.revision}, applied {t.appliedRevision}
				</dd>
				<dt>Checked at</dt>
				<dd>{fmtTime(t.routeCheckedAt)}</dd>
			</dl>
			{t.ready && t.routeStatus === "accepted" && (
				<p className="muted">{ACCEPTED_NOTE}</p>
			)}
			{t.routeError && <ErrorBox error={t.routeError} />}
			{t.templateOutdated && (
				<p>
					The installed snippet was built by an older r-trax.{" "}
					<code>Check route</code> installs the current one.
				</p>
			)}

			<h2>Managed Cloudflare objects</h2>
			{t.resources.length === 0 ? (
				<p>None.</p>
			) : (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Kind</th>
								<th>Zone</th>
								<th>Name or pattern</th>
								<th>Ownership</th>
								<th>Check</th>
								<th>Applied at</th>
								<th>Checked at</th>
								<th>Detail</th>
							</tr>
						</thead>
						<tbody>
							{t.resources.map((r) => (
								<tr key={r.zoneId + r.kind + r.key}>
									<td>{r.kind}</td>
									<td className="mono">{r.zoneId}</td>
									<td className="mono">{r.key}</td>
									<td>
										{r.ownership}
										{r.shared && ", shared"}
									</td>
									<td>{r.check ?? "—"}</td>
									<td>{fmtTime(r.appliedAt)}</td>
									<td>{fmtTime(r.checkedAt)}</td>
									<td>
										{r.detail && (
											<details>
												<summary>detail</summary>
												<pre>{JSON.stringify(r.detail, null, 2)}</pre>
											</details>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}

			{t.unfinishedOperations.length > 0 && <h2>Unfinished operations</h2>}
			{t.unfinishedOperations.map((o) => (
				<OperationLine
					key={o.id}
					op={o}
					canContinue={canOp(me, o)}
					onDone={done}
				/>
			))}

			{me.admin && (
				<>
					<h2>Actions</h2>
					<div className="row">
						{button("Check route", () =>
							act("POST", `/tracks/${id}/reconcile`, {}).catch(setError),
						)}
						{t.routeStatus === "drift" &&
							button("Overwrite with r-trax configuration", () =>
								setDialog("overwrite"),
							)}
						{t.config.enabled
							? button("Disable track", () => setDialog("disable"))
							: button("Enable track", () =>
									act("PATCH", `/tracks/${id}`, {
										expectedRevision: t.revision,
										enabled: true,
									}).catch(setError),
								)}
					</div>
					{error !== undefined && <ErrorBox error={error} />}
					{op && <OperationLine key={op.id} op={op} auto onDone={done} />}
				</>
			)}
			{dialog === "overwrite" && (
				<Confirm
					title="Overwrite drift"
					confirmLabel="Overwrite"
					onConfirm={() =>
						act("POST", `/tracks/${id}/reconcile`, { overwriteDrift: true })
					}
					onClose={() => setDialog(null)}
				>
					<p>
						Replaces the manually edited snippet or rule of this track with the
						version r-trax generates. Other rules in the zone are not changed.
					</p>
				</Confirm>
			)}
			{dialog === "disable" && (
				<DisableDialog
					t={t}
					onConfirm={() => act("POST", `/tracks/${id}/disable`, undefined)}
					onClose={() => setDialog(null)}
				/>
			)}

			<h2>History</h2>
			{!hist.items ? (
				<Pending state={hist} />
			) : hist.items.length === 0 ? (
				<p>No history yet.</p>
			) : (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Time</th>
								<th>Actor</th>
								<th>Action</th>
								<th>Change</th>
								<th>Revision</th>
								<th>Outcome</th>
								<th>Origin</th>
								<th>Request id</th>
								<th>Details</th>
							</tr>
						</thead>
						<tbody>
							{hist.items.map((h) => (
								<tr key={h.id}>
									<td>{fmtTime(h.at)}</td>
									<td>
										{h.actor.type}: {h.actor.id}
									</td>
									<td className="mono">{h.action}</td>
									<td className="mono">
										{h.oldValue ?? "—"} → {h.newValue ?? "—"}
									</td>
									<td>{h.revision ?? "—"}</td>
									<td className={h.outcome === "succeeded" ? undefined : "bad"}>
										{h.outcome}
									</td>
									<td>{h.versionOrigin ?? "—"}</td>
									<td className="mono">{h.requestId}</td>
									<td>
										{h.details && (
											<details>
												<summary>details</summary>
												<pre>{JSON.stringify(h.details, null, 2)}</pre>
											</details>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			<More list={hist} />
		</>
	);
}
