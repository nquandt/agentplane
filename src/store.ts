/**
 * The conversation store (decision AP-3: SQLite only), on a `Db` (src/db.ts): either a local WAL file, replicated to
 * Blob Storage by Litestream, where @agentplane/handoff uses a Blob lease to select one writer; or a remote SQLite
 * database over Hrana (sqliteless, AGENTPLANE_DB_URL). No move to Postgres.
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
 * The schema is in src/schema.ts.
 */
import { openSqliteFile, SqliteDb, type Db, type Statement } from "./db.ts";
import { migrateSqlite } from "./schema.ts";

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
}

/**
 * A conversation row with its members and actors (JSON arrays, the first one first): one query for a conversation or
 * a list of them, not one more query for each.
 */
const CONVERSATION_SELECT = `SELECT c.*,
  (SELECT json_group_array(principal) FROM (SELECT principal FROM members WHERE conversation_id = c.id ORDER BY added_at, rowid)) AS members_json,
  (SELECT json_group_array(principal) FROM (SELECT principal FROM conversation_actors WHERE conversation_id = c.id ORDER BY first_at, rowid)) AS actors_json
  FROM conversations c`;

type ConversationJoinRow = ConversationRow & { members_json: string; actors_json: string };

const view = (row: ConversationJoinRow): Conversation => ({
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
  members: JSON.parse(row.members_json) as string[],
  actors: JSON.parse(row.actors_json) as string[],
});

/** A sign-in with the same data in this time is not written again (touchPerson). */
const PERSON_TOUCH_MS = 60_000;

export class ConversationStore {
  readonly db: Db;
  private readonly ownsDb: boolean;
  private readonly now: () => Date;
  /** The last sign-in that this process wrote, per principal: its data and when (touchPerson). */
  private readonly touched = new Map<string, { data: string; at: number }>();

  /**
   * A SQLite file (or ":memory:", the default, for a test), opened and migrated here; or a `Db` whose schema is
   * ready (`migrate` in src/schema.ts), shared with the run store.
   */
  constructor(source: string | Db = ":memory:", options: StoreOptions | (() => Date) = {}) {
    const settings = typeof options === "function" ? { now: options } : options;
    this.now = settings.now ?? (() => new Date());
    this.ownsDb = typeof source === "string";
    if (typeof source === "string") {
      const sqlite = openSqliteFile(source);
      migrateSqlite(sqlite);
      this.db = SqliteDb.of(sqlite);
    } else {
      this.db = source;
    }
  }

  async close() {
    if (this.ownsDb) await this.db.close();
  }

  /** Give a team to the phase 1 records, from the registry. */
  async fillTeams(teamOf: (agentId: string) => string | undefined) {
    const rows = await this.db.all<{ agent_id: string }>("SELECT DISTINCT agent_id FROM conversations WHERE team = ''");
    const statements: Statement[] = [];
    for (const { agent_id } of rows) {
      const team = teamOf(agent_id);
      if (team) statements.push({ sql: "UPDATE conversations SET team = ? WHERE agent_id = ? AND team = ''", params: [team, agent_id] });
    }
    await this.db.batch(statements);
  }

  /** The conversation that this creator made with this request ID, if any. */
  async findCreated(createdBy: string, clientRequestId: string): Promise<Conversation | null> {
    const row = await this.db.get<ConversationJoinRow>(`${CONVERSATION_SELECT} WHERE c.created_by = ? AND c.create_request_id = ?`, createdBy, clientRequestId);
    return row ? view(row) : null;
  }

