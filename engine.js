import { getDocument, OPS, Util, AnnotationMode, PDFWorker } from "./pdf.min.mjs";
import {walk, scan, withoutHiddenText} from "./stream.js";
import {layoutText, isRTL, isArabic} from "./text.js";
const {PDFDocument, PDFName, PDFArray, PDFDict, PDFRef, PDFRawStream, PDFStream, PDFString, PDFHexString, decodePDFRawStream} = window.PDFLib;
const asset = dir => new URL(dir, import.meta.url).href;
// Start the PDF reader from a blob so it inherits the page's network rule.
const readerWorker = new PDFWorker({port:new Worker(URL.createObjectURL(new Blob(
  [`import ${JSON.stringify(asset("./pdf.worker.min.mjs"))};`], {type:"text/javascript"})), {type:"module"})});
const readerFor = (bytes, password) => getDocument({
  data: bytes.slice(), password, worker:readerWorker, fontExtraProperties:true, isEvalSupported:false,
  standardFontDataUrl:asset("./standard_fonts/"), cMapUrl:asset("./cmaps/"),
  cMapPacked:true, wasmUrl:asset("./wasm/"), useWorkerFetch:true
}).promise;
const name = value => PDFName.of(value);
const binary = bytes => {
  let text = "";
  for (let i=0;i<bytes.length;i+=16384) text += String.fromCharCode(...bytes.subarray(i,i+16384));
  return text;
};
const num = value => Number(value.toFixed(6)).toString();
const identity = [1,0,0,1,0,0];
const streamText = stream => {
  if (stream instanceof PDFRawStream) return binary(decodePDFRawStream(stream).decode());
  return stream?.getUnencodedContents ? binary(stream.getUnencodedContents()) : "";
};
function content(page) {
  const value = page.node.Contents();
  if (!value) return "";
  const streams = value instanceof PDFArray ? Array.from({length:value.size()},(_,i)=>value.lookup(i)) : [value];
  return streams.map(streamText).join("\n");
}
const typeOf = (dict, key="Subtype") => dict?.lookup?.(name(key))?.toString();
const formOf = (resources, key) => {
  const objects = resources?.lookup(name("XObject"));
  const object = objects instanceof PDFDict ? objects.lookup(name(key)) : null;
  return object?.dict && typeOf(object.dict) === "/Form" ? object : null;
};

// One layer per drawing stream: the page itself, then every form placed inside it.
function layerFor(raw, resources, parent, call) {
  const layer = {raw, resources, parent, call, next:0, form:0, ...scan(raw)};
  layer.forms = layer.calls.filter(c => formOf(resources, c.name));
  return layer;
}
const dot = (p,q) => p[0]*q[0]+p[1]*q[1];
const STRANGE = /[\x00-\x1f\x7f-\x9f\ufffd\ue000-\uf8ff]/;

