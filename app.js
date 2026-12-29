import { t, setupLanguage } from "./i18n.js";
import { setupPictures } from "./pictures.js";
import { setupDocuments, sampleLetter } from "./documents.js";
import { setupConvert, toPDF, kindOf, ACCEPT } from "./convert.js";
import { setupPrivacy, anonymous } from "./privacy.js";

const $ = id => document.getElementById(id);
const tools = [...document.querySelectorAll("[data-tool]")];
const fields = ["size", "track", "dx", "dy", "face", "color"];
let file, page = 0, info, selected, draft, tool = "edit", zoom = 0;
let edits = [], past = [], future = [], saved = null;
let copiedStyle;
let generation = 0, timer, notice, busy = false, previewReady = false;

function tell(text, duration = 3800) {
  clearTimeout(notice);
  $("message").textContent = t(text);
  $("message").hidden = !text;
  if (duration) notice = setTimeout(() => $("message").hidden = true, duration);
}

import {request, prepare, readScan, Locked} from "./engine.js";

function pending() {
  if (!draft) return edits;
  const others = edits.filter(e => e.id !== draft.id || e.page !== page);
  const same = selected && selected.text === draft.text && selected.size === draft.size &&
    draft.face === "auto" && selected.color === draft.color && !draft.dx && !draft.dy && !draft.track;
  if (same || (!selected && !draft.text)) return others;
  const index = edits.findIndex(e => e.page === page && e.id === draft.id);
  if (index < 0) return [...others, draft];
  others.splice(index, 0, draft);
  return others;
}

function snapshot() { return {file,page,edits}; }
function hasChange(next) {
  if(next.length!==edits.length)return true;
  return next.some((edit,i)=>edit!==edits[i] && JSON.stringify(edit)!==JSON.stringify(edits[i]));
}
function dirty() {
  if (!file) return false;
  return file !== saved?.file || edits !== saved?.edits ||
    (draft && hasChange(pending()));
}
function remember() {
  past.push(snapshot());
  if (past.length>50) past.shift();
  future=[];
}
async function run(action) {
  if (busy) return;
  setBusy(true);
  try { return await action(); }
  catch(error) {
    const dialog=document.querySelector("dialog[open]");
    if (dialog) {
      let warning=dialog.querySelector(".error");
      if(!warning){warning=document.createElement("p");warning.className="error";dialog.append(warning);}
      warning.textContent=t(error.message);
    } else tell(error.message,6000);
  } finally { setBusy(false); }
}
async function applyChanges(next, index=page, nextFile=file) {
  const result=await request(nextFile,{page:index,edits:next,scale:Math.max(2,currentScale()*1.7)});
  remember();
  generation++;
  file=nextFile;
  page=index;
  edits=next;
  display(result);
}
function download(blob,suffix,name) {
  const a=document.createElement("a");
  a.href=URL.createObjectURL(blob);
  a.download=name || $("filename").textContent.replace(/\.[a-z0-9]{2,5}$/i,"")+" - "+suffix+".pdf";
  document.body.append(a);
  a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(a.href),60000);
}
const context = {
  state:()=>({...snapshot(),info,tool}), run, applyChanges, choose, tell, commit, navigate, download,
  exportPDF:()=>request(file,{page,edits,export:true,anonymous:anonymous()}),
  openFile, selectLine, askPassword,
};
const pictures=setupPictures(context);
setupDocuments(context);
setupConvert(context);
setupPrivacy(context);
$("file").accept = $("convertFiles").accept = $("extraFiles").accept = ACCEPT;

