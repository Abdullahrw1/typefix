// Converts between file types on this device. Every input becomes a PDF first,
// and every output is made from that PDF, so any pair works.
import {prepare, finish, lineIndex, pageCount, pagePicture, cropImage, searchable, Locked} from "./engine.js";
import {isRTL} from "./text.js";
import {t} from "./i18n.js";
import {zip, JSZip} from "./zip.js";
import {workbookHTML, slidesHTML, writeWord, writeExcel, escape} from "./office.js";
import {openFrame, cleanHTML, numberLists, layoutPDF, PLAIN} from "./layout.js";
const {PDFDocument} = window.PDFLib;
const A4 = [794,1123], EDGE = 64;
const ending = name => (/\.([a-z0-9]+)$/i.exec(name)?.[1] || "").toLowerCase();
const plainName = name => name.replace(/\.[a-z0-9]+$/i,"");
const PICTURES = ["jpg","jpeg","png","webp","gif","bmp","svg","avif","heic","heif","tif","tiff","jfif"];
const PAGES = {docx:word, xlsx:excel, xlsm:excel, pptx:powerpoint, csv:csv, tsv:csv, txt:plain, md:markdown, html:web, htm:web};
export const ACCEPT = [".pdf",...PICTURES.map(e => "."+e),...Object.keys(PAGES).map(e => "."+e),"image/*"].join(",");
export function kindOf(file) {
  const ext = ending(file.name || "");
  if (ext === "pdf" || file.type === "application/pdf") return "pdf";
  if (PICTURES.includes(ext) || file.type?.startsWith("image/")) return "picture";
  if (PAGES[ext]) return ext;
  if (["doc","xls","ppt"].includes(ext)) throw Error("This is an older Office format. Open it in Office, save it as ."+ext+"x, then try again.");
  throw Error("This file type is not supported yet.");
}

const script = (src,name) => window[name] ? Promise.resolve() : new Promise((done,fail) => {
  const el = document.createElement("script");
  el.src = src; el.onload = done; el.onerror = () => { el.remove(); fail(Error("Could not load this tool. Check your connection once, then it works offline.")); };
  document.head.append(el);
});

// Draws any picture on a canvas. The copy carries no location or camera details.
export async function pictureCanvas(file, limit=6000) {
  let blob = file;
  const ext = ending(file.name || "");
  const show = async source => {
    const url = URL.createObjectURL(source);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const w = img.naturalWidth || 1200, h = img.naturalHeight || 1200;
      const k = Math.min(ext === "svg" ? Math.max(1,2000/Math.max(w,h)) : 1,limit/Math.max(w,h),Math.sqrt(16e6/w/h));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1,Math.round(w*k)); canvas.height = Math.max(1,Math.round(h*k));
      canvas.getContext("2d",{willReadFrequently:true}).drawImage(img,0,0,canvas.width,canvas.height);
      return canvas;
    } finally { URL.revokeObjectURL(url); }
  };
  if (ext === "svg" && file.type !== "image/svg+xml") blob = new Blob([file],{type:"image/svg+xml"});
  try { return await show(blob); }
  catch {
    const head = new TextDecoder("latin1").decode(await file.slice(4,12).arrayBuffer());
    if (!/^ftyp(hei|hev|mif|msf)/.test(head)) throw Error(/^tiff?$/.test(ext) ? "This browser cannot open TIFF pictures. Try Safari." : "Could not read that picture.");
    const {heicTo} = await import("./heic.js");
    return show(await heicTo({blob:file,type:"image/jpeg",quality:.95}));
  }
}
const onWhite = canvas => {
  const flat = document.createElement("canvas");
  flat.width = canvas.width; flat.height = canvas.height;
  const ctx = flat.getContext("2d");
  ctx.fillStyle = "white"; ctx.fillRect(0,0,flat.width,flat.height);
  ctx.drawImage(canvas,0,0);
  return flat;
};
const encode = async (canvas,type,quality) => {
  const blob = await new Promise(done => canvas.toBlob(done,type,quality));
  if (!blob || blob.type !== type) throw Error("This browser cannot save that picture type. Try PNG or JPG.");
  return blob;
};
// The page takes the shape of the picture, with no added border.
export async function picturePDF(file) {
  const canvas = onWhite(await pictureCanvas(file)), doc = await PDFDocument.create({updateMetadata:false});
  const image = await doc.embedJpg(await (await encode(canvas,"image/jpeg",.94)).arrayBuffer());
  const k = 842/Math.max(canvas.width,canvas.height);
  doc.addPage([canvas.width*k,canvas.height*k]).drawImage(image,{x:0,y:0,width:canvas.width*k,height:canvas.height*k});
  canvas.width = canvas.height = 0;
  return new Blob([await doc.save()],{type:"application/pdf"});
}

