import { ApiError } from "./errors";

export type Page<T> = { items: T[]; nextCursor: string | null };

export function stmt(
	db: D1Database,
	sql: string,
	...params: unknown[]
): D1PreparedStatement {
	return db.prepare(sql).bind(...params);
}

export function one<T>(
	db: D1Database,
	sql: string,
	...params: unknown[]
): Promise<T | null> {
	return stmt(db, sql, ...params).first<T>();
}

export async function all<T>(
	db: D1Database,
	sql: string,
	...params: unknown[]
): Promise<T[]> {
	return (await stmt(db, sql, ...params).all<T>()).results;
}

/** Returns meta.changes. */
export async function run(
	db: D1Database,
	sql: string,
	...params: unknown[]
): Promise<number> {
	return (await stmt(db, sql, ...params).run()).meta.changes;
}

export class AssertFailed extends Error {
	readonly kind: "lease_lost" | "state_changed";
	constructor(kind: "lease_lost" | "state_changed") {
		super(kind);
		this.name = "AssertFailed";
		this.kind = kind;
	}
}

/** One transaction. Throws AssertFailed when an assertStmt fires; everything is rolled back. */
export async function batch(
	db: D1Database,
	stmts: D1PreparedStatement[],
): Promise<D1Result[]> {
	try {
		return await db.batch(stmts);
	} catch (e) {
		const msg = e instanceof Error ? e.message : "";
		if (msg.includes("lease_lost")) throw new AssertFailed("lease_lost");
		if (msg.includes("state_changed")) throw new AssertFailed("state_changed");
		throw e;
	}
}

/** Statement that aborts the enclosing batch unless `condSql` is true (table `assertions`). */
export function assertStmt(
	db: D1Database,
	kind: "lease" | "state",
	condSql: string,
	...params: unknown[]
): D1PreparedStatement {
	return stmt(
		db,
		`INSERT INTO assertions (${kind}) SELECT 1 WHERE NOT (${condSql})`,
		...params,
	);
}

export function isUniqueViolation(e: unknown, prefix: string): boolean {
	return (
		e instanceof Error &&
		e.message.includes(`UNIQUE constraint failed: ${prefix}`)
	);
}

export function now(): number {
	return Date.now();
}

const b64url = (s: string) =>
	btoa(String.fromCharCode(...new TextEncoder().encode(s)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

export function encodeCursor(values: (string | number)[]): string {
	return b64url(JSON.stringify(values));
}

/** null for an absent cursor; throws invalid_cursor for a malformed one. */
export function decodeCursor(
	cursor: string | undefined,
	arity: number,
): (string | number)[] | null {
	if (cursor === undefined || cursor === "") return null;
	try {
		const bin = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
		const v: unknown = JSON.parse(
			new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
				Uint8Array.from(bin, (c) => c.charCodeAt(0)),
			),
		);
		if (
			Array.isArray(v) &&
			v.length === arity &&
			v.every((x) => typeof x === "string" || typeof x === "number")
		)
			return v;
	} catch {}
	throw new ApiError(
		"invalid_cursor",
		"The cursor is not valid. Start the list again without a cursor.",
	);
}

/** Builds a page from `limit + 1` fetched rows: the extra row only signals that a next page exists. */
export function toPage<T>(
	rows: T[],
	limit: number,
	key: (row: T) => (string | number)[],
): Page<T> {
	const items = rows.slice(0, limit);
	return {
		items,
		nextCursor:
			rows.length > limit ? encodeCursor(key(items[items.length - 1])) : null,
	};
}
