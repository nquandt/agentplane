// Takes screenshots of the app with Playwright (Chromium), against the mock server, as Sand's web app does.
//
//   bun run build && bun run mock          (the mock serves web/dist on http://127.0.0.1:8080)
//   node scripts/screenshots.mjs [outDir] [filter]
//
// BASE_URL changes the address (for example http://localhost:5190 for `bun run dev`). The default outDir is
// web/shots (not in git). The filter is a part of a scenario name.
import { chromium } from "playwright";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const OUT = process.argv[2] ?? "shots";
const FILTER = process.argv[3] ?? "";
mkdirSync(OUT, { recursive: true });

const people = JSON.parse(readFileSync(new URL("./dev-people.json", import.meta.url), "utf8"));
const [ada, ben, , dan] = people;

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

async function api(person, path, init = {}) {
  const answer = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      "x-agentplane-principal": person.principal,
      "x-agentplane-name": person.name,
      "x-agentplane-groups": person.groups.join(","),
      "x-agentplane-roles": person.roles.join(","),
    },
  });
  if (!answer.ok) throw new Error(`${path}: ${answer.status} ${await answer.text()}`);
  return answer.json();
}

const browser = await chromium.launch();
const errors = [];

/** A page as a person: the dev sign-in choice is per tab (sessionStorage). */
async function pageAs(person, { viewport = DESKTOP, dark = false } = {}) {
  const context = await browser.newContext({ viewport, colorScheme: dark ? "dark" : "light", deviceScaleFactor: 1 });
  await context.addInitScript((principal) => sessionStorage.setItem("agentplane.devPerson", principal), person.principal);
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`${person.name}: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${person.name} console: ${m.text()}`); });
  return page;
}