async function flow(html, {size=A4, edge=EDGE, css="", rtl}={}) {
  const frame = openFrame(size[0]-edge*2);
  try {
    const style = frame.doc.createElement("style");
    style.textContent = PLAIN+css;
    frame.doc.head.append(style);
    frame.body.innerHTML = typeof html === "string" ? html : "";
    if (typeof html !== "string") for (const node of [...html.body.childNodes]) frame.body.append(frame.doc.adoptNode(node));
    frame.body.dir = rtl ?? isRTL(frame.body.textContent) ? "rtl" : "ltr";
    await frame.doc.fonts.ready;
    return await finish(await layoutPDF([{root:frame.body,width:size[0],height:size[1],top:edge,bottom:edge,left:edge}]));
  } finally { frame.close(); }
}
async function readText(file) {
  const data = new Uint8Array(await file.arrayBuffer());
  if (data[0] === 255 && data[1] === 254) return new TextDecoder("utf-16le").decode(data);
  try { return new TextDecoder("utf-8",{fatal:true}).decode(data); }
  catch { return new TextDecoder("windows-1256").decode(data); }
}
async function plain(file) {
  const text = await readText(file);
  return flow(text.split(/\r?\n/).map(line => `<div dir=auto style="white-space:pre-wrap">${escape(line) || "&nbsp;"}</div>`).join(""));
}
async function markdown(file) {
  const {marked} = await import("./marked.js");
  return flow(cleanHTML(marked.parse(await readText(file))));
}
async function web(file) { return flow(cleanHTML(await readText(file))); }
async function csvRows(file) {
  const text = await readText(file), first = text.split("\n",1)[0];
  const mark = ["\t",";",","].sort((a,b) => first.split(b).length-first.split(a).length)[0], rows = [[""]];
  let quoted = false;
  for (let i=0;i<text.length;i++) {
    const ch = text[i], row = rows.at(-1);
    if (quoted) { if (ch !== '"') row[row.length-1] += ch; else if (text[i+1] === '"') { row[row.length-1] += '"'; i++; } else quoted = false; }
    else if (ch === '"') quoted = true;
    else if (ch === mark) row.push("");
    else if (ch === "\n") rows.push([""]);
    else if (ch !== "\r") row[row.length-1] += ch;
  }
  return rows.filter(row => row.some(v => v.trim()));
}
async function csv(file) {
  const filled = await csvRows(file);
  return sheetPDF([{columns:Math.max(...filled.map(r => r.length),1),html:"<table class=sheet>"+filled.map(row => "<tr>"+row.map(v => `<td dir=auto>${escape(v)}</td>`).join("")+"</tr>").join("")+"</table>"}]);
}
async function sheetPDF(sheets) {
  const parts = [], frames = [];
  try {
    for (const sheet of sheets) {
      // Wide sheets turn sideways, and very wide ones shrink to fit the page.
      const size = sheet.columns > 6 ? [A4[1],A4[0]] : A4, edge = 40, room = size[0]-edge*2, frame = openFrame(room);
      frames.push(frame);
      const style = frame.doc.createElement("style");
      style.textContent = PLAIN+"td{white-space:nowrap!important}";
      frame.doc.head.append(style);
      frame.body.innerHTML = sheet.html;
      frame.body.dir = isRTL(frame.body.textContent) ? "rtl" : "ltr";
      const table = frame.body.firstElementChild, k = room/table.getBoundingClientRect().width;
      if (k < 1) { style.textContent = PLAIN+(k < .6 ? `td{max-width:${Math.max(120,Math.round(room/Math.min(sheet.columns,8)))}px}` : "td{white-space:nowrap!important}"); }
      const wide = table.getBoundingClientRect().width, z = Math.min(1,room/wide);
      if (z < 1) table.style.zoom = z;
      parts.push({root:frame.body,width:size[0],height:size[1],top:edge,bottom:edge,left:edge});
    }
    return await finish(await layoutPDF(parts));
  } finally { frames.forEach(f => f.close()); }
}
async function excel(file) { return sheetPDF(await workbookHTML(file)); }
async function powerpoint(file) {
  const {width,height,slides} = await slidesHTML(file), frame = openFrame(width);
  try {
    frame.doc.head.innerHTML = "<style>body{margin:0;font-family:Arial,sans-serif}.slide{position:relative;overflow:hidden}.grid{border-collapse:collapse}.grid td{border:1px solid #c8c8c8;padding:4px 7px}p{line-height:1.15}</style>";
    frame.body.innerHTML = slides.join("");
    return await finish(await layoutPDF([...frame.body.children].map(root => ({root,width,height}))));
  } finally { frame.close(); }
}
async function word(file) {
  window.JSZip = JSZip;
  await script("./docx-preview.js","docx");
  const frame = openFrame(1100);
  try {
    await window.docx.renderAsync(file,frame.body,frame.doc.head,{inWrapper:false,ignoreLastRenderedPageBreak:false,useBase64URL:true,experimental:true}).catch(() => { throw Error("This Word file could not be read. Save it as .docx and try again."); });
    const style = frame.doc.createElement("style");
    style.textContent = "body{margin:0;background:white}section.docx{margin:0!important;box-shadow:none!important;overflow:visible!important}";
    frame.doc.head.append(style);
    await new Promise(done => setTimeout(done,600));
    numberLists(frame.doc);
    const sections = [...frame.body.querySelectorAll("section.docx")];
    if (!sections.length) throw Error("This Word file could not be read. Save it as .docx and try again.");
    return await finish(await layoutPDF(sections.map(root => {
      const cs = frame.doc.defaultView.getComputedStyle(root), box = root.getBoundingClientRect();
      const height = parseFloat(cs.minHeight) || box.width*1.294;
      return {root,width:box.width,height:Math.min(height,box.height+height),firstTop:0,top:parseFloat(cs.paddingTop) || 40,bottom:parseFloat(cs.paddingBottom) || 40};
    })));
  } finally { frame.close(); }
}
// A spreadsheet stays one sheet per sheet, however many pages it would print on.
async function sheetRows(file, kind) {
  if (/^[ct]sv$/.test(kind)) return [{name:"Sheet 1",rows:await csvRows(file)}];
  return (await workbookHTML(file)).map(({name,html}) => ({name,rows:[...cleanHTML(html).querySelectorAll("tr")].map(tr => [...tr.cells].flatMap(td => [td.textContent,...Array(td.colSpan-1).fill("")]))}));
}
export async function toPDF(file, password) {
  const kind = kindOf(file);
  if (kind === "pdf") return (await prepare(file,password)).blob;
  if (kind === "picture") return picturePDF(file);
  return PAGES[kind](file);
}

