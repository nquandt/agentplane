import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import "./index.css";
import { prepareSignIn } from "./lib/auth.ts";
import { router } from "./router.tsx";

const root = createRoot(document.getElementById("root")!);

// The sign-in comes first: the pages send no request without it.
prepareSignIn().then(
  () => root.render(<StrictMode><RouterProvider router={router} /></StrictMode>),
  (error: unknown) =>
    root.render(
      <div className="flex h-full items-center justify-center p-6">
        <div className="max-w-md rounded-xl bg-surface p-6 shadow-pop">
          <h1 className="text-lg font-semibold">Agent Plane cannot start</h1>
          <p className="mt-2 text-[13px] text-fg-2">{error instanceof Error ? error.message : String(error)}</p>
          <button className="mt-4 rounded-md bg-accent px-3 py-1.5 text-[13px] font-semibold text-white" onClick={() => location.reload()}>
            Try again
          </button>
        </div>
      </div>,
    ),
);