function readPage(pdfPage, page, ops, visible) {
  const viewport = pdfPage.getViewport({scale:1});
  const raw = content(page);
  const root = layerFor(raw, page.node.Resources());
  const layers = [root], rows = [], ghosts = [], stack = [], tables = new Map(), covers = [], marks = [];
  let layer = root, skip = 0, group = null, art = 0;
  let s = {ctm:viewport.transform, tm:identity, x:0,y:0,lx:0,ly:0, rise:0, lead:0,
    scale:1, spacing:0, word:0, color:"#000000", stroke:"#000000", mode:0};
  const move = (x,y) => { s.x = s.lx += x; s.y = s.ly += y; };
  const nested = [];

  function show(glyphs) {
    const slot = layer.shows[layer.next++];
    if (!s.font) return;
    const unseen = s.mode === 3 || marks.includes(false), list = unseen ? ghosts : rows;
    const {font} = s, matrix = Util.transform(s.ctm, s.tm), [a,b,c,d] = matrix;
    const flip = s.size*s.scale < 0 ? -1 : 1, across = Math.hypot(a,b);
    if (!across || !s.size) return;
    const u = [flip*a/across, flip*b/across], v = [-u[1], u[0]];
    // glyphScale turns glyph widths into text units. Type 3 fonts bring their own.
    const glyphScale = font.isType3Font ? Math.abs(font.fontMatrix?.[0] || .001) : .001;
    const riseDown = dot([c,d],v), riseAlong = dot([c,d],u);
    let size = -riseDown*s.size;
    if (font.isType3Font && (glyphScale > .02 || glyphScale < .0002) && font.bbox)
      size *= Math.abs((font.bbox[3]-font.bbox[1])*(font.fontMatrix?.[3] ?? .001)) || 1;
    const unit = across*Math.abs(s.scale*s.size);
    const start = point(matrix, s.x, s.y+s.rise);
    const spec = slot?.key?.startsWith("/") ? layer.resources?.lookup(name("Font"))?.lookup?.(name(slot.key.slice(1))) : null;
    const multibyte = spec && typeOf(spec) === "/Type0";
    const known = spec && (!multibyte || typeOf(spec,"Encoding") === "/Identity-H") && !font.isType3Font;
    if (!tables.has(font)) tables.set(font, charTable(font, multibyte));
    const table = tables.get(font), chars = [];
    const initial = s.x, spacing = flip*s.spacing*s.scale*across;
    let count = 0;
    for (const glyph of glyphs) {
      if (typeof glyph === "number") { s.x -= glyph*s.size*s.scale/1000; continue; }
      count++;
      const w = glyph.width*glyphScale;
      const step = (w*s.size + s.spacing + (glyph.isSpace ? s.word : 0))*s.scale;
      const char = glyph.unicode ?? "";
      if (char && !STRANGE.test(char)) table.set(char, {code:glyph.originalCharCode, w});
      chars.push({char, w, code:glyph.originalCharCode, x:flip*(s.x-initial)*across, step:flip*step*across});
      s.x += step;
    }
    const advance = flip*(s.x-initial)*across;
    if (!chars.length || font.vertical || riseDown*s.size >= 0 || size < .5 || unit <= 0 || s.mode === 7) return;
    if (!chars.some(g => g.char.trim())) { if (!list.length) return; }
    const color = s.mode === 1 || s.mode === 5 ? s.stroke : s.color;
    const run = {...slot, layer, base:s.size, unit, advance, offset:chars[0].x, table, known,
      codeLength:multibyte ? 4 : 2, rise:s.rise, riseDown, riseAlong, word:s.word*across*Math.abs(s.scale),
      exact:!!slot && (slot.bytes === count || slot.bytes === count*2)};
    const origin = [dot(start,u), dot(start,v)];
    for (const g of chars) g.x += origin[0];
    const from = Math.min(...chars.map(g => g.x)), to = Math.max(...chars.map(g => g.x+g.step));
    const same = row => row && row.font === font && row.layer === layer && Math.abs(row.size-size) < .01+size*.002 && row.color === color &&
      Math.abs(row.v-origin[1]) < Math.max(.3,size*.02) && Math.abs(row.runs[0].unit-unit) < .01+unit*.002 && dot(row.u,u) > .9999;
    let row = list.at(-1);
    const arabic = chars.some(g => isArabic(g.char)) || (row && row.arabic);
    const right = row ? from-row.end : Infinity, left = row ? row.from-to : Infinity;
    const joins = same(row) && ((right >= -.12*size && right <= .7*size) || (arabic && left >= -.2*size && left <= .7*size));
    if (!joins) {
      row = {id:(layer === root ? "" : layers.indexOf(layer)+":")+(slot?.start ?? "r"+list.length), layer, font, u, v:origin[1], size, spacing, color,
        from, end:to, runs:[], glyphs:[], name:(font.name || "PDF font").replace(/^[A-Z]{6}\+/,"")};
      list.push(row);
    }
    row.runs.push(run);
    row.glyphs.push(...chars);
    row.arabic ||= arabic && chars.some(g => isArabic(g.char));
    row.from = Math.min(row.from, from);
    row.end = Math.max(row.end, to);
  }
  const boxOf = matrix => {
    const corners = [[0,0],[1,0],[0,1],[1,1]].map(p => point(matrix,...p));
    const xs = corners.map(p=>p[0]), ys = corners.map(p=>p[1]);
    return {x0:Math.max(0,Math.min(...xs)), x1:Math.min(viewport.width,Math.max(...xs)), y0:Math.max(0,Math.min(...ys)), y1:Math.min(viewport.height,Math.max(...ys))};
  };
  const picture = args => {
    const box = boxOf(s.ctm), area = Math.max(0,box.x1-box.x0)*Math.max(0,box.y1-box.y0);
    if (marks.includes(false)) return;
    const pixels = typeof args[1] === "number" ? args[1] : args[0]?.width;
    covers.push({...box, share:area/viewport.width/viewport.height, after:rows.length,
      density:pixels ? pixels/Math.max(1, Math.hypot(s.ctm[0],s.ctm[1])) : 0});
  };
  ops.fnArray.forEach((op,i) => {
    const args = ops.argsArray[i] || [];
    if (skip) {
      if (op === OPS.paintFormXObjectBegin) skip++;
      if (op === OPS.paintFormXObjectEnd) skip--;
      return;
    }
    if (op === OPS.beginGroup) { group = args[0]; return; }
    const mask = group?.smask;
    group = null;
    switch (op) {
      case OPS.paintFormXObjectBegin: {
        if (mask) { skip = 1; break; }
        const call = layer.forms[layer.form++];
        const form = call && formOf(layer.resources, call.name);
        if (!form) { layer.broken = true; skip = 1; break; }
        nested.push({layer, state:{...s}, depth:stack.length});
        if (args[0]) s.ctm = Util.transform(s.ctm, args[0]);
        let inner = "";
        try { inner = streamText(form); } catch {}
        layer = layerFor(inner, form.dict.lookup(name("Resources")) || layer.resources, layer, call);
        layers.push(layer);
        break;
      }
      case OPS.paintFormXObjectEnd: {
        const outer = nested.pop();
        if (!outer) break;
        layer = outer.layer; s = outer.state; stack.length = outer.depth;
        break;
      }
      case OPS.beginMarkedContentProps: marks.push(args[0] === "OC" && args[1] ? visible(args[1]) : true); break;
      case OPS.beginMarkedContent: marks.push(true); break;
      case OPS.endMarkedContent: marks.pop(); break;
      case OPS.save: stack.push({...s}); break;
      case OPS.restore: s = stack.pop() || s; break;
      case OPS.transform: s.ctm = Util.transform(s.ctm,args); break;
      case OPS.beginText: s.tm = identity; s.x = s.y = s.lx = s.ly = 0; break;
      case OPS.setTextMatrix: s.tm = args.length === 1 ? args[0] : args; s.x = s.y = s.lx = s.ly = 0; break;
      case OPS.setFont: s.font = fontOf(pdfPage,args[0]); s.size = args[1]; break;
      case OPS.setGState: for (const [key,value] of args[0] || []) if (key === "Font") { s.font = fontOf(pdfPage,value[0]); s.size = value[1]; } break;
      case OPS.setTextRise: s.rise = args[0]; break;
      case OPS.setTextRenderingMode: s.mode = args[0]; break;
      case OPS.setCharSpacing: s.spacing = args[0]; break;
      case OPS.setWordSpacing: s.word = args[0]; break;
      case OPS.setHScale: s.scale = args[0]/100; break;
      case OPS.setLeading: s.lead = -args[0]; break;
      case OPS.setLeadingMoveText: s.lead = args[1]; move(...args); break;
      case OPS.moveText: move(...args); break;
      case OPS.nextLine: move(0,s.lead); break;
      case OPS.setFillRGBColor: s.color = args[0]; break;
      case OPS.setStrokeRGBColor: s.stroke = args[0]; break;
      case OPS.showText: show(args[0]); break;
      case OPS.constructPath: case OPS.rawFillPath: case OPS.shadingFill: art++; break;
      case OPS.paintImageXObject: case OPS.paintInlineImageXObject: case OPS.paintImageMaskXObject: case OPS.paintJpegXObject: picture(args); break;
      case OPS.paintImageXObjectRepeat: case OPS.paintImageMaskXObjectGroup: case OPS.paintInlineImageXObjectGroup: case OPS.paintImageMaskXObjectRepeat: art++; break;
    }
  });
  for (const one of layers) if (one.next !== one.shows.length || one.broken) one.unsure = true;
  for (const row of [...rows, ...ghosts]) finishRow(row);
  // Words painted under a full page picture are a hidden search layer, not what you see.
  const shown = rows.filter((row,i) => row.text.trim() && row.width > 0 && row.text.length <= 4000 &&
    row.x > -row.size && row.y > -row.size && row.x < viewport.width+row.size && row.y < viewport.height+row.size*2 &&
    !covers.some(c => c.after > i && c.share > .7));
  // Text nobody can see (covered, invisible or on a hidden layer) can still be copied out
  // of the file, so changing a line also removes what lies unseen in the same place.
  const seen = new Set(shown);
  ghosts.push(...rows.filter(row => row.text.trim() && !seen.has(row)));
  // Some files paint a line twice for a bold look. Keep one and edit both.
  const unique = [];
  for (const row of shown) {
    const twin = unique.find(o => o.text === row.text && Math.abs(o.x-row.x) < row.size*.09 && Math.abs(o.y-row.y) < row.size*.09);
    if (twin) (twin.twins ||= []).push(row);
    else unique.push(row);
  }
  const good = unique.filter(r => !r.garbled), garbled = unique.filter(r => r.garbled);
  const letters = good.reduce((n,r) => n+r.text.replace(/\s/g,"").length, 0);
  const share = Math.max(0, ...covers.map(c => c.share));
  const density = Math.max(0, ...covers.filter(c => c.share > .2).map(c => c.density));
  return {raw, root, rows:good, garbled, density, pictures:covers.some(c => c.share > .01),
    ghosts, scan:garbled.length > 0 && garbled.length >= good.length*.25 || (letters < 25 && (share > .15 || art > 12))};
}
function fontOf(pdfPage, id) { try { return pdfPage.commonObjs.get(id); } catch { return null; } }
function point([a,b,c,d,e,f],x,y) { return [a*x+c*y+e, b*x+d*y+f]; }

const inkTest = document.createElement("canvas");
inkTest.width = inkTest.height = 40;
// A subset font can list letters it does not contain. Draw the letter to be sure.
function hasInk(font, code) {
  const glyph = font.toFontChar?.[code];
  if (!glyph || !font.loadedName || font.missingFile) return !!font.missingFile;
  const ctx = inkTest.getContext("2d", {willReadFrequently:true});
  const picture = ch => {
    ctx.clearRect(0,0,40,40);
    ctx.font = "24px "+font.loadedName;
    ctx.fillText(ch,8,28);
    return ctx.getImageData(0,0,40,40).data.reduce((sum,v,i) => i%4 === 3 ? (sum*31+v)%1000003 : sum, 0);
  };
  const one = picture(String.fromCodePoint(glyph));
  return one !== 0 && one !== picture("\u{10fffd}");
}
function charTable(font, multibyte) {
  const map = new Map();
  if (font.isType3Font) return map;
  const chars = font.toUnicode?._map || [], subset = /^[A-Z]{6}\+/.test(font.name || "");
  for (const code of Object.keys(chars)) {
    const char = chars[code], width = font.widths?.[code];
    if (typeof char === "string" && [...char].length === 1 && width > 0 && +code > 0 && +code < (multibyte ? 65536 : 256) && !map.has(char))
      map.set(char, {code:+code, w:width/1000, check:subset ? () => hasInk(font,+code) : null});
  }
  return map;
}
function available(table, ch) {
  const entry = table.get(ch);
  if (!entry) return false;
  if (entry.check) { if (!/\s/.test(ch) && !entry.check()) { table.delete(ch); return false; } entry.check = null; }
  return true;
}

