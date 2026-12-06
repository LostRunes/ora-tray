// One bundle, three windows. Each window loads index.html with a different hash
// (#panel, #capture, or a main-window view) and renders only what it needs.

import React from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import "./theme"; // applies the saved colour theme before the first paint
import Capture from "./ui/Capture";
import MainApp, { type View } from "./ui/MainApp";
import Panel from "./ui/Panel";
import { loadSampleData } from "./sample";

// Browser preview only (npm run dev): ?sample loads the example commitments into the mock.
if (import.meta.env.DEV && new URLSearchParams(location.search).has("sample")) void loadSampleData();

/** A crash in one screen shows a message with a reload button instead of a blank window. */
class Boundary extends React.Component<{ children: React.ReactNode }, { error: string }> {
  state = { error: "" };
  static getDerivedStateFromError(e: unknown) {
    return { error: String(e) };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="crash">
        <p>Something went wrong: {this.state.error}</p>
        <button onClick={() => window.location.reload()}>Reload</button>
      </div>
    );
  }
}

const route = window.location.hash.replace("#", "");
document.documentElement.dataset.window = route === "panel" || route === "capture" ? route : "main";

const root =
  route === "panel" ? <Panel /> : route === "capture" ? <Capture /> : <MainApp initial={(["all", "people", "ask", "connections", "import", "settings", "help"].includes(route) ? route : "today") as View} />;

ReactDOM.createRoot(document.getElementById("root")!).render(<React.StrictMode>
    <Boundary>{root}</Boundary>
  </React.StrictMode>);
