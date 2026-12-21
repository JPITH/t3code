const el = (id) => document.getElementById(id);
const french = navigator.language.startsWith("fr");
const tr = (en, fr) => (french ? fr : en);
document.documentElement.lang = french ? "fr" : "en";
el("disconnect").title = el("disconnect").ariaLabel = tr("Disconnect", "Déconnexion");
el("capture").textContent = tr(
  "Allow screenshots even in the background",
  "Autoriser les captures même en arrière-plan",
);
el("capture").onclick = () => {
  el("capture").ariaChecked = String(el("capture").ariaChecked !== "true");
};
let previous = "",
  busy = false,
  revision = 0;
async function refresh(action = "state", args = {}) {
  if (busy && action === "state") return;
  const current = ++revision;
  busy = true;
  try {
    const s = await chrome.runtime.sendMessage({ action, ...args });
    if (s.error) throw Error(s.error);
    const [tab] =
      s.label && !s.origin ? await chrome.tabs.query({ active: true, currentWindow: true }) : [];
    if (current !== revision) return;
    const key = JSON.stringify([s, tab?.id, tab?.url, tab?.groupId]);
    if (key === previous && action === "state") return;
    if (previous && !s.connected && action === "state")
      el("error").textContent = tr(
        "Relay unavailable. Check your local connection.",
        "Relais indisponible. Vérifie la connexion locale.",
      );
    else el("error").textContent = "";
    previous = key;
    const allowed = /^https?:\/\//.test(tab?.url) && tab.groupId === -1 && !tab.incognito;
    document.body.classList.toggle("online", !!s.browserId);
    document.body.classList.toggle("sharing", !!s.origin);
    el("disconnect").hidden = !s.connected;
    el("status").textContent = s.origin
      ? tr("Sharing for up to 10 min", "Partage · 10 min max")
      : s.label
        ? tr("Sharing requested", "Accès demandé")
        : s.browserId
          ? tr("Connected · No tab shared", "Connecté · Aucun partage")
          : s.connected
            ? tr("Connecting…", "Connexion…")
            : tr("Disconnected", "Déconnecté");
    el("id").textContent = s.browserId?.slice(0, 8) ?? "";
    el("request").hidden = !s.label;
    el("group").textContent = s.label ?? "";
    el("site").textContent =
      s.origin ||
      (allowed
        ? new URL(tab.url).origin
        : tr("Choose an ungrouped web tab", "Choisis un onglet web hors groupe"));
    el("info").textContent = s.origin
      ? s.capture
        ? tr(
            "Screenshots on, including in the background",
            "Captures activées, même en arrière-plan",
          )
        : tr("Screenshots off", "Captures désactivées")
      : tr(
          "Check the code in T3. The agent can inspect controls and network timing, click and type in the background.",
          "Vérifie le code dans T3. Même en arrière-plan, l’agent peut inspecter la page et les délais réseau, cliquer et écrire.",
        );
    el("capture").hidden = !!s.origin || !allowed;
    el("capture").ariaChecked = "false";
    const main = el("primary");
    main.hidden = !!s.browserId && !s.label;
    main.disabled = (!!s.connected && !s.browserId) || (!!s.label && !s.origin && !allowed);
    main.textContent = s.origin
      ? tr("Stop sharing", "Arrêter le partage")
      : s.label
        ? tr("Share this tab", "Partager cet onglet")
        : tr("Connect to T3 Code", "Connecter à T3 Code");
    main.onclick = () => {
      if (s.origin) return refresh("stop");
      if (!s.label) return refresh("connect");
      return refresh("share", {
        tab: tab.id,
        url: tab.url,
        label: s.label,
        capture: el("capture").ariaChecked === "true",
      });
    };
  } catch (error) {
    if (current === revision) el("error").textContent = error.message;
  } finally {
    if (current === revision) busy = false;
  }
}
el("disconnect").onclick = () => refresh("disconnect");
void refresh();
setInterval(() => refresh(), 500);
