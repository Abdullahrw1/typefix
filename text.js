// Draws and measures replacement text. English uses the PDF base fonts, Arabic is
// shaped with Noto Sans Arabic, anything else is drawn with the fonts on the device.
const L = window.PDFLib;
const base = new URL("./", import.meta.url).href;
const ARABIC = /[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufeff]/;
const DIGIT = /[\d\u0660-\u0669\u06f0-\u06f9]/;
const STRONG = /\p{L}/u;
export const isArabic = text => ARABIC.test(text);
// Direction of the first letter decides the direction of the line.
export const isRTL = text => { const first = STRONG.exec(text); return !!first && /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/.test(first[0]); };

const CSS = {
  "Helvetica":"Helvetica,Arial,sans-serif", "Times":'"Times New Roman",Times,serif', "Courier":'"Courier New",Courier,monospace'
};
export function cssFont(face, size) {
  const family = CSS[face.split("-")[0]] || CSS.Helvetica;
  return (/Italic|Oblique/.test(face) ? "italic " : "")+(/Bold/.test(face) ? "bold " : "")+size+"px "+family;
}
const MIRROR = {"(":")", ")":"(", "[":"]", "]":"[", "<":">", ">":"<", "{":"}", "}":"{", "«":"»", "»":"«"};

// Splits a line into pieces in the order they appear from left to right.
export function visualRuns(text, rtl = isRTL(text)) {
  const kinds = [...text].map(ch => ({ch, dir:DIGIT.test(ch) ? "N" : /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/.test(ch) ? "R" : STRONG.test(ch) ? "L" : ""}));
  for (let i=0;i<kinds.length;i++) {
    if (kinds[i].dir) continue;
    let end = i;
    while (end < kinds.length && !kinds[end].dir) end++;
    const left = kinds[i-1]?.dir, right = kinds[end]?.dir;
    const inNumber = left === "N" && right === "N" && end-i === 1 && /[.,:/\-٫٬]/.test(kinds[i].ch);
    const same = d => d === "N" ? (rtl ? "R" : "L") : d;
    const dir = inNumber ? "N" : left && right && same(left) === same(right) ? same(left) : rtl ? "R" : "L";
    for (;i<end;i++) kinds[i].dir = dir;
    i--;
  }
  const runs = [];
  for (const {ch,dir} of kinds) {
    const last = runs.at(-1);
    if (last?.dir === dir) last.text += ch;
    else runs.push({text:ch, dir});
  }
  // Numbers and neighbouring Latin words keep their own left to right order.
  const groups = [];
  for (const run of runs) {
    const side = run.dir === "R" || (run.dir === "N" && rtl) ? "R" : "L";
    const last = groups.at(-1);
    if (last?.side === side) last.runs.push(run);
    else groups.push({side, runs:[run]});
  }
  const ordered = groups.flatMap(g => g.side === "R" ? [...g.runs].reverse() : g.runs);
  if (!rtl) return ordered;
  return groups.reverse().flatMap(g => g.side === "R" ? [...g.runs].reverse() : g.runs);
}

