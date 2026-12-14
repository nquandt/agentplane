/**
 * The conversation store (decision AP-3: SQLite only). In deploy it is a local WAL file, replicated to Blob Storage by
 * Litestream; @agentplane/handoff uses a Blob lease to select one writer. No move to Postgres.
 *
 * One copy of each record: the store keeps the conversations, their members and actors, the people who signed in,
 * and references to Sand. It keeps no agent output and no message text of a chat; those are in Sand's transcript. An
 * input row is a receipt: it makes a retry of the same message give the first result, and it records who sent it and
 * when.
 *
 * The people's messages of a thread (0.6.0) are the exception: `thread_messages` keeps their text, because a message
 * that does not mention the agent never goes to Sand (src/mention.ts), and a message that mentions it goes to Sand
 * inside a prompt with the earlier messages. The thread shows the stored text.
 *
 * The schema changes are additive. A phase 1 database opens: the store adds the new columns and tables, and makes a
 * private phase 1 conversation a chat whose members are its actors.
 */
import { Database } from "bun:sqlite";

export type Visibility = "team" | "private";
export type ConversationKind = "chat" | "thread";
export type ConversationStatus = "idle" | "working" | "failed";

export interface Conversation {
  id: string;
  kind: ConversationKind;
  agentId: string;
  /** The agent's team; for a thread, its room. Empty for a phase 1 record until `fillTeams`. */
  team: string;
  persona: string | null;
  environment: string;
  visibility: Visibility;
  title: string;
  createdBy: string;
  createdAt: string;
  lastActivityAt: string;
  status: ConversationStatus;
  sandSandboxId: string;
  sandSessionId: string;
  /** The last Sand transcript seq that Agent Plane saw. */
  sandLastSeq: number;
  /** The members of a chat, the first one first. A thread has none. */
  members: string[];
  /** The principals that sent a message, the first one first. */
  actors: string[];
}

export interface InputReceipt {
  conversationId: string;
  actor: string;
  clientRequestId: string;
  sandPromptId: string;
  createdAt: string;
}

/**
 * A person's message in a thread (0.6.0). One that mentions the agent (`addressed`) starts a turn: its prompt has the
 * earlier messages that did not mention it (`contextOf` is the addressed message whose prompt carried them).
 */
export interface ThreadMessage {
  id: string;
  conversationId: string;
  actor: string;
  clientRequestId: string;
  content: string;
  createdAt: string;
  /** Its place among the transcript's seqs: the last transcript seq when it came, plus n/1e6 (`seqOf`). */
  seq: number;
  addressed: boolean;
  /** An addressed message: the Sand prompt, once Sand has it. */
  sandPromptId: string | null;
  /** A message that did not mention the agent: the addressed message whose prompt gave it to the agent. */
  contextOf: string | null;
}