// Groups the lines of a page into paragraphs and tables, in reading order.
function structure({rows,width,height}) {
  if (!rows.length) return {blocks:[],width,height,margin:54,top:54};
  const weight = new Map();
  for (const r of rows) { const a = Math.round((r.angle || 0)*10)/10; weight.set(a,(weight.get(a) || 0)+r.text.length); }
  const main = [...weight].sort((a,b) => b[1]-a[1])[0][0], cos = Math.cos(main), sin = Math.sin(main);
  if (Math.abs(sin) > .7) [width,height] = [height,width];
  const lines = rows.filter(r => Math.abs((r.angle || 0)-main) < .12 && r.text.trim()).map(r => ({...r,x:r.x*cos+r.y*sin,y:-r.x*sin+r.y*cos}));
  const minX = Math.min(...lines.map(l => l.x)), minY = Math.min(...lines.map(l => l.y-l.size));
  if (minX < 0) lines.forEach(l => l.x += width);
  if (minY < 0) lines.forEach(l => l.y += height);
  // Split newspaper style columns before joining lines across the page.
  function regions(list) {
    if (list.length < 8) return [list];
    const mid = [...new Set(list.map(l => Math.round(l.x)))].filter(x => x > Math.min(...list.map(l => l.x))+width*.2);
    for (const x of mid) {
      const right = list.filter(l => l.x >= x-3), left = list.filter(l => l.x < x-3);
      if (right.length < 4 || left.length < 4 || left.some(l => l.x+l.width > x-6)) continue;
      const long = side => side.filter(l => l.text.length > 22).length > side.length*.6;
      if (long(left) && long(right)) return isRTL(list.map(l => l.text).join(" ")) ? [...regions(right),...regions(left)] : [...regions(left),...regions(right)];
    }
    return [list];
  }
  const left = Math.min(...lines.map(l => l.x)), right = Math.max(...lines.map(l => l.x+l.width)), blocks = [];
  for (const region of regions(lines)) {
    const bands = [];
    for (const l of [...region].sort((a,b) => a.y-b.y)) {
      const band = bands.at(-1);
      if (band && Math.abs(l.y-band.y) < Math.min(l.size,band.size)*.45) band.cells.push(l);
      else bands.push({y:l.y,size:l.size,cells:[l]});
    }
    for (const band of bands) {
      band.cells.sort((a,b) => a.x-b.x);
      const cells = [];
      for (const l of band.cells) {
        const last = cells.at(-1), end = last && last.at(-1).x+last.at(-1).width;
        if (last && l.x-end < l.size*.85) last.push(l); else cells.push([l]);
      }
      band.cells = cells.map(parts => {
        const rtl = isRTL(parts.map(p => p.text).join(" "));
        const runs = (rtl ? [...parts].reverse() : parts).map((p,i,list) => {
          const next = list[i+1], gap = next && (rtl ? p.x-next.x-next.width : next.x-p.x-p.width);
          return {text:p.text.trim()+(next && (gap > p.size*.12 || /\s$/.test(p.text) || /^\s/.test(next.text)) ? " " : ""),face:p.face,size:p.size,color:p.color,rtl};
        });
        return {runs,rtl,x:parts[0].x,end:Math.max(...parts.map(p => p.x+p.width))};
      });
      band.size = Math.max(...band.cells.flatMap(c => c.runs.map(r => r.size)));
    }
    for (let i=0;i<bands.length;) {
      let j = i;
      while (j < bands.length && bands[j].cells.length > 1 && (j === i || bands[j].y-bands[j-1].y < bands[j].size*4)) j++;
      if (j-i >= 2) {
        const columns = [];
        for (const c of bands.slice(i,j).flatMap(b => b.cells).sort((a,b) => a.x-b.x)) {
          const last = columns.at(-1);
          if (last && c.x < last.end-2) last.end = Math.max(last.end,c.end); else columns.push({x:c.x,end:c.end});
        }
        if (columns.length > 1) {
          const rtl = bands.slice(i,j).flatMap(b => b.cells).filter(c => c.rtl).length > (j-i);
          const table = bands.slice(i,j).map(b => { const row = Array(columns.length).fill(null); for (const c of b.cells) { const k = columns.findIndex(col => c.x < col.end); row[k] = row[k] ? [...row[k],...c.runs] : c.runs; } return rtl ? row.reverse() : row; });
          const sizes = columns.map((c,k) => (columns[k+1]?.x ?? Math.max(c.end,right))-c.x+2);
          blocks.push({kind:"table",y:bands[i].y,rows:table,columns:rtl ? sizes.reverse() : sizes,rtl});
          i = j; continue;
        }
      }
      const b = bands[i], cell = b.cells[0], before = bands[i-1], last = blocks.at(-1);
      const runs = b.cells.flatMap((c,k) => k ? [{...c.runs[0],text:"\u2003"},...c.runs] : c.runs);
      const gap = before ? b.y-before.y : 0, near = before && gap < b.size*1.75;
      const full = before && (cell.rtl ? before.cells[0].x < left+(right-left)*.2 : before.cells.at(-1).end > left+(right-left)*.78);
      const same = last?.kind === "text" && last.band === i-1 && near && full && Math.abs(last.runs.at(-1).size-b.size) < b.size*.08 && last.runs.at(-1).face === runs[0].face && last.rtl === cell.rtl && !/^(\d+[.)]|[•\-–])\s/.test(runs[0].text);
      if (same) {
        const tail = last.runs.at(-1);
        tail.text = /[a-z]-$/.test(tail.text) && /^[a-z]/.test(runs[0].text) ? tail.text.slice(0,-1) : tail.text.trimEnd()+" ";
        last.runs.push(...runs); last.band = i;
      } else {
        const mid = (cell.x+b.cells.at(-1).end)/2, wide = b.cells.at(-1).end-cell.x;
        blocks.push({kind:"text",y:b.y,band:i,runs,rtl:cell.rtl,before:before ? Math.max(0,gap-b.size*1.2) : 0,
          center:Math.abs(mid-width/2) < 6 && wide < (right-left)*.8,indent:cell.rtl ? right-b.cells.at(-1).end : cell.x-left});
        if (blocks.at(-1).center) blocks.at(-1).indent = 0;
      }
      i++;
    }
  }
  const top = Math.min(...lines.map(l => l.y-l.size));
  return {blocks,width,height,margin:Math.max(18,Math.min(left,width-right,90)),top:Math.max(14,Math.min(top,120))};
}