function under(row, ghost) {
  const dx = ghost.x-row.x, dy = ghost.y-row.y, c = Math.cos(row.angle), n = Math.sin(row.angle);
  const along = dx*c+dy*n, off = dy*c-dx*n;
  return Math.cos(ghost.angle-row.angle) > .99 && Math.abs(off) < Math.max(row.size,ghost.size)*.6 && along < row.width && along+ghost.width > 0;
}
function finishRow(row) {
  const {glyphs, size, u} = row;
  if (row.arabic) glyphs.sort((p,q) => p.x-q.x);
  const spaced = [];
  for (const glyph of glyphs) {
    const prev = spaced.at(-1);
    if (prev && glyph.x-prev.x-prev.step > size*.16 && prev.char !== " " && glyph.char !== " ")
      spaced.push({char:" ", x:prev.x+prev.step, step:0, made:true});
    spaced.push(glyph);
  }
  while (spaced.length && !spaced.at(-1).char.trim() && spaced.length > 1 && spaced.at(-1).made) spaced.pop();
  row.glyphs = spaced;
  const strange = spaced.filter(g => !g.char || STRANGE.test(g.char)).length;
  row.garbled = strange > spaced.length*.2;
  for (const g of spaced) if (!g.char || STRANGE.test(g.char)) g.char = g.char ? "" : g.char;
  row.text = row.arabic ? logicalText(spaced) : spaced.map(g => g.char).join("");
  row.rtl = row.arabic && isRTL(row.text);
  row.angle = Math.atan2(u[1],u[0]);
  if (Math.abs(row.angle) < .0002) row.angle = 0;
  row.x = u[0]*row.from-u[1]*row.v;
  row.y = u[1]*row.from+u[0]*row.v;
  row.width = row.end-row.from;
  row.top = -.95*size; row.bottom = .28*size;
  row.exact = row.runs.every(r => r.exact);
  const {font} = row, family = row.name;
  const kind = font.isMonospace || /Courier|Mono|Consol/i.test(family) ? "Courier" :
    !/Sans|Arial|Helvet/i.test(family) && (font.isSerifFont || /Times|Georgia|Garamond|Cambria|Serif|Roman|Book|Minion|Palatino|CMR/i.test(family)) ? "Times" : "Helvetica";
  const bold = font.bold || font.black || /bold|black|heavy|semibold|demi/i.test(family), italic = font.italic || /italic|oblique/i.test(family);
  const style = (bold ? "Bold" : "")+(italic ? (kind === "Times" ? "Italic" : "Oblique") : "");
  row.face = kind+(style ? "-"+style : kind === "Times" ? "-Roman" : "");
}
// Arabic glyphs are stored left to right. Turn them back into reading order.
function logicalText(glyphs) {
  const kind = g => /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/.test(g.char) && !/[\u0660-\u0669\u06f0-\u06f9]/.test(g.char) ? "R" : /[\p{L}\p{N}]/u.test(g.char) ? "L" : "";
  const kinds = glyphs.map(kind);
  const count = d => kinds.filter(k => k === d).length;
  const rtl = count("R") >= count("L")*.5;
  const runs = [];
  glyphs.forEach((g,i) => {
    let k = kinds[i];
    if (!k) {
      const before = kinds.slice(0,i).findLast(Boolean), after = kinds.slice(i).find(Boolean);
      k = before && before === after ? before : rtl ? "R" : "L";
    }
    const last = runs.at(-1);
    if (last?.k === k) last.items.push(g.char); else runs.push({k, items:[g.char]});
  });
  const parts = runs.map(r => (r.k === "R" ? r.items.reverse() : r.items).join(""));
  return (rtl ? parts.reverse() : parts).join("").normalize("NFKC");
}

// Rebuilds one line in its own font. Letters the font lacks leave a gap, which is
// filled with the closest typeface. Everything else keeps its original position.
async function rewrite(doc, row, edit, face) {
  const run = row.runs[0], ratio = edit.size/row.size, unit = run.unit*ratio, G = row.glyphs, {text} = edit;
  let p = 0, at = 0, q = 0, tail = text.length;
  while (p < G.length && G[p].char && text.startsWith(G[p].char, at)) at += G[p++].char.length;
  while (q < G.length-p) {
    const {char} = G[G.length-1-q];
    if (!char || tail-char.length < at || !text.slice(at,tail).endsWith(char)) break;
    tail -= char.length; q++;
  }
  const fits = value => [...value].every(ch => ch === " " || available(run.table, ch));
  const own = fits(text.slice(at,tail));
  if (!own) {
    while (p && G[p-1].char !== " ") at -= G[--p].char.length;
    while (q && G[G.length-q].char !== " ") tail += G[G.length-q--].char.length;
  }
  const middle = text.slice(at,tail), x0 = G[0].x;
  const reach = g => (g.x-x0)*ratio;
  const items = [];
  let count = 0;
  for (let i=0;i<p;i++) items.push({...G[i], to:reach(G[i])+edit.track*count++});
  let cursor = p ? (p < G.length ? reach(G[p]) : reach(G[p-1])+G[p-1].step*ratio)+edit.track*count : 0;
  let fill = null;
  if (own) for (const ch of middle) {
    const entry = run.table.get(ch);
    const step = entry ? entry.w*unit+row.spacing*ratio+(ch === " " && run.codeLength === 2 && entry.code === 32 ? run.word : 0) : edit.size*.27;
    items.push({char:ch, code:entry?.code, w:entry?.w, to:cursor, made:!entry});
    cursor += step+edit.track; count++;
  } else {
    const line = await layoutText(doc, middle, {face, size:edit.size, track:edit.track});
    fill = {line, at:cursor};
    cursor += line.width+edit.track;
    count += middle.length;
  }
  const restart = cursor, first = G[G.length-q];
  for (let i=G.length-q, k=0;i<G.length;i++) items.push({...G[i], to:restart+(G[i].x-first.x)*ratio+edit.track*k++});
  const lastItem = q ? items.at(-1) : null;
  const width = lastItem ? lastItem.to+lastItem.step*ratio : cursor-(own || fill ? edit.track : 0);

  const chunks = [];
  let buffer = "", pen = 0;
  const flush = () => { if (buffer) chunks.push("<"+buffer+">"); buffer = ""; };
  const shift = distance => { if (Math.abs(distance) < .0005) return; flush(); chunks.push(num(-1000*distance/unit)); pen += distance; };
  const [cos,sin] = row.u, along = edit.dx*cos+edit.dy*sin, down = -edit.dx*sin+edit.dy*cos;
  const rise = down/run.riseDown, begin = run.offset+along-rise*run.riseAlong;
  for (const item of items) {
    if (item.made || item.code === undefined) continue;
    shift(begin+item.to-pen);
    buffer += item.code.toString(16).padStart(run.codeLength,"0");
    pen += item.w*unit+row.spacing+(item.code === 32 && run.codeLength === 2 ? run.word : 0);
  }
  flush();
  // Finish where the original command finished, so what follows does not move.
  chunks.push(num(-1000*(run.advance-pen)/unit));
  let op = "["+chunks.join(" ")+"] TJ";
  if (ratio !== 1) op = run.key+" "+num(run.base*ratio)+" Tf "+op+" "+run.key+" "+num(run.base)+" Tf";
  if (Math.abs(rise) > 1e-6) op = num(run.rise+rise)+" Ts "+op+" "+num(run.rise)+" Ts";
  return {op:run.before+op, width, fill};
}
const silent = run => ({layer:run.layer, start:run.start, end:run.end, op:run.before+"["+num(-1000*run.advance/run.unit)+"] TJ"});