export interface PersonRecord {
  principal: string;
  name: string | null;
  groups: string[];
  groupsOverage: boolean;
  roles: string[];
  lastSeen: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, persona TEXT, environment TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('team', 'private')), title TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, create_request_id TEXT NOT NULL,
  sand_sandbox_id TEXT NOT NULL, sand_session_id TEXT NOT NULL,
  UNIQUE (created_by, create_request_id)
);
CREATE INDEX IF NOT EXISTS conversations_agent ON conversations (agent_id, created_at);
CREATE TABLE IF NOT EXISTS conversation_actors (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), principal TEXT NOT NULL, first_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, principal)
);
CREATE TABLE IF NOT EXISTS inputs (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), actor TEXT NOT NULL, client_request_id TEXT NOT NULL,
  sand_prompt_id TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, actor, client_request_id)
);
CREATE INDEX IF NOT EXISTS inputs_prompt ON inputs (conversation_id, sand_prompt_id);
CREATE TABLE IF NOT EXISTS members (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), principal TEXT NOT NULL, added_by TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, principal)
);
CREATE INDEX IF NOT EXISTS members_principal ON members (principal);
CREATE TABLE IF NOT EXISTS people (
  principal TEXT PRIMARY KEY, name TEXT, groups_json TEXT NOT NULL DEFAULT '[]', groups_overage INTEGER NOT NULL DEFAULT 0,
  roles_json TEXT NOT NULL DEFAULT '[]', last_seen TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS item_times (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), item_id TEXT NOT NULL, first_seen TEXT NOT NULL,
  PRIMARY KEY (conversation_id, item_id)
);
CREATE TABLE IF NOT EXISTS item_ends (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), item_id TEXT NOT NULL, ended_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, item_id)
);
CREATE TABLE IF NOT EXISTS thread_messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations (id), actor TEXT NOT NULL,
  client_request_id TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL,
  seq_base INTEGER NOT NULL, seq_n INTEGER NOT NULL, addressed INTEGER NOT NULL, sand_prompt_id TEXT, context_of TEXT,
  UNIQUE (conversation_id, actor, client_request_id)
);
CREATE INDEX IF NOT EXISTS thread_messages_order ON thread_messages (conversation_id, seq_base, seq_n);
CREATE TABLE IF NOT EXISTS interrupts (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), sand_prompt_id TEXT NOT NULL, actor TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (conversation_id, sand_prompt_id)
);
`;

/** The columns that phase 1b added to `conversations`. */
const ADDED_COLUMNS: [string, string][] = [
  ["kind", "TEXT"],
  ["team", "TEXT NOT NULL DEFAULT ''"],
  ["last_activity_at", "TEXT"],
  ["status", "TEXT NOT NULL DEFAULT 'idle'"],
  ["sand_last_seq", "INTEGER NOT NULL DEFAULT 0"],
];

interface ConversationRow {
  id: string;
  kind: ConversationKind;
  agent_id: string;
  team: string;
  persona: string | null;
  environment: string;
  visibility: Visibility;
  title: string;
  created_by: string;
  created_at: string;
  last_activity_at: string;
  status: ConversationStatus;
  sand_sandbox_id: string;
  sand_session_id: string;
  sand_last_seq: number;
}

interface InputRow {
  conversation_id: string;
  actor: string;
  client_request_id: string;
  sand_prompt_id: string;
  created_at: string;
}

interface ThreadMessageRow {
  id: string;
  conversation_id: string;
  actor: string;
  client_request_id: string;
  content: string;
  created_at: string;
  seq_base: number;
  seq_n: number;
  addressed: number;
  sand_prompt_id: string | null;
  context_of: string | null;
}

/** The steps between two transcript seqs: n/1e6, thus a million messages before the next transcript item. */
const SEQ_STEPS = 1_000_000;
const seqOf = (base: number, n: number) => Number((base + Math.min(n, SEQ_STEPS - 1) / SEQ_STEPS).toFixed(6));

const threadMessage = (row: ThreadMessageRow): ThreadMessage => ({
  id: row.id,
  conversationId: row.conversation_id,
  actor: row.actor,
  clientRequestId: row.client_request_id,
  content: row.content,
  createdAt: row.created_at,
  seq: seqOf(row.seq_base, row.seq_n),
  addressed: row.addressed === 1,
  sandPromptId: row.sand_prompt_id,
  contextOf: row.context_of,
});

interface PersonRow {
  principal: string;
  name: string | null;
  groups_json: string;
  groups_overage: number;
  roles_json: string;
  last_seen: string;
}

const receipt = (row: InputRow): InputReceipt => ({
  conversationId: row.conversation_id,
  actor: row.actor,
  clientRequestId: row.client_request_id,
  sandPromptId: row.sand_prompt_id,
  createdAt: row.created_at,
});

const personOf = (row: PersonRow): PersonRecord => ({
  principal: row.principal,
  name: row.name,
  groups: JSON.parse(row.groups_json) as string[],
  groupsOverage: row.groups_overage === 1,
  roles: JSON.parse(row.roles_json) as string[],
  lastSeen: row.last_seen,
});

export interface StoreOptions {
  now?: () => Date;
  /** false for a database whose schema is initialized by the handoff writer. */
  initialize?: boolean;
}

export class ConversationStore {
  private readonly db: Database;
  private readonly ownsDb: boolean;
  private readonly now: () => Date;

  constructor(path: string | Database = ":memory:", options: StoreOptions | (() => Date) = {}) {
    const settings = typeof options === "function" ? { now: options } : options;
    this.now = settings.now ?? (() => new Date());
    this.ownsDb = typeof path === "string";
    if (typeof path === "string") {
      this.db = new Database(path, { create: true, strict: true });
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    } else {
      this.db = path;
    }
    if (settings.initialize !== false) {
      this.db.exec(SCHEMA);
      this.migrate();
    }
  }

  /** Additive: add the phase 1b columns, and give phase 1 records a kind, members and an activity time. */
  private migrate() {
    const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(conversations)").all().map((row) => row.name));
    this.db.transaction(() => {
      for (const [name, type] of ADDED_COLUMNS) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE conversations ADD COLUMN ${name} ${type}`);
      }
      this.db.exec("UPDATE conversations SET last_activity_at = created_at WHERE last_activity_at IS NULL");
      // A phase 1 private conversation is a chat; its actors are its members. A phase 1 team conversation is a thread.
      this.db.exec(`INSERT OR IGNORE INTO members (conversation_id, principal, added_by, added_at)
        SELECT a.conversation_id, a.principal, c.created_by, a.first_at FROM conversation_actors a
        JOIN conversations c ON c.id = a.conversation_id WHERE c.kind IS NULL AND c.visibility = 'private'`);
      this.db.exec("UPDATE conversations SET kind = CASE visibility WHEN 'private' THEN 'chat' ELSE 'thread' END WHERE kind IS NULL");
      this.db.exec("CREATE INDEX IF NOT EXISTS conversations_activity ON conversations (kind, team, last_activity_at)");
    })();
  }

  close() {
    if (this.ownsDb) this.db.close();
  }

  /** Give a team to the phase 1 records, from the registry. */
  fillTeams(teamOf: (agentId: string) => string | undefined) {
    const rows = this.db.query<{ agent_id: string }, []>("SELECT DISTINCT agent_id FROM conversations WHERE team = ''").all();
    for (const { agent_id } of rows) {
      const team = teamOf(agent_id);
      if (team) this.db.query("UPDATE conversations SET team = ? WHERE agent_id = ? AND team = ''").run(team, agent_id);
    }
  }

  private principals(table: "conversation_actors" | "members", id: string): string[] {
    const order = table === "members" ? "added_at" : "first_at";
    return this.db
      .query<{ principal: string }, [string]>(`SELECT principal FROM ${table} WHERE conversation_id = ? ORDER BY ${order}, rowid`)
      .all(id)
      .map((row) => row.principal);
  }

  private view(row: ConversationRow): Conversation {
    return {
      id: row.id,
      kind: row.kind,
      agentId: row.agent_id,
      team: row.team,
      persona: row.persona,
      environment: row.environment,
      visibility: row.visibility,
      title: row.title,
      createdBy: row.created_by,
      createdAt: row.created_at,
      lastActivityAt: row.last_activity_at,
      status: row.status,
      sandSandboxId: row.sand_sandbox_id,
      sandSessionId: row.sand_session_id,
      sandLastSeq: row.sand_last_seq,
      members: this.principals("members", row.id),
      actors: this.principals("conversation_actors", row.id),
    };
  }

  /** The conversation that this creator made with this request ID, if any. */
  findCreated(createdBy: string, clientRequestId: string): Conversation | null {
    const row = this.db
      .query<ConversationRow, [string, string]>("SELECT * FROM conversations WHERE created_by = ? AND create_request_id = ?")
      .get(createdBy, clientRequestId);
    return row ? this.view(row) : null;
  }

  /** Make a conversation. The creator is its first actor and, in a chat, its first member. */
  create(
    input: Pick<Conversation, "agentId" | "persona" | "environment" | "visibility" | "title" | "createdBy" | "sandSandboxId" | "sandSessionId"> & {
      clientRequestId: string;
      kind?: ConversationKind;
      team?: string;
      /** More members of a chat, after the creator. */
      members?: string[];
    },
  ): Conversation {
    const id = `cnv_${crypto.randomUUID().replaceAll("-", "")}`;
    const at = this.now().toISOString();
    const kind = input.kind ?? (input.visibility === "private" ? "chat" : "thread");
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO conversations (id, kind, agent_id, team, persona, environment, visibility, title, created_by, created_at,
             last_activity_at, status, create_request_id, sand_sandbox_id, sand_session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'working', ?, ?, ?)`,
        )
        .run(id, kind, input.agentId, input.team ?? "", input.persona, input.environment, input.visibility, input.title, input.createdBy, at, at, input.clientRequestId, input.sandSandboxId, input.sandSessionId);
      this.db.query("INSERT INTO conversation_actors (conversation_id, principal, first_at) VALUES (?, ?, ?)").run(id, input.createdBy, at);
      if (kind === "chat") {
        for (const principal of [input.createdBy, ...(input.members ?? [])]) {
          this.db.query("INSERT OR IGNORE INTO members (conversation_id, principal, added_by, added_at) VALUES (?, ?, ?, ?)").run(id, principal, input.createdBy, at);
        }
      }
    })();
    return this.get(id)!;
  }

  get(id: string): Conversation | null {
    const row = this.db.query<ConversationRow, [string]>("SELECT * FROM conversations WHERE id = ?").get(id);
    return row ? this.view(row) : null;
  }

  /** All conversations, newest first. The caller filters by access. */
  list(agentId?: string): Conversation[] {
    const rows = agentId
      ? this.db.query<ConversationRow, [string]>("SELECT * FROM conversations WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC").all(agentId)
      : this.db.query<ConversationRow, []>("SELECT * FROM conversations ORDER BY created_at DESC, rowid DESC").all();
    return rows.map((row) => this.view(row));
  }

  /** The chats where this principal is a member, newest activity first. */
  chatsOf(principal: string): Conversation[] {
    return this.db
      .query<ConversationRow, [string]>(
        `SELECT c.* FROM conversations c JOIN members m ON m.conversation_id = c.id
         WHERE c.kind = 'chat' AND m.principal = ? ORDER BY c.last_activity_at DESC, c.rowid DESC`,
      )
      .all(principal)
      .map((row) => this.view(row));
  }

  /** The threads of a room, newest activity first. The caller filters by access. */
  threadsOf(team: string): Conversation[] {
    return this.db
      .query<ConversationRow, [string]>("SELECT * FROM conversations WHERE kind = 'thread' AND team = ? ORDER BY last_activity_at DESC, rowid DESC")
      .all(team)
      .map((row) => this.view(row));
  }

  addMember(conversationId: string, principal: string, addedBy: string): Conversation {
    this.db
      .query("INSERT OR IGNORE INTO members (conversation_id, principal, added_by, added_at) VALUES (?, ?, ?, ?)")
      .run(conversationId, principal, addedBy, this.now().toISOString());
    return this.get(conversationId)!;
  }

  removeMember(conversationId: string, principal: string): Conversation {
    this.db.query("DELETE FROM members WHERE conversation_id = ? AND principal = ?").run(conversationId, principal);
    return this.get(conversationId)!;
  }

  /**
   * True when a conversation is working with activity in the last `withinMs`: a turn that runs (wake.ts). The status
   * is the last one that Agent Plane read from Sand, so a turn that ended unread counts until `withinMs` ends.
   */
  hasRunningTurn(withinMs: number): boolean {
    const since = new Date(this.now().getTime() - withinMs).toISOString();
    return this.db.query<{ n: number }, [string]>("SELECT 1 AS n FROM conversations WHERE status = 'working' AND last_activity_at >= ? LIMIT 1").get(since) !== null;
  }

  /** The state of the agent's turn, and the last transcript seq. A new seq is new activity. */
  setState(conversationId: string, state: { status: ConversationStatus; sandLastSeq?: number }) {
    const current = this.get(conversationId);
    if (!current) return;
    const seq = state.sandLastSeq ?? current.sandLastSeq;
    const active = seq > current.sandLastSeq;
    this.db
      .query("UPDATE conversations SET status = ?, sand_last_seq = MAX(sand_last_seq, ?), last_activity_at = CASE WHEN ? THEN ? ELSE last_activity_at END WHERE id = ?")
      .run(state.status, seq, active ? 1 : 0, this.now().toISOString(), conversationId);
  }

  findInput(conversationId: string, actor: string, clientRequestId: string): InputReceipt | null {
    const row = this.db
      .query<InputRow, [string, string, string]>("SELECT * FROM inputs WHERE conversation_id = ? AND actor = ? AND client_request_id = ?")
      .get(conversationId, actor, clientRequestId);
    return row ? receipt(row) : null;
  }

  /** The receipts of a conversation by Sand prompt ID. */
  inputsByPrompt(conversationId: string): Map<string, InputReceipt> {
    const rows = this.db.query<InputRow, [string]>("SELECT * FROM inputs WHERE conversation_id = ?").all(conversationId);
    return new Map(rows.map((row) => [row.sand_prompt_id, receipt(row)]));
  }

  /** Record a message and its actor; the conversation is working and has new activity. A second record keeps the first. */
  recordInput(input: Omit<InputReceipt, "createdAt">): InputReceipt {
    const at = this.now().toISOString();
    this.db.transaction(() => {
      this.db
        .query("INSERT INTO inputs (conversation_id, actor, client_request_id, sand_prompt_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
        .run(input.conversationId, input.actor, input.clientRequestId, input.sandPromptId, at);
      this.db
        .query("INSERT INTO conversation_actors (conversation_id, principal, first_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
        .run(input.conversationId, input.actor, at);
      this.db.query("UPDATE conversations SET status = 'working', last_activity_at = ? WHERE id = ?").run(at, input.conversationId);
    })();
    return this.findInput(input.conversationId, input.actor, input.clientRequestId)!;
  }

  /** The time now, by the clock of the store (ISO 8601). */
  timestamp(): string {
    return this.now().toISOString();
  }

  /** The time when Agent Plane first saw each transcript item (Sand's items have no time). No text. */
  firstSeen(conversationId: string, itemIds: readonly string[], at = this.now().toISOString()): Map<string, string> {
    const out = new Map<string, string>();
    this.db.transaction(() => {
      for (const id of itemIds) {
        this.db.query("INSERT OR IGNORE INTO item_times (conversation_id, item_id, first_seen) VALUES (?, ?, ?)").run(conversationId, id, at);
        const row = this.db.query<{ first_seen: string }, [string, string]>("SELECT first_seen FROM item_times WHERE conversation_id = ? AND item_id = ?").get(conversationId, id);
        out.set(id, row?.first_seen ?? at);
      }
    })();
    return out;
  }

  /** The time when Agent Plane first saw each of these items end (a tool call that completed or failed). No text. */
  endedAt(conversationId: string, itemIds: readonly string[], at = this.now().toISOString()): Map<string, string> {
    const out = new Map<string, string>();
    this.db.transaction(() => {
      for (const id of itemIds) {
        this.db.query("INSERT OR IGNORE INTO item_ends (conversation_id, item_id, ended_at) VALUES (?, ?, ?)").run(conversationId, id, at);
        const row = this.db.query<{ ended_at: string }, [string, string]>("SELECT ended_at FROM item_ends WHERE conversation_id = ? AND item_id = ?").get(conversationId, id);
        out.set(id, row?.ended_at ?? at);
      }
    })();
    return out;
  }

  /** Record that a member stopped the turn of a prompt. The first record of a prompt stays. */
  recordInterrupt(conversationId: string, sandPromptId: string, actor: string): void {
    this.db
      .query("INSERT OR IGNORE INTO interrupts (conversation_id, sand_prompt_id, actor, created_at) VALUES (?, ?, ?, ?)")
      .run(conversationId, sandPromptId, actor, this.now().toISOString());
  }

  /** The prompts whose turn a member stopped, by Sand prompt ID: who stopped it. */
  interrupts(conversationId: string): Map<string, string> {
    const rows = this.db
      .query<{ sand_prompt_id: string; actor: string }, [string]>("SELECT sand_prompt_id, actor FROM interrupts WHERE conversation_id = ?")
      .all(conversationId);
    return new Map(rows.map((row) => [row.sand_prompt_id, row.actor]));
  }

  // ------------------------------------------------------------------ thread messages

  findThreadMessage(conversationId: string, actor: string, clientRequestId: string): ThreadMessage | null {
    const row = this.db
      .query<ThreadMessageRow, [string, string, string]>("SELECT * FROM thread_messages WHERE conversation_id = ? AND actor = ? AND client_request_id = ?")
      .get(conversationId, actor, clientRequestId);
    return row ? threadMessage(row) : null;
  }

  /** The people's messages of a thread with seq > `after`, in order. */
  threadMessages(conversationId: string, after = -1): ThreadMessage[] {
    return this.db
      .query<ThreadMessageRow, [string]>("SELECT * FROM thread_messages WHERE conversation_id = ? ORDER BY seq_base, seq_n")
      .all(conversationId)
      .map(threadMessage)
      .filter((message) => message.seq > after);
  }

  /** The messages that the prompt of this addressed message carries, in order. */
  contextOf(conversationId: string, addressedId: string): ThreadMessage[] {
    return this.db
      .query<ThreadMessageRow, [string, string]>("SELECT * FROM thread_messages WHERE conversation_id = ? AND context_of = ? ORDER BY seq_base, seq_n")
      .all(conversationId, addressedId)
      .map(threadMessage);
  }

  /**
   * Store a person's message of a thread, after every message and transcript item that Agent Plane knows (the seq).
   * An addressed message takes the messages that did not mention the agent and that no prompt carried yet: its prompt
   * carries them. The person is an actor; the conversation has new activity. A second record keeps the first.
   */
  addThreadMessage(input: { conversationId: string; actor: string; clientRequestId: string; content: string; addressed: boolean }): ThreadMessage {
    const at = this.now().toISOString();
    this.db.transaction(() => {
      const conversation = this.db.query<{ sand_last_seq: number }, [string]>("SELECT sand_last_seq FROM conversations WHERE id = ?").get(input.conversationId);
      if (!conversation) throw new Error(`no conversation ${input.conversationId}`);
      const last = this.db
        .query<{ seq_base: number; seq_n: number }, [string]>("SELECT seq_base, seq_n FROM thread_messages WHERE conversation_id = ? ORDER BY seq_base DESC, seq_n DESC LIMIT 1")
        .get(input.conversationId);
      const base = Math.max(conversation.sand_last_seq, last?.seq_base ?? 0);
      const n = last && last.seq_base === base ? last.seq_n + 1 : 1;
      const id = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
      const inserted = this.db
        .query(
          `INSERT INTO thread_messages (id, conversation_id, actor, client_request_id, content, created_at, seq_base, seq_n, addressed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(id, input.conversationId, input.actor, input.clientRequestId, input.content, at, base, n, input.addressed ? 1 : 0);
      if (inserted.changes === 0) return;
      if (input.addressed) {
        this.db
          .query("UPDATE thread_messages SET context_of = ? WHERE conversation_id = ? AND addressed = 0 AND context_of IS NULL AND id != ?")
          .run(id, input.conversationId, id);
      }
      this.db
        .query("INSERT INTO conversation_actors (conversation_id, principal, first_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
        .run(input.conversationId, input.actor, at);
      this.db.query("UPDATE conversations SET last_activity_at = ? WHERE id = ?").run(at, input.conversationId);
    })();
    return this.findThreadMessage(input.conversationId, input.actor, input.clientRequestId)!;
  }

  /** Sand took the prompt of an addressed message. */
  setThreadPrompt(conversationId: string, id: string, sandPromptId: string) {
    this.db.query("UPDATE thread_messages SET sand_prompt_id = ? WHERE conversation_id = ? AND id = ?").run(sandPromptId, conversationId, id);
  }

  /** Sand refused the prompt of an addressed message: forget it, and give its context back to the next prompt. */
  dropThreadMessage(conversationId: string, id: string) {
    this.db.transaction(() => {
      this.db.query("UPDATE thread_messages SET context_of = NULL WHERE conversation_id = ? AND context_of = ?").run(conversationId, id);
      this.db.query("DELETE FROM thread_messages WHERE conversation_id = ? AND id = ? AND sand_prompt_id IS NULL").run(conversationId, id);
    })();
  }

  // ------------------------------------------------------------------ people

  /** Record a sign-in: the name, groups and roles from the token. A null name keeps the name that is known. */
  touchPerson(person: { principal: string; name: string | null; groups: string[]; groupsOverage: boolean; roles: string[] }) {
    this.db
      .query(
        `INSERT INTO people (principal, name, groups_json, groups_overage, roles_json, last_seen) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (principal) DO UPDATE SET name = COALESCE(excluded.name, people.name), groups_json = excluded.groups_json,
           groups_overage = excluded.groups_overage, roles_json = excluded.roles_json, last_seen = excluded.last_seen`,
      )
      .run(person.principal, person.name, JSON.stringify(person.groups), person.groupsOverage ? 1 : 0, JSON.stringify(person.roles), this.now().toISOString());
  }

  person(principal: string): PersonRecord | null {
    const row = this.db.query<PersonRow, [string]>("SELECT * FROM people WHERE principal = ?").get(principal);
    return row ? personOf(row) : null;
  }

  /** The names of these principals (null when not known). */
  names(principals: Iterable<string>): Map<string, string | null> {
    const out = new Map<string, string | null>();
    for (const principal of principals) {
      if (out.has(principal)) continue;
      out.set(principal, this.db.query<{ name: string | null }, [string]>("SELECT name FROM people WHERE principal = ?").get(principal)?.name ?? null);
    }
    return out;
  }

  /** The people who signed in, by name; `q` matches a part of the name or the principal. */
  people(q = "", limit = 50): PersonRecord[] {
    const pattern = `%${q.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    return this.db
      .query<PersonRow, [string, string, number]>(
        `SELECT * FROM people WHERE lower(COALESCE(name, '')) LIKE ? ESCAPE '\\' OR principal LIKE ? ESCAPE '\\'
         ORDER BY name IS NULL, lower(name), principal LIMIT ?`,
      )
      .all(pattern, pattern, limit)
      .map(personOf);
  }
}
