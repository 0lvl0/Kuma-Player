import { renderWithRecovery } from "../RenderBoundary";
import { App } from "./App";
import "./styles.css";

renderWithRecovery("voice-comic-web", <App />);
