// The hosted web client's page (docs/web.md, section 7): its own build
// (vite.hosted.config.ts), sharing the self-hosted page's look and parts
// but none of its connection to a server.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "../fonts.ts";
import "../index.css";
import { announcer } from "../announce.ts";
import { applyLook } from "../look.ts";
import { fitViewport } from "../viewport.ts";
import "../update.ts";
import { Hosted } from "./Hosted.tsx";

applyLook();
announcer();
fitViewport();
createRoot(document.getElementById("root")!).render(<StrictMode><Hosted /></StrictMode>);