// Writes the changed layers from the inside out. A form that is used in several
// places is copied first, so only the spot you edited changes.
function writeLayers(doc, page, root, replacements) {
  const groups = new Map();
  for (const item of replacements) {
    for (let layer=item.layer; layer; layer=layer.parent) if (!groups.has(layer)) groups.set(layer,[]);
    groups.get(item.layer).push(item);
  }
  const copy = dict => dict instanceof PDFDict ? dict.clone(doc.context) : doc.context.obj({});
  function own(node, inherited) {
    const resources = copy(node.lookup(name("Resources")) || inherited);
    const objects = copy(resources.lookup(name("XObject")));
    resources.set(name("XObject"), objects);
    node.set(name("Resources"), resources);
    return {resources, objects};
  }
  function build(layer, resources, objects) {
    const list = [...groups.get(layer)];
    for (const [child] of groups) {
      if (child.parent !== layer) continue;
      const source = objects.lookup(name(child.call.name));
      const dict = source.dict.clone(doc.context);
      for (const key of ["Length","Filter","DecodeParms"]) dict.delete(name(key));
      const inner = own(dict, resources);
      const bytes = build(child, inner.resources, inner.objects);
      prune(inner.objects, bytes);
      const stream = doc.context.flateStream(bytes);
      for (const [key,value] of dict.entries()) stream.dict.set(key,value);
      let label = "TypefixForm", n = 1;
      while (objects.has(name(label+n))) n++;
      objects.set(name(label+n), doc.context.register(stream));
      list.push({start:child.call.start, end:child.call.end, op:"/"+label+n+" Do"});
    }
    for (const item of layer.hidden) list.push({start:item.start, end:item.end, op:withoutHiddenText(item.text)});
    const parts = [];
    let last = 0;
    for (const item of list.sort((a,b) => a.start-b.start)) {
      if (item.start < last) throw Error("Overlapping changes. Undo the last edit.");
      parts.push(layer.raw.slice(last,item.start), " "+item.op+" ");
      last = item.end;
    }
    parts.push(layer.raw.slice(last));
    return Uint8Array.from(parts.join(""), ch => ch.charCodeAt(0));
  }
  const {resources, objects} = own(page.node, page.node.Resources());
  const bytes = build(root, resources, objects);
  prune(objects, bytes);
  page.node.set(name("Contents"), doc.context.register(doc.context.flateStream(bytes)));
  page.node.delete(name("Thumb"));
}

// Forgets forms and pictures the page no longer draws.
function prune(objects, bytes) {
  const used = new Set(scan(typeof bytes === "string" ? bytes : binary(bytes)).calls.map(c => c.name));
  for (const key of objects.keys()) if (!used.has(key.decodeText())) objects.delete(key);
}
// Pages often share one resource list, which would keep replaced content alive.
function separateResources(doc, edited) {
  for (const page of doc.getPages()) {
    const resources = page.node.Resources();
    if (!resources) continue;
    if (edited.has(page.ref)) { page.node.set(name("Resources"),resources); continue; }
    const objects = resources.lookup(name("XObject"));
    const own = resources.clone(doc.context);
    page.node.set(name("Resources"),own);
    if (!(objects instanceof PDFDict)) continue;
    const list = objects.clone(doc.context);
    try { prune(list, content(page)); own.set(name("XObject"),list); } catch {}
  }
  for (const [,object] of doc.context.enumerateIndirectObjects())
    if (object instanceof PDFDict && typeOf(object,"Type") === "/Pages") object.delete(name("Resources"));
}

function wordsOf(row) {
  if (row.words) return row.words;
  const words = [];
  let word = null;
  for (const g of row.glyphs) {
    if (g.char.trim()) {
      if (!word) words.push(word = {text:"", a0:g.x-row.from, a1:0});
      word.text += g.char; word.a1 = Math.max(word.a1, g.x+g.step-row.from);
    } else word = null;
  }
  return words;
}

async function apply(doc, index, analysis, edits, fast) {
  const {viewport} = analysis, page = doc.getPage(index);
  const replacements = [], extra = [], changes = [], repaint = [];
  const turn = viewport.rotation*Math.PI/180, unit = viewport.userUnit || 1;
  const find = id => analysis.rows.find(r => r.id === id);
  const paintLine = (line, x, y, size, color, angle, more={}) => extra.push(() => {
    const [px,py] = viewport.convertToPdfPoint(x,y);
    return line.paint(page, {x:px, y:py, angle:turn-angle, color, unit, ...more});
  });
  for (const edit of edits) {
    if (edit.kind === "image") {
      const original = analysis.images.find(image => image.id === edit.id);
      if (original) replacements.push({...original, layer:analysis.root, op:" "});
      if (edit.native && !original) throw Error("The original image could not be matched.");
      if (!edit.hidden) extra.push(() => drawImage(doc,page,viewport,edit,original));
      continue;
    }
    const row = find(edit.id);
    if (!row && !edit.id.startsWith("new-")) throw Error("This line has changed. Open the original and try again.");
    const {size,text} = edit, angle = row?.angle || 0;
    let x = (row?.x ?? edit.x)+edit.dx, y = (row?.y ?? edit.y)+edit.dy, width = 0, label = "Removed";
    if (edit.check) {
      width = size; label = "Checkmark";
      extra.push(() => {
        const color = PDFLib.rgb(...[1,3,5].map(i => parseInt(edit.color.slice(i,i+2),16)/255));
        const [px,py] = viewport.convertToPdfPoint(x,y);
        const at = (a,b) => ({x:px+(a*Math.cos(turn)-b*Math.sin(turn))/unit, y:py+(a*Math.sin(turn)+b*Math.cos(turn))/unit});
        const mid = at(.32*size,.06*size), thickness = size*.12/unit;
        page.drawLine({start:at(0,.38*size), end:mid, color, thickness});
        page.drawLine({start:mid, end:at(size,.9*size), color, thickness});
      });
      changes.push({id:edit.id,x,y,width,size,label,angle});
      continue;
    }
    const face = edit.face !== "auto" ? edit.face : row?.face || "Helvetica";
    const all = row ? [row, ...(row.twins || []), ...(row.replaces || []), ...(row.ocr ? [] : analysis.ghosts.filter(g => under(row,g)))] : [];
    const exact = row && !row.ocr ? all.every(r => r.runs.every(run => run.exact && !run.layer.unsure)) : false;
    const covered = row?.replaces?.length && all.slice(1).every(r => r.runs.every(run => run.exact && !run.layer.unsure));
    if (exact || covered) for (const part of all) if (part.runs) for (const run of part.runs) replacements.push(silent(run));
    if (text && exact && !row.arabic && row.runs[0].known && row.runs[0].key && edit.face === "auto" && row.color === edit.color && !isArabic(text)) {
      const result = await rewrite(doc,row,edit,face);
      replacements.find(r => r.start === row.runs[0].start && r.layer === row.layer).op = result.op;
      width = result.width;
      label = "Original PDF font";
      if (result.fill) {
        paintLine(result.fill.line, x+Math.cos(angle)*result.fill.at, y+Math.sin(angle)*result.fill.at, size, edit.color, angle);
        label = "Original font, new letters: "+face;
      }
    } else if (row && !exact && !covered) {
      const result = await repaintLine(doc,row,edit,face);
      repaint.push(result);
      width = result.width;
      label = text ? (row.ocr ? "Matched to the scan: " : "Substitute: ")+(isArabic(text) ? "Noto Sans Arabic" : face) : "Removed";
      if (row.rtl) { x += (row.width-width)*Math.cos(angle); y += (row.width-width)*Math.sin(angle); }
    } else if (text) {
      const line = await layoutText(doc, text, {face, size, track:edit.track, rtl:row?.rtl});
      width = line.width;
      label = (row && edit.face === "auto" ? "Substitute: " : "")+(isArabic(text) ? "Noto Sans Arabic" : line.pictured ? "Device font" : face);
      // Arabic lines grow to the left and keep their right edge.
      if (row?.rtl) { x += (row.width-width)*Math.cos(angle); y += (row.width-width)*Math.sin(angle); }
      paintLine(line,x,y,size,edit.color,angle);
    }
    changes.push({id:edit.id,x,y,width,size,label,angle});
  }
  if (replacements.length) writeLayers(doc,page,analysis.root,replacements);
  if (repaint.length) await repaintPage(doc,index,analysis,repaint,edits,extra,fast);
  for (const draw of extra) await draw();
  return changes;
}

