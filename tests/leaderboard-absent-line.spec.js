// A LIVE PARTICIPANT WHO IS NOT ON THE BOARD IS TOLD WHY (features/leaderboard.js).
//
// On an event whose solve clock starts at the first challenge opened (the
// default for a Competition), entering puts nobody on the board: the board
// lists a participant from their first open. Before this line the participant
// saw a board without themselves and no word about it. The line names the
// reason the client can tell (the row's `clock_starts_at_first_open`), and goes
// once they are on the board (control: same person, after opening a challenge).
const { test, expect } = require("./isolated-test");
const { apiLogin, BASE } = require("./helpers");
const { loginViaApi } = require("./ui-admin-helpers");
const { H, makeParticipant, makeCompetition, makeTask, assignTask, enrol } = require("./event-admin-helpers");

test.use({ baseURL: BASE, viewport: { width: 1440, height: 900 } });

test("a live participant off the board (first-open clock not started) gets one line saying why; it goes once they are on the board", async ({ page }) => {
  const { api: sa, csrf } = await apiLogin("superadmin");
  let comp, copyId, p;
  try {
    comp = await makeCompetition(sa, csrf, "absent", { clock_start: "first_open" });
    // Two challenges, so opening one (and solving nothing) never ends the event.
    for (const l of ["a1", "a2"]) {
      const t = await makeTask(sa, csrf, l);
      const d = await assignTask(sa, csrf, t.id, [comp.id]);
      copyId = copyId || d.copies[0].task_id;
    }
    p = await makeParticipant(sa, csrf, "absent");
    await enrol(sa, csrf, comp.id, [p.id]);
  } finally { await sa.dispose(); }

  await loginViaApi(page, p.email);
  const c = (await (await page.request.get("/api/csrf-token")).json()).csrfToken;
  expect((await page.request.post("/api/select-competition", { headers: H(c), data: { competitionId: comp.id } })).ok()).toBeTruthy();
  await page.goto("/");
  const lbBtn = page.locator("#nav-leaderboard:not([aria-disabled=true])");
  await expect(lbBtn).toBeVisible({ timeout: 20000 });
  await lbBtn.click();
  const line = page.locator("#lb-me-absent");
  await expect(line).toBeVisible({ timeout: 15000 });
  await expect(line).toHaveText("You are not on the leaderboard yet: you join it when you open your first challenge, which also starts your clock.");

  // Control: opening a challenge starts the clock and puts them on the board;
  // the line goes.
  const open = await page.request.get(`/api/tasks/${copyId}`, { headers: { "x-competition-id": comp.id } });
  expect(open.ok(), await open.text()).toBeTruthy();
  await page.reload();
  await expect(page.locator("#nav-leaderboard:not([aria-disabled=true])")).toBeVisible({ timeout: 20000 });
  await page.locator("#nav-leaderboard").click();
  // Witness that this render has them on it: their nickname is on the board.
  await expect(page.locator("#leaderboard-page")).toContainText(p.nickname, { timeout: 15000 });
  await expect(line, "on the board: no line").toHaveCount(0);
});
