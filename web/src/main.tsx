import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import "./index.css";
import { cacheUser, prepareSignIn } from "./lib/auth.ts";
import { createQueryClient, startPersistence } from "./lib/query-client.ts";
import { createAppRouter } from "./router.tsx";

const root = createRoot(document.getElementById("root")!);
const queryClient = createQueryClient();
const router = createAppRouter(queryClient);

// The sign-in comes first: the pages send no request without it. Then the person's cache comes back from IndexedDB.
prepareSignIn()
  .then(async () => {
    const user = cacheUser();
    if (user) await startPersistence(queryClient, user, __APP_VERSION__);
  })
  .then(
    () =>
      root.render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </StrictMode>,
      ),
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
