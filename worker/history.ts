import type { HistoryDto } from "./api/schemas";
import { all, decodeCursor, now, type Page, stmt, toPage } from "./db";
import type { Actor } from "./env";

export type HistoryAction =
	| "track.create"
	| "track.update"
	| "track.apply"
	| "track.disable"
	| "version.create"
	| "version.finalize"
	| "version.abort"
	| "version.import"
	| "pointer.activate"
	| "pointer.external_change"
	| "user.upsert"
	| "user.delete";

export type HistoryEvent = {
	trackId: string | null;
	actor: Actor;
	action: HistoryAction;
	outcome: "succeeded" | "failed" | "interrupted" | "conflict";
	oldValue?: string | null;
	newValue?: string | null;
	revision?: number | null;
	operationId?: string | null;
	requestId: string;
	details?: Record<string, unknown>;
};

/** Always part of the batch that commits the outcome. */
export function historyStmt(
	db: D1Database,
	e: HistoryEvent,
): D1PreparedStatement {
	return stmt(
		db,
		"INSERT INTO history (at, track_id, actor_type, actor_id, action, outcome, old_value, new_value, revision, operation_id, request_id, details) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
		now(),
		e.trackId,
		e.actor.actorType,
		e.actor.actorId,
		e.action,
		e.outcome,
		e.oldValue ?? null,
		e.newValue ?? null,
		e.revision ?? null,
		e.operationId ?? null,
		e.requestId,
		e.details === undefined ? null : JSON.stringify(e.details),
	);
}

type HistoryRow = {
	id: number;
	at: number;
	track_id: string | null;
	actor_type: string;
	actor_id: string;
	action: string;
	outcome: HistoryDto["outcome"];
	old_value: string | null;
	new_value: string | null;
	revision: number | null;
	operation_id: string | null;
	request_id: string;
	details: string | null;
};

function toHistoryDto(r: HistoryRow): HistoryDto {
	const details = r.details === null ? null : JSON.parse(r.details);
	const origin = details?.versionOrigin;
	return {
		id: r.id,
		at: new Date(r.at).toISOString(),
		trackId: r.track_id,
		actor: { type: r.actor_type, id: r.actor_id },
		action: r.action,
		outcome: r.outcome,
		oldValue: r.old_value,
		newValue: r.new_value,
		revision: r.revision,
		versionOrigin:
			origin === "uploaded" || origin === "imported" ? origin : null,
		operationId: r.operation_id,
		requestId: r.request_id,
		details,
	};
}

/** Newest first. trackId null = user-management events (track_id IS NULL). */
export async function listHistory(
	db: D1Database,
	trackId: string | null,
	cursor: string | undefined,
	limit: number,
): Promise<Page<HistoryDto>> {
	const after = decodeCursor(cursor, 1);
	const rows = await all<HistoryRow>(
		db,
		"SELECT * FROM history WHERE track_id IS ?1 AND id < ?2 ORDER BY id DESC LIMIT ?3",
		trackId,
		after ? Number(after[0]) : Number.MAX_SAFE_INTEGER,
		limit + 1,
	);
	const page = toPage(rows, limit, (r) => [r.id]);
	return { items: page.items.map(toHistoryDto), nextCursor: page.nextCursor };
}
