import { useState } from "react";
import { UserMinus } from "lucide-react";
import { personName, useIdentity } from "@/lib/hooks.ts";
import { useMemberChange } from "@/lib/queries.ts";
import type { Conversation, Person, Principal } from "@/lib/types.ts";
import { useApp } from "./app-context.tsx";
import { PeopleSearch } from "./people-picker.tsx";
import { AgentAvatar, Button, Dialog, ErrorNote, PersonAvatar } from "./ui.tsx";

/**
 * The members of a chat. A member adds people; a member removes self; the creator removes anyone. A change shows at
 * once (in this dialog, the conversation and the chat list) and goes back when the server refuses it.
 */
export function MembersDialog({
  conversation,
  canManage,
  onClose,
}: {
  conversation: Conversation;
  canManage: boolean;
  onClose: () => void;
}) {
  const me = useIdentity();
  const { agentName } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const iAmCreator = conversation.createdBy.principal === me.principal;
  const change = useMemberChange(conversation, me.principal);

  const run = async (principal: string, vars: { add?: Person; remove?: Principal }) => {
    setBusy(principal);
    setError(null);
    try {
      await change.mutateAsync(vars);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog title={`Members (${conversation.members.length})`} onClose={onClose}>
      <div className="space-y-4">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2.5 rounded-md px-2 py-1.5">
            <AgentAvatar name={agentName(conversation.agentId)} id={conversation.agentId} size="sm" />
            <span className="flex-1 text-[13px] font-medium">{agentName(conversation.agentId)}</span>
            <span className="text-[11px] text-fg-3">Agent</span>
          </div>
          {conversation.members.map((m) => {
            const isMe = m.principal === me.principal;
            const removable = canManage && (isMe || iAmCreator);
            return (
              <div key={m.principal} className="group flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-hover">
                <PersonAvatar name={personName(m)} id={m.principal} size="sm" />
                <span className="min-w-0 flex-1 truncate text-[13px]">
                  {personName(m)}
                  {isMe && <span className="text-fg-3"> (you)</span>}
                </span>
                {m.principal === conversation.createdBy.principal && <span className="text-[11px] text-fg-3">Creator</span>}
                {removable && (
                  <Button
                    variant="danger"
                    className="h-7 px-2 opacity-70 group-hover:opacity-100"
                    disabled={busy === m.principal}
                    onClick={() => void run(m.principal, { remove: m.principal })}
                    aria-label={isMe ? "Leave the chat" : `Remove ${personName(m)}`}
                  >
                    <UserMinus className="size-3.5" /> {isMe ? "Leave" : "Remove"}
                  </Button>
                )}
              </div>
            );
          })}
        </div>
        <ErrorNote error={error} />
        {canManage &&
          (adding ? (
            <div className="space-y-2 border-t border-line pt-3">
              <div className="text-[12px] font-semibold text-fg-2">Add people</div>
              <PeopleSearch
                exclude={conversation.members.map((m) => m.principal)}
                busy={busy}
                onPick={(p) => void run(p.principal, { add: p })}
              />
              <div className="text-[11px] text-fg-3">A new member must be able to invoke {agentName(conversation.agentId)}.</div>
            </div>
          ) : (
            <Button variant="primary" onClick={() => setAdding(true)} data-testid="add-people">Add people</Button>
          ))}
        {!canManage && <div className="text-[12px] text-fg-3">Only members can change the members of a chat.</div>}
      </div>
    </Dialog>
  );
}
