import { useState } from "react";
import { Send, X } from "lucide-react";
import { newRequestId } from "@/lib/api.ts";
import { personName, useIdentity } from "@/lib/hooks.ts";
import { useCreateChat } from "@/lib/queries.ts";
import type { Person } from "@/lib/types.ts";
import { chatPersonas } from "@/lib/types.ts";
import { useApp } from "./app-context.tsx";
import { PeopleSearch } from "./people-picker.tsx";
import { AgentAvatar, Button, Dialog, ErrorNote, Field, PersonAvatar, cx, inputClass } from "./ui.tsx";

/** A new chat: an agent (one that this person may invoke), optional members, and the first message. */
export function NewChatDialog({ initialAgentId, initialPersona, onClose, onCreated }: { initialAgentId?: string; initialPersona?: string; onClose: () => void; onCreated: (id: string) => void }) {
  const { agents } = useApp();
  const me = useIdentity();
  const [chosenAgentId, setAgentId] = useState<string | undefined>(initialAgentId ?? undefined);
  // With one agent there is nothing to choose: select it, so that "Start chat" works without a tap on the card.
  const agentId = chosenAgentId ?? (agents?.length === 1 ? agents[0]!.id : undefined);
  const [persona, setPersona] = useState(initialPersona ?? "");
  const [members, setMembers] = useState<Person[]>([]);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const createChat = useCreateChat();
  const busy = createChat.isPending || createChat.isSuccess;
  const [error, setError] = useState<string | null>(null);
  // One ID for this dialog: a retry after a network error does not make a second chat.
  const [requestId] = useState(newRequestId);
  const agent = agents?.find((a) => a.id === agentId);

  const submit = async () => {
    if (!agentId || !content.trim()) return;
    setError(null);
    try {
      // The new chat goes into the chat list of the cache (queries.ts, useCreateChat).
      const { conversation } = await createChat.mutateAsync({
        agentId,
        content: content.trim(),
        clientRequestId: requestId,
        ...(members.length ? { members: members.map((m) => m.principal) } : {}),
        ...(persona ? { persona } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
      });
      onCreated(conversation.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog
      title="New chat"
      wide
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          {!busy && (!agentId || !content.trim()) && (
            <span className="mr-auto text-[12px] text-fg-3" data-testid="create-chat-hint">
              {!agentId ? "Select an agent above" : "Write a message"}
            </span>
          )}
          <Button variant="primary" disabled={!agentId || !content.trim() || busy} onClick={submit} data-testid="create-chat">
            <Send className="size-3.5" /> {busy ? "Starting…" : "Start chat"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Agent">
          {agents === null ? (
            <div className="text-[13px] text-fg-3">Loading…</div>
          ) : agents.length === 0 ? (
            <div className="text-[13px] text-fg-3">You cannot invoke an agent. See the Agents directory.</div>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup">
              {agents.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  role="radio"
                  aria-label={a.displayName}
                  aria-checked={a.id === agentId}
                  onClick={() => { setAgentId(a.id); setPersona(""); }}
                  className={cx(
                    "flex items-start gap-2.5 rounded-lg p-2.5 text-left ring-1 transition-colors",
                    a.id === agentId ? "bg-accent-soft ring-2 ring-accent" : "ring-line hover:bg-hover",
                  )}
                >
                  <AgentAvatar name={a.displayName} id={a.id} />
                  <span className="min-w-0">
                    <span className="block text-[13px] font-semibold">{a.displayName}</span>
                    <span className="line-clamp-2 block text-[12px] text-fg-2">{a.description}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </Field>

        {chatPersonas(agent).length > 0 && (
          <Field label="Persona (optional)">
            <select className={inputClass} value={persona} onChange={(e) => setPersona(e.target.value)}>
              {/* No persona chosen: the server uses the agent's first persona. */}
              <option value="">Default ({chatPersonas(agent)[0]!.id})</option>
              {chatPersonas(agent).map((p) => (
                <option key={p.id} value={p.id}>{p.id}: {p.description}</option>
              ))}
            </select>
          </Field>
        )}

        <Field label="Members (optional)" hint="Each member must be able to invoke the agent. Without members it is a 1:1 chat with the agent.">
          {members.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {members.map((m) => (
                <span key={m.principal} className="inline-flex items-center gap-1.5 rounded-full bg-hover py-0.5 pl-0.5 pr-1.5 text-[12px] ring-1 ring-line">
                  <PersonAvatar name={personName(m)} id={m.principal} size="xs" />
                  {personName(m)}
                  <button type="button" aria-label={`Remove ${personName(m)}`} onClick={() => setMembers(members.filter((x) => x !== m))}>
                    <X className="size-3 text-fg-3 hover:text-fg" />
                  </button>
                </span>
              ))}
            </div>
          )}
          <PeopleSearch exclude={[...members.map((m) => m.principal), ...(me.principal ? [me.principal] : [])]} onPick={(p) => setMembers([...members, p])} />
        </Field>

        <Field label="Title (optional)">
          <input className={inputClass} placeholder={agent ? `Chat with ${agent.displayName}` : "A title"} value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>

        <Field label="Message">
          <textarea
            className={cx(inputClass, "min-h-20 resize-y")}
            placeholder="Ask the agent something"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); } }}
            data-testid="new-chat-message"
          />
        </Field>
        <ErrorNote error={error} />
      </div>
    </Dialog>
  );
}