let arabicFiles;
function loadArabic() {
  arabicFiles ||= Promise.all(["regular","bold"].map(async weight =>
    new Uint8Array(await (await fetch(base+"fonts/arabic-"+weight+".woff")).arrayBuffer())));
  return arabicFiles.catch(error => { arabicFiles = null; throw error; });
}
const fonts = new WeakMap();
async function font(doc, key) {
  if (!fonts.has(doc)) fonts.set(doc, new Map());
  const map = fonts.get(doc);
  if (!map.has(key)) map.set(key, (async () => {
    if (!key.startsWith("Arabic")) return doc.embedFont(key);
    doc.registerFontkit(window.fontkit);
    const made = await doc.embedFont((await loadArabic())[key === "ArabicBold" ? 1 : 0], {subset:true});
    const {embedder} = made, {subset} = embedder, add = subset._addGlyph, letters = new Map();
    // This font draws a letter as a shared body plus separate dots. Joining them into one
    // shape per letter keeps the saved text readable, searchable and editable later.
    embedder.letter = cell => {
      const key = cell.codes.join()+"|"+cell.width+"|"+cell.parts.map(p => [p.id,p.x,p.y].join()).join(";");
      if (!letters.has(key)) letters.set(key,{id:"letter"+letters.size, codePoints:cell.codes, advanceWidth:cell.width, cell});
      const glyph = letters.get(key), id = subset.includeGlyph(glyph);
      embedder.glyphs[id-1] = glyph;
      embedder.glyphIdMap.set(glyph.id,id);
      embedder.glyphCache.invalidate();
      return id;
    };
    const {maxp} = embedder.font;
    for (const [k,v] of [["maxComponentElements",16],["maxComponentDepth",6],["maxCompositePoints",2000],["maxCompositeContours",200]]) maxp[k] = Math.max(v,maxp[k] || 0);
    subset._addGlyph = function(id) {
      if (typeof id !== "string") {
        // The font writer stores letter positions in steps of two bytes, so pad odd letters.
        const result = add.call(this,id), last = this.glyf.at(-1), extra = -last.length & 3;
        if (extra) {
          const padded = new last.constructor(last.length+extra);
          padded.fill(0); padded.set(last);
          this.glyf[this.glyf.length-1] = padded;
          this.offset += extra;
        }
        return result;
      }
      const {cell} = [...letters.values()].find(g => g.id === id), kit = this.font;
      const parts = cell.parts.map(p => ({...p,box:kit.getGlyph(p.id).bbox})).filter(p => p.box.maxX > p.box.minX);
      const Bytes = this.glyf[0].constructor, data = new Bytes(parts.length ? Math.ceil((10+parts.length*8)/4)*4 : 0);
      const edge = pick => pick(...parts.map(p => p.x+(pick === Math.min ? p.box.minX : p.box.maxX)));
      const rise = pick => pick(...parts.map(p => p.y+(pick === Math.min ? p.box.minY : p.box.maxY)));
      if (parts.length) {
        const view = new DataView(data.buffer,data.byteOffset,data.length);
        data.fill(0);
        [-1,edge(Math.min),rise(Math.min),edge(Math.max),rise(Math.max)].forEach((v,i) => view.setInt16(i*2,Math.round(v)));
        parts.forEach((p,i) => {
          const at = 10+i*8;
          view.setUint16(at,i < parts.length-1 ? 0x23 : 3);
          view.setUint16(at+2,this.includeGlyph(p.id));
          view.setInt16(at+4,p.x); view.setInt16(at+6,p.y);
        });
      }
      this.glyf.push(data);
      this.loca.offsets.push(this.offset);
      this.hmtx.metrics.push({advance:Math.max(0,cell.width), bearing:parts.length ? Math.round(edge(Math.min)) : 0});
      this.offset += data.length;
      return this.glyf.length-1;
    };
    return made;
  })());
  return map.get(key);
}
function encodable(pdfFont, text) {
  try { pdfFont.encodeText(text); return true; } catch { return false; }
}
function shape(pdfFont, text, number) {
  const kit = pdfFont.embedder.font, cells = [];
  let width = 0;
  // Letters come back joined and in left to right drawing order. Digits are set one by one.
  for (const part of number ? [...text] : [text]) {
    const laid = kit.layout(part), placed = [];
    let x = 0;
    laid.glyphs.forEach((glyph, i) => {
      const p = laid.positions[i];
      placed.push({glyph, x, dx:p.xOffset, dy:p.yOffset, advance:p.xAdvance});
      x += p.xAdvance;
    });
    // Dots and vowel marks belong to the letter that comes before them in reading order.
    const groups = [];
    for (const p of laid.direction === "rtl" ? placed.reverse() : placed) {
      const codes = [...(p.glyph.codePoints || [])], mark = !codes.length || codes.every(c => /\p{M}/u.test(String.fromCodePoint(c)));
      if (mark && groups.length) { groups.at(-1).items.push(p); groups.at(-1).codes.push(...codes); }
      else groups.push({codes, items:[p]});
    }
    // The library reports one letter per shape, but ب ت ن ي share a shape. Take the letters from the text.
    const chars = [...part], isMark = ch => /\p{M}/u.test(ch), size = g => Math.max(1,g.codes.filter(c => !isMark(String.fromCodePoint(c))).length);
    if (groups.reduce((n,g) => n+size(g),0) === chars.filter(ch => !isMark(ch)).length) {
      let at = 0;
      for (const g of groups) {
        const own = [];
        for (let n=size(g);at < chars.length && (n > 0 || isMark(chars[at]));at++) { if (!isMark(chars[at])) n--; own.push(chars[at].codePointAt(0)); }
        g.codes = own;
      }
    }
    if (laid.direction === "rtl") groups.reverse();
    for (const {codes,items} of groups) {
      const left = Math.min(...items.map(p => p.x)), wide = items.reduce((n,p) => n+p.advance,0);
      cells.push({codes, x:width+left, width:Math.round(wide), parts:items.map(p => ({id:p.glyph.id, x:Math.round(p.x+p.dx-left), y:Math.round(p.dy)}))});
    }
    width += x;
  }
  return {cells, unit:kit.unitsPerEm, width:width/kit.unitsPerEm};
}

