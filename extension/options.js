const $ = id => document.getElementById(id);
const dashboard = "https://video-growth.vercel.app";
const fields = ["appUrl", "connectorToken", "actorName"];
let saved;
let busy = false;

function values() {
  return Object.fromEntries(fields.map(key => [key, $(key).value.trim()]));
}

function origin(value) {
  try {
    const url = new URL(value);
    if ([dashboard, "http://127.0.0.1:8770"].includes(url.origin) && !url.username && !url.password &&
        !url.search && !url.hash && url.pathname === "/") return url.origin;
  } catch {}
  return "";
}

function report(text, tone = "") {
  $("status").textContent = text;
  $("status").className = tone;
}

function update() {
  const current = values();
  const dirty = fields.some(key => saved?.[key] !== current[key]);
  for (const key of fields) $(key).disabled = busy;
  $("save").disabled = busy || !saved;
  $("heartbeat").disabled = busy || dirty || !current.connectorToken || !current.actorName || !origin(current.appUrl);
  $("toggleToken").disabled = busy;
  $("openWebSetup").href = (origin(current.appUrl) || dashboard) + "/extension";
  return dirty;
}

function showToken(visible) {
  $("connectorToken").type = visible ? "text" : "password";
  $("toggleToken").title = visible ? "Hide token" : "Show token";
  $("toggleToken").setAttribute("aria-label", $("toggleToken").title);
}

async function check(save) {
  if (busy || !saved) return;
  const data = values();
  const url = origin(data.appUrl);
  const invalid = !url ? ["appUrl", "Use " + dashboard + " or http://127.0.0.1:8770."] :
    data.connectorToken.length < 16 ? ["connectorToken", "Enter a valid browser token from the dashboard."] :
    !data.actorName ? ["actorName", "Enter a reviewer name or initials."] : null;
  if (invalid) {
    report(invalid[1], "warn");
    $(invalid[0]).focus();
    return;
  }
  busy = true;
  showToken(false);
  update();
  report("Checking dashboard connection...");
  try {
    if (save) {
      const current = await chrome.storage.sync.get("connectorId");
      if (url !== origin(saved.appUrl) || data.connectorToken !== saved.connectorToken) {
        await chrome.storage.local.set({
          lastConnectorConfig: null, lastConnectorConfigAt: null, lastConnectorConfigOwner: null, lastConnectorQuota: null
        });
      }
      await chrome.storage.sync.set({ appUrl: url, actorName: data.actorName, connectorId: current.connectorId || crypto.randomUUID() });
      await chrome.storage.local.set({ connectorToken: data.connectorToken });
      $("appUrl").value = url;
      saved = values();
    }
    const response = await chrome.runtime.sendMessage({ type: "send-heartbeat" });
    if (!response?.ok) throw new Error(response?.error || "Connection failed.");
    report(save ? "Settings saved. Dashboard connected." : "Dashboard connection successful.", "ok");
  } catch (error) {
    report(error.message || "Could not check the connection.", "warn");
  } finally {
    busy = false;
    update();
  }
}

async function init() {
  $("versionBadge").textContent = "v" + chrome.runtime.getManifest().version;
  $("settings").onsubmit = event => { event.preventDefault(); check(true); };
  $("heartbeat").onclick = () => check(false);
  $("toggleToken").onclick = () => showToken($("connectorToken").type === "password");
  $("settings").oninput = () => report(update() ? "Unsaved changes" : "");
  busy = true;
  update();
  try {
    const [sync, local] = await Promise.all([chrome.storage.sync.get(fields), chrome.storage.local.get("connectorToken")]);
    if (sync.connectorToken) {
      if (!local.connectorToken) await chrome.storage.local.set({ connectorToken: sync.connectorToken });
      await chrome.storage.sync.remove("connectorToken");
    }
    $("appUrl").value = sync.appUrl || dashboard;
    $("actorName").value = sync.actorName || "";
    $("connectorToken").value = local.connectorToken || sync.connectorToken || "";
    saved = values();
    report(saved.connectorToken ? "Connection not tested yet" : "Not connected");
  } catch (error) {
    report(error.message || "Unable to read settings.", "warn");
  } finally {
    busy = false;
    update();
  }
}

init();
