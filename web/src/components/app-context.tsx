import { createContext, useContext } from "react";
import type { AgentSummary } from "@/lib/types.ts";

export interface AppContextValue {
  /** The agents that this person may invoke (`GET /v1/agents`); null while it loads. */
  agents: AgentSummary[] | null;
  agentName: (id: string) => string;
  /** Open the new-chat dialog, with this agent and persona chosen. */
  openNewChat: (agentId?: string, persona?: string) => void;
}

export const AppContext = createContext<AppContextValue>({
  agents: null,
  agentName: (id) => id,
  openNewChat: () => {},
});

export function useApp(): AppContextValue {
  return useContext(AppContext);
}