const csvBlob = rows => new Blob(["\ufeff"+rows.map(row => row.map(v => /[",\n]/.test(v || "") ? '"'+v.replace(/"/g,'""')+'"' : v || "").join(",")).join("\r\n")],{type:"text/csv;charset=utf-8"});
export const OUTPUTS = {pdf:"PDF", docx:"Word", xlsx:"Excel", jpg:"JPG", png:"PNG", webp:"WebP", txt:"Text", csv:"CSV"};
// Returns a list of {name, blob}.
async function fromPDF(pdf, target, name, progress) {
  const count = await pageCount(pdf), number = i => count > 1 ? " "+String(i+1).padStart(String(count).length,"0") : "";
  if (target === "pdf") return [{name:name+".pdf",blob:await searchable(pdf,progress)}];
  if (["jpg","png","webp"].includes(target)) {
    const list = [];
    for (let i=0;i<count;i++) {
      progress(i/count);
      list.push({name:name+number(i)+"."+target,blob:await pagePicture(pdf,i,200,target === "jpg" ? "image/jpeg" : "image/"+target,.92)});
    }
    return list;
  }
  const pages = [];
  let letters = 0;
  for (let i=0;i<count;i++) {
    const info = await lineIndex(pdf,i,{read:true,progress:p => progress((i+p)/count)});
    progress((i+1)/count);
    const page = structure(info);
    letters += info.rows.length;
    if (target === "docx") for (const image of info.images) {
      if (image.w*image.h < 200) continue;
      const data = await cropImage(pdf,i,[],image), fit = Math.min(1,(page.width-page.margin*2)/image.w);
      const block = {kind:"picture",y:image.y,width:image.w*fit,height:image.h*fit,data:Uint8Array.from(atob(data.split(",")[1]),c => c.charCodeAt(0))};
      const at = page.blocks.findIndex(b => b.y > image.y+4);
      page.blocks.splice(at < 0 ? page.blocks.length : at,0,block);
    }
    pages.push(page);
  }
  if (!letters && target !== "docx") throw Error("No readable text was found in this file.");
  const say = runs => (runs || []).map(r => r.text).join("").trim();
  if (target === "docx") return [{name:name+".docx",blob:writeWord(pages)}];
  if (target === "xlsx" || target === "csv") {
    const sheets = pages.map((p,i) => ({name:"Page "+(i+1),rows:p.blocks.flatMap(b => b.kind === "table" ? [...b.rows.map(r => r.map(say)),[]] : b.kind === "text" ? [[say(b.runs)]] : [])}));
    return [target === "csv" ? {name:name+".csv",blob:csvBlob(sheets.flatMap(s => s.rows))} : {name:name+".xlsx",blob:writeExcel(sheets)}];
  }
  return [{name:name+".txt",blob:new Blob(["\ufeff"+pages.map(p => p.blocks.map(b => b.kind === "table" ? b.rows.map(r => r.map(say).join("\t")).join("\n") : say(b.runs)).join("\n")).join("\n\n")],{type:"text/plain;charset=utf-8"})}];
}
export async function convertPDF(pdf, target, name, progress=() => {}) { return pack(await fromPDF(pdf,target,name,progress),name); }
async function pack(list, name) {
  if (list.length === 1) return list[0];
  const seen = new Set();
  return {name:name+".zip",blob:zip(await Promise.all(list.map(async (f,i) => {
    let label = f.name;
    if (seen.has(label)) label = label.replace(/(\.[^.]+)$/," ("+(i+1)+")$1");
    seen.add(label);
    return {name:label,data:new Uint8Array(await f.blob.arrayBuffer())};
  })))};
}
export async function convertFiles(files, target, {join=true, password, unlock, progress=() => {}}={}) {
  const out = [], pdfs = [];
  for (const [i,original] of files.entries()) {
    const file = new File([await original.arrayBuffer()],original.name || "File",{type:original.type});
    const step = p => progress((i+Math.min(1,p))/files.length), name = plainName(file.name || "File");
    step(0);
    if (kindOf(file) === "picture" && ["jpg","png","webp"].includes(target)) {
      const canvas = await pictureCanvas(file);
      const type = target === "jpg" ? "image/jpeg" : "image/"+target;
      out.push({name:name+"."+target,blob:await encode(target === "jpg" ? onWhite(canvas) : canvas,type,.93)});
      continue;
    }
    const kind = kindOf(file);
    if (["csv","tsv","xlsx","xlsm"].includes(kind) && ["xlsx","csv"].includes(target)) {
      const sheets = await sheetRows(file,kind);
      if (target === "xlsx") out.push({name:name+".xlsx",blob:writeExcel(sheets)});
      else for (const s of sheets) out.push({name:name+(sheets.length > 1 ? " "+s.name : "")+".csv",blob:csvBlob(s.rows)});
      continue;
    }
    // Ask for a password once per locked file.
    let pdf, key = password;
    for (;;) {
      try { pdf = await toPDF(file,key); break; }
      catch (error) {
        if (!(error instanceof Locked) || !unlock) throw error;
        key = await unlock(file.name,error.message);
        if (key === null) throw Error("This PDF needs its password.");
      }
    }
    if (target === "pdf" && join && files.length > 1) pdfs.push(await searchable(pdf,step));
    else out.push(...await fromPDF(pdf,target,name,step));
  }
  if (pdfs.length) {
    const doc = await PDFDocument.create({updateMetadata:false});
    for (const pdf of pdfs) { const from = await PDFDocument.load(await pdf.arrayBuffer(),{updateMetadata:false}); for (const page of await doc.copyPages(from,from.getPageIndices())) doc.addPage(page); }
    return {name:"Combined.pdf",blob:await finish(doc)};
  }
  return pack(out,files.length === 1 ? plainName(files[0].name || "File") : "Converted files");
}
export {Locked};

const $ = id => document.getElementById(id);
const COMMON = ["pdf","docx","xlsx","jpg","png","txt","webp","csv"];
export function setupConvert({state, run, commit, exportPDF, download, askPassword}) {
  let files = null, result = null;
  function reset() {
    result = null;
    $("convertStatus").textContent = "";
    $("saveConverted").hidden = true;
    $("startConvert").hidden = false;
    $("joinRow").hidden = !(files && files.length > 1 && $("convertTo").value === "pdf");
  }
  function show(list) {
    files = list;
    let kinds = ["pdf"];
    if (files) try { kinds = files.map(kindOf); } catch (error) { return error; }
    const same = kinds.every(k => k === kinds[0]) && kinds[0];
    const scan = same === "pdf";
    $("convertTo").replaceChildren(...COMMON.filter(k => k !== same || k === "pdf").map(k => new Option(scan && k === "pdf" ? t("Searchable PDF") : OUTPUTS[k] === "Text" ? t("Text file") : OUTPUTS[k],k)));
    $("convertTo").value = scan ? "docx" : "pdf";
    $("convertNames").textContent = files ? files.map(f => f.name).join(", ") : $("filename").textContent;
    reset();
    $("convertDialog").showModal();
  }
  $("convert").onclick = () => $("convertFiles").click();
  $("convertFiles").onchange = () => {
    const list = [...$("convertFiles").files];
    $("convertFiles").value = "";
    if (list.length) run(async () => { const error = show(list); if (error) throw error; });
  };
  $("convertThis").onclick = () => { if (commit()) show(null); };
  $("convertTo").onchange = reset;
  $("startConvert").onclick = () => run(async () => {
    reset();
    const target = $("convertTo").value, progress = p => $("convertStatus").textContent = t("Converting… ")+Math.round(Math.min(1,p)*100)+"%";
    progress(0);
    try {
      result = files ? await convertFiles(files,target,{join:$("joinFiles").checked,progress,unlock:askPassword}) :
        await convertPDF(await exportPDF(),target,plainName($("filename").textContent),progress);
    } catch (error) { $("convertStatus").textContent = ""; throw error; }
    $("convertStatus").textContent = t("Ready: ")+result.name;
    $("startConvert").hidden = true;
    $("saveConverted").hidden = false;
    $("saveConverted").focus();
  });
  $("saveConverted").onclick = () => { if (result) download(result.blob,"",result.name); };
  $("convertDialog").addEventListener("close",() => { files = result = null; });
}
