import React from "react";
import ReactDOM from "react-dom/client";
import SubtitleOverlay from "./SubtitleOverlay";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("subtitle-root") as HTMLElement).render(
  <React.StrictMode>
    <SubtitleOverlay />
  </React.StrictMode>
);
