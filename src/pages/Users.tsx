import { useState } from "react";
import {
	api,
	type HistoryDto,
	type MeDto,
	type TrackSummaryDto,
	type UserDto,
} from "../api";
import { Confirm, ErrorBox, fmtTime, More, Pending, usePages } from "../ui";

type Perm = { read: boolean; upload: boolean; activate: boolean };
type Draft = {
	email: string;
	isNew: boolean;
	admin: boolean;
	perms: Record<string, Perm>;
};
const NONE: Perm = { read: false, upload: false, activate: false };
const SELF_WARNING = "You are removing your own administrator rights.";

/** User list and editor (04 §A.7.8, adapted to owner addendum A1). */
export default function Users({ me }: { me: MeDto }) {
	const users = usePages<UserDto>("/users?limit=200");
	const tracks = usePages<TrackSummaryDto>("/tracks?limit=500");
	const hist = usePages<HistoryDto>("/users/history?limit=50");
	const [draft, setDraft] = useState<Draft | null>(null);
	const [confirm, setConfirm] = useState<UserDto | "self" | null>(null);
	const [error, setError] = useState<unknown>();
	if (!users.items) return <Pending state={users} />;
	const isSelf = (email: string) => email.toLowerCase() === me.id.toLowerCase();
	const reload = () => {
		users.reload();
		hist.reload();
	};
	const open = (u: UserDto | null) => {
		setError(undefined);
		setDraft({
			email: u?.email ?? "",
			isNew: !u,
			admin: u?.admin ?? false,
			perms: Object.fromEntries(u?.tracks.map((p) => [p.trackId, p]) ?? []),
		});
	};
	const save = async () => {
		if (!draft) return;
		const tracks = Object.entries(draft.perms)
			.filter(([, p]) => p.read || p.upload || p.activate)
			.map(([trackId, p]) => ({
				trackId,
				read: p.read,
				upload: p.upload,
				activate: p.activate,
			}));
		const email = encodeURIComponent(draft.email.trim().toLowerCase());
		await api<UserDto>("PUT", `/users/${email}`, {
			admin: draft.admin,
			tracks: draft.admin ? [] : tracks,
		});
		setDraft(null);
		reload();
	};
	const trySave = () => {
		setError(undefined);
		if (draft && isSelf(draft.email) && !draft.admin) setConfirm("self");
		else save().catch(setError);
	};
	const toggle = (trackId: string, k: keyof Perm, on: boolean) =>
		setDraft((d) => {
			if (!d) return d;
			const p = { ...(d.perms[trackId] ?? NONE), [k]: on };
			if (k !== "read" && on) p.read = true; // mirrors the server rule (00 §6.1)
			return { ...d, perms: { ...d.perms, [trackId]: p } };
		});

	return (
		<>
			<h1>Users</h1>
			<p>
				The first person who signed in through Access while no user existed
				became an administrator. Administrators manage everyone else on this
				screen; r-trax refuses a change that would leave no administrator.
			</p>
			<p>
				Every Access service token accepted by the Access application acts as
				one administrator. Its client id appears in history. Create and revoke
				service tokens in Cloudflare Zero Trust.
			</p>
			<p>
				A user must also be allowed by the Access policy to reach this site.
			</p>
			<div className="scroll">
				<table>
					<thead>
						<tr>
							<th>Email</th>
							<th>Role</th>
							<th>Updated</th>
							<th />
							<th />
						</tr>
					</thead>
					<tbody>
						{users.items.map((u) => (
							<tr key={u.email}>
								<td>{u.email}</td>
								<td>{u.admin ? "admin" : `${u.tracks.length} tracks`}</td>
								<td>{fmtTime(u.updatedAt)}</td>
								<td>
									<button type="button" onClick={() => open(u)}>
										Edit
									</button>
								</td>
								<td>
									<button type="button" onClick={() => setConfirm(u)}>
										Delete
									</button>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<More list={users} />
			<p>
				<button type="button" onClick={() => open(null)}>
					Add user
				</button>
			</p>
			{error !== undefined && !draft && <ErrorBox error={error} />}

			{draft && (
				<fieldset>
					<legend>{draft.isNew ? "Add user" : draft.email}</legend>
					{draft.isNew && (
						<label>
							Email{" "}
							<input
								type="email"
								value={draft.email}
								onChange={(e) => setDraft({ ...draft, email: e.target.value })}
							/>
						</label>
					)}
					<label className="inline">
						<input
							type="checkbox"
							checked={draft.admin}
							onChange={(e) => setDraft({ ...draft, admin: e.target.checked })}
						/>{" "}
						Administrator
					</label>
					{!draft.admin &&
						(!tracks.items ? (
							<Pending state={tracks} />
						) : (
							<div className="scroll">
								<table>
									<thead>
										<tr>
											<th>Track</th>
											<th>Read</th>
											<th>Upload</th>
											<th>Activate</th>
										</tr>
									</thead>
									<tbody>
										{tracks.items.map((t) => (
											<tr key={t.id}>
												<td>
													{t.name} <span className="mono muted">{t.id}</span>
												</td>
												{(["read", "upload", "activate"] as const).map((k) => (
													<td key={k}>
														<input
															type="checkbox"
															aria-label={`${k} ${t.id}`}
															checked={!!draft.perms[t.id]?.[k]}
															onChange={(e) =>
																toggle(t.id, k, e.target.checked)
															}
														/>
													</td>
												))}
											</tr>
										))}
									</tbody>
								</table>
							</div>
						))}
					{error !== undefined && <ErrorBox error={error} />}
					<div className="row">
						<button type="button" onClick={() => setDraft(null)}>
							Cancel
						</button>
						<button type="button" onClick={trySave}>
							Save
						</button>
					</div>
				</fieldset>
			)}

			{confirm === "self" && (
				<Confirm
					title="Save user"
					confirmLabel="Save"
					onConfirm={save}
					onClose={() => setConfirm(null)}
				>
					<p>{SELF_WARNING}</p>
				</Confirm>
			)}
			{confirm && confirm !== "self" && (
				<Confirm
					title={`Delete ${confirm.email}`}
					confirmLabel="Delete"
					onConfirm={async () => {
						await api("DELETE", `/users/${encodeURIComponent(confirm.email)}`);
						reload();
					}}
					onClose={() => setConfirm(null)}
				>
					{isSelf(confirm.email) && <p>{SELF_WARNING}</p>}
					<p>
						{confirm.email} loses access to r-trax. Remove them from the Access
						policy as well.
					</p>
				</Confirm>
			)}

			<h2>Changes</h2>
			{!hist.items ? (
				<Pending state={hist} />
			) : (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Time</th>
								<th>Actor</th>
								<th>Action</th>
								<th>User</th>
								<th>Request id</th>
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
									<td className="mono">{h.newValue ?? h.oldValue}</td>
									<td className="mono">{h.requestId}</td>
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
