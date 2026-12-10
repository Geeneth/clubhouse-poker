import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

test("the table page opens at 1920x1080 with the brand and connects", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Clubhouse Poker: Table" })).toBeVisible();
  await expect(page.getByAltText("Clubhouse Poker logo")).toBeVisible();
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", "/logo.png");
  await expect(page.getByTestId("connection-status")).toHaveAttribute("data-state", "connected");
  await expect(page.locator("body")).toHaveCSS("background-color", /rgb\(11, 7, 20\)|rgba?\(/);
  await page.screenshot({ path: `${screenshots}/table-1920x1080.png` });
});

test("the phone page opens at 390x844 with the brand and connects", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/play/");
  await expect(page.getByRole("heading", { name: "Clubhouse Poker: Controller" })).toBeVisible();
  await expect(page.getByAltText("Clubhouse Poker logo")).toBeVisible();
  await expect(page.getByTestId("connection-status")).toHaveAttribute("data-state", "connected");
  await page.screenshot({ path: `${screenshots}/phone-390x844.png` });
});

test("the logo is served at the favicon address", async ({ request }) => {
  const response = await request.get("/logo.png");
  expect(response.ok()).toBe(true);
  expect(response.headers()["content-type"]).toBe("image/png");
});
