import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { NotFoundPage } from "../components/not-found.tsx";

test("a path that the app does not know: a page with links to the chats, the rooms and the agents", async () => {
  const root = createRootRoute({ notFoundComponent: NotFoundPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ["/runs"] }) });
  await router.load();
  const html = renderToString(createElement(RouterProvider, { router }));
  expect(html).toContain("This page does not exist");
  expect(html).toContain('href="/chats"');
  expect(html).toContain('href="/rooms"');
  expect(html).toContain('href="/agents"');
});
