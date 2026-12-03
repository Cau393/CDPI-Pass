import type { Locator, Page } from "@playwright/test";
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

const NPS_EVENT_ID = "aeebce8e-16c5-4bd1-8e4e-2c1c8f2f6b01";

/** Profile → Certificados → "Gerar certificado" for one eligible Evento CDPI (cdpi_event NPS). */
async function openNpsDialog(page: Page, label: string) {
  const user = makeUser(label);
  await createAccount(user);
  await login(page, user.email);
  await page.route("**/api/users/me/certificates*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [
          {
            eventId: NPS_EVENT_ID,
            eventName: "Workshop NPS",
            eventDate: "2026-12-02T12:00:00.000Z",
            certificateUrl: null,
            npsType: "cdpi_event",
          },
        ],
        pagination: { page: 1, pageSize: 15, total: 1, totalPages: 1 },
      }),
    }),
  );
  await page.goto("/profile");
  await page.getByTestId("tab-certificates").click();
  await page.getByRole("button", { name: "Gerar certificado" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.locator("#nps-name").fill(user.name);
  await dialog.locator("#nps-email").fill(user.email);
  await dialog.locator("#nps-phone").click();
  await page.keyboard.press("End");
  await dialog.locator("#nps-phone").pressSequentially("11987654321");
  return dialog;
}

/**
 * Picks `option` the way a mouse user does: real pointer to open the Select, a pass over every
 * option (moves the highlight), a wheel turn inside the open list, then a click on the option.
 */
async function pickWithMouse(page: Page, dialog: Locator, question: RegExp, option: string) {
  const trigger = dialog.getByRole("combobox", { name: question });
  await trigger.scrollIntoViewIfNeeded();
  const tb = (await trigger.boundingBox())!;
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2, { steps: 4 });
  await page.mouse.down();
  await page.mouse.up();
  const listbox = page.getByRole("listbox");
  await expect(listbox).toBeVisible();
  const options = listbox.getByRole("option");
  for (let i = 0; i < (await options.count()); i++) {
    const b = (await options.nth(i).boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 4 });
  }
  await page.mouse.wheel(0, 100);
  const target = listbox.getByRole("option", { name: option, exact: true });
  const ob = (await target.boundingBox())!;
  await page.mouse.move(ob.x + 24, ob.y + ob.height / 2, { steps: 4 });
  await page.mouse.down();
  await page.mouse.up();
  await expect(listbox).toHaveCount(0);
  await expect(trigger).toHaveText(option);
}

/**
 * What Chrome Translate does to a page: every text node becomes <font><font>text</font></font>, and
 * text added later (an opened list, a picked value) is rewritten the same way. Chrome may run it on
 * this site for some visitors; it made React's removeChild throw and blanked the whole app.
 */
async function simulateChromeTranslate(page: Page) {
  await page.evaluate(() => {
    const rewrite = (root: Node) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const nodes: Text[] = [];
      while (walker.nextNode()) {
        const n = walker.currentNode as Text;
        const parent = n.parentElement;
        if (n.nodeValue?.trim() && parent && !parent.closest("script,style,font")) nodes.push(n);
      }
      for (const n of nodes) {
        if (!n.parentNode) continue;
        const outer = document.createElement("font");
        const inner = document.createElement("font");
        outer.style.verticalAlign = inner.style.verticalAlign = "inherit";
        inner.textContent = n.nodeValue;
        outer.appendChild(inner);
        n.parentNode.replaceChild(outer, n);
      }
    };
    rewrite(document.body);
    let timer: number | undefined;
    new MutationObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => rewrite(document.body), 50);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
}

const WORKSHOP_FEELING = /Como você se sentiu participando do nosso Workshop/;

test.describe("NPS certificate dialog (Evento CDPI)", () => {
  test("mouse user hovers, scrolls and picks the workshop answer; the page stays up", async ({ page }) => {
    const dialog = await openNpsDialog(page, "nps-select");
    await pickWithMouse(page, dialog, WORKSHOP_FEELING, "Gostei bastante");
    await pickWithMouse(page, dialog, WORKSHOP_FEELING, "Não atendeu minhas expectativas");
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("tab-certificates")).toBeVisible();
    await expectNoHorizontalScroll(page, "nps dialog after picking");
  });

  test("with Chrome Translate rewriting the page, the whole form can be answered and submitted", async ({ page }) => {
    const dialog = await openNpsDialog(page, "nps-translate");
    await page.route("**/api/certificates/generate", (route) => {
      const body = route.request().postDataJSON();
      expect(body.npsType).toBe("cdpi_event");
      expect(body.answers.workshopFeeling).toBe("Foi incrível!");
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ certificateUrl: PDF }) });
    });
    await simulateChromeTranslate(page);

    await pickWithMouse(page, dialog, WORKSHOP_FEELING, "Gostei bastante");
    await pickWithMouse(page, dialog, WORKSHOP_FEELING, "Foi incrível!");
    await dialog.getByRole("radio", { name: "Sim" }).click();
    await pickWithMouse(page, dialog, /didática dos ministrantes/, "Muito boa");
    await dialog.locator("#nps-highlight").fill("O painel de abertura.");
    await pickWithMouse(page, dialog, /agregou algo novo para sua carreira/, "Com certeza");
    await pickWithMouse(page, dialog, /participar de outros eventos do CDPI/, "Sim, com certeza");
    await pickWithMouse(page, dialog, /suporte da equipe CDPI/, "Outro");
    await dialog.locator("#nps-support-other").fill("Atendimento pelo WhatsApp.");
    await pickWithMouse(page, dialog, /suporte da equipe CDPI/, "Excelente, sempre por perto");
    await expect(dialog.locator("#nps-support-other")).toHaveCount(0);
    await dialog.getByRole("checkbox", { name: /Li e concordo/ }).click();
    await dialog.getByRole("button", { name: "Gerar certificado" }).click();

    const link = dialog.getByRole("link", { name: "Baixar certificado" });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", PDF);
    await expect(page.getByTestId("tab-certificates")).toBeVisible();
    await expectNoHorizontalScroll(page, "nps dialog success under translate");
  });
});
