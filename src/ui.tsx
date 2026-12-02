// Shared hooks, formatting and small components (design 04 §A.6).
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import {
	ApiFailure,
	api,
	type MeDto,
	type OperationDto,
	type Page,
	type PlannedChange,
} from "./api";

/**
 * One Idempotency-Key per component. `run` keeps the key when no HTTP response arrived (a retry must
 * find the original result) and renews it after any response (00 §5.6).
 */
export function useIdem() {
	const key = useRef(crypto.randomUUID());
	return async function run<T>(send: (key: string) => Promise<T>): Promise<T> {
		try {
			const r = await send(key.current);
			key.current = crypto.randomUUID();
			return r;
		} catch (e) {
			if (e instanceof ApiFailure && e.status !== 0)
				key.current = crypto.randomUUID();
			throw e;
		}
	};
}

const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const t = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(t);
				reject(signal.reason);
			},
			{ once: true },
		);
	});

/** The continue loop of 00 §5.7; stops early when the next step is more than 2 minutes away. */
export async function drive(
	op: OperationDto,
	onUpdate: (op: OperationDto) => void,
	signal: AbortSignal,
): Promise<OperationDto> {
	for (let i = 0; i < 300 && op.state === "running"; i++) {
		const wait = op.retryAfterSeconds;
		if (wait !== null && wait > 120) break;
		await sleep(wait ? wait * 1000 : 300, signal);
		try {
			op = (
				await api<{ operation: OperationDto }>(
					"POST",
					`/operations/${op.id}/continue`,
					undefined,
					{ signal },
				)
			).operation;
		} catch (e) {
			if (!(e instanceof ApiFailure && e.code === "operation_in_progress"))
				throw e;
			await sleep((e.retryAfter ?? 2) * 1000, signal);
			continue;
		}
		onUpdate(op);
	}
	return op;
}

