import type { MeDto, TrackSummaryDto } from "../api";
import { fmtTime, href, More, Pending, routeLabel, usePages } from "../ui";

export default function Tracks({ me }: { me: MeDto }) {
	const list = usePages<TrackSummaryDto>("/tracks?limit=100");
	if (!list.items) return <Pending state={list} />;
	return (
		<>
			<h1>Tracks</h1>
			{me.admin && list.items.length > 0 && (
				<p>
					<a href="#/new">New track</a>
				</p>
			)}
			{list.items.length === 0 &&
				(me.admin ? (
					<p>
						No tracks yet. <a href="#/new">Create the first track</a>. Check the{" "}
						<a href="#/setup">Setup</a> page first.
					</p>
				) : (
					<p>No track is shared with you. Ask an administrator.</p>
				))}
			{list.items.length > 0 && (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Name</th>
								<th>Public route</th>
								<th>Storage</th>
								<th>Active version</th>
								<th>Mode</th>
								<th>Status</th>
							</tr>
						</thead>
						<tbody>
							{list.items.map((t) => (
								<tr key={t.id}>
									<td>
										<a href={href("tracks", t.id)}>{t.name}</a>
										{t.name !== t.id && (
											<div className="mono muted">{t.id}</div>
										)}
									</td>
									<td className="mono">
										https://{t.hostname}
										{t.mount}
										{t.suffix && `*${t.suffix}`}
									</td>
									<td className="mono">
										{t.binding}: {t.storagePrefix}
									</td>
									<td>
										{t.pointerValue ?? "none"}
										{t.pointerObservedAt && (
											<div className="muted">
												seen {fmtTime(t.pointerObservedAt)}
											</div>
										)}
									</td>
									<td>{t.mode}</td>
									<td>{routeLabel(t)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			<More list={list} />
		</>
	);
}
