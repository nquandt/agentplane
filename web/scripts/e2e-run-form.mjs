// A Playwright test of the run test form (docs/runs.md, "The test form"), against a running API that serves the built
// app: the mock server (bun run build && bun run mock) or the real server with dev sign-in and the fake Sand.
//
//   node scripts/e2e-run-form.mjs          BASE_URL changes the address (default http://127.0.0.1:8080)
//
// It needs Chromium for Playwright (npx playwright install chromium). CI installs it with --with-deps and
// runs the test against the mock server.
// It waits on the page (Playwright's locators), never on a timer.
import { chromium } from "playwright";
import { readFileSync } from "node:fs";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const [ada] = JSON.parse(readFileSync(new URL("./dev-people.json", import.meta.url), "utf8"));

const browser = await chromium.launch();
const errors = [];
try {
  const context = await browser.newContext();
  await context.addInitScript((principal) => sessionStorage.setItem("agentplane.devPerson", principal), ada.principal);
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(`${BASE}/agents/footing`);
  const form = page.getByTestId("run-form");
  await form.waitFor();
  check((await page.getByTestId("run-field").count()) === 4, "the reader persona has 4 fields");

  // An input that the schema refuses: the form says so and starts no run.
  await page.locator("#run-field-rulePackId").fill("baseline");
  await page.locator("#run-field-repoUrl").fill("short");
  await page.getByTestId("run-start").click();
  await page.getByTestId("run-input-problems").getByText("/repoUrl: shorter than 8 characters").waitFor();
  check((await page.getByTestId("run-result").count()) === 0, "no run for a refused input");

  // A valid input: the run starts, ends, and its output is checked against the output schema.
  await page.locator("#run-field-repoUrl").fill("https://github.com/acme/widgets");
  await page.getByTestId("run-start").click();
  await page.getByTestId("run-status").getByText("Succeeded").waitFor({ timeout: 30_000 });
  const verdict = await page.getByTestId("run-output-check").textContent();
  check(verdict === "The output matches the output schema.", `the output check: ${verdict}`);
  check((await page.getByTestId("run-session").textContent())?.includes("Sand session") || (await page.getByTestId("run-session").getByRole("link").count()) === 1, "the Sand session is shown");

  // The JSON editor has the same input.
  await page.getByTestId("run-edit-json").click();
  const text = await page.getByTestId("run-json").inputValue();
  check(JSON.parse(text).repoUrl === "https://github.com/acme/widgets", "the JSON editor has the form's input");

  // A run for the person needs a repository list: the reader has none, and the refusal names the next step.
  await page.getByText("Run as my work").click();
  await page.getByTestId("run-start").click();
  await page.getByTestId("run-refusal").waitFor();
  check((await page.getByTestId("run-refusal").textContent())?.includes("clear \"Run as my work\""), "the refusal names the next step");
} finally {
  await browser.close();
}
if (errors.length) {
  console.error(`page errors:\n${errors.join("\n")}`);
  process.exit(1);
}
console.log("e2e-run-form: ok");

function check(ok, what) {
  if (!ok) throw new Error(`failed: ${what}`);
  console.log(`ok: ${what}`);
}