// Resolves with the password, or null when the person closes the window.
function askPassword(name, message) {
  return new Promise(done => {
    const dialog=$("passwordDialog");
    let value=null;
    $("lockedName").textContent=name;
    $("lockedMessage").textContent=t(message);
    $("password").value="";
    $("passwordForm").onsubmit=event=>{event.preventDefault();value=$("password").value;dialog.close();};
    dialog.addEventListener("close",()=>{$("password").value="";dialog.inert=false;done(value);},{once:true});
    dialog.showModal();
    dialog.inert=false;
    $("password").focus();
  });
}
async function unlock(blob, name) {
  let password;
  for(;;) {
    try { return await prepare(blob,password); }
    catch(error) {
      if(!(error instanceof Locked))throw error;
      password=await askPassword(name,error.message);
      if(password===null)return null;
    }
  }
}
// Reads the words in a scan or photo, so they can be edited like other text.
async function readPictures(automatic) {
  const show=p=>tell(t("Reading the text in this picture… ")+Math.round(Math.min(1,p)*100)+"%",0);
  show(0);
  let found=0;
  try { found=await readScan(file,page,show); }
  catch(error) {
    console.warn(error);
    tell("Could not read the text in this picture. Check your connection once, then it works offline.",7000);
    return;
  }
  await refresh();
  const read=info.lines.filter(l=>l.ocr), sure=read.reduce((n,l)=>n+l.confidence,0)/read.length;
  if(found && sure<60) return tell("This looks like handwriting or artwork, which Typefix cannot read well. Check every word.",8000);
  const unsure=info.lines.filter(l=>l.doubt?.length).length;
  tell(!found ? automatic ? "" : "No more text was found on this page." :
    t(found+(found === 1 ? " line" : " lines")+" found.","الأسطر اللي طلعت: "+found+".")+(unsure ? " "+t(unsure+" marked in orange may have a misread word.","الأسطر البرتقالية ("+unsure+") ممكن فيها كلمة انقرت غلط، راجعها.") : ""),6000);
}


function setBusy(on) {
  busy = on;
  $("editor").inert = on;
  $("actions").inert = on;
  $("home").inert = on;
  document.querySelectorAll("dialog").forEach(dialog=>dialog.inert=on);
}

async function openFile(blob, name) {
  if (!blob || busy || (dirty() && !confirm(t("Discard unsaved edits and open another PDF?")))) return;
  if (blob.size > 40*1024*1024) return tell(t("Choose a file under 40 MB."));
  setBusy(true);
  tell(t("Reading PDF…"), 0);
  try {
    // Work on a copy in memory, so moving or changing the original cannot break an edit.
    blob=new File([await blob.arrayBuffer()],name,{type:blob.type});
    let notes={};
    if(kindOf(blob)==="pdf") {
      const opened=await unlock(blob,name);
      if(!opened)return tell("");
      ({blob,notes}=opened);
    } else blob=await toPDF(blob);
    const result = await request(blob, {page:0, scale:2});
    resetPanel();
    file = blob;
    tool="edit";
    copiedStyle=null;
    pictures.clear();
    $("filename").textContent = name;
    document.title = t("Typefix · PDF editor");
    page = zoom = 0;
    edits = []; past = []; future = []; saved = snapshot();
    $("editor").hidden = false;
    $("home").hidden = true;
    $("actions").hidden = false;
    $("privacy").hidden = true;
    $("desk").scrollTo(0,0);
    display(result);
    choose("edit");
    tell("");
    if(result.needsReading)await readPictures(true);
    else if(notes.locked)tell("Opened. The copy you save will have no password.",6000);
    else if(notes.repaired)tell("This PDF was damaged. Typefix repaired it, so check the pages.",6000);
    else if(notes.fields)tell("Filled form boxes are now text you can edit.",5000);
  } catch (error) {
    tell(error.message,6000);
  } finally {
    setBusy(false);
  }
}

function currentScale() {
  if (zoom) return zoom;
  const desk = $("desk");
  const padding = parseFloat(getComputedStyle(desk).paddingLeft);
  return Math.min(1.55, (desk.clientWidth - padding*2) / info.w);
}

function layout() {
  if (!info) return;
  const scale = currentScale();
  $("paper").style.width = info.w * scale + "px";
  $("paper").style.height = info.h * scale + "px";
  $("fit").textContent = zoom ? Math.round(100*scale) + "%" : t("Fit");
  placeInline();
}

// On a phone the line opens for typing where it sits on the page. A box lower down
// ends up beside Safari's address button and arrows, above the keyboard.
const inlineParts = ["value","warning","fitText"].map(id => {
  const mark = document.createComment(id);
  $(id).before(mark);
  return {part:$(id), mark};
});
const pen = document.createElement("canvas").getContext("2d");

