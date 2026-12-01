// Browser upload session (design 04 §A.8): registers files just in time, PUTs them to R2 with the
// signed URLs, at most CONCURRENCY requests at once. No React; never reads file contents or logs URLs.
import {
	ApiFailure,
	api,
	type MeDto,
	type PartUrlDto,
	type UploadItemDto,
} from "./api";
import { chunks, contentType, partRange } from "./plan";

const CONCURRENCY = 4;
const MAX_ATTEMPTS = 4;
const BACKOFF = [1000, 3000, 9000];
/** API errors after which further uploading is pointless. */
const FATAL = new Set([
	"version_state_conflict",
	"signer_not_configured",
	"bucket_mismatch",
	"bucket_unavailable",
	"track_forbidden",
]);

type Signed = {
	url: string;
	headers: Record<string, string>;
	expiresAt: number;
};
export type Item = {
	path: string;
	file: File;
	contentType: string;
	status: "queued" | "ready" | "active" | "done" | "failed";
	sent: number;
	attempts: number;
	error?: string;
	note?: string;
	/** Earliest retry time (backoff) of a queued item. */
	notBefore?: number;
	signed?: Signed;
	mp?: {
		uploadId: string;
		partSize: number;
		partCount: number;
		sent: boolean[];
	};
};
export type Session = {
	readonly items: Item[];
	readonly blocked: null | "cors" | "fatal";
	readonly fatal: ApiFailure | null;
	readonly running: boolean;
	add(files: { path: string; file: File }[]): void;
	start(): void;
	retry(item?: Item): void;
	unblock(): void;
	stop(): void;
};

/** Never rejects. status 0 = no HTTP response (network, CORS, expired link without CORS headers, abort). */
function put(
	url: string,
	headers: Record<string, string>,
	body: Blob,
	onProgress: (loaded: number) => void,
	signal: AbortSignal,
): Promise<{ status: number }> {
	return new Promise((resolve) => {
		const x = new XMLHttpRequest();
		x.open("PUT", url);
		for (const [k, v] of Object.entries(headers))
			if (!/^(host|content-length)$/i.test(k)) x.setRequestHeader(k, v);
		x.upload.onprogress = (e) => onProgress(e.loaded);
		x.onload = () => resolve({ status: x.status });
		x.onerror = x.onabort = () => resolve({ status: 0 });
		signal.addEventListener("abort", () => x.abort(), { once: true });
		x.send(body);
	});
}