  /** Make a conversation. The creator is its first actor and, in a chat, its first member. */
  async create(
    input: Pick<Conversation, "agentId" | "persona" | "environment" | "visibility" | "title" | "createdBy" | "sandSandboxId" | "sandSessionId"> & {
      clientRequestId: string;
      kind?: ConversationKind;
      team?: string;
      /** More members of a chat, after the creator. */
      members?: string[];
    },
  ): Promise<Conversation> {
    const id = `cnv_${crypto.randomUUID().replaceAll("-", "")}`;
    const at = this.now().toISOString();
    const kind = input.kind ?? (input.visibility === "private" ? "chat" : "thread");
    const statements: Statement[] = [
      {
        sql: `INSERT INTO conversations (id, kind, agent_id, team, persona, environment, visibility, title, created_by, created_at,
             last_activity_at, status, create_request_id, sand_sandbox_id, sand_session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'working', ?, ?, ?)`,
        params: [id, kind, input.agentId, input.team ?? "", input.persona, input.environment, input.visibility, input.title, input.createdBy, at, at, input.clientRequestId, input.sandSandboxId, input.sandSessionId],
      },
      { sql: "INSERT INTO conversation_actors (conversation_id, principal, first_at) VALUES (?, ?, ?)", params: [id, input.createdBy, at] },
    ];
    if (kind === "chat") {
      for (const principal of [input.createdBy, ...(input.members ?? [])]) {
        statements.push({ sql: "INSERT OR IGNORE INTO members (conversation_id, principal, added_by, added_at) VALUES (?, ?, ?, ?)", params: [id, principal, input.createdBy, at] });
      }
    }
    await this.db.batch(statements);
    return (await this.get(id))!;
  }

  async get(id: string): Promise<Conversation | null> {
    const row = await this.db.get<ConversationJoinRow>(`${CONVERSATION_SELECT} WHERE c.id = ?`, id);
    return row ? view(row) : null;
  }

  /** All conversations, newest first. The caller filters by access. */
  async list(agentId?: string): Promise<Conversation[]> {
    const rows = agentId
      ? await this.db.all<ConversationJoinRow>(`${CONVERSATION_SELECT} WHERE c.agent_id = ? ORDER BY c.created_at DESC, c.rowid DESC`, agentId)
      : await this.db.all<ConversationJoinRow>(`${CONVERSATION_SELECT} ORDER BY c.created_at DESC, c.rowid DESC`);
    return rows.map(view);
  }

  /** The chats where this principal is a member, newest activity first. */
  async chatsOf(principal: string): Promise<Conversation[]> {
    const rows = await this.db.all<ConversationJoinRow>(
      `${CONVERSATION_SELECT} WHERE c.kind = 'chat' AND c.id IN (SELECT conversation_id FROM members WHERE principal = ?)
       ORDER BY c.last_activity_at DESC, c.rowid DESC`,
      principal,
    );
    return rows.map(view);
  }

  /** The threads of a room, newest activity first. The caller filters by access. */
  async threadsOf(team: string): Promise<Conversation[]> {
    const rows = await this.db.all<ConversationJoinRow>(`${CONVERSATION_SELECT} WHERE c.kind = 'thread' AND c.team = ? ORDER BY c.last_activity_at DESC, c.rowid DESC`, team);
    return rows.map(view);
  }

  async addMember(conversationId: string, principal: string, addedBy: string): Promise<Conversation> {
    await this.db.run("INSERT OR IGNORE INTO members (conversation_id, principal, added_by, added_at) VALUES (?, ?, ?, ?)", conversationId, principal, addedBy, this.now().toISOString());
    return (await this.get(conversationId))!;
  }

  async removeMember(conversationId: string, principal: string): Promise<Conversation> {
    await this.db.run("DELETE FROM members WHERE conversation_id = ? AND principal = ?", conversationId, principal);
    return (await this.get(conversationId))!;
  }

  /**
   * True when a conversation is working with activity in the last `withinMs`: a turn that runs (wake.ts). The status
   * is the last one that Agent Plane read from Sand, so a turn that ended unread counts until `withinMs` ends.
   */
  async hasRunningTurn(withinMs: number): Promise<boolean> {
    const since = new Date(this.now().getTime() - withinMs).toISOString();
    return (await this.db.get("SELECT 1 AS n FROM conversations WHERE status = 'working' AND last_activity_at >= ? LIMIT 1", since)) !== null;
  }

  /** The state of the agent's turn, and the last transcript seq. A new seq is new activity. One statement. */
  async setState(conversationId: string, state: { status: ConversationStatus; sandLastSeq?: number }) {
    const seq = state.sandLastSeq ?? null;
    await this.db.run(
      `UPDATE conversations SET status = ?,
         last_activity_at = CASE WHEN COALESCE(?, sand_last_seq) > sand_last_seq THEN ? ELSE last_activity_at END,
         sand_last_seq = MAX(sand_last_seq, COALESCE(?, sand_last_seq))
       WHERE id = ?`,
      state.status, seq, this.now().toISOString(), seq, conversationId,
    );
  }