function openInline(ratio) {
  const box = $("inline");
  box.prepend(...inlineParts.map(p => p.part));
  box.dir = document.documentElement.dir;
  box.hidden = false;
  document.body.classList.add("typing");
  $("value").setAttribute("aria-label",t("Text"));
  const name = selected?.name || "";
  $("value").style.fontFamily = /times|serif|roman|georgia|garamond|cambria/i.test(name) && !/sans/i.test(name) ? "Times New Roman, serif" : /courier|mono/i.test(name) ? "Courier New, monospace" : "";
  $("value").style.fontWeight = /bold/i.test(name) ? 700 : 400;
  placeInline();
  const rect = box.getBoundingClientRect(), desk = $("desk").getBoundingClientRect();
  $("desk").scrollTop += rect.top-desk.top-Math.min(72,desk.height*.2);
  if (innerWidth <= 760) $("desk").scrollIntoView({block:"start"});
  $("value").focus({preventScroll:true});
  const at = caretAt(draft.text,ratio);
  $("value").setSelectionRange(at,at);
}

function closeInline() {
  if ($("inline").hidden) return;
  $("inline").hidden = true;
  document.body.classList.remove("typing");
  for (const {part,mark} of inlineParts) mark.after(part);
  $("value").removeAttribute("style");
  $("value").removeAttribute("aria-label");
}

function placeInline() {
  if ($("inline").hidden || !draft) return;
  const box = $("inline"), value = $("value"), scale = currentScale();
  const spot = info.changes.find(c => c.id === draft.id) || selected || draft;
  const paper = $("paper").getBoundingClientRect(), desk = $("desk").getBoundingClientRect();
  const room = $("desk").clientWidth-16, low = desk.left+8-paper.left;
  const size = Math.min(30,Math.max(16,(spot.size || draft.size)*scale));
  value.style.fontSize = size+"px";
  const style = getComputedStyle(value);
  pen.font = style.fontWeight+" "+size+"px "+style.fontFamily;
  const width = Math.min(room,Math.max(236,(spot.width || 0)*scale+26,pen.measureText(value.value).width+34));
  const start = isRTL(value.value) ? (spot.x+(spot.width || 0))*scale+13-width : spot.x*scale-13;
  box.style.width = width+"px";
  box.style.left = Math.max(low,Math.min(low+room-width,start))+"px";
  value.style.height = "0";
  value.style.height = Math.min(150,value.scrollHeight)+"px";
  box.style.top = Math.max(-8,(spot.y-(spot.size || draft.size)*.32)*scale-size*.7-10)+"px";
}

// Keeps the open line clear of the keyboard and of Safari's floating buttons.
function clearKeyboard() {
  const view = window.visualViewport;
  if (!view || $("inline").hidden || document.activeElement !== $("value")) return;
  const rect = $("inline").getBoundingClientRect();
  const over = Math.min(rect.bottom-(view.offsetTop+view.height-100),rect.top-view.offsetTop-8);
  if (over > 0) $("desk").scrollTop += over;
}
window.visualViewport?.addEventListener("resize",clearKeyboard);

function isRTL(text) { return /^[^A-Za-z\u0590-\u08ff]*[\u0590-\u08ff]/.test(text); }

// The cursor lands at the end of the word nearest the tap.
function caretAt(text, ratio) {
  if (ratio == null) return text.length;
  const goal = pen.measureText(text).width*(isRTL(text) ? 1-ratio : ratio);
  let best = 0, gap = Infinity;
  for (const stop of [0,...[...text.matchAll(/\S+/g)].map(m => m.index+m[0].length)]) {
    const off = Math.abs(pen.measureText(text.slice(0,stop)).width-goal);
    if (off < gap) { gap = off; best = stop; }
  }
  return best;
}

async function applyInline() {
  if (busy) return;
  if (!previewReady) {
    clearTimeout(timer);
    if (!$("inspector").checkValidity()) return $("inlineMore").click();
    setBusy(true);
    const ok = await refresh();
    setBusy(false);
    if (!ok) return;
  }
  if (commit() && innerWidth <= 760) window.scrollTo(0,0);
}
$("inline").oninput = () => { preview(); placeInline(); clearKeyboard(); };
$("inline").onclick = event => event.stopPropagation();
$("inlineApply").onclick = applyInline;
$("inlineCancel").onclick = () => discard();
$("inlineMore").onclick = () => { $("value").blur(); $("panel").scrollIntoView({block:"start"}); };