// Works out which words of a scanned line changed. The others keep their pixels.
async function repaintLine(doc, row, edit, face) {
  const words = wordsOf(row), next = edit.text.split(/\s+/).filter(Boolean);
  const styled = edit.face !== "auto" || edit.color !== row.color || edit.size !== row.size || edit.track || edit.dx || edit.dy;
  let p = 0, q = 0;
  if (!styled && words.map(w => w.text).join(" ") === row.text.trim().replace(/\s+/g," ")) {
    while (p < words.length && p < next.length && words[p].text === next[p]) p++;
    while (q < words.length-p && q < next.length-p && words.at(-1-q).text === next.at(-1-q)) q++;
  }
  const changed = words.slice(p,words.length-q), added = next.slice(p,next.length-q);
  const flipX = a => row.rtl ? row.width-a : a;
  // Distances run in reading direction, so Arabic uses the same arithmetic.
  const start = w => row.rtl ? row.width-w.a1 : w.a0, stop = w => row.rtl ? row.width-w.a0 : w.a1;
  const gap = edit.size*.27;
  const before = words[p-1], after = q ? words[words.length-q] : null;
  let from = changed.length ? Math.min(...changed.map(start)) : before ? stop(before)+gap : after ? start(after) : 0;
  const line = added.length ? await layoutText(doc, added.join(" "), {face, size:edit.size, track:edit.track, rtl:row.rtl}) : null;
  const wide = line?.width || 0;
  const target = after ? (added.length ? from+wide+(changed.length ? Math.max(gap*.6, start(after)-Math.max(...changed.map(stop))) : gap) : changed.length ? from : start(after)) : 0;
  let slide = after ? target-start(after) : 0;
  if (Math.abs(slide) < edit.size*.12) slide = 0;
  const end = after ? stop(words.at(-1))+slide : added.length ? from+wide : before ? stop(before) : 0;
  return {row, edit, line, from, wide, width:Math.max(0,end), slide, rtl:row.rtl, flipX,
    erase:changed.length ? [from, Math.max(...changed.map(stop))] : null,
    tail:after ? [start(after), stop(words.at(-1))] : null, kept:[...words.slice(0,p), ...(slide ? [] : words.slice(words.length-q, words.length))],
    slid:slide ? words.slice(words.length-q) : []};
}
async function repaintPage(doc, index, analysis, jobs, edits, extra, fast) {
  const {viewport} = analysis, page = doc.getPage(index);
  const single = await PDFDocument.create();
  const [copied] = await single.copyPages(doc,[index]);
  single.addPage(copied);
  const reader = await readerFor(await single.save({updateFieldAppearances:false}));
  const canvas = document.createElement("canvas");
  try {
    const sheet = await reader.getPage(1);
    const best = Math.max(200/72, Math.min(6, analysis.density || 300/72));
    const k = Math.min(fast ? Math.min(best,2.6) : best, 5000/Math.max(viewport.width,viewport.height), Math.sqrt(15e6/viewport.width/viewport.height));
    const view = sheet.getViewport({scale:k});
    canvas.width = Math.ceil(view.width); canvas.height = Math.ceil(view.height);
    await sheet.render({canvas, viewport:view, annotationMode:AnnotationMode.DISABLE}).promise;
    for (const job of jobs) erase(canvas,k,job);
    const blob = await new Promise(done => canvas.toBlob(done,"image/jpeg",fast ? .85 : .93));
    const image = await doc.embedJpg(await blob.arrayBuffer());
    page.node.set(name("Contents"), doc.context.register(doc.context.flateStream(new Uint8Array())));
    page.node.set(name("Resources"), doc.context.obj({}));
    page.node.delete(name("Thumb"));
    const unit = viewport.userUnit || 1, turn = viewport.rotation*Math.PI/180;
    const [x,y] = viewport.convertToPdfPoint(0,canvas.height/k);
    page.drawImage(image,{x,y,width:canvas.width/k/unit,height:canvas.height/k/unit,rotate:PDFLib.degrees(viewport.rotation)});
    const place = async (row,line,a,color,more) => {
      const cos = Math.cos(row.angle), sin = Math.sin(row.angle), dx = more?.dx || 0, dy = more?.dy || 0;
      const [px,py] = viewport.convertToPdfPoint(row.x+a*cos+dx, row.y+a*sin+dy);
      await line.paint(page,{x:px,y:py,angle:turn-row.angle,color,unit,...more});
    };
    for (const job of jobs) if (job.line)
      await place(job.row, job.line, job.rtl ? job.row.width-job.from-job.wide : job.from, job.edit.color, {dx:job.edit.dx,dy:job.edit.dy});
    // The page is now a picture. Unseen text on top keeps search and copy working.
    if (!fast) {
      const edited = new Map(jobs.map(job => [job.row.id,job]));
      const ghost = (row, word, move=0) => ghostWord(doc,page,viewport,row,word,move);
      for (const row of analysis.rows) {
        const job = edited.get(row.id);
        if (!job && edits.some(e => e.id === row.id)) continue;
        for (const word of job ? job.kept : wordsOf(row)) await ghost(row,word);
        if (job) for (const word of job.slid) await ghost(row,word,job.rtl ? -job.slide : job.slide);
      }
    }
  } finally { canvas.width = canvas.height = 0; reader.destroy(); }
}

// Unseen text over a picture of the same word, for search and copy.
async function ghostWord(doc, page, viewport, row, word, move=0) {
  const line = await layoutText(doc, word.text, {face:"Helvetica", size:row.size});
  if (!line.width || line.pictured) return;
  const a = word.a0+move, [x,y] = viewport.convertToPdfPoint(row.x+a*Math.cos(row.angle),row.y+a*Math.sin(row.angle));
  await line.paint(page,{x,y,angle:viewport.rotation*Math.PI/180-row.angle,unit:viewport.userUnit||1,invisible:true,stretch:(word.a1-word.a0)/line.width});
}
// Adds unseen text to scanned pages, so the PDF can be searched and copied from.
export async function searchable(blob,progress=()=>{}) {
  const file=await fileFor(blob), doc=await PDFDocument.load(file.data,{updateMetadata:false}), count=doc.getPageCount();
  for(let i=0;i<count;i++) {
    const info=await analyze(file,i);
    if(info.scan&&!info.read) await readScan(blob,i,p=>progress((i+p)/count));
    for(const row of info.rows) if(row.ocr&&!row.replaces) for(const word of row.words) await ghostWord(doc,doc.getPage(i),info.viewport,row,word);
    progress((i+1)/count);
  }
  return finish(doc);
}

// Fills the old words with the paper around them and slides the rest of the line.
function erase(canvas, k, job) {
  const {row} = job, margin = Math.max(2, row.size*.12);
  const reach = Math.max(row.width, job.width)+margin*2;
  const w = Math.ceil(reach*k), top = row.top-margin, h = Math.ceil((row.bottom-row.top+margin*2)*k);
  const left = job.rtl ? row.width-reach+margin : -margin;
  const patch = document.createElement("canvas");
  patch.width = w; patch.height = h;
  const ctx = patch.getContext("2d",{willReadFrequently:true});
  ctx.fillStyle = "white"; ctx.fillRect(0,0,w,h);
  ctx.translate(-left*k,-top*k);
  ctx.rotate(-row.angle);
  ctx.drawImage(canvas,-row.x*k,-row.y*k);
  ctx.setTransform(1,0,0,1,0,0);
  const image = ctx.getImageData(0,0,w,h), d = image.data, original = new Uint8ClampedArray(d);
  const light = i => original[i]*.299+original[i+1]*.587+original[i+2]*.114;
  const values = [];
  for (let i=0;i<original.length;i+=4*7) values.push(light(i));
  values.sort((a,b) => a-b);
  const paper = values[values.length>>1], spread = Math.max(paper-values[0], values.at(-1)-paper, 20);
  const isPaper = i => Math.abs(light(i)-paper) < spread*.22;
  const col = a => Math.round(((job.rtl ? row.width-a : a)-left)*k);
  const span = pair => { const e = pair.map(col).sort((a,b) => a-b); return [Math.max(0,e[0]), Math.min(w,e[1])]; };
  const zones = [];
  const pad = Math.ceil(Math.min(margin, row.size*.1)*k);
  const wipeAll = job.slide || !job.tail;
  if (job.erase) { const [a,b] = span(job.erase); zones.push([Math.max(0,a-pad), Math.min(w,b+pad)]); }
  let tail = null;
  if (job.tail && job.slide) { tail = span(job.tail); zones.push([Math.max(0,tail[0]-pad), Math.min(w,tail[1]+pad)]); }
  const band = Math.max(2, Math.round(h*.16)), reachX = Math.max(6, Math.round(row.size*k*.8));
  const y0 = Math.round((margin*.4)*k), y1 = h-y0;
  function edge(x, from, to) {
    const sum = [0,0,0]; let n = 0;
    for (let xx=Math.max(0,x-reachX);xx<=Math.min(w-1,x+reachX);xx+=2) for (let y=from;y<to;y++) {
      const i = (y*w+xx)*4;
      if (!isPaper(i)) continue;
      sum[0] += original[i]; sum[1] += original[i+1]; sum[2] += original[i+2]; n++;
    }
    return n > 3 ? sum.map(v => v/n) : null;
  }
  let fallback = [0,0,0], n = 0;
  for (let i=0;i<original.length;i+=4) if (isPaper(i)) { for (let c=0;c<3;c++) fallback[c] += original[i+c]; n++; }
  fallback = n ? fallback.map(v => v/n) : [255,255,255];
  for (const [a,b] of zones) for (let x=a;x<b;x++) {
    const up = edge(x,0,band) || edge(x,h-band,h) || fallback, down = edge(x,h-band,h) || up;
    for (let y=y0;y<y1;y++) {
      const t = y/h, i = (y*w+x)*4;
      for (let c=0;c<3;c++) d[i+c] = up[c]*(1-t)+down[c]*t;
    }
  }
  if (tail) {
    const move = Math.round((job.rtl ? -job.slide : job.slide)*k);
    for (let x=Math.max(0,tail[0]-pad>>0);x<Math.min(w,tail[1]+pad);x++) {
      const to = x+move;
      if (to < 0 || to >= w) continue;
      for (let y=y0;y<y1;y++) {
        const from = (y*w+x)*4, i = (y*w+to)*4;
        if (isPaper(from)) continue;
        d[i] = original[from]; d[i+1] = original[from+1]; d[i+2] = original[from+2];
      }
    }
  }
  ctx.putImageData(image,0,0);
  const out = canvas.getContext("2d");
  out.save();
  out.setTransform(1,0,0,1,0,0);
  out.translate(row.x*k,row.y*k);
  out.rotate(row.angle);
  out.beginPath(); out.rect(left*k,top*k,w,h); out.clip();
  out.drawImage(patch,left*k,top*k);
  out.restore();
  patch.width = patch.height = 0;
}

