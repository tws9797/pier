import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { DisplayProvider } from "./i18n";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <DisplayProvider><App /></DisplayProvider>
  </React.StrictMode>,
);
