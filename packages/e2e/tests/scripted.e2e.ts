// Checks the scripted table and phones against the real server, so later table and phone tests can
// rely on them.
import { expect, test } from "@playwright/test";
import { ScriptedPhone, ScriptedTable } from "../helpers/client";

test("a scripted table and phones play through a night", async () => {
  const table = await ScriptedTable.create();
  expect(table.roomCode).toMatch(/\S/);
  await table.settings({ startingStack: 500, turnTimerSeconds: 20 });
  expect(table.lobby?.settings).toMatchObject({ startingStack: 500, turnTimerSeconds: 20 });

  const ada = await ScriptedPhone.join(table.roomCode, "Ada");
  const bob = await ScriptedPhone.join(table.roomCode, "Bob");
  const cy = await ScriptedPhone.join(table.roomCode, "Cy");
  await table.waitFor(() => table.lobby?.players.length === 3, "three players in the lobby");

  await table.start();
  await ada.waitFor(() => ada.playerView !== null, "Ada's view");
  expect(ada.playerView?.view.hole).toHaveLength(2);

  await table.pause();
  await table.resume();

  await table.kick(cy.playerId);
  await cy.waitFor(() => cy.closeCode !== null, "Cy's socket to close");
  expect(cy.closeCode).toBe(4003);

  await table.endNight();
  expect(table.gameOver).not.toBeNull();
  for (const p of [table, ada, bob]) p.close();
});

test("a scripted phone acts and rebuys", async () => {
  const table = await ScriptedTable.create();
  await table.settings({ startingStack: 100 });
  const phones = [await ScriptedPhone.join(table.roomCode, "Ada"), await ScriptedPhone.join(table.roomCode, "Bob")];
  await table.start();
  for (const p of phones) await p.waitFor(() => p.playerView !== null, "a view");

  // Everyone shoves until someone busts; then the loser rebuys.
  const acting = () => phones.find((p) => (p.playerView?.view.legalActions.length ?? 0) > 0);
  let loser: ScriptedPhone | undefined;
  for (let i = 0; i < 300 && !loser; i++) {
    const p = acting();
    if (!p) {
      await new Promise((r) => setTimeout(r, 100));
    } else {
      const call = p.playerView!.view.legalActions.some((a) => a.type === "call");
      await p.act(call ? { type: "call" } : { type: "allIn" });
    }
    loser = phones.find((q) => q.playerView?.view.canRebuy);
  }
  expect(loser, "someone should bust and be able to rebuy").toBeDefined();
  await loser!.rebuy();
  expect(loser!.playerView?.view.rebuyPending).toBe(true);
  table.close();
  for (const p of phones) p.close();
});
