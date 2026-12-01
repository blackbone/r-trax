import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import App from "./App.tsx";

// Return to the screen that was open when a 401 forced the Access login reload (api.ts).
try {
	const hash = sessionStorage.getItem("rtrax.hash");
	sessionStorage.removeItem("rtrax.hash");
	if (hash && !location.hash) location.hash = hash;
} catch {}

const root = document.getElementById("root");
if (!root) throw new Error("#root element missing");
createRoot(root).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
