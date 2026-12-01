import { test, expect, expectNoHorizontalScroll } from "../support/fixtures";
import { createEvent, sql } from "../support/db";
import { createAccount, login, makeUser } from "../support/ui";

const PDF = "https://example.test/cert.pdf";

async function seedEvents() {
  const withTemplate = await createEvent("presencialFree", { titleSuffix: "cert-ok" });
  const noTemplate = await createEvent("presencialFree", { titleSuffix: "cert-none" });
  const past = await createEvent("presencialFree", { titleSuffix: "cert-past" });
  await sql(`UPDATE events SET certificate_template_url=$2 WHERE id=$1`, [withTemplate.id, "https://example.test/t.docx"]);
  await sql(`UPDATE events SET date = now() - interval '10 days', certificate_template_url=$2 WHERE id=$1`, [past.id, "https://example.test/t.docx"]);
  return { withTemplate, noTemplate, past };
}

test.describe("admin certificate preview", () => {
  test("admin lists upcoming events, generates a prévia and gets the open link", async ({ page }) => {
    const ev = await seedEvents();
    const admin = makeUser("certprev-admin");
    await createAccount(admin, { admin: true });
    await login(page, admin.email);
    await page.route("**/api/admin/certificates/preview", (route) => {
      expect(route.request().postDataJSON()).toEqual({ eventId: ev.withTemplate.id });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ certificateUrl: PDF }) });
    });

    await page.goto("/profile");
    await page.getByTestId("tab-certificates").click();
    await page.getByRole("button", { name: "Visualizar Certificado" }).click();

    const dialog = page.getByRole("dialog");
    const okRadio = dialog.getByRole("radio", { name: new RegExp(ev.withTemplate.title) });
    await expect(okRadio).toBeEnabled();
    await expect(dialog.getByRole("radio", { name: new RegExp(ev.noTemplate.title) })).toBeDisabled();
    await expect(dialog.getByText(ev.past.title)).toHaveCount(0);
    await expectNoHorizontalScroll(page, "certificate preview dialog");

    await okRadio.click();
    await dialog.getByRole("button", { name: "Gerar prévia" }).click();
    const link = dialog.getByRole("link", { name: "Abrir certificado" });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", PDF);
    await expect(link).toHaveAttribute("target", "_blank");
    await expectNoHorizontalScroll(page, "certificate preview result");
  });

  test("non-admin does not see the button", async ({ page }) => {
    const user = makeUser("certprev-user");
    await createAccount(user);
    await login(page, user.email);
    await page.goto("/profile");
    await page.getByTestId("tab-certificates").click();
    await expect(page.getByText("Certificados").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Visualizar Certificado" })).toHaveCount(0);
    await expectNoHorizontalScroll(page, "certificates tab non-admin");
  });
});
