/**
 * Mentions of the agent in a thread, and the prompt that a mention sends (docs/api.md, "Threads: the agent answers
 * when mentioned").
 *
 * In a thread several people talk, and the agent answers only a message that mentions it: `@<agent ID>` or
 * `@<display name>`, in any case (`@lab`, `@Lab`, `@sandbox agent`). The `@` must start a word (not
 * `ada@lab.example.com`), and the name must end there (not `@labteam`, `@lab-notes` or `@lab.example`; `@lab.`
 * at the end of a sentence is a mention). The messages that do not mention the agent are stored by Agent Plane;
 * the prompt of the next mention gives them to the agent before the question.
 */
import type { AgentDefinition } from "./registry/schema.ts";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The pattern of a mention of this agent. */
function mentionPattern(agent: Pick<AgentDefinition, "id" | "displayName">): RegExp {
  const names = [agent.id, agent.displayName]
    .map((name) => name.trim())
    .filter(Boolean)
    // The longest first: "@Sandbox Agent" before "@Sandbox".
    .sort((a, b) => b.length - a.length)
    .map((name) => name.split(/\s+/).map(escape).join("\\s+"));
  // Before the @: the start, or a character that is not a letter, a digit, `_`, `.`, `-` or `@` (an e-mail address
  // or a path has one). After the name: not a letter, a digit, `_` or `-`, and not a dot that a word follows.
  return new RegExp(`(?<![\\p{L}\\p{N}_.\\-@])@(?:${names.join("|")})(?![\\p{L}\\p{N}_\\-]|\\.[\\p{L}\\p{N}_])`, "iu");
}

/** True when the text mentions the agent. */
export function mentionsAgent(text: string, agent: Pick<AgentDefinition, "id" | "displayName">): boolean {
  return mentionPattern(agent).test(text);
}

export interface ContextMessage {
  name: string;
  at: string;
  text: string;
}

/**
 * The prompt of a mention: the thread's messages since the last prompt to the agent, then the question. With no
 * earlier message, the question with the asker's name.
 */
export function threadPrompt(question: ContextMessage, earlier: ContextMessage[]): string {
  const line = (message: ContextMessage) => `[${message.at}] ${message.name}:\n${message.text}`;
  if (earlier.length === 0) return `${question.name} asks you (${question.at}):\n\n${question.text}`;
  return [
    "Messages in the thread since your last reply (people talking to each other; you were not mentioned):",
    "",
    earlier.map(line).join("\n\n"),
    "",
    "---",
    "",
    `Now ${question.name} mentions you and asks (${question.at}):`,
    "",
    question.text,
  ].join("\n");
}