function target(item, change) {
  const pos = change || item;
  const btn = document.createElement("button");
  btn.className = "target" + (change ? " changed" : "") + (draft?.id === pos.id ? " active" : "") + (!change && item.doubt?.length ? " doubt" : "");
  btn.style.left = pos.x/info.w*100 + "%";
  btn.style.top = (pos.y-pos.size*.88)/info.h*100 + "%";
  btn.style.width = Math.max(pos.width, 6)/info.w*100 + "%";
  btn.style.height = pos.size*1.12/info.h*100 + "%";
  const angle = pos.angle ?? item?.angle;
  if (angle) { btn.style.transformOrigin = "0 78.6%"; btn.style.transform = "rotate("+angle+"rad)"; }
  const edit = pending().find(e => e.page === page && e.id === pos.id);
  const text = edit ? edit.text || t("Removed text") : item.text;
  btn.setAttribute("aria-label",text);
  btn.title = text;
  btn.onclick = event => {
    event.stopPropagation();
    const box = btn.getBoundingClientRect();
    if (commit()) selectLine(item, edit, event.detail ? (event.clientX-box.left)/box.width : null);
  };
  $("targets").append(btn);
}

function display(result) {
  restoreView();
  info = result;
  $("image").src = "data:image/png;base64," + result.image;
  $("count").textContent = result.count;
  $("page").value = page+1;
  $("page").max = result.count;
  $("prev").disabled = !page;
  $("next").disabled = page+1 >= result.count;
  layout();
  drawTargets();
  updatePanel();
}

function drawTargets() {
  $("targets").replaceChildren();
  pictures.render();
  if (tool !== "edit") return;
  const changed = new Map(info.changes.map(c => [c.id,c]));
  for (const line of info.lines) target(line, changed.get(line.id));
  for (const change of info.changes) if (change.id.startsWith("new-")) target(null, change);
}

function updatePanel() {
  $("undo").disabled = !past.length && !draft;
  $("redo").disabled = !future.length || !!draft;
  $("apply").disabled = !previewReady;
  $("logos").hidden=tool!=="image";
  $("inspector").hidden = !draft;
  $("help").hidden = !!draft || tool==="image";
  $("compare").hidden=!edits.length;
  $("readPage").hidden=tool!=="edit" || !(info.canRead || info.needsReading);
  if(tool==="image") return;
  if (draft) return;
  const hasText = info.lines.length || info.changes.length;
  $("hint").textContent = tool === "edit" ? (hasText ? t("Select a line") : t("No editable text")) :
    tool === "check" ? t("Place a checkmark") : t("Place your text");
  $("instructions").textContent = tool === "edit" ?
    (hasText ? t("Tap text on the page to edit it. Use Add text to fill a blank.") :
    t(info.canRead || info.needsReading ? "This page is a picture. Read its text to edit it, or use Add text." : "This page has no text. Use Add text or Check to fill it in.")) :
    t("Tap the page where the lower left corner should sit. Adjust the position before applying.");
  $("outlines").hidden = tool !== "edit" || !hasText;
  const list = $("historyList");
  list.replaceChildren();
  if (!edits.length) return;
  const heading = document.createElement("h2");
  heading.textContent = t("Changes (" + edits.length + ")", "تعديلاتك ("+edits.length+")");
  list.append(heading);
  for (const edit of edits) {
    const btn = document.createElement("button");
    btn.textContent = "".concat(t("p. ", "ص. "), edit.page+1, "   ") + (edit.kind==="image" ? edit.hidden ? t("Removed image") : t("Image") : edit.text || t("Removed text"));
    btn.onclick = async () => {
      if (page !== edit.page && !await navigate(edit.page)) return;
      if(edit.kind==="image") {
        choose("image");
        pictures.select(edit.id);
        return;
      }
      choose("edit");
      selectLine(info.lines.find(l => l.id === edit.id),edit);
      if ($("inline").hidden) document.querySelector(".target.active")?.scrollIntoView({block:"center"});
    };
    list.append(btn);
  }
}