async function shot(page, name) {
  await page.waitForTimeout(400);
  const file = join(OUT, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(file);
}

const run = (name) => !FILTER || name.includes(FILTER);

const chats = (await api(ada, "/v1/chats")).chats;
const group = chats.find((c) => c.members.length > 1);
const labThreads = (await api(ada, "/v1/rooms/lab/threads")).threads;
const thread = labThreads.find((t) => t.actors.length > 1) ?? labThreads[0];

if (run("chat-list")) {
  const page = await pageAs(ada);
  await page.goto(`${BASE}/chats`);
  await page.getByTestId("chat-list").getByRole("link").first().waitFor();
  await shot(page, "chat-list");
  await page.context().close();
}

if (run("group-chat")) {
  // Two tabs, two people, one group chat: Ben writes, Ada sees it and the agent answers both.
  const adaPage = await pageAs(ada);
  const benPage = await pageAs(ben);
  await adaPage.goto(`${BASE}/chats/${group.id}`);
  await benPage.goto(`${BASE}/chats/${group.id}`);
  await adaPage.getByTestId("conversation-title").waitFor();
  await benPage.getByTestId("conversation-title").waitFor();
  await benPage.getByTestId("composer").fill("Please also check the **south** lab.\nThe same quarter.");
  await benPage.getByTestId("composer").press("Enter");
  await adaPage.getByTestId("working").waitFor({ timeout: 10_000 });
  await shot(adaPage, "group-chat-working");
  await adaPage.getByTestId("working").waitFor({ state: "detached", timeout: 15_000 });
  await adaPage.getByTestId("composer").fill("Thanks! Draft the booking request, please.");
  await adaPage.getByTestId("composer").press("Enter");
  await adaPage.getByTestId("working").waitFor({ timeout: 10_000 });
  await adaPage.getByTestId("working").waitFor({ state: "detached", timeout: 15_000 });
  await benPage.waitForTimeout(800);
  await shot(adaPage, "group-chat");
  await shot(benPage, "group-chat-ben");
  await adaPage.getByTestId("members-button").click();
  await adaPage.getByTestId("add-people").click();
  await adaPage.getByRole("dialog").getByRole("button", { name: /Dan Reyes/ }).waitFor();
  await shot(adaPage, "members-dialog");
  await adaPage.context().close();
  await benPage.context().close();
}

if (run("room")) {
  const page = await pageAs(ada);
  await page.goto(`${BASE}/rooms/lab`);
  await page.getByTestId("thread-card").first().waitFor();
  await page.getByTestId("composer").fill("@");
  await page.getByTestId("mention-picker").waitFor();
  await shot(page, "room-channel");
  await page.goto(`${BASE}/rooms/lab/${thread.id}`);
  await page.getByTestId("conversation-title").waitFor();
  await page.waitForTimeout(600);
  await shot(page, "room-thread");
  await page.context().close();
}

if (run("directory")) {
  const page = await pageAs(dan);
  await page.goto(`${BASE}/agents`);
  await page.getByTestId("no-access").first().waitFor();
  await page.waitForTimeout(500);
  await shot(page, "directory");
  await page.context().close();
}

if (run("activity")) {
  // The tool calls of a turn: the seeded group chat has a turn with 3 tool calls, one failed.
  const page = await pageAs(ada);
  await page.goto(`${BASE}/chats/${group.id}`);
  await page.getByTestId("activity-toggle").first().waitFor();
  await page.getByTestId("activity-toggle").first().click();
  await shot(page, "activity");
  await page.getByTestId("composer").fill("Ask GitHub who I am");
  await page.getByTestId("composer").press("Enter");
  await page.getByTestId("activity-toggle").filter({ hasText: "running" }).waitFor({ timeout: 10_000 });
  await page.getByTestId("activity-toggle").last().click();
  await shot(page, "activity-running");
  await page.context().close();
}

if (run("stop")) {
  // The phases of a turn, Stop, and a failed turn with Sand's error. MOCK_REPLY_MS=6000 gives time for each step.
  const page = await pageAs(ada);
  await page.goto(`${BASE}/chats/${group.id}`);
  await page.getByTestId("conversation-title").waitFor();
  await page.getByTestId("composer").fill("Check the bookings again");
  await page.getByTestId("composer").press("Enter");
  await page.getByTestId("working").getByText("Starting the sandbox…").waitFor({ timeout: 10_000 });
  await shot(page, "turn-starting");
  await page.getByTestId("working").getByText(/is working/).waitFor({ timeout: 10_000 });
  await page.getByTestId("stop-turn").click();
  await page.getByTestId("turn-stopped").waitFor({ timeout: 10_000 });
  await shot(page, "turn-stopped");
  await page.getByTestId("composer").fill("This one will fail");
  await page.getByTestId("composer").press("Enter");
  await page.getByTestId("turn-failed").waitFor({ timeout: 20_000 });
  await shot(page, "turn-failed");
  await page.context().close();
}

if (run("agent-page")) {
  const page = await pageAs(ada);
  await page.goto(`${BASE}/agents/lab`);
  await page.getByTestId("agent-page").waitFor();
  await page.getByRole("button", { name: /Show the session instructions/ }).first().click();
  await shot(page, "agent-page");
  await page.getByTestId("agent-start-chat").click();
  await page.getByRole("dialog").waitFor();
  await shot(page, "agent-page-new-chat");
  await page.context().close();
}

if (run("new-chat")) {
  const page = await pageAs(ada);
  await page.goto(`${BASE}/chats`);
  await page.getByTestId("new-chat").click();
  await page.getByRole("radio", { name: "Lab", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: /Ben Okafor/ }).click();
  await page.getByTestId("new-chat-message").fill("Which samples are late this week?");
  await shot(page, "new-chat");
  await page.context().close();
}

if (run("dark")) {
  const page = await pageAs(ada, { dark: true });
  await page.goto(`${BASE}/chats/${group.id}`);
  await page.getByTestId("conversation-title").waitFor();
  await page.waitForTimeout(600);
  await shot(page, "group-chat-dark");
  await page.context().close();
}

if (run("phone")) {
  const page = await pageAs(ada, { viewport: PHONE });
  await page.goto(`${BASE}/chats`);
  await page.getByTestId("chat-list").getByRole("link").first().waitFor();
  await shot(page, "phone-chat-list");
  await page.goto(`${BASE}/chats/${group.id}`);
  await page.getByTestId("conversation-title").waitFor();
  await page.waitForTimeout(600);
  await shot(page, "phone-chat");
  await page.context().close();
}

await browser.close();
if (errors.length) {
  console.error(`\n${errors.length} page error(s):\n${errors.join("\n")}`);
  process.exitCode = 1;
}
