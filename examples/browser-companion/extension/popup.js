const el = (id) => document.getElementById(id);
const french = navigator.language.startsWith("fr");
const tr = (en, fr) => (french ? fr : en);
document.documentElement.lang = french ? "fr" : "en";
el("revoke").title = el("revoke").ariaLabel = tr(
  "Revoke server access",
  "Révoquer l’accès du serveur",
);
el("revoke").onclick = () => refresh("revoke");
el("consent").textContent = tr(
  "This server can open tabs, read pages, take screenshots and act with your signed-in accounts in the background until you revoke access. Only authorize a trusted SSH tunnel.",
  "Ce serveur pourra ouvrir des onglets, lire les pages, les capturer et agir avec tes comptes connectés en arrière-plan jusqu’à révocation. Vérifie le tunnel SSH avant d’autoriser.",
);
const size = (bytes) =>
  new Intl.NumberFormat(french ? "fr" : "en", {
    style: "unit",
    unit: bytes < 1e6 ? "kilobyte" : "megabyte",
    maximumFractionDigits: bytes < 1e6 ? 0 : 1,
  }).format(bytes < 1e6 ? Math.ceil(bytes / 1e3) : bytes / 1e6);
const problem = (error) =>
  (([
    [
      /UNAUTHORIZED|FORBIDDEN/,
      "Refused by the site. Download it yourself, then send it from here.",
      "Refusé par le site. Télécharge-le toi-même, puis envoie-le d’ici.",
    ],
    [/USER_CANCELED/, "Canceled", "Annulé"],
    [
      /by hand/,
      "Not sent, in doubt. Use the arrow on your download.",
      "Non envoyé, dans le doute. Utilise la flèche du téléchargement.",
    ],
    [/Interrupted/, "Interrupted. Try again.", "Interrompu. Réessaie."],
    [/larger than/, "Over 500 MB", "Plus de 500 Mo"],
    [/folder full/, "Received files folder full", "Dossier des fichiers reçus plein (10 Go)"],
    [/disk/, "Server disk almost full", "Disque du serveur presque plein"],
    [/Connection lost/, "Connection lost. Try again.", "Liaison coupée. Réessaie."],
    [/unreadable/, "Allow access to file URLs in the extension details.", "Active « Autoriser l’accès aux URL de fichier » dans les détails de l’extension."],
  ].find(([pattern]) => pattern.test(error)) ?? [, error, "Échec : " + error]).at(french ? 2 : 1));
const describe = (f) =>
  ({
    checking: tr("Checking…", "Vérification…"),
    download: f.warning
      ? tr("Confirm it in your downloads", "À confirmer dans tes téléchargements")
      : tr("Downloading…", "Téléchargement…"),
    queued: tr("Waiting for the server", "En attente du serveur"),
    sending: tr("Sending", "Envoi") + " · " + (f.percent ?? 0) + " %",
    done: tr("On the server", "Sur le serveur"),
    error: problem(f.error ?? ""),
  })[f.state] ?? size(f.size);
let previous = "",
  revision = 0,
  pending = false,
  offlineRevoke = false;
async function refresh(action = "state", args = {}) {
  if (pending && action === "state") return;
  if (action !== "state") pending = true;
  const current = ++revision;
  try {
    const s = await chrome.runtime.sendMessage({ action, ...args });
    if (s.error) throw Error(s.error);
    const [tab] = s.tasks.some((t) => t.request)
      ? await chrome.tabs.query({ active: true, currentWindow: true })
      : [];
    if (current !== revision) return;
    const key = JSON.stringify([s, tab?.id, tab?.url, tab?.groupId]);
    if (previous === key && action === "state") return;
    previous = key;
    if (action === "revoke" || action === "authorize") offlineRevoke = !!s.offlineRevoke;
    el("error").textContent = offlineRevoke
      ? tr(
          "Access revoked here. Reset pairing on the server before reconnecting.",
          "Accès révoqué ici. Réinitialise l’association sur le serveur avant de te reconnecter.",
        )
      : "";
    document.body.classList.toggle("online", s.connected);
    document.body.classList.toggle("paused", s.paused);
    el("revoke").hidden = !s.authorized;
    el("consent").hidden = s.authorized;
    el("id").textContent = s.browserId?.slice(0, 8) ?? "";
    el("status").textContent = !s.authorized
      ? tr("Not paired", "Non associé")
      : s.paused
        ? tr("Paused", "En pause")
        : s.connected
          ? tr("Connected", "Connecté")
          : tr("Check the SSH tunnel", "Vérifie le tunnel SSH");
    const button = el("primary");
    button.hidden = false;
    button.textContent = !s.authorized
      ? tr("Authorize this server", "Autoriser ce serveur")
      : s.paused
        ? tr("Resume", "Reprendre")
        : tr("Pause all tasks", "Tout mettre en pause");
    button.onclick = () => refresh(!s.authorized ? "authorize" : s.paused ? "resume" : "pause");
    const list = el("tasks");
    list.replaceChildren();
    for (const t of s.tasks) {
      const row = document.createElement("article"),
        body = document.createElement("div"),
        title = document.createElement("strong"),
        sub = document.createElement("small"),
        stop = document.createElement("button");
      title.textContent = t.task;
      sub.textContent = t.request
        ? new URL(t.request).origin + " · " + t.group.slice(0, 6)
        : t.count + " " + (t.count === 1 ? tr("tab", "onglet") : tr("tabs", "onglets"));
      stop.className = "stop";
      stop.title = stop.ariaLabel =
        (t.request ? tr("Reject", "Refuser") : tr("Stop", "Arrêter")) + " · " + t.task;
      stop.onclick = () => refresh("stop", { group: t.group });
      body.append(title, sub);
      row.append(body, stop);
      list.append(row);
      if (t.request) {
        const share = document.createElement("button");
        share.className = "share";
        share.disabled = tab?.url !== t.request || tab?.groupId !== -1 || tab?.incognito;
        share.textContent = share.disabled
          ? tr("Select the requested tab", "Sélectionne l’onglet demandé")
          : tr("Share this tab", "Partager cet onglet");
        share.onclick = () => refresh("share", { group: t.group, tab: tab.id });
        list.append(share);
      }
    }
    el("files").replaceChildren(
      ...s.files.map((f) => {
        const row = document.createElement("article"),
          body = document.createElement("div"),
          name = document.createElement("span"),
          state = document.createElement("small");
        name.textContent = name.title = f.name;
        name.className = "name";
        state.textContent = describe(f);
        state.className = f.state ?? "";
        body.append(name, state);
        row.append(body);
        if (f.sendable) {
          const send = document.createElement("button");
          send.className = "send";
          send.title = tr("Send to server", "Envoyer au serveur");
          send.ariaLabel = send.title + " · " + f.name;
          send.append(el("arrow").content.cloneNode(true));
          send.onclick = () => refresh("send", { download: f.download });
          row.append(send);
        }
        return row;
      }),
    );
  } catch (error) {
    if (current === revision) el("error").textContent = error.message;
  } finally {
    if (current === revision) pending = false;
  }
}
void refresh();
setInterval(() => refresh(), 600);
