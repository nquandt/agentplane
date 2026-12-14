import { createRootRoute, createRoute, createRouter, redirect } from "@tanstack/react-router";
import { NotFoundPage } from "@/components/not-found.tsx";
import { Shell } from "@/components/shell.tsx";
import { AgentPage } from "./routes/agent.tsx";
import { DirectoryPage } from "./routes/agents.tsx";
import { ChatPage, ChatsIndex, ChatsLayout } from "./routes/chats.tsx";
import { ChannelPage, RoomsIndex, RoomsLayout, ThreadPage } from "./routes/rooms.tsx";

const root = createRootRoute({ component: Shell, notFoundComponent: NotFoundPage });
const index = createRoute({ getParentRoute: () => root, path: "/", beforeLoad: () => { throw redirect({ to: "/chats" }); } });

const chats = createRoute({ getParentRoute: () => root, path: "/chats", component: ChatsLayout });
const chatsIndex = createRoute({ getParentRoute: () => chats, path: "/", component: ChatsIndex });
const chat = createRoute({ getParentRoute: () => chats, path: "$id", component: ChatPage });

const rooms = createRoute({ getParentRoute: () => root, path: "/rooms", component: RoomsLayout });
const roomsIndex = createRoute({ getParentRoute: () => rooms, path: "/", component: RoomsIndex });
const room = createRoute({ getParentRoute: () => rooms, path: "$team" });
const channel = createRoute({ getParentRoute: () => room, path: "/", component: ChannelPage });
const thread = createRoute({ getParentRoute: () => room, path: "$id", component: ThreadPage });

const agents = createRoute({ getParentRoute: () => root, path: "/agents", component: DirectoryPage });
const agent = createRoute({ getParentRoute: () => root, path: "/agents/$id", component: AgentPage });

export const router = createRouter({
  routeTree: root.addChildren([
    index,
    chats.addChildren([chatsIndex, chat]),
    rooms.addChildren([roomsIndex, room.addChildren([channel, thread])]),
    agents,
    agent,
  ]),
  defaultPreload: false,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
