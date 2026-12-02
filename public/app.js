import { setupFactory } from "./factory.js";

const element = (id) => document.getElementById(id);
let pendingEmail = "";
let fileCursor = null;

async function api(path, options) {
  const response = await fetch(`/api${path}`, options);
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || payload.message || "Request failed. Try again.");
    error.status = response.status;
    throw error;
  }
  return payload;
}

function notice(message, isError = false) {
  element("notice").dataset.error = String(isError);
  element("notice").textContent = message;
}

function json(body) {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

async function action(button, work) {
  button.disabled = true;
  try {
    await work();
  } catch (error) {
    notice(error.message, true);
  } finally {
    button.disabled = false;
  }
}

const showFactory = setupFactory({ api, action, json, notice });

function resetSignIn() {
  pendingEmail = "";
  element("email-form").hidden = false;
  element("code-form").hidden = true;
  element("code-form").reset();
}

async function showAccount() {
  let account;
  try {
    account = await api("/account");
  } catch (error) {
    if (error.status !== 401) throw error;
    element("workspace").hidden = true;
    element("sign-out").hidden = true;
    element("sign-in").hidden = false;
    await showFactory(false);
    notice("");
    return;
  }

  element("account-email").textContent = account.email;
  element("workspace").hidden = false;
  element("sign-out").hidden = false;
  element("sign-in").hidden = true;
  element("checkout").hidden = !account.billing.enabled || account.billing.pro;
  element("portal").hidden = !account.billing.enabled || !account.billing.hasCustomer;
  const plan = account.billing.pro ? "Pro plan" : "Free plan";
  element("billing-status").textContent = account.billing.enabled
    ? [plan, account.billing.status?.replaceAll("_", " ")].filter(Boolean).join(" · ")
    : "Stripe is ready to configure.";
  notice("");
  await Promise.all([loadFiles(), showFactory(account.factoryEnabled)]);
}

async function loadFiles(cursor) {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  const result = await api(`/files${query}`);
  const list = element("file-list");
  if (!cursor) list.replaceChildren();
  for (const file of result.files) {
    const item = document.createElement("li");
    const link = document.createElement("a");
    link.href = `/api/files/${encodeURIComponent(file.id)}`;
    link.textContent = file.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "quiet";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", `Remove ${file.name}`);
    remove.addEventListener("click", () => {
      if (!window.confirm(`Remove ${file.name}?`)) return;
      action(remove, async () => {
        await api(`/files/${encodeURIComponent(file.id)}`, { method: "DELETE" });
        await loadFiles();
        notice("File removed.");
      });
    });
    item.append(link, remove);
    list.append(item);
  }
  fileCursor = result.cursor;
  element("more-files").hidden = !fileCursor;
}

element("email-form").addEventListener("submit", (event) => {
  event.preventDefault();
  action(event.submitter, async () => {
    const email = element("email").value.trim();
    await api("/auth/email-otp/send-verification-otp", json({ email, type: "sign-in" }));
    pendingEmail = email;
    element("email-form").hidden = true;
    element("code-form").hidden = false;
    element("code").focus();
    notice(`Code sent to ${email}.`);
  });
});

element("code-form").addEventListener("submit", (event) => {
  event.preventDefault();
  action(event.submitter, async () => {
    await api("/auth/sign-in/email-otp", json({ email: pendingEmail, otp: element("code").value }));
    resetSignIn();
    await showAccount();
  });
});

element("use-another-email").addEventListener("click", () => {
  resetSignIn();
  element("email").focus();
  notice("");
});

element("sign-out").addEventListener("click", (event) => action(event.currentTarget, async () => {
  await api("/auth/sign-out", { method: "POST" });
  resetSignIn();
  element("file-list").replaceChildren();
  await showAccount();
}));

element("file-form").addEventListener("submit", (event) => {
  event.preventDefault();
  action(event.submitter, async () => {
    const file = element("file").files[0];
    if (!file || !file.size || file.size > 10 * 1024 * 1024) {
      throw new Error("Choose a file from 1 byte to 10 MiB.");
    }
    await api("/files", {
      method: "POST", headers: { "X-File-Name": encodeURIComponent(file.name) }, body: file,
    });
    element("file-form").reset();
    await loadFiles();
    notice("File uploaded.");
  });
});

element("more-files").addEventListener("click", (event) =>
  action(event.currentTarget, () => loadFiles(fileCursor)));

for (const endpoint of ["checkout", "portal"]) {
  element(endpoint).addEventListener("click", (event) => action(event.currentTarget, async () => {
    const { url } = await api(`/billing/${endpoint}`, { method: "POST" });
    location.assign(url);
  }));
}

showAccount().then(async () => {
  if (new URLSearchParams(location.search).get("checkout") !== "complete" || element("workspace").hidden) return;
  history.replaceState(null, "", "/");
  for (let attempt = 0; attempt < 5; attempt++) {
    const { billing } = await api("/account");
    if (billing.pro) {
      await showAccount();
      return notice("Pro is active.");
    }
    notice("Waiting for Stripe to confirm your subscription…");
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
  notice("Stripe is still processing your subscription. Check back in a moment.");
}).catch((error) => notice(error.message, true));
