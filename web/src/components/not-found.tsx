import { Link } from "@tanstack/react-router";
import { SearchX } from "lucide-react";
import { Empty } from "./ui.tsx";

/** A path that the web app does not know (a wrong or an old link). */
export function NotFoundPage() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 bg-app" data-testid="not-found">
      <Empty icon={<SearchX className="size-7" />} title="This page does not exist">
        The link is wrong or old. Go to <Link to="/chats" className="text-accent-text hover:underline">your chats</Link>,{" "}
        <Link to="/rooms" className="text-accent-text hover:underline">the rooms</Link> or{" "}
        <Link to="/agents" className="text-accent-text hover:underline">the agents</Link>.
      </Empty>
    </div>
  );
}
