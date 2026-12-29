// Turns a laid out web page into a PDF with real, searchable text. Each word is
// written exactly where the browser placed it.
import {layoutText, isArabic} from "./text.js";
const {PDFDocument, rgb} = window.PDFLib;
const PT = .75;
const measure = document.createElement("canvas").getContext("2d");

export function openFrame(width) {
  const frame = document.createElement("iframe");
  // No scripts run here, and the page's network rule applies inside it.
  frame.setAttribute("sandbox","allow-same-origin");
  frame.setAttribute("aria-hidden","true");
  frame.tabIndex = -1;
  frame.style.cssText = `position:fixed;left:-20000px;top:0;border:0;width:${width}px;height:1000px;pointer-events:none`;
  document.body.append(frame);
  const doc = frame.contentDocument;
  doc.open(); doc.write("<!doctype html><html><head></head><body></body></html>"); doc.close();
  return {doc, body:doc.body, close:() => frame.remove()};
}
export const PLAIN = `body{margin:0;color:#111;font:14.5px/1.5 Arial,Helvetica,sans-serif;overflow-wrap:anywhere}
h1{font-size:28px;line-height:1.2;margin:0 0 14px}h2{font-size:21px;margin:22px 0 8px}h3{font-size:17px;margin:18px 0 6px}p,ul,ol,blockquote,table,pre{margin:0 0 12px}
pre,code{font-family:"Courier New",monospace;font-size:13px;white-space:pre-wrap}img{max-width:100%}blockquote{border-left:3px solid #bbb;padding-left:12px}
table{border-collapse:collapse}td,th{border:1px solid #c8c8c8;padding:4px 7px;vertical-align:top;text-align:start}.sheet{font-size:12px}.sheet td{white-space:pre-wrap}`;
export function cleanHTML(source) {
  const doc = new DOMParser().parseFromString(source,"text/html");
  doc.querySelectorAll("script,iframe,object,embed,link,meta,base,form,noscript,template").forEach(el => el.remove());
  for (const el of doc.querySelectorAll("*")) for (const {name,value} of [...el.attributes])
    // Outside pictures would tell another site that this file was opened.
    if (/^on|^srcset$/i.test(name) || (/^(src|background|poster|data)$/i.test(name) && !/^data:image\//i.test(value.trim())) || (name === "style" && /url\(/i.test(value))) el.removeAttribute(name);
  for (const el of doc.querySelectorAll("style")) el.textContent = el.textContent.replace(/@import[^;]*;?/gi,"").replace(/url\((?!\s*["']?data:)[^)]*\)/gi,"none");
  return doc;
}

// Word numbers its lists with CSS counters, which cannot be read back. Count them here.
function numberLists(doc) {
  const counts = new Map(), win = doc.defaultView;
  const pairs = value => [...(value || "").matchAll(/([\w-]+)\s+(-?\d+)/g)].map(m => [m[1],+m[2]]);
  const roman = n => [["m",1000],["cm",900],["d",500],["cd",400],["c",100],["xc",90],["l",50],["xl",40],["x",10],["ix",9],["v",5],["iv",4],["i",1]].reduce((s,[r,v]) => { while (n >= v) { s += r; n -= v; } return s; },"");
  const alpha = n => { let s = ""; while (n > 0) { s = String.fromCharCode(97+(n-1)%26)+s; n = Math.floor((n-1)/26); } return s; };
  const show = (n,style="decimal") => ({"lower-roman":roman(n),"upper-roman":roman(n).toUpperCase(),"lower-alpha":alpha(n),"upper-alpha":alpha(n).toUpperCase(),"lower-latin":alpha(n),"upper-latin":alpha(n).toUpperCase(),"decimal-leading-zero":String(n).padStart(2,"0"),none:""})[style] ?? String(n);
  const step = cs => {
    for (const [k,v] of pairs(cs.counterReset)) counts.set(k,v);
    for (const [k,v] of pairs(cs.counterIncrement)) counts.set(k,(counts.get(k) || 0)+v);
    for (const [k,v] of pairs(cs.counterSet)) counts.set(k,v);
  };
  const jobs = [];
  for (const el of doc.body.querySelectorAll("*")) {
    step(win.getComputedStyle(el));
    const before = win.getComputedStyle(el,"::before"), {content} = before;
    if (!content || content === "none" || content === "normal") continue;
    step(before);
    let text = "";
    for (const m of content.matchAll(/"((?:[^"\\]|\\.)*)"|counters?\(([\w-]+)(?:,\s*"[^"]*")?(?:,\s*([\w-]+))?\)/g))
      text += m[2] ? show(counts.get(m[2]) || 0,m[3]) : m[1].replace(/\\([\da-f]{1,6})\s?/gi,(_,h) => String.fromCodePoint(parseInt(h,16))).replace(/\\(.)/g,"$1");
    if (!text.trim()) continue;
    const css = ["font","color","display","width","min-width","margin-inline-start","margin-left","text-indent","padding-inline-end","white-space"].map(k => k+":"+before.getPropertyValue(k)).join(";");
    jobs.push([el,text,css]);
  }
  const style = doc.createElement("style");
  style.textContent = ".typefix-numbered::before{content:none!important}";
  doc.head.append(style);
  for (const [el,text,css] of jobs) {
    const span = doc.createElement("span");
    span.style.cssText = css;
    span.textContent = text.replace(/[\ue000-\uf8ff]/g,"•");
    el.classList.add("typefix-numbered");
    el.prepend(span);
  }
}

const parseColor = value => {
  const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(value);
  return m && Number(m[4] ?? 1) > .02 ? {hex:"#"+[m[1],m[2],m[3]].map(v => Math.round(v).toString(16).padStart(2,"0")).join(""), alpha:Number(m[4] ?? 1)} : null;
};
function faceOf(cs) {
  const family = cs.fontFamily, bold = Number(cs.fontWeight) >= 600, italic = cs.fontStyle !== "normal";
  const kind = /mono|courier|consol/i.test(family) ? "Courier" : /times|cambria|georgia|garamond|roman|palatino|book antiqua|(^|[\s,])serif/i.test(family) ? "Times" : "Helvetica";
  const style = (bold ? "Bold" : "")+(italic ? (kind === "Times" ? "Italic" : "Oblique") : "");
  return kind+(style ? "-"+style : kind === "Times" ? "-Roman" : "");
}
async function collect(root) {
  const win = root.ownerDocument.defaultView, origin = root.getBoundingClientRect(), items = [];
  const box = r => ({x:r.left-origin.left, y:r.top-origin.top, w:r.width, h:r.height});
  const ascents = new Map();
  async function visit(el) {
    const cs = win.getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) < .02) return;
    const b = box(el.getBoundingClientRect());
    if (cs.display !== "contents" && b.w && b.h) {
      const back = parseColor(cs.backgroundColor);
      if (back) items.push({kind:"fill",...b,color:back});
      for (const [side,edge] of [["Top",{...b,h:0}],["Bottom",{...b,y:b.y+b.h,h:0}],["Left",{...b,w:0}],["Right",{...b,x:b.x+b.w,w:0}]]) {
        const size = parseFloat(cs["border"+side+"Width"]), color = parseColor(cs["border"+side+"Color"]);
        if (size && color && !["none","hidden"].includes(cs["border"+side+"Style"])) items.push({kind:"line",...edge,size,color});
      }
    }
    if (el.localName === "img") {
      await el.decode?.().catch(() => {});
      if (el.naturalWidth) items.push({kind:"image",...b,el});
      return;
    }
    if (cs.display === "list-item" && cs.listStyleType !== "none" && el.parentElement) {
      const n = [...el.parentElement.children].filter(c => c.localName === "li").indexOf(el)+(Number(el.parentElement.getAttribute("start")) || 1);
      const size = parseFloat(cs.fontSize), text = el.parentElement.localName === "ol" ? n+"." : "•";
      const w = size*(text.length*.5), rtl = cs.direction === "rtl";
      items.push({kind:"text",text,x:rtl ? b.x+b.w+size*.4 : b.x-w-size*.4,y:b.y+(parseFloat(cs.lineHeight) || size*1.2)/2-size*.58,w,h:size*1.15,size,face:"Helvetica",color:parseColor(cs.color)?.hex || "#000000",up:.8});
    }
    for (const node of el.childNodes) {
      if (node.nodeType === 1) { if (!["style","script","svg","canvas","video"].includes(node.localName)) await visit(node); continue; }
      if (node.nodeType !== 3 || !node.data.trim()) continue;
      const color = parseColor(cs.color);
      if (!color) continue;
      const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      if (!ascents.has(font)) {
        measure.font = font;
        const m = measure.measureText("Hg");
        ascents.set(font,m.fontBoundingBoxAscent/(m.fontBoundingBoxAscent+m.fontBoundingBoxDescent) || .8);
      }
      const range = root.ownerDocument.createRange(), common = {kind:"text",size:parseFloat(cs.fontSize),face:faceOf(cs),color:color.hex,up:ascents.get(font),
        under:cs.textDecorationLine.includes("underline"),strike:cs.textDecorationLine.includes("line-through")};
      const add = (text,r) => { if (r.width && r.height) items.push({...common,text:cs.textTransform === "uppercase" ? text.toUpperCase() : text,...box(r)}); };
      // Words on one line are written together, so the line can be edited and copied as one.
      const mixed = isArabic(node.data) && cs.direction !== "rtl";
      let line = null;
      const flush = () => { if (line) add(line.text,line.r); line = null; };
      for (const m of node.data.matchAll(/\S+/g)) {
        range.setStart(node,m.index); range.setEnd(node,m.index+m[0].length);
        const rects = [...range.getClientRects()].filter(r => r.width > .3);
        if (rects.length === 1) {
          const [r] = rects, between = line && node.data.slice(line.end,m.index);
          if (line && !mixed && Math.abs(r.top-line.r.top) < 2 && !(/pre/.test(cs.whiteSpace) && /\t| {2}/.test(between))) {
            const x = Math.min(r.left,line.r.left);
            line.text += " "+m[0]; line.r = new DOMRect(x,line.r.top,Math.max(r.right,line.r.right)-x,line.r.height);
          } else { flush(); line = {text:m[0],r}; }
          line.end = m.index+m[0].length;
          continue;
        }
        flush();
        // A long word that wraps: write each piece on its own line.
        let piece = "", area = null, at = m.index;
        for (const ch of m[0]) {
          range.setStart(node,at); range.setEnd(node,at += ch.length);
          const r = [...range.getClientRects()].filter(r => r.width > .3).at(-1) || new DOMRect(0,area?.top || 0,0,0);
          if (area && Math.abs(r.top-area.top) > 2) { add(piece,area); piece = ""; area = null; }
          piece += ch;
          if (r.width > .3) area = area ? new DOMRect(Math.min(area.left,r.left),area.top,Math.max(area.right,r.right)-Math.min(area.left,r.left),area.height) : r;
        }
        if (area) add(piece,area);
      }
      flush();
    }
  }
  await visit(root);
  return {items, height:origin.height, width:origin.width};
}

