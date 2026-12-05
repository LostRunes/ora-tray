// One bundle, three windows. Each window loads index.html with a different hash
// (#panel, #capture, or a main-window view) and renders only what it needs.

import React from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import Capture from "./ui/Capture";
import MainApp, { type View } from "./ui/MainApp";
import Panel from "./ui/Panel";

const route = window.location.hash.replace("#", "");
document.documentElement.dataset.window = route === "panel" || route === "capture" ? route : "main";

const root =
  route === "panel" ? <Panel /> : route === "capture" ? <Capture /> : <MainApp initial={(["people", "import", "settings"].includes(route) ? route : "list") as View} />;

ReactDOM.createRoot(document.getElementById("root")!).render(<React.StrictMode>{root}</React.StrictMode>);