function warn() {
  const change = info.changes.find(c => c.id === draft.id);
  const label = change?.label || (selected ? selected.ocr ? "Matched to the scan" : "Original PDF font" : t("Enter text to preview"));
  const [kind,font] = label.split(": ");
  $("match").textContent = font ? t(label, t(kind)+": "+t(font)) : t(label);
  $("match").classList.toggle("sub",label.startsWith("Substitute"));
  $("warning").textContent = "";
  $("fitText").hidden = true;
  if (selected?.doubt?.length) $("warning").textContent = t("Check this against the picture: ")+selected.doubt.join(", ");
  if (!change || !draft.text) return;
  $("fitText").hidden = !selected || change.width <= selected.width + .1;
  const {x,y,width,size} = change;
  const others = [...info.lines.filter(l => !info.changes.some(c => c.id === l.id)), ...info.changes];
  // The checks below only fit level lines.
  if (Math.abs(change.angle || 0) > .02) return;
  if (x < 0 || x+width > info.w || y-size*.8 < 0 || y > info.h) {
    $("warning").textContent = t("Text extends beyond the page. Adjust the size or position.");
  } else if (others.some(t => t.id !== draft.id && t.width && !(Math.abs(t.angle || 0) > .02) && Math.abs(t.y-y) < .78*Math.min(t.size,size)
     && x+width > t.x+1 && x < t.x+t.width-1)) {
    $("warning").textContent = t("Possible overlap. Check the preview or reduce the size.");
  } else if (selected && width > selected.width+1) {
    $("warning").textContent = t("This line is " + (width-selected.width).toFixed(1) + " pt wider. It stays on one line.", "أعرض بـ "+(width-selected.width).toFixed(1)+" نقطة، وباقي على سطر واحد");
  }
}

function selectLine(line, edit, ratio) {
  tell("");
  closeInline();
  selected = line;
  draft = edit ? {...edit} : {id:line.id,page,text:line.text,size:line.size,face:"auto",
    color:line.color,track:0,dx:0,dy:0};
  $("title").textContent = line ? t("Edit text") : draft.check ? t("Checkmark") : t("Add text");
  $("textLabel").hidden = $("fontInfo").hidden = $("spaceLabel").hidden = !!draft.check;
  $("textActions").hidden=!!draft.check;
  $("value").value = draft.text;
  $("face").replaceChildren(new Option(line ? line.ocr ? t("Match the scan") : line.name : t("Helvetica (default)"), "auto"));
  for (const family of ["Helvetica","Helvetica-Bold","Helvetica-Oblique","Times-Roman","Times-Bold","Times-Italic","Courier","Courier-Bold"]) {
    $("face").add(new Option(family,family));
  }
  for (const field of fields) $(field).value = draft[field];
  $("size").value = Number(draft.size.toFixed(4));
  showSource(line);
  previewReady = true;
  drawTargets();
  updatePanel();
  warn();
  if (!draft.check && (innerWidth <= 760 || matchMedia("(pointer:coarse)").matches)) return openInline(ratio);
  if (!draft.check) {
    $("value").focus({preventScroll:true});
    $("value").select();
  }
  if (innerWidth <= 760) {
    document.querySelector(".target.active")?.scrollIntoView({block:"center"});
    $("panel").scrollIntoView({block:"start"});
  }
}

function showSource(line) {
  const size = line && Number(line.size.toFixed(line.ocr ? 1 : 3));
  const spacing = line && Number((line.spacing || 0).toFixed(3));
  if (line?.ocr) return $("source").textContent = t("Read from the picture · about "+size+" pt","مقروء من الصورة، الخط تقريبًا "+size+" نقطة");
  $("source").textContent = line ? t(
    "Original · " + size + " pt · " + spacing + " pt spacing",
    "خط الملف · "+size+" نقطة · مسافة "+spacing+" نقطة"
  ) : "";
}

function resetPanel() {
  clearTimeout(timer);
  generation++;
  closeInline();
  draft = selected = null;
  previewReady = false;
}

async function refresh(index = page, changes = pending()) {
  const revision = ++generation;
  try {
    const scale = Math.min(5, Math.max(1.8, currentScale()*1.7));
    const result = await request(file, {page:index, edits:changes, scale});
    if (revision !== generation) return false;
    page = index;
    previewReady = true;
    display(result);
    if (draft) warn();
    return true;
  } catch (error) {
    if (revision !== generation) return false;
    if (draft) {
      $("match").textContent = t(error.message);
      if (!$("inline").hidden) $("warning").textContent = t(error.message);
    }
    else tell(error.message);
    $("page").value = page+1;
    return false;
  }
}

