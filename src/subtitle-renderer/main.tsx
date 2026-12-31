import { renderWithRecovery } from "../renderer/RenderBoundary";
import SubtitleOverlay from "./SubtitleOverlay";
import "./styles.css";

renderWithRecovery("subtitle", <SubtitleOverlay />);
