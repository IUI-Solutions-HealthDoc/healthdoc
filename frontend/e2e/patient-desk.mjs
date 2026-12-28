/** The front desk's patient search and new-patient form, as the browser checks
 * use them. Kept apart from acceptance-support.mjs, which refuses any address
 * but this computer's; the sign-in and screen checks also run elsewhere. */

/** A choice button's text also holds its one-line explanation. */
async function clickStarting(page, scope, label) {
  const button = await page.waitForFunction(
    (within, wanted) => [...document.querySelectorAll(`${within} button`)].find((b) => b.textContent.trim().startsWith(wanted)),
    { timeout: 30_000 }, scope, label,
  );
  await button.evaluate((node) => node.click());
}

/** Waits for a control by its form name inside `scope`, then fills it. */
export async function fillNamed(page, scope, name, value) {
  const control = await page.waitForSelector(`${scope} [name="${name}"]`, { timeout: 30_000 });
  await control.evaluate((node, next) => {
    const proto = Object.getPrototypeOf(node);
    Object.getOwnPropertyDescriptor(proto, "value").set.call(node, next);
    node.dispatchEvent(new Event("input", { bubbles: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
}

/** The patient search opens on ID and mobile; a name goes on its second tab,
 * together with the date of birth the server requires beside it. */
export async function searchPatientByName(page, name, dob = "1990-01-01") {
  const tab = await page.waitForSelector('#main-content [role="tab"][id$="-tab-name"]', { timeout: 30_000 });
  await tab.evaluate((node) => node.click());
  await fillNamed(page, "#main-content form", "full_name", name);
  await fillNamed(page, "#main-content form", "dob", dob);
  await page.waitForSelector('#main-content form button[type="submit"]:not([disabled])', { timeout: 30_000 });
  await page.$eval('#main-content form button[type="submit"]', (node) => node.click());
}

/** Fills the new-patient form the way the desk reaches it. The caller presses
 * "Register patient", so that it can watch the request. */
export async function fillNewPatient(page, name, { sex = "female", dob = "1990-01-01" } = {}) {
  await clickStarting(page, "#main-content", "New patient intake");
  await clickStarting(page, '[role="dialog"]', "Register new patient");
  await fillNamed(page, '[role="dialog"]', "full_name", name);
  await fillNamed(page, '[role="dialog"]', "sex", sex);
  await fillNamed(page, '[role="dialog"]', "dob", dob);
}