// pdf.js hands a font to the page only after the browser has loaded it.
// Safari (iPhone) loads fonts slower than Chrome, so wait for every font the
// page uses before reading its lines; otherwise the page looks like a scan.
function fontsReady(pdfPage,ops){
  const ids=new Set();
  ops.fnArray.forEach((op,i)=>{
    const args=ops.argsArray[i];
    if(op===OPS.setFont) ids.add(args[0]);
    if(op===OPS.setGState) for(const [key,value] of args[0]||[]) if(key==="Font") ids.add(value[0]);
  });
  const wait=id=>new Promise(done=>{
    if(pdfPage.commonObjs.has(id)) return done();
    pdfPage.commonObjs.get(id,()=>done());
  });
  const limit=new Promise(done=>setTimeout(done,15000));
  return Promise.race([Promise.all([...ids].filter(Boolean).map(wait)),limit]);
}

// Turns typed form fields and comment boxes into page text, so they can be edited too.
function flattenFields(doc) {
  let changed = 0;
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    const keep = [], draws = [];
    for (let i=0;i<annots.size();i++) {
      const ref = annots.get(i), annot = annots.lookup(i), kind = typeOf(annot);
      const flags = annot?.lookup?.(name("F"))?.asNumber?.() || 0;
      let look = annot?.lookup?.(name("AP"))?.lookup?.(name("N")), lookRef = annot?.lookup?.(name("AP"))?.get?.(name("N"));
      if (!["/Widget","/FreeText"].includes(kind) || typeOf(annot,"FT") === "/Sig" || flags & 2) { keep.push(ref); continue; }
      if (look instanceof PDFDict && !look.dict) {
        const state = annot.lookup(name("AS"));
        lookRef = state && look.get(state); look = state && look.lookup(state);
      }
      const box = look?.dict?.lookup(name("BBox")), rect = annot.lookup(name("Rect"));
      if (!box || !rect) { if (look === undefined && kind === "/Widget") continue; keep.push(ref); continue; }
      const four = array => Array.from({length:4},(_,j) => array.lookup(j).asNumber());
      const [x0,y0,x1,y1] = four(box), [r0,r1,r2,r3] = four(rect);
      const given = look.dict.lookup(name("Matrix"));
      const m = given ? Array.from({length:6},(_,j) => given.lookup(j).asNumber()) : identity;
      const corners = [[x0,y0],[x1,y0],[x0,y1],[x1,y1]].map(p => point(m,...p));
      const bx = Math.min(...corners.map(p=>p[0])), by = Math.min(...corners.map(p=>p[1]));
      const bw = Math.max(...corners.map(p=>p[0]))-bx || 1, bh = Math.max(...corners.map(p=>p[1]))-by || 1;
      const sx = Math.abs(r2-r0)/bw, sy = Math.abs(r3-r1)/bh;
      if (!(lookRef instanceof PDFRef)) { keep.push(ref); continue; }
      look.dict.set(name("Subtype"),name("Form"));
      draws.push({ref:lookRef, m:[sx,0,0,sy,Math.min(r0,r2)-bx*sx,Math.min(r1,r3)-by*sy]});
      changed++;
    }
    if (!draws.length) continue;
    page.node.set(name("Annots"),doc.context.obj(keep));
    for (const {ref,m} of draws) {
      const key = page.node.newXObject("Field",ref);
      page.pushOperators(PDFLib.pushGraphicsState(),PDFLib.concatTransformationMatrix(...m),PDFLib.drawObject(key),PDFLib.popGraphicsState());
    }
  }
  if (changed) doc.catalog.delete(name("AcroForm"));
  return changed;
}

// Objects nothing points to still sit in the file, readable by anyone who looks.
// Remove them, so replaced words and deleted pages are gone from the saved copy.
export async function finish(doc, {anonymous=true}={}) {
  await doc.flush();
  const {context} = doc;
  if (anonymous) {
    if (context.trailerInfo.Info) context.trailerInfo.Info = undefined;
    doc.catalog.delete(name("Metadata"));
    for (const page of doc.getPages()) { page.node.delete(name("Metadata")); page.node.delete(name("PieceInfo")); }
    context.trailerInfo.ID = undefined;
  }
  const pages = new Set(doc.getPages().map(page => page.ref)), seen = new Set(), queue = [];
  const add = value => {
    if (value instanceof PDFRef) {
      if (seen.has(value)) return;
      const object = context.lookup(value);
      if (object instanceof PDFDict && typeOf(object,"Type") === "/Page" && !pages.has(value)) return;
      seen.add(value);
      if (object) queue.push(object);
    } else if (value) queue.push(value);
  };
  for (const key of ["Root","Info"]) add(context.trailerInfo[key]);
  while (queue.length) {
    const item = queue.pop();
    if (item instanceof PDFDict) for (const [,value] of item.entries()) add(value);
    else if (item instanceof PDFArray) for (let i=0;i<item.size();i++) add(item.get(i));
    else if (item instanceof PDFStream) queue.push(item.dict);
  }
  for (const [ref] of context.enumerateIndirectObjects()) if (!seen.has(ref)) context.delete(ref);
  return new Blob([await doc.save({updateFieldAppearances:false, addDefaultPage:false})],{type:"application/pdf"});
}
// Screen readers get a second copy of the text. Forget copies of replaced words.
function forgetWords(doc, words) {
  if (!words.length) return;
  for (const [,object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict)) continue;
    for (const key of ["ActualText","Alt","E"]) {
      const value = object.get(name(key));
      if (!(value instanceof PDFString || value instanceof PDFHexString)) continue;
      const text = value.decodeText();
      if (words.some(word => text.includes(word))) object.delete(name(key));
    }
  }
}

