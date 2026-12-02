const element = (id) => document.getElementById(id);
const labels = {
  queued: "Queued", running: "Running", review: "Ready for review",
  approved: "Approved", changes_requested: "Changes requested", failed: "Failed",
};

export function setupFactory({ api, action, json, notice }) {
  let visible = false;
  let taskId;
  let runId;
  let runStatus;
  let cursor;
  let detailRequest = 0;

  async function loadTasks(append = false) {
    const before = append && cursor ? `?before=${cursor}` : "";
    const data = await api(`/factory/tasks${before}`);
    if (!visible) return;
    const list = element("factory-tasks");
    if (!before) list.replaceChildren();
    for (const task of data.tasks) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      const name = document.createElement("span");
      const status = document.createElement("span");
      button.className = "factory-task";
      button.type = "button";
      button.dataset.task = task.id;
      button.setAttribute("aria-pressed", String(task.id === taskId));
      name.textContent = task.title;
      status.textContent = labels[task.status];
      status.className = "factory-task-status";
      button.append(name, status);
      item.append(button);
      list.append(item);
      button.addEventListener("click", () => action(button, () => showTask(task.id)));
    }
    cursor = data.nextCursor;
    element("factory-empty").hidden = Boolean(list.childElementCount);
    element("factory-more").hidden = !cursor;
  }

  function renderRun(run, latest) {
    if (runId !== run.id || runStatus !== run.status) element("factory-review-note").value = "";
    runId = run.id;
    runStatus = run.status;
    element("factory-state").textContent = labels[run.status];
    element("factory-state").dataset.state = run.status;
    element("factory-summary").textContent = run.summary ||
      { queued: "Waiting for a connected runner.", running: "The runner is preparing and checking the patch." }[run.status] || "";
    element("factory-feedback").hidden = !run.reviewNote;
    element("factory-feedback").textContent = run.reviewNote ? `Review note: ${run.reviewNote}` : "";
    element("factory-checks").hidden = !run.checks;
    element("factory-check-output").textContent = run.checks;
    element("factory-patch").hidden = !run.patch;
    element("factory-patch-output").textContent = run.patch;
    element("factory-run-label").textContent = run.patch
      ? `Run ${run.id} · Base ${run.baseCommit.slice(0, 12)}` : "";
    element("factory-stage-command").hidden = run.status !== "approved";
    element("factory-stage-command").textContent = run.status === "approved"
      ? `bun run launch factory stage ${run.id}` : "";
    element("factory-review").hidden = run.status !== "review";
    element("factory-retry").hidden = !latest || !["failed", "changes_requested"].includes(run.status);
  }

  async function showTask(id, selectedRun) {
    const request = ++detailRequest;
    const { task, runs } = await api(`/factory/tasks/${encodeURIComponent(id)}`);
    const current = runs.find((run) => run.id === selectedRun) ?? runs[0];
    const { run } = await api(`/factory/runs/${encodeURIComponent(current.id)}`);
    if (!visible || request !== detailRequest) return;
    taskId = id;
    element("factory-detail-title").textContent = task.title;
    element("factory-detail-brief").textContent = task.brief;
    element("factory-detail-acceptance").textContent = task.acceptance;
    const selector = element("factory-attempt");
    selector.replaceChildren(...runs.map((attempt) => new Option(
      `Attempt ${attempt.attempt} · ${labels[attempt.status]}`, attempt.id,
    )));
    selector.value = run.id;
    renderRun(run, current.id === runs[0].id);
    element("factory-detail").hidden = false;
    for (const button of element("factory-tasks").querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(button.dataset.task === id));
    }
  }

  async function refresh() {
    await Promise.all([loadTasks(), taskId && showTask(taskId, runId)]);
  }

  element("factory-task-form").addEventListener("submit", (event) => {
    event.preventDefault();
    action(event.submitter, async () => {
      const form = event.target;
      const { id } = await api("/factory/tasks", json(Object.fromEntries(new FormData(form))));
      form.reset();
      await loadTasks();
      await showTask(id);
      notice("Task queued.");
    });
  });

  element("factory-refresh").addEventListener("click", (event) => action(event.currentTarget, refresh));
  element("factory-more").addEventListener("click", (event) => action(event.currentTarget, () => loadTasks(true)));
  element("factory-attempt").addEventListener("change", (event) =>
    showTask(taskId, event.currentTarget.value).catch((error) => notice(error.message, true)));

  element("factory-review").addEventListener("submit", (event) => {
    event.preventDefault();
    const decision = event.submitter.value;
    const note = element("factory-review-note").value;
    action(event.submitter, async () => {
      await api(`/factory/runs/${encodeURIComponent(runId)}/decision`, json({ decision, note }));
      await refresh();
      notice(decision === "approved" ? "Patch approved for staging." : "Changes requested. Queue another attempt to build on your feedback.");
    });
  });

  element("factory-retry").addEventListener("click", (event) => action(event.currentTarget, async () => {
    await api(`/factory/tasks/${encodeURIComponent(taskId)}/retry`, json({}));
    await Promise.all([loadTasks(), showTask(taskId)]);
    notice("New attempt queued.");
  }));

  setInterval(() => {
    if (visible && !document.hidden && taskId && ["queued", "running"].includes(runStatus)) {
      showTask(taskId, runId).catch(() => {});
    }
  }, 7000);

  return async (enabled) => {
    visible = enabled;
    element("factory").hidden = !enabled;
    if (enabled) return refresh();
    detailRequest++;
    taskId = runId = runStatus = cursor = undefined;
    element("factory-detail").hidden = true;
    element("factory-tasks").replaceChildren();
    element("factory-task-form").reset();
    element("factory-review").reset();
  };
}