  async findInput(conversationId: string, actor: string, clientRequestId: string): Promise<InputReceipt | null> {
    const row = await this.db.get<InputRow>("SELECT * FROM inputs WHERE conversation_id = ? AND actor = ? AND client_request_id = ?", conversationId, actor, clientRequestId);
    return row ? receipt(row) : null;
  }

  /** The receipts of a conversation by Sand prompt ID. */
  async inputsByPrompt(conversationId: string): Promise<Map<string, InputReceipt>> {
    const rows = await this.db.all<InputRow>("SELECT * FROM inputs WHERE conversation_id = ?", conversationId);
    return new Map(rows.map((row) => [row.sand_prompt_id, receipt(row)]));
  }

  /** Record a message and its actor; the conversation is working and has new activity. A second record keeps the first. */
  async recordInput(input: Omit<InputReceipt, "createdAt">): Promise<InputReceipt> {
    const at = this.now().toISOString();
    await this.db.batch([
      {
        sql: "INSERT INTO inputs (conversation_id, actor, client_request_id, sand_prompt_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        params: [input.conversationId, input.actor, input.clientRequestId, input.sandPromptId, at],
      },
      { sql: "INSERT INTO conversation_actors (conversation_id, principal, first_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", params: [input.conversationId, input.actor, at] },
      { sql: "UPDATE conversations SET status = 'working', last_activity_at = ? WHERE id = ?", params: [at, input.conversationId] },
    ]);
    return (await this.findInput(input.conversationId, input.actor, input.clientRequestId))!;
  }

  /** The time now, by the clock of the store (ISO 8601). */
  timestamp(): string {
    return this.now().toISOString();
  }

  /** The time when Agent Plane first saw each transcript item (Sand's items have no time). No text. */
  firstSeen(conversationId: string, itemIds: readonly string[], at = this.now().toISOString()): Promise<Map<string, string>> {
    return this.itemTimes("item_times", "first_seen", conversationId, itemIds, at);
  }

  /** The time when Agent Plane first saw each of these items end (a tool call that completed or failed). No text. */
  endedAt(conversationId: string, itemIds: readonly string[], at = this.now().toISOString()): Promise<Map<string, string>> {
    return this.itemTimes("item_ends", "ended_at", conversationId, itemIds, at);
  }

  /**
   * The first time of each item; an item with none gets `at`. One read when every item has its time (a poll that
   * sees nothing new); else one write for the new ones and a read of them (a second writer may have been first).
   */
  private async itemTimes(table: "item_times" | "item_ends", column: "first_seen" | "ended_at", conversationId: string, itemIds: readonly string[], at: string) {
    const out = new Map<string, string>();
    if (itemIds.length === 0) return out;
    const read = (ids: readonly string[]) =>
      this.db.all<{ item_id: string; time: string }>(
        `SELECT item_id, ${column} AS time FROM ${table} WHERE conversation_id = ? AND item_id IN (SELECT value FROM json_each(?))`,
        conversationId, JSON.stringify(ids),
      );
    for (const row of await read(itemIds)) out.set(row.item_id, row.time);
    const missing = [...new Set(itemIds.filter((id) => !out.has(id)))];
    if (missing.length > 0) {
      await this.db.run(`INSERT OR IGNORE INTO ${table} (conversation_id, item_id, ${column}) SELECT ?, value, ? FROM json_each(?)`, conversationId, at, JSON.stringify(missing));
      for (const row of await read(missing)) out.set(row.item_id, row.time);
    }
    return new Map(itemIds.map((id) => [id, out.get(id) ?? at]));
  }

  /** Record that a member stopped the turn of a prompt. The first record of a prompt stays. */
  async recordInterrupt(conversationId: string, sandPromptId: string, actor: string): Promise<void> {
    await this.db.run("INSERT OR IGNORE INTO interrupts (conversation_id, sand_prompt_id, actor, created_at) VALUES (?, ?, ?, ?)", conversationId, sandPromptId, actor, this.now().toISOString());
  }

  /** The prompts whose turn a member stopped, by Sand prompt ID: who stopped it. */
  async interrupts(conversationId: string): Promise<Map<string, string>> {
    const rows = await this.db.all<{ sand_prompt_id: string; actor: string }>("SELECT sand_prompt_id, actor FROM interrupts WHERE conversation_id = ?", conversationId);
    return new Map(rows.map((row) => [row.sand_prompt_id, row.actor]));
  }

