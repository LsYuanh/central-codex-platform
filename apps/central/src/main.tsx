// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import App from "./App";

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