function preview() {
  clearTimeout(timer);
  generation++;
  previewReady = false;
  $("apply").disabled = true;
  draft.text = $("value").value.replace(/[\r\n]+/g," ");
  for (const key of fields) draft[key] = ["color","face"].includes(key) ? $(key).value : Number($(key).value);
  if (selected && draft.size === Number(selected.size.toFixed(4))) draft.size = selected.size;
  $("fitText").hidden = true;
  $("warning").textContent = "";
  if (!$("inspector").checkValidity()) {
    $("match").textContent = t("Check the measurements.");
    return;
  }
  $("match").textContent = t("Updating preview…");
  timer = setTimeout(() => refresh(), 240);
}

function commit() {
  if (!draft) return true;
  if (!previewReady) {
    tell(t("Check the preview before applying."));
    return false;
  }
  const next = pending();
  if (hasChange(next)) {
    remember();
    edits = next;
  }
  resetPanel();
  drawTargets();
  updatePanel();
  return true;
}

async function discard() {
  resetPanel();
  setBusy(true);
  await refresh();
  setBusy(false);
  updatePanel();
}

async function undo(redo) {
  if (busy) return;
  if (draft) return discard();
  const stack = redo ? future : past;
  if (!stack.length) return;
  const next = stack.at(-1);
  await run(async()=>{
    const result=await request(next.file,{page:next.page,edits:next.edits,scale:Math.max(2,currentScale()*1.7)});
    generation++;
    (redo ? past : future).push(snapshot());
    stack.pop();
    ({file,page,edits}=next);
    pictures.clear();
    display(result);
  });
}

async function navigate(index) {
  if (busy || !commit()) return false;
  index = Math.min(info.count-1, Math.max(0, Math.trunc(index)));
  setBusy(true);
  const ok = await refresh(index);
  if (ok) {
    $("desk").scrollTo(0,0);
    pictures.clear();
    drawTargets();
    // In a long scan, reading starts from the button, so turning pages stays quick.
    if (info.needsReading && info.count <= 5) await readPictures(true);
  }
  setBusy(false);
  return ok;
}

function choose(mode) {
  if (!commit()) return;
  if (mode!==tool) pictures.clear();
  tool = mode;
  tools.forEach(btn => btn.setAttribute("aria-pressed",String(btn.dataset.tool === tool)));
  $("targets").classList.toggle("place", tool !== "edit");
  drawTargets();
  updatePanel();
}

async function save() {
  if (busy || !file || !commit()) return;
  setBusy(true);
  tell(t("Preparing PDF…"),0);
  try {
    download(await context.exportPDF(),"edited");
    saved=snapshot();
    tell(t("Copy ready. Check your downloads."));
  } catch (error) {
    tell(error.message);
  } finally {
    setBusy(false);
  }
}