  /**
   * What the transcript of a conversation needs from the store, in one read (one round trip on the remote store): the
   * receipts by Sand prompt ID, the interrupts, and the people's messages of a thread with seq > `after`.
   */
  async transcriptState(conversationId: string, after = -1): Promise<{ inputs: Map<string, InputReceipt>; interrupts: Map<string, string>; threadMessages: ThreadMessage[] }> {
    const [inputs, interrupts, messages] = await this.db.reads([
      { sql: "SELECT * FROM inputs WHERE conversation_id = ?", params: [conversationId] },
      { sql: "SELECT sand_prompt_id, actor FROM interrupts WHERE conversation_id = ?", params: [conversationId] },
      { sql: "SELECT * FROM thread_messages WHERE conversation_id = ? ORDER BY seq_base, seq_n", params: [conversationId] },
    ]);
    return {
      inputs: new Map((inputs as unknown as InputRow[]).map((row) => [row.sand_prompt_id, receipt(row)])),
      interrupts: new Map((interrupts as { sand_prompt_id: string; actor: string }[]).map((row) => [row.sand_prompt_id, row.actor])),
      threadMessages: (messages as unknown as ThreadMessageRow[]).map(threadMessage).filter((message) => message.seq > after),
    };
  }

  // ------------------------------------------------------------------ thread messages

  async findThreadMessage(conversationId: string, actor: string, clientRequestId: string): Promise<ThreadMessage | null> {
    const row = await this.db.get<ThreadMessageRow>("SELECT * FROM thread_messages WHERE conversation_id = ? AND actor = ? AND client_request_id = ?", conversationId, actor, clientRequestId);
    return row ? threadMessage(row) : null;
  }

  /** The people's messages of a thread with seq > `after`, in order. */
  async threadMessages(conversationId: string, after = -1): Promise<ThreadMessage[]> {
    const rows = await this.db.all<ThreadMessageRow>("SELECT * FROM thread_messages WHERE conversation_id = ? ORDER BY seq_base, seq_n", conversationId);
    return rows.map(threadMessage).filter((message) => message.seq > after);
  }

  /** The messages that the prompt of this addressed message carries, in order. */
  async contextOf(conversationId: string, addressedId: string): Promise<ThreadMessage[]> {
    const rows = await this.db.all<ThreadMessageRow>("SELECT * FROM thread_messages WHERE conversation_id = ? AND context_of = ? ORDER BY seq_base, seq_n", conversationId, addressedId);
    return rows.map(threadMessage);
  }

  /**
   * Store a person's message of a thread, after every message and transcript item that Agent Plane knows (the seq).
   * An addressed message takes the messages that did not mention the agent and that no prompt carried yet: its prompt
   * carries them. The person is an actor; the conversation has new activity. A second record keeps the first.
   *
   * One batch (one transaction): the insert computes the seq in SQL, and the later statements run only if the insert
   * made the row (its new ID exists), thus a retry of the same message changes nothing.
   */
  async addThreadMessage(input: { conversationId: string; actor: string; clientRequestId: string; content: string; addressed: boolean }): Promise<ThreadMessage> {
    const at = this.now().toISOString();
    const id = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
    const inserted = "EXISTS (SELECT 1 FROM thread_messages WHERE id = ?)";
    const statements: Statement[] = [
      {
        // The seq: base = the later of the last transcript seq and the last message's base; n = 1 after that message.
        sql: `INSERT INTO thread_messages (id, conversation_id, actor, client_request_id, content, created_at, seq_base, seq_n, addressed)
           SELECT ?, x.id, ?, ?, ?, ?, x.base,
             COALESCE((SELECT MAX(t.seq_n) FROM thread_messages t WHERE t.conversation_id = x.id AND t.seq_base = x.base), 0) + 1, ?
           FROM (SELECT c.id, MAX(c.sand_last_seq, COALESCE((SELECT MAX(t.seq_base) FROM thread_messages t WHERE t.conversation_id = c.id), 0)) AS base
                 FROM conversations c WHERE c.id = ?) x
           WHERE true ON CONFLICT DO NOTHING`,
        params: [id, input.actor, input.clientRequestId, input.content, at, input.addressed ? 1 : 0, input.conversationId],
      },
    ];
    if (input.addressed) {
      statements.push({
        sql: `UPDATE thread_messages SET context_of = ? WHERE conversation_id = ? AND addressed = 0 AND context_of IS NULL AND id != ? AND ${inserted}`,
        params: [id, input.conversationId, id, id],
      });
    }
    statements.push(
      {
        sql: `INSERT INTO conversation_actors (conversation_id, principal, first_at) SELECT ?, ?, ? WHERE ${inserted} ON CONFLICT DO NOTHING`,
        params: [input.conversationId, input.actor, at, id],
      },
      { sql: `UPDATE conversations SET last_activity_at = ? WHERE id = ? AND ${inserted}`, params: [at, input.conversationId, id] },
    );
    await this.db.batch(statements);
    const message = await this.findThreadMessage(input.conversationId, input.actor, input.clientRequestId);
    if (!message) throw new Error(`no conversation ${input.conversationId}`);
    return message;
  }