/** One operation: kind, state, progress, age, error; `Continue` while running and not driven. */
export function OperationLine(p: {
	op: OperationDto;
	onDone: (op: OperationDto) => void;
	auto?: boolean;
	canContinue?: boolean;
}): ReactNode {
	const [op, setOp] = useState(p.op);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<unknown>();
	const ctl = useRef<AbortController>(null);
	const run = (from: OperationDto) => {
		const c = new AbortController();
		ctl.current = c;
		setBusy(true);
		setError(undefined);
		drive(from, setOp, c.signal).then(
			(last) => {
				setBusy(false);
				if (last.state !== "running") p.onDone(last);
			},
			(e) => {
				if (c.signal.aborted) return;
				setBusy(false);
				setError(e);
			},
		);
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: start once at mount
	useEffect(() => {
		if (p.auto) run(p.op);
		return () => ctl.current?.abort();
	}, []);
	const wait = op.retryAfterSeconds ?? 0;
	return (
		<>
			<div className="row">
				<span className="mono">{op.kind}</span>
				<strong>{op.state}</strong>
				{op.progress && (
					<span>
						{op.progress.done}/{op.progress.total ?? "?"}
					</span>
				)}
				<span className="muted">started {fmtTime(op.createdAt)}</span>
				{op.error && <span className="bad">{op.error.message}</span>}
				{busy && <span>working…</span>}
				{!busy && op.state === "running" && wait > 120 && (
					<span>Next step possible in {Math.ceil(wait / 60)} min</span>
				)}
				{!busy && op.state === "running" && p.canContinue !== false && (
					<button type="button" onClick={() => run(op)}>
						Continue
					</button>
				)}
			</div>
			{error !== undefined && <ErrorBox error={error} />}
		</>
	);
}

const VERBS = {
	create: "Will create",
	update: "Will update",
	keep: "Will reuse",
	delete: "Will delete",
	release: "Will stop using",
};
const KINDS = {
	snippet: "snippet",
	snippet_rule: "snippet rule",
	worker_route: "Workers Route",
};

export function planLine(p: PlannedChange, zoneName?: string): string {
	return `${VERBS[p.action]} ${KINDS[p.kind]} ${p.key} in zone ${zoneName ?? p.zoneId}`;
}

export function useLoad<T>(
	load: (signal: AbortSignal) => Promise<T>,
	deps: unknown[],
): { data: T | undefined; error: unknown; reload: () => void } {
	const [state, setState] = useState<{ data?: T; error?: unknown }>({});
	const [n, setN] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the caller lists the inputs of `load`
	useEffect(() => {
		const ac = new AbortController();
		setState((s) => ({ data: s.data }));
		load(ac.signal).then(
			(data) => setState({ data }),
			(error) => ac.signal.aborted || setState({ error }),
		);
		return () => ac.abort();
	}, [...deps, n]);
	return {
		data: state.data,
		error: state.error,
		reload: () => setN((x) => x + 1),
	};
}

export type Pages<T> = {
	items: T[] | undefined;
	error: unknown;
	more: (() => void) | null;
	reload: () => void;
};

/** `path` already contains "?limit=…". */
export function usePages<T>(path: string): Pages<T> {
	const [page, setPage] = useState<Page<T>>();
	const [error, setError] = useState<unknown>();
	const [n, setN] = useState(0);
	const get = (cursor: string | null, signal?: AbortSignal) => {
		setError(undefined);
		const url = cursor ? `${path}&cursor=${encodeURIComponent(cursor)}` : path;
		api<Page<T>>("GET", url, undefined, { signal }).then(
			(p) =>
				setPage((prev) => ({
					items: cursor && prev ? [...prev.items, ...p.items] : p.items,
					nextCursor: p.nextCursor,
				})),
			(e) => signal?.aborted || setError(e),
		);
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: reload on path change and on reload()
	useEffect(() => {
		const ac = new AbortController();
		get(null, ac.signal);
		return () => ac.abort();
	}, [path, n]);
	const next = page?.nextCursor ?? null;
	return {
		items: page?.items,
		error,
		more: next ? () => get(next) : null,
		reload: () => setN((x) => x + 1),
	};
}

export function href(...segments: string[]): string {
	return `#/${segments.map(encodeURIComponent).join("/")}`;
}

export function can(
	me: MeDto,
	trackId: string,
	p: "read" | "upload" | "activate",
): boolean {
	return me.admin || !!me.tracks.find((t) => t.trackId === trackId)?.[p];
}

/** May the caller continue this operation (00 §6.6)? Cosmetic: the server decides. */
export function canOp(me: MeDto, op: OperationDto): boolean {
	if (op.kind === "activation") return can(me, op.trackId, "activate");
	if (op.kind === "version_finalize" || op.kind === "version_abort")
		return can(me, op.trackId, "upload");
	return me.admin;
}

export const ACCEPTED_NOTE =
	"Accepted by Cloudflare; r-trax could not confirm it with a request of its own (always the case for a Worker-mode track in the same zone as the admin hostname). Open the stable URL to confirm.";

/** Modal dialog; a rejection of `onConfirm` is shown inside, `false` keeps it open, anything else closes it. */
export function Confirm(p: {
	title: string;
	confirmLabel: string | null;
	onConfirm: () => Promise<unknown>;
	onClose: () => void;
	children: ReactNode;
}): ReactNode {
	const ref = useRef<HTMLDialogElement>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<unknown>();
	useEffect(() => {
		if (!ref.current?.open) ref.current?.showModal();
	}, []);
	const confirm = async () => {
		setBusy(true);
		setError(undefined);
		try {
			if ((await p.onConfirm()) !== false) ref.current?.close();
		} catch (e) {
			setError(e);
		}
		setBusy(false);
	};
	return (
		<dialog
			ref={ref}
			onClose={p.onClose}
			onCancel={(e) => busy && e.preventDefault()}
		>
			<h2>{p.title}</h2>
			{p.children}
			{error !== undefined && <ErrorBox error={error} />}
			<div className="row">
				<button
					type="button"
					disabled={busy}
					onClick={() => ref.current?.close()}
				>
					{p.confirmLabel ? "Cancel" : "Close"}
				</button>
				{p.confirmLabel && (
					<button type="button" disabled={busy} onClick={confirm}>
						{p.confirmLabel}
					</button>
				)}
			</div>
		</dialog>
	);
}

const ROUTE_LABELS: Record<string, string> = {
	propagating: "applied, being confirmed",
	accepted: "change pending",
	verified: "change pending",
	pending: "not applied yet",
	applying: "applying",
	error: "setup error",
	uncertain: "unknown, check the route",
	drift: "changed outside r-trax",
};

export function routeLabel(t: {
	enabled: boolean;
	ready: boolean;
	routeStatus: string;
}): string {
	if (!t.enabled && t.routeStatus === "disabled") return "disabled";
	if (t.ready)
		return t.routeStatus === "verified" ? "ready, verified" : "ready";
	return ROUTE_LABELS[t.routeStatus] ?? t.routeStatus;
}

export function fmtBytes(n: number | null): string {
	if (n === null) return "—";
	const units = ["B", "KiB", "MiB", "GiB", "TiB"];
	let i = 0;
	while (n >= 1024 && i < units.length - 1) {
		n /= 1024;
		i++;
	}
	return `${i ? n.toFixed(1) : n} ${units[i]}`;
}

export function fmtTime(iso: string | null): string {
	return iso ? iso.slice(0, 19).replace("T", " ") : "—";
}

export function Pending(p: {
	state: { error: unknown; reload: () => void };
}): ReactNode {
	return p.state.error !== undefined ? (
		<ErrorBox error={p.state.error} onRetry={p.state.reload} />
	) : (
		<p>Loading…</p>
	);
}

/** "Load more" button and the error of the last page request of a list. */
export function More(p: { list: Pages<unknown> }): ReactNode {
	return (
		<>
			{p.list.items && p.list.error !== undefined && (
				<ErrorBox error={p.list.error} />
			)}
			{p.list.more && (
				<button type="button" onClick={p.list.more}>
					Load more
				</button>
			)}
		</>
	);
}

function value(v: unknown): ReactNode {
	if (typeof v === "string") return v;
	if (!Array.isArray(v)) return JSON.stringify(v);
	return (
		<ul>
			{v.map((x, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static list
				<li key={i}>
					{typeof x === "object" && x !== null
						? [x.path, x.field, x.message ?? x.problem]
								.filter(Boolean)
								.join(": ") || JSON.stringify(x)
						: String(x)}
				</li>
			))}
		</ul>
	);
}

/** Server message verbatim plus code, status, request id and details. Also takes `{ code, message, details }`. */
export function ErrorBox(p: {
	error: unknown;
	onRetry?: () => void;
}): ReactNode {
	const e = p.error;
	const info =
		e instanceof ApiFailure
			? { ...e.body, message: e.message, status: e.status }
			: typeof e === "object" && e !== null && "message" in e
				? (e as { message: string; code?: string; details?: object })
				: { message: String(e) };
	const status = "status" in info ? info.status : null;
	const meta = [
		"code" in info && info.code,
		status && `HTTP ${status}`,
		"requestId" in info && info.requestId,
	].filter(Boolean);
	const details =
		"details" in info && info.details ? Object.entries(info.details) : [];
	return (
		<div className="box error">
			<div>{info.message}</div>
			{meta.length > 0 && <div className="muted mono">{meta.join(" · ")}</div>}
			{details.length > 0 && (
				<dl>
					{details.map(([k, v]) => (
						<Fragment key={k}>
							<dt>{k}</dt>
							<dd>{value(v)}</dd>
						</Fragment>
					))}
				</dl>
			)}
			{e instanceof ApiFailure && e.retryAfter && (
				<p>Retry after {e.retryAfter} s</p>
			)}
			{status === 0 && (
				<p>
					The request did not reach r-trax. Check the connection; if the Access
					session expired, reload the page.{" "}
					<button type="button" onClick={() => location.reload()}>
						Reload page
					</button>
				</p>
			)}
			{p.onRetry && (
				<button type="button" onClick={p.onRetry}>
					Retry
				</button>
			)}
		</div>
	);
}

/** Where the owner learns to bind an R2 bucket (none is bound after the Deploy button). */
export const ADVANCED_BUCKETS =
	"https://github.com/blackbone/r-trax/blob/main/docs/advanced.md#r2-buckets";
