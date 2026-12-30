// The bridge must be installed before the renderer starts using the catalog.
// Static imports let Vite load the stylesheet and React in the first request group.
import "./main";
import "../main";
import "./mobile.css";
