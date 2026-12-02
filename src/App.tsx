import { Component, type ReactNode, useEffect, useState } from "react";
import { ApiFailure, api, type MeDto } from "./api";
import History from "./pages/History";
import Setup from "./pages/Setup";
import Track from "./pages/Track";
import TrackForm from "./pages/TrackForm";
import Tracks from "./pages/Tracks";
import Users from "./pages/Users";
import Version from "./pages/Version";
import { setupGate } from "./plan";
import { Pending, useLoad } from "./ui";

const signOut = import.meta.env.DEV ? null : (
	<a href="/cdn-cgi/access/logout">Sign out</a>
);

function page(seg: string[], me: MeDto): ReactNode {
	// Ids sit at the odd positions: "tracks/*/versions/*".
	const path = seg.map((s, i) => (i % 2 ? "*" : s)).join("/");
	const [, t, , v] = seg;
	const gate = setupGate(path, me);
	if (gate === "notice")
		return <p>r-trax is not set up yet. Ask an administrator.</p>;
	if (gate === "setup") return <Setup me={me} />;
	if (seg.length === 0) return <Tracks me={me} />;
	if (me.admin) {
		if (path === "setup") return <Setup me={me} />;
		if (path === "users") return <Users me={me} />;
		if (path === "new") return <TrackForm />;
		if (path === "tracks/*/edit") return <TrackForm id={t} />;
	}
	if (path === "tracks/*") return <Track me={me} id={t} />;
	if (path === "tracks/*/history") return <History me={me} id={t} />;
	if (path === "tracks/*/versions/*")
		return <Version me={me} trackId={t} versionId={v} />;
	return (
		<p>
			Not found. <a href="#/">Tracks</a>
		</p>
	);
}

class Boundary extends Component<{ children: ReactNode }, { error: unknown }> {
	state = { error: undefined as unknown };
	static getDerivedStateFromError(error: unknown) {
		return { error };
	}
	render() {
		if (this.state.error === undefined) return this.props.children;
		const e = this.state.error;
		return (
			<p>
				The page failed to render: {e instanceof Error ? e.message : String(e)}{" "}
				<button type="button" onClick={() => location.reload()}>
					Reload
				</button>
			</p>
		);
	}
}

export default function App() {
	const [hash, setHash] = useState(location.hash);
	useEffect(() => {
		const f = () => setHash(location.hash);
		addEventListener("hashchange", f);
		return () => removeEventListener("hashchange", f);
	}, []);
	const me = useLoad(
		(signal) => api<MeDto>("GET", "/me", undefined, { signal }),
		[],
	);

	if (!me.data) {
		if (
			me.error instanceof ApiFailure &&
			me.error.code === "user_not_registered"
		)
			return (
				<main>
					<p>{me.error.message}</p>
					<p>Ask an r-trax administrator to add you on the Users screen.</p>
					{signOut}
				</main>
			);
		return (
			<main>
				<h1>r-trax</h1>
				<Pending state={me} />
			</main>
		);
	}
	const seg = hash
		.replace(/^#\/?/, "")
		.split("/")
		.filter(Boolean)
		.map(decodeURIComponent);
	return (
		<>
			<nav>
				<strong>r-trax</strong>
				{setupGate("", me.data) === null && <a href="#/">Tracks</a>}
				{me.data.admin && <a href="#/setup">Setup</a>}
				{me.data.admin && <a href="#/users">Users</a>}
				<span className="end">
					{me.data.id}
					{me.data.admin && " (admin)"}
				</span>
				{signOut}
			</nav>
			<main>
				<Boundary key={hash}>{page(seg, me.data)}</Boundary>
			</main>
		</>
	);
}