const cache=new WeakMap();
export class Locked extends Error {}
// Checks a PDF once when it is opened. Unlocks it with its password, repairs broken
// files and makes typed form fields editable. Returns a clean copy to work on.
export async function prepare(blob, password) {
  let data = new Uint8Array(await blob.arrayBuffer()), reader, doc, notes = {};
  try {
    reader = await readerFor(data,password).catch(error => {
      // A file cut off while downloading has no index. Point the reader at its catalog.
      const root = error?.name === "InvalidPDFException" && /(\d+)\s+\d+\s+obj\s*<<(?:(?!endobj)[\s\S]){0,2000}?\/Type\s*\/Catalog/.exec(binary(data));
      if (!root) throw error;
      const tail = new TextEncoder().encode("\ntrailer\n<</Size 99999/Root "+root[1]+" 0 R>>\nstartxref\n0\n%%EOF");
      const longer = new Uint8Array(data.length+tail.length);
      longer.set(data); longer.set(tail,data.length);
      return readerFor(longer,password);
    });
  }
  catch (error) {
    if (error?.name === "PasswordException") throw new Locked(error.code === 2 ? "That password did not work. Try again." : "This PDF needs its password.");
    throw Error("Choose a valid PDF file.");
  }
  try {
    const {info} = await reader.getMetadata().catch(() => ({info:{}}));
    notes.locked = !!info?.EncryptFilterName;
    if (!notes.locked) doc = await PDFDocument.load(data,{updateMetadata:false}).catch(() => null);
    let sound = false;
    try { sound = !!doc && doc.getPageCount() === reader.numPages && !!doc.getPages().every(p => p.node.MediaBox()); } catch {}
    if (!sound) {
      // The empty second entry makes the writer treat this as a merge, which drops the lock.
      data = await reader.extractPages([{document:null},{document:null,excludePages:[[0,reader.numPages-1]]}]);
      if (!data) throw Error("Choose a valid PDF file.");
      doc = await PDFDocument.load(data,{updateMetadata:false});
      notes.repaired = !notes.locked;
      blob = new Blob([data],{type:"application/pdf"});
    }
    try { notes.fields = flattenFields(doc); } catch { notes.fields = 0; }
    if (notes.fields) blob = new Blob([await doc.save({updateFieldAppearances:false})],{type:"application/pdf"});
  } finally { reader.destroy(); }
  return {blob, notes};
}
async function open(blob){
  const data=new Uint8Array(await blob.arrayBuffer());
  const reader=await readerFor(data);
  const source=await PDFDocument.load(data,{updateMetadata:false});
  const layers=await reader.getOptionalContentConfig().catch(()=>null);
  return {data,reader,source,pages:new Map(),visible:group=>{ try { return !layers||layers.isVisible(group); } catch { return true; } }};
}
async function fileFor(blob) {
  if(!cache.has(blob))cache.set(blob,open(blob));
  try { return await cache.get(blob); }
  catch { cache.delete(blob); throw Error("Choose a valid PDF file."); }
}
async function analyze(file,index) {
  if(!file.pages.has(index)) file.pages.set(index,(async()=>{
    const pdfPage=await file.reader.getPage(index+1);
    const viewport=pdfPage.getViewport({scale:1}), page=file.source.getPage(index);
    const ops=await pdfPage.getOperatorList({annotationMode:AnnotationMode.DISABLE});
    await fontsReady(pdfPage,ops);
    let info;
    try { info=readPage(pdfPage,page,ops,file.visible); }
    catch(error) {
      console.warn("Typefix could not read this page's text",error);
      let raw=""; try { raw=content(page); } catch {}
      info={rows:[],garbled:[],ghosts:[],raw,root:{raw,hidden:[],calls:[]},scan:true,pictures:true,density:0};
    }
    return {...info,viewport,images:imageLocations(page,viewport,info.raw)};
  })());
  return file.pages.get(index);
}
// Reads the page as a picture. Lines that are already editable stay as they are.
export async function readScan(blob,index,progress) {
  const file=await fileFor(blob), info=await analyze(file,index);
  if(info.read) return 0;
  const {viewport}=info, page=await file.reader.getPage(index+1);
  const k=Math.min(Math.max(300/72,Math.min(6,info.density||0)),4000/Math.max(viewport.width,viewport.height),Math.sqrt(9e6/viewport.width/viewport.height));
  const canvas=document.createElement("canvas"), view=page.getViewport({scale:k});
  canvas.width=Math.ceil(view.width); canvas.height=Math.ceil(view.height);
  try {
    await page.render({canvas,viewport:view,annotationMode:AnnotationMode.DISABLE}).promise;
    const {readCanvas}=await import("./ocr.js");
    const lines=await readCanvas(canvas,k,progress);
    const inside=(row,line)=>{
      const cos=Math.cos(line.angle),sin=Math.sin(line.angle);
      const cx=row.x+Math.cos(row.angle)*row.width/2+Math.sin(row.angle)*row.size*.3-line.x, cy=row.y+Math.sin(row.angle)*row.width/2-Math.cos(row.angle)*row.size*.3-line.y;
      const a=cx*cos+cy*sin,b=-cx*sin+cy*cos;
      return a>-1&&a<line.width+1&&b>line.top-1&&b<line.bottom+1;
    };
    let added=0;
    for(const line of lines){
      const middle={...line,x:line.x,y:line.y};
      if(info.rows.some(row=>!row.ocr&&(inside(row,line)||inside(middle,row)))) continue;
      const replaces=info.garbled.filter(row=>inside(row,line));
      if(replaces.length){ line.replaces=replaces; line.size=replaces[0].size; }
      line.id="scan-"+info.rows.length;
      info.rows.push(line);
      added++;
    }
    info.read=true;
    return added;
  } finally { canvas.width=canvas.height=0; }
}
async function raster(reader,index,scale) {
  const page=await reader.getPage(index+1);
  const {width,height}=page.getViewport({scale:1});
  const viewport=page.getViewport({scale:Math.min(scale,3600/Math.max(width,height),Math.sqrt(7000000/width/height))});
  const canvas=document.createElement("canvas");
  canvas.width=Math.ceil(viewport.width);
  canvas.height=Math.ceil(viewport.height);
  try {
    await page.render({canvas,viewport}).promise;
    return canvas.toDataURL("image/png").split(",")[1];
  } finally { canvas.width=canvas.height=0; }
}
const words=text=>text.split(/\s+/).filter(word=>word.length>1);
export async function request(blob,params) {
  const file=await fileFor(blob);
  const index=params.page, list=params.edits||[];
  const edits=params.export?list:list.filter(e=>e.page===index);
  let doc=null,bytes=file.data,changes=[];
  if(edits.length||params.export){
    doc=await PDFDocument.load(file.data,{updateMetadata:false});
    const gone=[];
    for(const i of new Set(edits.map(e=>e.page))) {
      const info=await analyze(file,i), own=edits.filter(e=>e.page===i);
      changes=await apply(doc,i,info,own,!params.export);
      for(const edit of own) {
        const row=info.rows.find(r=>r.id===edit.id), left=words(edit.text||"");
        if(row) gone.push(...words(row.text).filter(word=>!left.includes(word)));
      }
    }
    if(params.export) {
      forgetWords(doc,gone);
      if(edits.length) separateResources(doc,new Set(edits.map(e=>doc.getPage(e.page).ref)));
      return finish(doc,{anonymous:params.anonymous!==false});
    }
    bytes=await doc.save({updateFieldAppearances:false});
  }
  const reader=edits.length?await readerFor(bytes):file.reader;
  try {
    const info=await analyze(file,index), {viewport,rows,images}=info;
    const image=await raster(reader,index,params.scale);
    return {count:reader.numPages,w:viewport.width,h:viewport.height,lines:rows,changes,image,images,
      needsReading:info.scan&&!info.read,canRead:!info.read&&(info.pictures||info.scan)};
  } finally { if(reader!==file.reader)await reader.destroy(); }
}

// Locate direct Image XObjects by their drawing command, not by resource name.
// Two placements of the same logo can then be moved independently.
function imageLocations(page, viewport, raw) {
  const objects = page.node.Resources()?.lookup(name("XObject"));
  if (!objects) return [];
  let matrix = viewport.transform;
  const stack = [], images = [];
  walk(raw,(op, args, start, end)=>{
    if (op === "q") stack.push(matrix);
    if (op === "Q") matrix = stack.pop() || viewport.transform;
    if (op === "cm" && args.length === 6) matrix = Util.transform(matrix,args.map(pair=>Number(raw.slice(...pair))));
    if (op !== "Do" || !args.length) return;
    const key = raw.slice(...args.at(-1)).slice(1), object = objects.lookup(name(key));
    const [w,b,c,negativeHeight,x,bottom] = matrix, h = -negativeHeight;
    if (typeOf(object?.dict) === "/Image" && !object.dict.get(name("ImageMask")) && Math.abs(b)+Math.abs(c)<.001 &&
        w>2 && h>2 && w*h < viewport.width*viewport.height*.93 &&
        x>=-.1 && bottom<=viewport.height+.1 && bottom>=h-.1 && x+w<=viewport.width+.1)
      images.push({id:"original-"+args.at(-1)[0], native:true,kind:"image",x,y:bottom-h,w,h,key,start:args.at(-1)[0],end});
  });
  return images;
}