const isOk = (status: number) => status >= 200 && status < 300;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createSession(
	trackId: string,
	versionId: string,
	limits: MeDto["limits"],
	onChange: () => void,
): Session {
	const base = `/tracks/${trackId}/versions/${versionId}/uploads`;
	const items: Item[] = [];
	const index = new Map<string, number>();
	let blocked: Session["blocked"] = null;
	let fatal: ApiFailure | null = null;
	let running = false;
	let feeding = false;
	let multipart = false;
	let active = 0;
	let everOk = false;
	let ctl = new AbortController();
	let notifying = false;

	/** onChange at most every 250 ms. */
	const changed = () => {
		if (notifying) return;
		notifying = true;
		setTimeout(() => {
			notifying = false;
			onChange();
		}, 250);
	};
	const fail = (i: Item, error: string) => {
		i.status = "failed";
		i.error = error;
		i.note = undefined;
	};
	const done = (i: Item) => {
		i.status = "done";
		i.sent = i.file.size;
		i.note = i.error = undefined;
	};
	/** Back to registration after a backoff; false when the attempts are used up. */
	const later = (i: Item) => {
		if (++i.attempts >= MAX_ATTEMPTS) return false;
		const ms = BACKOFF[i.attempts - 1];
		i.status = "queued";
		i.notBefore = Date.now() + ms;
		setTimeout(pump, ms);
		return true;
	};
	const corsBlock = () => {
		blocked = "cors";
		ctl.abort();
	};

	function pump() {
		if (blocked || !running) return changed();
		const now = Date.now();
		let queued = 0;
		const ready: Item[] = [];
		let nextMp: Item | undefined;
		for (const i of items) {
			if (i.status === "ready" && i.signed && i.signed.expiresAt - now < 30_000)
				i.status = "queued"; // a fresh link is requested instead
			if (i.status === "queued" && !((i.notBefore ?? 0) > now)) queued++;
			else if (i.status === "ready") {
				if (i.signed) ready.push(i);
				else nextMp ??= i;
			}
		}
		if (!feeding && queued && ready.length < CONCURRENCY) void feed();
		while (!multipart && active < CONCURRENCY && ready.length) {
			const i = ready.shift() as Item;
			const s = i.signed as Signed;
			i.signed = undefined;
			void runSingle(i, s);
		}
		if (nextMp && !multipart && !active && !feeding && !queued && !ready.length)
			void runMultipart(nextMp);
		running =
			feeding ||
			multipart ||
			active > 0 ||
			items.some((i) => i.status === "queued" || i.status === "ready");
		changed();
	}

	function accept(i: Item, x: UploadItemDto) {
		if (x.status === "uploaded") return done(i);
		i.status = "ready";
		if (x.mode === "single")
			i.signed = {
				url: x.url,
				headers: x.headers,
				expiresAt: Date.parse(x.expiresAt),
			};
		else
			i.mp = {
				uploadId: x.uploadId,
				partSize: x.partSize,
				partCount: x.partCount,
				sent: i.mp?.uploadId === x.uploadId ? i.mp.sent : [],
			};
	}

	async function feed() {
		feeding = true;
		const now = Date.now();
		const batch: Item[] = [];
		for (const i of items)
			if (i.status === "queued" && !((i.notBefore ?? 0) > now))
				if (batch.push(i) === limits.urlsPerRequest) break;
		const signal = ctl.signal;
		const files = batch.map((i) => ({
			path: i.path,
			size: i.file.size,
			contentType: i.contentType,
		}));
		for (let attempt = 1; !signal.aborted; attempt++) {
			try {
				const r = await api<{ items: UploadItemDto[] }>(
					"POST",
					base,
					{ files },
					{ signal },
				);
				for (const [k, x] of r.items.entries()) accept(batch[k], x);
				break;
			} catch (e) {
				if (signal.aborted) break;
				const f = e instanceof ApiFailure ? e : null;
				const path = f?.body?.details?.path;
				const bad = batch.find((i) => i.path === path);
				if (f && bad) {
					fail(bad, f.message);
					break;
				}
				if (f?.code && FATAL.has(f.code)) {
					blocked = "fatal";
					fatal = f;
					break;
				}
				const transient =
					!f ||
					f.status === 0 ||
					f.status === 429 ||
					f.status >= 500 ||
					f.code === "operation_in_progress";
				if (transient && attempt < MAX_ATTEMPTS) {
					await wait(
						f?.retryAfter ? f.retryAfter * 1000 : BACKOFF[attempt - 1],
					);
					continue;
				}
				for (const i of batch) fail(i, f?.message ?? String(e));
				break;
			}
		}
		feeding = false;
		pump();
	}

	async function runSingle(i: Item, s: Signed) {
		i.status = "active";
		active++;
		const signal = ctl.signal;
		const progress = (n: number) => {
			i.sent = n;
			changed();
		};
		const { status } = await put(s.url, s.headers, i.file, progress, signal);
		active--;
		i.sent = 0;
		if (signal.aborted) i.status = "queued";
		else if (isOk(status)) {
			everOk = true;
			done(i);
		} else if (status === 0 && !everOk) {
			i.status = "queued";
			corsBlock();
		} else if (!later(i))
			// Every retry, 412 included, goes through registration again (04 §A.8.3).
			fail(
				i,
				status ? `PUT failed: HTTP ${status}` : "No response (network or CORS)",
			);
		pump();
	}

	async function runMultipart(i: Item) {
		const mp = i.mp as NonNullable<Item["mp"]>;
		const size = i.file.size;
		multipart = true;
		i.status = "active";
		const signal = ctl.signal;
		const tries: number[] = [];
		let fixed = false;
		const bytes = (live: Record<number, number>) => {
			let n = Object.values(live).reduce((a, b) => a + b, 0);
			let parts = 0;
			for (let p = 1; p <= mp.partCount; p++)
				if (mp.sent[p]) {
					const [a, b] = partRange(p, mp.partSize, size);
					n += b - a;
					parts++;
				}
			i.sent = n;
			i.note = `part ${parts}/${mp.partCount}`;
			changed();
		};
		try {
			if (mp.partCount !== Math.ceil(size / mp.partSize))
				throw new Error("part plan mismatch");
			for (;;) {
				const pending: number[] = [];
				for (let p = 1; p <= mp.partCount; p++)
					if (!mp.sent[p]) pending.push(p);
				if (pending.length === 0) {
					try {
						await api("POST", `${base}/${mp.uploadId}/complete`, undefined, {
							signal,
						});
						return done(i);
					} catch (e) {
						const d =
							e instanceof ApiFailure &&
							e.code === "invalid_parts" &&
							e.body?.details;
						if (!d || fixed || d.reason === "rejected") throw e;
						fixed = true;
						const n = /\[(\d+)\]/.exec(String(d.field))?.[1];
						if (n) mp.sent[Number(n)] = false;
						else mp.sent = [];
						continue;
					}
				}
				for (const win of chunks(pending, CONCURRENCY)) {
					const r = await api<{ items: PartUrlDto[] }>(
						"POST",
						`${base}/${mp.uploadId}/parts`,
						{ partNumbers: win },
						{ signal },
					);
					const live: Record<number, number> = {};
					await Promise.all(
						r.items.map(async (u) => {
							const n = u.partNumber;
							const [a, b] = partRange(n, mp.partSize, size);
							const progress = (x: number) => {
								live[n] = x;
								bytes(live);
							};
							const { status } = await put(
								u.url,
								u.headers,
								i.file.slice(a, b),
								progress,
								signal,
							);
							delete live[n];
							if (isOk(status)) {
								mp.sent[n] = true;
								everOk = true;
							} else if (status === 0 && !everOk && !signal.aborted)
								corsBlock();
							else tries[n] = (tries[n] ?? 0) + 1;
						}),
					);
					if (signal.aborted) throw signal.reason;
					bytes({});
					if (tries.some((t) => t >= MAX_ATTEMPTS))
						throw new Error(`A part failed ${MAX_ATTEMPTS} times`);
				}
			}
		} catch (e) {
			if (signal.aborted)
				i.status = "ready"; // stopped or blocked: resume with the missing parts
			else if (
				e instanceof ApiFailure &&
				e.code === "upload_expired" &&
				i.attempts++ === 0
			) {
				// The R2 session is gone: register again (same uploadId, new session), send every part.
				mp.sent = [];
				i.status = "queued";
			} else fail(i, e instanceof Error ? e.message : String(e));
		} finally {
			multipart = false;
			pump();
		}
	}

	function start() {
		if (!running) {
			running = true;
			ctl = new AbortController();
		}
		pump();
	}

	return {
		items,
		get blocked() {
			return blocked;
		},
		get fatal() {
			return fatal;
		},
		get running() {
			return running && !blocked;
		},
		add(files) {
			for (const f of files) {
				const item: Item = {
					path: f.path,
					file: f.file,
					contentType: contentType(f.path, f.file.type),
					status: "queued",
					sent: 0,
					attempts: 0,
				};
				const k = index.get(f.path);
				if (k === undefined) {
					index.set(f.path, items.length);
					items.push(item);
				} else if (items[k].status === "queued" || items[k].status === "failed")
					items[k] = item;
			}
			changed();
		},
		start,
		retry(item) {
			for (const i of item ? [item] : items)
				if (i.status === "failed") {
					i.status = i.mp ? "ready" : "queued";
					i.attempts = 0;
					i.error = undefined;
				}
			start();
		},
		unblock() {
			blocked = null;
			fatal = null;
			running = false;
			start();
		},
		stop() {
			running = false;
			ctl.abort();
			changed();
		},
	};
}
