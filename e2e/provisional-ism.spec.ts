import { expect, test } from "@playwright/test";

test("December provisional comparison reports the complete ASD control delta", async ({ page }) => {
  await page.goto("/compare/?from=ISM-OSCAL-2026.09.4&to=2026-12");
  const version = page.getByRole("combobox", { name: "To", exact: true });
  await expect(version).toHaveValue("2026-12");
  await expect(version.locator("option:checked")).toHaveText("December 2026 (provisional)");
  await expect(page.getByText("124 of 124 changes", { exact: true })).toBeVisible();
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