$("open").onclick = $("openAnother").onclick = () => $("file").click();
$("file").onchange = () => {
  const chosen = $("file").files[0];
  $("file").value = "";
  if (chosen) openFile(chosen, chosen.name);
};
$("sample").onclick = $("example").onclick = async () => {
  try {
    await openFile(await sampleLetter(),"Sample letter.pdf");
  } catch { tell(t("Could not open the sample. Try again.")); }
};
$("targets").onclick = event => {
  if (tool === "edit" || tool==="image") return;
  const bounds = $("paper").getBoundingClientRect();
  const check = tool === "check";
  choose("edit");
  selectLine(null, {id:"new-"+crypto.randomUUID(),page,check,text:check?"✓":"",
    x:(event.clientX-bounds.left)*info.w/bounds.width, y:(event.clientY-bounds.top)*info.h/bounds.height,
    size:check?14:12, color:"#101728",face:"auto",track:0,dx:0,dy:0,...(!check && copiedStyle || {})});
  if (!check) copiedStyle=null;
  if (check) preview();
};
$("readPage").onclick = () => run(() => readPictures(false));
$("show").onchange = () => $("targets").classList.toggle("show",$("show").checked);
tools.forEach(btn => btn.onclick = () => choose(btn.dataset.tool));
$("inspector").oninput = preview;
$("inspector").onsubmit = event => { event.preventDefault(); if (commit() && innerWidth<=760) window.scrollTo(0,0); };
$("cancel").onclick = discard;
$("fitText").onclick = () => {
  const change = info.changes.find(c => c.id === draft.id);
  if (!change || !selected) return;
  $("size").value = Math.max(.1, Math.floor(draft.size * selected.width / change.width * 1000) / 1000);
  preview();
};
$("remove").onclick = async () => {
  $("value").value = "";
  preview();
  clearTimeout(timer);
  setBusy(true);
  if (await refresh()) commit();
  setBusy(false);
};
$("save").onclick = save;
$("undo").onclick = () => undo(false);
$("redo").onclick = () => undo(true);
$("prev").onclick = () => navigate(page-1);
$("next").onclick = () => navigate(page+1);
$("page").onchange = () => navigate(Number($("page").value)-1);
function magnify(factor) {
  zoom = factor ? Math.max(.25,Math.min(4,currentScale()*factor)) : 0;
  layout();
  if (!draft || previewReady) refresh();
}
$("minus").onclick = () => magnify(.8);
$("plus").onclick = () => magnify(1.25);
$("fit").onclick = () => magnify(0);
window.addEventListener("resize",layout);
window.addEventListener("dragover",event => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  $("drop").hidden = false;
});
window.addEventListener("dragleave",event => { if (!event.relatedTarget) $("drop").hidden = true; });
window.addEventListener("drop",event => {
  event.preventDefault();
  $("drop").hidden = true;
  const blob = event.dataTransfer.files[0];
  if(blob && tool==="image" && blob.type.startsWith("image/"))pictures.upload(blob);
  else if (blob) openFile(blob,blob.name);
});
window.addEventListener("keydown", event => {
  if (!file || busy || document.querySelector("dialog[open]")) return;
  if (draft && event.key === "Escape") discard();
  if (draft && event.key === "Enter" && event.target === $("value")) {
    event.preventDefault();
    if ($("inline").hidden) commit();
    else applyInline();
  }
  if (!event.metaKey && !event.ctrlKey) return;
  if (event.key.toLowerCase() === "s") { event.preventDefault(); save(); }
  if (event.key.toLowerCase() === "z" && !draft) { event.preventDefault(); undo(event.shiftKey); }
});
window.addEventListener("beforeunload",event => {
  if (dirty()) { event.preventDefault(); event.returnValue = ""; }
});

