/**
 * The Memory tab (design #316): the memory explorer on the explorer routes. It opens and changes memory
 * with no sign-in and no passkey (Ops #1236; pi-web-ui is reached on the tailnet only).
 *
 * Builds the one HTTP seam and hands it to the view. While the tab is shown the address carries
 * `view=openviking`, so a reload or a shared link opens the Memory tab again; leaving the tab takes it
 * off. A link may add `uri=<note>` (v2 §5l.17): read once when the tab first shows, that note opens with
 * its place in the tree open; leaving the tab takes it off too.
 */

import { useEffect, useMemo, useState } from "react";
import { createHttpExplorerApi } from "../memory-explorer/explorer-http.js";
import { MemoryExplorerView } from "../memory-explorer/MemoryExplorerView.js";
import "../memory-explorer/memory-explorer.css";

const VIEW_PARAM = "view";
const VIEW_VALUE = "openviking";
const URI_PARAM = "uri";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface MemoryExplorerPageProps {
	/** The tab is shown. */
	readonly active: boolean;
	/** The browser's `fetch` unless given. */
	readonly fetch?: Fetch;
}

function setViewParam(on: boolean): void {
	const url = new URL(window.location.href);
	if (on) url.searchParams.set(VIEW_PARAM, VIEW_VALUE);
	else {
		if (url.searchParams.get(VIEW_PARAM) === VIEW_VALUE) url.searchParams.delete(VIEW_PARAM);
		url.searchParams.delete(URI_PARAM);
	}
	if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
}

export function MemoryExplorerPage({ active, fetch }: MemoryExplorerPageProps) {
	const api = useMemo(() => createHttpExplorerApi({ fetch }), [fetch]);
	// URLSearchParams decodes once; the server's uri check decides what it is (the address is never authority).
	const [linkedUri] = useState(() => new URL(window.location.href).searchParams.get(URI_PARAM) || null);
	useEffect(() => {
		if (!active) return;
		setViewParam(true);
		return () => setViewParam(false);
	}, [active]);

	return <MemoryExplorerView api={api} linkedUri={linkedUri} />;
}

export default MemoryExplorerPage;
