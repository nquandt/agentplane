import { createRootRouteWithContext, createRoute, createRouter, lazyRouteComponent, redirect } from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import { NotFoundPage } from "@/components/not-found.tsx";
import { PendingPage, Shell } from "@/components/shell.tsx";
import { agentQuery, agentsQuery, chatsQuery, directoryQuery, roomsQuery, threadsQuery, timelineQuery } from "@/lib/queries.ts";
import { ChatPage, ChatsIndex, ChatsLayout } from "./routes/chats.tsx";

// The loaders fill the query cache (`ensureQueryData`): an answer in the cache comes at once, also when it is stale
// (then it loads again in the background). A failed load does not stop the page: the page shows the error itself.
// With `defaultPreload: "intent"` the router runs a loader when a link gets the pointer or the focus, so the data is
// there before the click. The large pages (rooms, agents) are their own chunks.

interface RouterContext {
  queryClient: QueryClient;
}

const quiet = (load: Promise<unknown>) => load.then(() => undefined, () => undefined);

const root = createRootRouteWithContext<RouterContext>()({
  component: Shell,
  notFoundComponent: NotFoundPage,
  loader: ({ context: { queryClient } }) => {
    // Not awaited: the shell needs the agents only for names, and a page shows at once without them.
    void quiet(queryClient.ensureQueryData({ ...agentsQuery(), revalidateIfStale: true }));
  },
});
const index = createRoute({ getParentRoute: () => root, path: "/", beforeLoad: () => { throw redirect({ to: "/chats" }); } });

const chats = createRoute({
  getParentRoute: () => root,
  path: "/chats",
  component: ChatsLayout,
  loader: ({ context: { queryClient } }) => quiet(queryClient.ensureQueryData({ ...chatsQuery(), revalidateIfStale: true })),
});
const chatsIndex = createRoute({ getParentRoute: () => chats, path: "/", component: ChatsIndex });
const chat = createRoute({
  getParentRoute: () => chats,
  path: "$id",
  component: ChatPage,
  loader: ({ context: { queryClient }, params }) => quiet(queryClient.ensureQueryData(timelineQuery(params.id))),
});

const rooms = createRoute({
  getParentRoute: () => root,
  path: "/rooms",
  component: lazyRouteComponent(() => import("./routes/rooms.tsx"), "RoomsLayout"),
  loader: ({ context: { queryClient } }) => quiet(queryClient.ensureQueryData({ ...roomsQuery(), revalidateIfStale: true })),
});
const roomsIndex = createRoute({ getParentRoute: () => rooms, path: "/", component: lazyRouteComponent(() => import("./routes/rooms.tsx"), "RoomsIndex") });
const room = createRoute({ getParentRoute: () => rooms, path: "$team" });
const channel = createRoute({
  getParentRoute: () => room,
  path: "/",
  component: lazyRouteComponent(() => import("./routes/rooms.tsx"), "ChannelPage"),
  loader: ({ context: { queryClient }, params }) => quiet(queryClient.ensureQueryData({ ...threadsQuery(params.team), revalidateIfStale: true })),
});
const thread = createRoute({
  getParentRoute: () => room,
  path: "$id",
  component: lazyRouteComponent(() => import("./routes/rooms.tsx"), "ThreadPage"),
  loader: ({ context: { queryClient }, params }) => quiet(queryClient.ensureQueryData(timelineQuery(params.id))),
});

const agents = createRoute({
  getParentRoute: () => root,
  path: "/agents",
  component: lazyRouteComponent(() => import("./routes/agents.tsx"), "DirectoryPage"),
  loader: ({ context: { queryClient } }) => quiet(queryClient.ensureQueryData({ ...directoryQuery(), revalidateIfStale: true })),
});
const agent = createRoute({
  getParentRoute: () => root,
  path: "/agents/$id",
  component: lazyRouteComponent(() => import("./routes/agent.tsx"), "AgentPage"),
  loader: ({ context: { queryClient }, params }) => quiet(queryClient.ensureQueryData({ ...agentQuery(params.id), revalidateIfStale: true })),
});

const routeTree = root.addChildren([
  index,
  chats.addChildren([chatsIndex, chat]),
  rooms.addChildren([roomsIndex, room.addChildren([channel, thread])]),
  agents,
  agent,
]);

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    // Prefetch on hover and focus of a link; the query cache decides whether to fetch (its staleTime), not the router.
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    // A pending indicator only when a page takes longer than 300 ms (a first visit without cache, a slow chunk).
    defaultPendingMs: 300,
    defaultPendingComponent: PendingPage,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