const picture = async (doc,cache,el) => {
  if (!cache.has(el.src)) cache.set(el.src,(async () => {
    const k = Math.min(1,2400/Math.max(el.naturalWidth,el.naturalHeight)), canvas = document.createElement("canvas");
    canvas.width = Math.max(1,Math.round(el.naturalWidth*k)); canvas.height = Math.max(1,Math.round(el.naturalHeight*k));
    const ctx = canvas.getContext("2d");
    ctx.drawImage(el,0,0,canvas.width,canvas.height);
    const {data} = ctx.getImageData(0,0,canvas.width,canvas.height);
    let clear = false;
    for (let i=3;i<data.length;i+=4*13) if (data[i] < 250) { clear = true; break; }
    const image = clear ? await doc.embedPng(canvas.toDataURL()) : await doc.embedJpg(canvas.toDataURL("image/jpeg",.92));
    canvas.width = canvas.height = 0;
    return image;
  })());
  return cache.get(el.src);
};

// parts: [{root, width, height, top, bottom, left}] in CSS pixels. Tall parts continue on new pages.
export async function layoutPDF(parts, progress = () => {}) {
  const doc = await PDFDocument.create({updateMetadata:false}), cache = new Map();
  for (const [index,part] of parts.entries()) {
    progress(index/parts.length);
    const {items,height} = await collect(part.root), {top=0,bottom=0,left=0} = part;
    const slices = [];
    let start = 0;
    while (start < height-1 || !slices.length) {
      const room = part.height-(slices.length ? top : part.firstTop ?? top)-(slices.length || height > part.height+1 ? bottom : 0);
      let cut = start+room;
      if (cut < height-1) for (let again=true;again;) {
        again = false;
        for (const it of items) if ((it.kind === "text" || it.kind === "image") && it.y < cut-.5 && it.y+it.h > cut+.5 && it.y > start+room*.2) { cut = it.y-1; again = true; }
      }
      slices.push([start,Math.min(cut,height)]);
      start = cut;
      if (slices.length > 2000) break;
    }
    for (const [n,[from,to]] of slices.entries()) {
      const page = doc.addPage([part.width*PT,part.height*PT]), lift = (n ? top : part.firstTop ?? top)-from;
      const flip = y => (part.height-y-lift)*PT;
      if (part.background) page.drawRectangle({x:0,y:0,width:part.width*PT,height:part.height*PT,color:tint(part.background)});
      for (const it of items) {
        if (it.y+it.h < from-.5 || it.y > to+.5) continue;
        const x = (it.x+left)*PT;
        if (it.kind === "fill") {
          const y0 = Math.max(from,it.y), y1 = Math.min(to,it.y+it.h);
          if (y1 > y0) page.drawRectangle({x,y:flip(y1),width:it.w*PT,height:(y1-y0)*PT,color:tint(it.color.hex),opacity:it.color.alpha});
        } else if (it.kind === "line") {
          const y0 = Math.max(from,it.y), y1 = Math.min(to,it.y+it.h);
          page.drawLine({start:{x,y:flip(y0)},end:{x:x+it.w*PT,y:flip(y1)},thickness:it.size*PT,color:tint(it.color.hex)});
        } else if (it.kind === "image") {
          if (it.y >= from-.5) page.drawImage(await picture(doc,cache,it.el),{x,y:flip(it.y+it.h),width:it.w*PT,height:it.h*PT});
        } else if (it.y >= from-.5) {
          let line = await layoutText(doc,it.text,{face:it.face,size:it.size*PT});
          // Justified lines get wider spaces, not wider letters.
          const gaps = it.text.split(" ").length-1, room = it.w*PT-line.width;
          if (gaps && !isArabic(it.text) && Math.abs(room) > line.width*.01 && room/gaps < it.size*PT*1.2 && room/gaps > -it.size*PT*.12) line = await layoutText(doc,it.text,{face:it.face,size:it.size*PT,space:room/gaps});
          const y = flip(it.y+it.h*it.up), stretch = line.width ? it.w*PT/line.width : 1;
          await line.paint(page,{x,y,color:it.color,stretch:stretch > .5 && stretch < 1.8 ? stretch : 1});
          for (const [on,shift] of [[it.under,-.1],[it.strike,.28]]) if (on) page.drawLine({start:{x,y:y+shift*it.size*PT},end:{x:x+it.w*PT,y:y+shift*it.size*PT},thickness:it.size*.05,color:tint(it.color)});
        }
      }
    }
  }
  return doc;
}
function tint(hex) { return rgb(...[1,3,5].map(i => parseInt(hex.slice(i,i+2),16)/255)); }
export {numberLists};