const embedded = new WeakMap();
async function drawImage(doc,page,viewport,edit,original) {
  const [x,y] = viewport.convertToPdfPoint(edit.x,edit.y+edit.h);
  const unit = viewport.userUnit || 1;
  const width = edit.w/unit, height = edit.h/unit;
  if (original || edit.sourceKey) {
    let key = original?.key;
    if (!original) {
      const source = doc.getPage(edit.sourcePage);
      const ref = source.node.Resources().lookup(name("XObject")).get(name(edit.sourceKey));
      if (!ref) throw Error("Could not copy this picture.");
      key = page.node.newXObject("Logo",ref).decodeText();
    }
    const angle = viewport.rotation*Math.PI/180;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    page.pushOperators(PDFLib.pushGraphicsState(),
      PDFLib.concatTransformationMatrix(width*cos,width*sin,-height*sin,height*cos,x,y),
      PDFLib.drawObject(key),PDFLib.popGraphicsState());
    return;
  }
  if (!embedded.has(doc)) embedded.set(doc,new Map());
  const map=embedded.get(doc);
  if (!map.has(edit.src)) map.set(edit.src,await doc.embedPng(edit.src));
  page.drawImage(map.get(edit.src),{x,y,width,height,rotate:PDFLib.degrees(viewport.rotation)});
}

// Every readable line of one page, reading the picture first when that is the only way.
export async function lineIndex(blob,index,{read=false,progress}={}) {
  const file=await fileFor(blob), info=await analyze(file,index);
  if(read&&info.scan&&!info.read) await readScan(blob,index,progress);
  return {rows:info.rows,width:info.viewport.width,height:info.viewport.height,images:info.images};
}
export async function pageCount(blob) { return (await fileFor(blob)).reader.numPages; }
export async function pagePicture(blob,index,dpi,type="image/png",quality) {
  const file=await fileFor(blob), page=await file.reader.getPage(index+1), size=page.getViewport({scale:1});
  const viewport=page.getViewport({scale:Math.min(dpi/72,6000/Math.max(size.width,size.height),Math.sqrt(16e6/size.width/size.height))});
  const canvas=document.createElement("canvas");
  canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
  try {
    await page.render({canvas,viewport}).promise;
    return await new Promise(done=>canvas.toBlob(done,type,quality));
  } finally {canvas.width=canvas.height=0;}
}

export async function cropImage(blob,index,edits,box) {
  const edited = await request(blob,{page:index,edits:edits.filter(e=>e.page===index),export:true});
  const reader = await readerFor(new Uint8Array(await edited.arrayBuffer()));
  const canvas=document.createElement("canvas");
  try {
    const page=await reader.getPage(index+1);
    const scale=Math.min(5,2400/Math.max(box.w,box.h));
    canvas.width=Math.max(1,Math.round(box.w*scale));
    canvas.height=Math.max(1,Math.round(box.h*scale));
    await page.render({canvas,viewport:page.getViewport({scale}),transform:[1,0,0,1,-box.x*scale,-box.y*scale]}).promise;
    return canvas.toDataURL("image/png");
  } finally {canvas.width=canvas.height=0;await reader.destroy();}
}

export async function thumbnail(blob,index) {
  const file=await fileFor(blob);
  return "data:image/png;base64,"+await raster(file.reader,index,.24);
}

// Recompress only ordinary large photo streams. Keep their original PDF geometry,
// masks, text and vectors. Refuse to replace a stream if it does not get smaller.
export async function compress(blob,quality) {
  const doc=await PDFDocument.load(await blob.arrayBuffer(),{updateMetadata:false});
  let changed=0;
  for (const [ref,obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream) || obj.dict.get(name("Subtype"))?.toString()!=="/Image") continue;
    const get=k=>obj.dict.lookup(name(k))?.toString();
    if (get("ColorSpace")!=="/DeviceRGB" || get("BitsPerComponent")!=="8" ||
        ["SMask","Mask","Decode","ImageMask","SMaskInData"].some(k=>get(k))) continue;
    const width=Number(get("Width")),height=Number(get("Height"));
    if (width*height<300000 || width*height>24000000)continue;
    const scale=Math.min(1,(quality>.65?1950:1350)/Math.max(width,height));
    const canvas=document.createElement("canvas");
    let bitmap;
    try {
      canvas.width=Math.round(width*scale);
      canvas.height=Math.round(height*scale);
      const ctx=canvas.getContext("2d");
      if (get("Filter")==="/DCTDecode") {
        bitmap=await createImageBitmap(new Blob([obj.contents],{type:"image/jpeg"}),{imageOrientation:"none"});
      } else if (get("Filter")==="/FlateDecode" && !get("DecodeParms") && width*height<=8000000) {
        const bytes=decodePDFRawStream(obj).decode();
        if(bytes.length!==width*height*3)continue;
        const rgba=new ImageData(width,height);
        for(let p=0,i=0;p<bytes.length;p+=3,i+=4){
          rgba.data[i]=bytes[p];rgba.data[i+1]=bytes[p+1];rgba.data[i+2]=bytes[p+2];rgba.data[i+3]=255;
        }
        bitmap=await createImageBitmap(rgba);
      } else continue;
      ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
      const jpeg=await new Promise(resolve=>canvas.toBlob(resolve,"image/jpeg",quality));
      if(!jpeg || jpeg.size>=obj.contents.length)continue;
      const dict=obj.dict.clone();
      dict.set(name("Filter"),name("DCTDecode"));
      dict.delete(name("DecodeParms"));
      dict.set(name("Width"),PDFLib.PDFNumber.of(canvas.width));
      dict.set(name("Height"),PDFLib.PDFNumber.of(canvas.height));
      doc.context.assign(ref,PDFRawStream.of(dict,new Uint8Array(await jpeg.arrayBuffer())));
      changed++;
    } catch {continue;}
    finally {bitmap?.close();canvas.width=canvas.height=0;}
  }
  const result=await finish(doc,{anonymous:false});
  return {blob:result.size<blob.size?result:blob,changed};
}

// Render just the image and its soft mask on a transparent, isolated page.
// This prevents surrounding text or a colored page from entering the logo library.
export async function isolatedLogo(blob,pageIndex,key) {
  const original=await PDFDocument.load(await blob.arrayBuffer(),{updateMetadata:false});
  const objects=original.getPage(pageIndex).node.Resources().lookup(name("XObject"));
  const ref=objects.get(name(key));
  const image=original.context.lookup(ref);
  const width=image.dict.lookup(name("Width")).asNumber();
  const height=image.dict.lookup(name("Height")).asNumber();
  const scale=Math.min(1,1800/Math.max(width,height));
  const w=Math.max(1,Math.round(width*scale)),h=Math.max(1,Math.round(height*scale));
  const page=original.addPage([w,h]);
  const resource=page.node.newXObject("Logo",ref);
  page.pushOperators(PDFLib.pushGraphicsState(),PDFLib.concatTransformationMatrix(w,0,0,h,0,0),
    PDFLib.drawObject(resource.decodeText()), PDFLib.popGraphicsState());
  const reader=await readerFor(await original.save({updateFieldAppearances:false}));
  const canvas=document.createElement("canvas");
  try {
    const single=await reader.getPage(reader.numPages);
    canvas.width=w;canvas.height=h;
    const canvasContext=canvas.getContext("2d",{alpha:true});
    await single.render({canvas,canvasContext,viewport:single.getViewport({scale:1}),background:"rgba(0,0,0,0)"}).promise;
    return canvas.toDataURL("image/png");
  } finally {canvas.width=canvas.height=0;await reader.destroy();}
}