$("insertDate").onclick=()=>{
  $("value").setRangeText(new Date().toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"}),$("value").selectionStart,$("value").selectionEnd,"end");
  preview();
};
$("copyStyle").onclick=()=>{
  const family=selected?.name||"";
  const face=draft.face!=="auto"?draft.face:/Times|serif/i.test(family)?"Times-Roman":/Courier/i.test(family)?"Courier":"Helvetica";
  copiedStyle={size:draft.size,color:draft.color,track:draft.track,face};
  if (commit()) {
    choose("add");
    tell(t("Tap a blank to use this size, color and spacing in "+face+".", "اضغط في مكان فاضي عشان تكتب بنفس الشكل، بخط "+face+"."));
  }
};
let showingOriginal=false;
$("compare").onclick=()=>run(async()=>{
  if(!showingOriginal){
    const original=await request(file,{page,scale:Math.max(2,currentScale()*1.7)});
    $("image").src="data:image/png;base64,"+original.image;
    $("targets").hidden=true;
    $("compare").textContent=t("Back to edits");
    showingOriginal=true;
    $("editor").querySelector("nav").inert=true;
    $("historyList").inert=true;
  }else restoreView();
});
function restoreView(){
  if(!showingOriginal)return;
  $("image").src="data:image/png;base64,"+info.image;
  $("targets").hidden=false;
  $("compare").textContent=t("View original");
  $("editor").querySelector("nav").inert=false;
  $("historyList").inert=false;
  showingOriginal=false;
}
document.addEventListener("click",event=>{
  if(showingOriginal && event.target!==$("compare"))restoreView();
},true);
document.querySelectorAll("[data-close]").forEach(btn=>btn.onclick=()=>btn.closest("dialog").close());
document.querySelectorAll("dialog").forEach(dialog=>{
  dialog.addEventListener("close",()=>dialog.querySelector(".error")?.remove());
});


setupLanguage(() => {
  $("message").textContent = t($("message").textContent);
  if (!info) return;
  layout();
  drawTargets();
  updatePanel();
  if (draft) {
    $("title").textContent = selected ? t("Edit text") : draft.check ? t("Checkmark") : t("Add text");
    if (!selected && $("face").options.length) $("face").options[0].textContent = t("Helvetica (default)");
    showSource(selected);
    if (previewReady) warn();
  }
});

function setupHomeNavigation() {
  const editor = $("editor");
  const originalBrand = document.querySelector("header .brand");
  const homeButton = document.createElement("button");
  homeButton.type = "button";
  homeButton.className = originalBrand.className;
  homeButton.style.paddingInline = "0";
  homeButton.append(...originalBrand.childNodes);
  homeButton.querySelector("i").setAttribute("aria-hidden", "true");
  originalBrand.replaceWith(homeButton);

  const confirmExit = document.createElement("dialog");
  confirmExit.setAttribute("aria-labelledby", "exitTitle");
  confirmExit.setAttribute("aria-describedby", "exitMessage");
  confirmExit.innerHTML = '<h2 id="exitTitle"></h2><p id="exitMessage"></p>' +
    '<div class="row"><button type="button" class="primary" id="keepEditing" autofocus></button>' +
    '<button type="button" class="danger" id="exitToHome"></button></div>';
  document.body.append(confirmExit);

  function labelHome() {
    const label = t("Typefix home", "رجوع لأول شاشة");
    homeButton.setAttribute("aria-label", label);
    homeButton.title = label;
  }

  function askToLeave() {
    if (confirmExit.open) return;
    $("exitTitle").textContent = t("Return to the homepage?", "ترجع لأول شاشة؟");
    $("exitMessage").textContent = dirty()
      ? t("Your unsaved changes will be lost.", "التعديلات اللي ما حفظتها بتروح عليك.")
      : t("Returning home will close the open PDF.", "الرجوع يقفل الملف المفتوح.");
    $("keepEditing").textContent = t("Keep editing", "كمّل الشغل");
    $("exitToHome").textContent = t("Exit to home", "اطلع لأول شاشة");
    confirmExit.showModal();
  }

  function clearEditor() {
    restoreView();
    resetPanel();
    file = info = saved = null;
    page = zoom = 0;
    edits = [];
    past = [];
    future = [];
    copiedStyle = null;
    pictures.clear();
    $("filename").textContent = "";
    $("image").removeAttribute("src");
    $("targets").replaceChildren();
    $("layer").replaceChildren();
    $("historyList").replaceChildren();
    $("value").value = "";
    $("drop").hidden = true;
    editor.hidden = true;
    $("actions").hidden = true;
    $("home").hidden = false;
    $("privacy").hidden = false;
    document.querySelectorAll("dialog[open]").forEach(dialog => dialog.close());
    tell("");
    window.scrollTo(0, 0);
    $("open").focus({preventScroll:true});
  }

  function removeEditorHash() {
    if (location.hash !== "#edit") return;
    const url = new URL(location.href);
    url.hash = "";
    history.replaceState(history.state, "", url);
  }

  removeEditorHash();
  const route = new MutationObserver(() => {
    if (!editor.hidden && location.hash !== "#edit") {
      history.pushState(null, "", "#edit");
    }
  });
  route.observe(editor, {attributes:true, attributeFilter:["hidden"]});
  new MutationObserver(labelHome).observe(document.documentElement, {
    attributes:true, attributeFilter:["lang"]
  });
  labelHome();

  homeButton.onclick = () => {
    if (file) askToLeave();
    else window.scrollTo(0, 0);
  };
  $("keepEditing").onclick = () => confirmExit.close();
  $("exitToHome").onclick = () => {
    clearEditor();
    if (location.hash === "#edit") history.back();
  };

  window.addEventListener("popstate", () => {
    if (!file) {
      removeEditorHash();
    } else if (location.hash !== "#edit") {
      history.pushState(null, "", "#edit");
      askToLeave();
    }
  });
}

setupHomeNavigation();