  /** Sand took the prompt of an addressed message. */
  async setThreadPrompt(conversationId: string, id: string, sandPromptId: string) {
    await this.db.run("UPDATE thread_messages SET sand_prompt_id = ? WHERE conversation_id = ? AND id = ?", sandPromptId, conversationId, id);
  }

  /** Sand refused the prompt of an addressed message: forget it, and give its context back to the next prompt. */
  async dropThreadMessage(conversationId: string, id: string) {
    await this.db.batch([
      { sql: "UPDATE thread_messages SET context_of = NULL WHERE conversation_id = ? AND context_of = ?", params: [conversationId, id] },
      { sql: "DELETE FROM thread_messages WHERE conversation_id = ? AND id = ? AND sand_prompt_id IS NULL", params: [conversationId, id] },
    ]);
  }

  // ------------------------------------------------------------------ people

  /**
   * Record a sign-in: the name, groups and roles from the token. A null name keeps the name that is known. Each
   * request of a person calls it: the same data again within a minute is not written again by this process.
   */
  async touchPerson(person: { principal: string; name: string | null; groups: string[]; groupsOverage: boolean; roles: string[] }) {
    const data = JSON.stringify([person.name, person.groups, person.groupsOverage, person.roles]);
    const now = this.now();
    const last = this.touched.get(person.principal);
    if (last && last.data === data && now.getTime() - last.at < PERSON_TOUCH_MS && now.getTime() >= last.at) return;
    await this.db.run(
      `INSERT INTO people (principal, name, groups_json, groups_overage, roles_json, last_seen) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (principal) DO UPDATE SET name = COALESCE(excluded.name, people.name), groups_json = excluded.groups_json,
         groups_overage = excluded.groups_overage, roles_json = excluded.roles_json, last_seen = excluded.last_seen`,
      person.principal, person.name, JSON.stringify(person.groups), person.groupsOverage ? 1 : 0, JSON.stringify(person.roles), now.toISOString(),
    );
    this.touched.set(person.principal, { data, at: now.getTime() });
  }

  async person(principal: string): Promise<PersonRecord | null> {
    const row = await this.db.get<PersonRow>("SELECT * FROM people WHERE principal = ?", principal);
    return row ? personOf(row) : null;
  }

  /** The names of these principals (null when not known). One query. */
  async names(principals: Iterable<string>): Promise<Map<string, string | null>> {
    const all = [...new Set(principals)];
    const out = new Map<string, string | null>(all.map((principal) => [principal, null]));
    if (all.length === 0) return out;
    const rows = await this.db.all<{ principal: string; name: string | null }>("SELECT principal, name FROM people WHERE principal IN (SELECT value FROM json_each(?))", JSON.stringify(all));
    for (const row of rows) out.set(row.principal, row.name);
    return out;
  }

  /** The people who signed in, by name; `q` matches a part of the name or the principal. */
  async people(q = "", limit = 50): Promise<PersonRecord[]> {
    const pattern = `%${q.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    const rows = await this.db.all<PersonRow>(
      `SELECT * FROM people WHERE lower(COALESCE(name, '')) LIKE ? ESCAPE '\\' OR principal LIKE ? ESCAPE '\\'
       ORDER BY name IS NULL, lower(name), principal LIMIT ?`,
      pattern, pattern, limit,
    );
    return rows.map(personOf);
  }
}
