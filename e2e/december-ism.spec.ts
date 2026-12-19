import { expect, test } from "@playwright/test";

test("December OSCAL comparison retains the stable link and reports the control delta", async ({ page }) => {
  await page.goto("/compare/?from=ISM-OSCAL-2026.09.4&to=2026-12");
  const version = page.getByRole("combobox", { name: "To", exact: true });
  await expect(version).toHaveValue("2026-12");
  await expect(version.locator("option:checked")).toHaveText("December 2026");
  await expect(page.getByText("136 of 136 changes", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Essential Eight comparison requires mappings for both editions.", { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "New E8" })).toHaveCount(0);
  const results = page.getByRole("region", { name: "Comparison results" });
  for (const [id, change] of [
    ["ISM-2183", "new"],
    ["ISM-1559", "modified"],
    ["ISM-1690", "withdrawn"],
  ]) {
    const row = results.getByRole("row").filter({ has: page.getByRole("link", { name: id, exact: true }) });
    await expect(row.getByText(change, { exact: true })).toBeVisible();
  }
});

test("Glossary opens a term introduced by December OSCAL", async ({ page }) => {
  await page.goto("/glossary/?term=credible-attack-path");
  await expect(page.getByRole("heading", { name: "credible attack path", exact: true })).toBeVisible();
  await expect(page.locator(".term-detail").getByText("2026-12", { exact: true })).toBeVisible();
  await expect(page.locator(".term-detail").getByText("new", { exact: true })).toBeVisible();
});
