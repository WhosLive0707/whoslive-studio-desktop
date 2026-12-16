// The update notice: a title-bar line, or the restart popup in the middle of Studio. Everything it shows comes from
// the app (window.updateNotice); it is not part of Studio's page.
(() => {
  const api = window.updateNotice;
  if (!api) return;
  const bar = document.getElementById("bar");
  const title = document.getElementById("title");
  const text = document.getElementById("text");
  const warning = document.getElementById("warning");
  const restart = document.getElementById("restart");
  const later = document.getElementById("later");
  let phase = "";

  const measure = () => {
    const r = bar.getBoundingClientRect();
    api.size(Math.ceil(r.width), bar.dataset.layout === "center" ? Math.ceil(r.height) : 26);
  };
  const paint = (s) => {
    phase = s?.phase || "";
    bar.dataset.phase = phase;
    bar.dataset.layout = s?.layout === "center" ? "center" : "bar";
    bar.setAttribute("role", s?.layout === "center" ? "alertdialog" : "status");
    title.textContent = s?.title || "";
    title.hidden = !s?.title;
    text.textContent = s?.text || "";
    const warn = s?.warning || "";
    warning.textContent = warn;
    warning.hidden = !warn;
    const ready = phase === "ready";
    restart.hidden = !ready;
    later.hidden = !ready;
    restart.disabled = ready ? s.canRestart === false : true;
    restart.title = ready && s.canRestart === false ? warn : "";
    if (s?.restartLabel) restart.textContent = s.restartLabel;
    if (s?.laterLabel) later.textContent = s.laterLabel;
    document.title = s?.text || "WhosLive Studio";
  };

  api.onState((s) => {
    paint(s);
    measure();
    requestAnimationFrame(measure);
  });
  document.fonts?.ready.then(() => { if (phase) measure(); }).catch(() => undefined);
  restart.addEventListener("click", () => { if (!restart.disabled) api.restart(); });
  later.addEventListener("click", () => api.later());
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && phase === "ready") api.later();
  });
})();
