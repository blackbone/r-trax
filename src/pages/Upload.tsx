import { type ChangeEvent, useEffect, useRef, useState } from "react";
import type { MeDto, TrackDto } from "../api";
import { JUNK, relativePath } from "../plan";
import { ErrorBox, fmtBytes } from "../ui";
import { createSession, type Session } from "../upload";

const CORS_HEADERS = [
	"content-type",
	"if-none-match",
	"cache-control",
	"content-encoding",
	"content-disposition",
	"content-language",
];

/** File and folder picker with progress over upload.ts (04 §A.7.6). */
export default function Upload(p: {
	me: MeDto;
	track: TrackDto;
	versionId: string;
	frozen: boolean;
	onBusy: (busy: boolean) => void;
}) {
	const [, setTick] = useState(0);
	const ref = useRef<Session>(null);
	ref.current ??= createSession(p.track.id, p.versionId, p.me.limits, () =>
		setTick((n) => n + 1),
	);
	const s = ref.current;
	const [picked, setPicked] = useState<{ path: string; file: File }[]>([]);
	const [skipJunk, setSkipJunk] = useState(true);
	const failed = s.items.filter((i) => i.status === "failed");
	useEffect(() => () => s.stop(), [s]);
	useEffect(() => {
		if (!s.running) return;
		const warn = (e: BeforeUnloadEvent) => e.preventDefault();
		addEventListener("beforeunload", warn);
		return () => removeEventListener("beforeunload", warn);
	}, [s.running]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: report changes of the busy state only
	useEffect(
		() => p.onBusy(s.running || failed.length > 0),
		[s.running, failed.length],
	);

	const pick = (e: ChangeEvent<HTMLInputElement>) => {
		const list = [...(e.target.files ?? [])];
		e.target.value = "";
		setPicked(
			list.map((file) => ({
				path: relativePath(file.name, file.webkitRelativePath),
				file,
			})),
		);
	};
	const chosen = skipJunk
		? picked.filter((f) => !JUNK.has(f.path.slice(f.path.lastIndexOf("/") + 1)))
		: picked;
	const start = () => {
		s.add(chosen);
		setPicked([]);
		s.start();
	};
	const total = s.items.reduce((a, i) => a + i.file.size, 0);
	const sent = s.items.reduce((a, i) => a + i.sent, 0);
	const doneCount = s.items.filter((i) => i.status === "done").length;
	const bucket = p.track.bucket?.bucket ?? p.track.config.storage.binding;
	const cors = JSON.stringify(
		[
			{
				AllowedOrigins: [location.origin],
				AllowedMethods: ["PUT"],
				AllowedHeaders: CORS_HEADERS,
				MaxAgeSeconds: 3600,
			},
		],
		null,
		2,
	);

	return (
		<fieldset>
			<legend>Upload files</legend>
			{p.frozen && (
				<p>
					The file set is frozen: only paths registered before can be uploaded.
				</p>
			)}
			<div className="row">
				<label className="inline">
					Choose folder{" "}
					<input
						type="file"
						multiple
						{...{ webkitdirectory: "" }}
						onChange={pick}
					/>
				</label>
				<label className="inline">
					Choose files <input type="file" multiple onChange={pick} />
				</label>
				<label className="inline">
					<input
						type="checkbox"
						checked={skipJunk}
						onChange={(e) => setSkipJunk(e.target.checked)}
					/>{" "}
					Skip .DS_Store, Thumbs.db, desktop.ini
				</label>
			</div>
			{chosen.length > 0 && (
				<div className="row">
					{chosen.length} files,{" "}
					{fmtBytes(chosen.reduce((a, f) => a + f.file.size, 0))}
					<button type="button" onClick={start}>
						Start upload
					</button>
				</div>
			)}

			{s.blocked === "cors" && (
				<div className="box error">
					<h2>The browser could not send files to R2.</h2>
					<p>
						The request ended without an HTTP status. The usual cause is that
						bucket <code>{bucket}</code> has no CORS rule for this site. An
						expired upload link or a network failure looks the same.
					</p>
					<p>
						Required CORS rule (R2 → <code>{bucket}</code> → Settings → CORS
						policy):
					</p>
					<pre>{cors}</pre>
					<p>
						After saving, wait up to 30 seconds and press Try again. Uploads
						from CI or curl do not need CORS.
					</p>
					<button type="button" onClick={() => s.unblock()}>
						Try again
					</button>
				</div>
			)}
			{s.blocked === "fatal" && <ErrorBox error={s.fatal} />}

			{s.items.length > 0 && !s.blocked && (
				<>
					<progress value={sent} max={total || 1} />
					<p>
						{doneCount} of {s.items.length} files · {fmtBytes(sent)} of{" "}
						{fmtBytes(total)} · {failed.length} failed
					</p>
					<table>
						<tbody>
							{s.items
								.filter((i) => i.status === "active")
								.map((i) => (
									<tr key={i.path}>
										<td className="mono">{i.path}</td>
										<td>
											<progress value={i.sent} max={i.file.size || 1} />
										</td>
										<td>{i.note}</td>
									</tr>
								))}
						</tbody>
					</table>
					{failed.length > 0 && (
						<>
							<h2>Failed</h2>
							<button type="button" onClick={() => s.retry()}>
								Retry all failed
							</button>
							<table>
								<tbody>
									{failed.slice(0, 100).map((i) => (
										<tr key={i.path}>
											<td className="mono">{i.path}</td>
											<td>{i.error}</td>
											<td>
												<button type="button" onClick={() => s.retry(i)}>
													Retry
												</button>
											</td>
										</tr>
									))}
								</tbody>
							</table>
							{failed.length > 100 && <p>and {failed.length - 100} more</p>}
						</>
					)}
					{s.running ? (
						<button type="button" onClick={() => s.stop()}>
							Stop
						</button>
					) : (
						doneCount + failed.length < s.items.length && (
							<button type="button" onClick={() => s.start()}>
								Resume
							</button>
						)
					)}
				</>
			)}
			<p className="muted">
				Leaving this page stops the upload. To resume, open the version and
				choose the same folder again: files that are already in the bucket are
				skipped.
			</p>
		</fieldset>
	);
}