// Prepares a line. Returns its width and a function that paints it on a page.
export async function layoutText(doc, text, {face="Helvetica", size=12, track=0, rtl, space=0}) {
  const bold = /Bold/.test(face), pieces = [];
  let width = 0;
  const parts = [];
  for (const run of visualRuns(text, rtl)) {
    if (!isArabic(run.text)) { parts.push(run); continue; }
    // The Arabic font has no Latin punctuation, so those marks use the base font.
    const kit = (await font(doc, bold ? "ArabicBold" : "Arabic")).embedder.font;
    const split = [];
    for (const ch of run.text) {
      const arabic = kit.hasGlyphForCodePoint(ch.codePointAt(0));
      const last = split.at(-1);
      if (last?.arabic === arabic) last.text += ch;
      else split.push({text:ch, dir:run.dir, arabic});
    }
    parts.push(...(run.dir === "R" ? split.reverse() : split));
  }
  for (const run of parts) {
    let piece;
    if (run.arabic) {
      const pdfFont = await font(doc, bold ? "ArabicBold" : "Arabic");
      const shaped = shape(pdfFont, run.text, run.dir === "N");
      piece = {kind:"arabic", pdfFont, shaped, text:run.text, width:shaped.width*size};
    } else {
      const shown = run.dir === "R" ? [...run.text].map(ch => MIRROR[ch] || ch).reverse().join("") : run.text;
      const pdfFont = await font(doc, face);
      if (!isArabic(shown) && encodable(pdfFont, shown))
        piece = {kind:"base", pdfFont, text:shown, width:pdfFont.widthOfTextAtSize(shown,size)+[...shown].length*track+(shown.split(" ").length-1)*space};
      else {
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.font = cssFont(face, 100);
        piece = {kind:"picture", text:run.text, width:ctx.measureText(run.text).width*size/100};
      }
    }
    piece.x = width;
    width += piece.width;
    pieces.push(piece);
  }
  if (pieces.at(-1)?.kind === "base") width -= track;

  // x, y: baseline start in PDF units. unit: preview points per PDF unit.
  async function paint(page, {x, y, angle=0, color="#000000", unit=1, stretch=1, invisible=false}) {
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const rgb = [1,3,5].map(i => parseInt(color.slice(i,i+2),16)/255);
    const at = (a,b=0) => [x+(a*cos-b*sin)/unit, y+(a*sin+b*cos)/unit];
    const s = size/unit, op = L.PDFOperator.of, N = v => L.PDFNumber.of(Number(v.toFixed(5)));
    for (const piece of pieces) {
      if (piece.kind === "picture") {
        if (invisible) continue;
        const k = 6, canvas = document.createElement("canvas"), pad = size*.4;
        canvas.width = Math.min(8000, Math.ceil((piece.width+pad*2)*k));
        canvas.height = Math.ceil(size*1.7*k);
        const ctx = canvas.getContext("2d");
        ctx.scale(k,k);
        ctx.font = cssFont(face, size);
        ctx.fillStyle = color;
        ctx.direction = isRTL(piece.text) ? "rtl" : "ltr";
        ctx.textAlign = "left";
        ctx.fillText(piece.text, pad, size*1.2);
        const image = await doc.embedPng(canvas.toDataURL());
        const [px,py] = at((piece.x-pad)*stretch, -size*.5);
        page.drawImage(image, {x:px, y:py, width:canvas.width/k/unit*stretch, height:canvas.height/k/unit, rotate:L.radians(angle)});
        canvas.width = canvas.height = 0;
        continue;
      }
      const {pdfFont} = piece;
      const key = page.node.newFontDictionary(pdfFont.name, pdfFont.ref);
      const [px,py] = at(piece.x*stretch);
      const ops = [L.pushGraphicsState(), L.beginText(), L.setFillingRgbColor(...rgb),
        L.setFontAndSize(key, s), op("Tz",[N(stretch*100)]), op("Tr",[N(invisible ? 3 : 0)])];
      if (piece.kind === "base") {
        if (space) ops.push(op("Tw",[N(space/unit)]));
        ops.push(L.setCharacterSpacing(track/unit), L.setTextMatrix(cos,sin,-sin,cos,px,py), L.showText(pdfFont.encodeText(piece.text)));
      } else {
        const {embedder} = pdfFont, {cells,unit:em} = piece.shaped;
        pdfFont.modified = true;
        const show = L.PDFArray.withContext(doc.context);
        let pen = 0;
        for (const cell of cells) {
          if (Math.abs(cell.x-pen) > .5) show.push(L.PDFNumber.of(-(cell.x-pen)*1000/em));
          show.push(L.PDFHexString.of(embedder.letter(cell).toString(16).padStart(4,"0")));
          pen = cell.x+cell.width;
        }
        ops.push(L.setTextMatrix(cos,sin,-sin,cos,px,py), op("TJ",[show]));
      }
      ops.push(L.endText(), L.popGraphicsState());
      page.pushOperators(...ops);
    }
  }
  return {width, paint, pictured:pieces.some(p => p.kind === "picture")};
}
