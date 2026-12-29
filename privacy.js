// The privacy window, the offline copy and what saved files reveal.
import {t} from "./i18n.js";
const $ = id => document.getElementById(id);
const key = "typefix.anonymous";
let hide = true;
try { hide = localStorage.getItem(key) !== "no"; } catch {}
export const anonymous = () => hide;

const secure = "serviceWorker" in navigator;
if (secure) navigator.serviceWorker.register("./sw.js").catch(() => {});

export function setupPrivacy() {
  $("anonymous").checked = hide;
  $("anonymous").onchange = () => {
    hide = $("anonymous").checked;
    try { localStorage.setItem(key,hide ? "yes" : "no"); } catch {}
  };
  $("privacy").onclick = () => $("privacyDialog").showModal();
  $("goOffline").onclick = async () => {
    const say = (text,arabic) => $("offlineStatus").textContent = t(text,arabic);
    if (!secure) return say("This browser cannot keep an offline copy.");
    $("goOffline").disabled = true;
    try {
      await navigator.serviceWorker.ready;
      const {version,files} = await (await fetch("./runtime.json",{cache:"no-store"})).json();
      const total = files.reduce((n,f) => n+f[1],0), store = await caches.open("typefix-"+version);
      let done = 0;
      for (const [name,size] of files) {
        const percent = Math.round(done/total*100);
        say("Saving Typefix on this device… "+percent+"%","جارٍ حفظ Typefix على هذا الجهاز… "+percent+"%");
        if (!await store.match("./"+name)) {
          const answer = await fetch("./"+name,{cache:"no-cache"});
          if (!answer.ok) throw Error(name);
          await store.put("./"+name,answer);
        }
        done += size;
      }
      say("Ready. Turn on airplane mode and try it.");
    } catch { say("Could not finish. Check your connection and try again."); }
    $("goOffline").disabled = false;
  };
}
