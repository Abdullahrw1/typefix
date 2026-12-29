// Reads text in scans and photos. The reader, its language data and the page
// all stay in this browser: every file it loads comes from Typefix itself.
import {cssFont, isArabic, isRTL} from "./text.js";
const base = new URL("./ocr/", import.meta.url).href;

// SIMD runs about twice as fast. Older phones get the plain build.
const simd = WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,10,1,8,0,65,0,253,15,253,98,11]));
let module, active, report = () => {};
const readers = new Map();
function reader(lang) {
  if (!readers.has(lang)) readers.set(lang, (async () => {
    module ||= import("./ocr/tesseract.esm.min.js");
    const {default:Tesseract} = await module;
    // A blob worker inherits the page's rule against contacting other servers.
    const code = `self.TYPEFIX_OCR=${JSON.stringify(base)};importScripts(${JSON.stringify(base+"worker.min.js")});`;
    const workerPath = URL.createObjectURL(new Blob([code], {type:"text/javascript"}));
    const worker = await Tesseract.createWorker(lang, 1, {
      workerPath, workerBlobURL:false, corePath:base+(simd ? "core-simd.js" : "core.js"), langPath:base.replace(/\/$/,""),
      cacheMethod:"none", gzip:true, logger:m => { if (m.status === "recognizing text" && active === lang) report(m.progress); }
    });
    URL.revokeObjectURL(workerPath);
    return worker;
  })().catch(error => { readers.delete(lang); throw error; }));
  return readers.get(lang);
}
async function read(canvas, lang, mode="3") {
  const worker = await reader(lang);
  active = lang;
  await worker.setParameters({tessedit_pageseg_mode:mode, user_defined_dpi:"300"});
  const {data} = await worker.recognize(canvas, {}, {blocks:true, text:false});
  const lines = [];
  for (const block of data.blocks || []) for (const p of block.paragraphs) for (const line of p.lines) {
    const {x0,y0,x1,y1} = line.bbox;
    // The reader also returns lines that run up the page. Those need the page turned first.
    if (line.text.trim().length > 3 && y1-y0 > (x1-x0)*1.2) continue;
    lines.push(line);
  }
  return lines;
}
export async function closeReaders() {
  const open = [...readers.values()];
  readers.clear();
  for (const item of open) (await item.catch(() => null))?.terminate();
}

function makeCanvas(w, h) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(h));
  return canvas;
}
function turned(source, angle, w = source.width, h = source.height) {
  const canvas = makeCanvas(w, h), ctx = canvas.getContext("2d", {willReadFrequently:true});
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width/2, canvas.height/2);
  ctx.rotate(angle);
  ctx.drawImage(source, -source.width/2, -source.height/2);
  return canvas;
}
// Evens out shadows and paper colour: divide each pixel by the local paper brightness.
function cleaned(source) {
  const {width:w, height:h} = source;
  const canvas = makeCanvas(w, h), ctx = canvas.getContext("2d", {willReadFrequently:true});
  ctx.drawImage(source, 0, 0);
  const image = ctx.getImageData(0, 0, w, h), d = image.data;
  const cell = Math.max(16, Math.round(Math.max(w,h)/60)), cw = Math.ceil(w/cell), ch = Math.ceil(h/cell);
  const paper = new Float32Array(cw*ch), hist = new Uint32Array(256);
  for (let cy=0;cy<ch;cy++) for (let cx=0;cx<cw;cx++) {
    hist.fill(0);
    let n = 0;
    for (let y=cy*cell;y<Math.min(h,(cy+1)*cell);y+=2) for (let x=cx*cell;x<Math.min(w,(cx+1)*cell);x+=2) {
      const i = (y*w+x)*4;
      hist[(d[i]*77+d[i+1]*150+d[i+2]*29)>>8]++; n++;
    }
    let seen = 0, v = 255;
    while (v > 0 && (seen += hist[v]) < n*.2) v--;
    paper[cy*cw+cx] = v;
  }
  // Large dark areas (photos, coloured bands) keep their own level.
  const smooth = new Float32Array(paper.length);
  for (let cy=0;cy<ch;cy++) for (let cx=0;cx<cw;cx++) {
    let sum = 0, n = 0;
    for (let y=Math.max(0,cy-1);y<=Math.min(ch-1,cy+1);y++) for (let x=Math.max(0,cx-1);x<=Math.min(cw-1,cx+1);x++) { sum += paper[y*cw+x]; n++; }
    smooth[cy*cw+cx] = sum/n;
  }
  for (let y=0;y<h;y++) {
    const fy = Math.min(ch-1, Math.max(0, y/cell-.5)), y0 = Math.floor(fy), y1 = Math.min(ch-1,y0+1), ty = fy-y0;
    for (let x=0;x<w;x++) {
      const fx = Math.min(cw-1, Math.max(0, x/cell-.5)), x0 = Math.floor(fx), x1 = Math.min(cw-1,x0+1), tx = fx-x0;
      const level = (smooth[y0*cw+x0]*(1-tx)+smooth[y0*cw+x1]*tx)*(1-ty)+(smooth[y1*cw+x0]*(1-tx)+smooth[y1*cw+x1]*tx)*ty;
      const i = (y*w+x)*4, gray = (d[i]*77+d[i+1]*150+d[i+2]*29)>>8;
      d[i] = d[i+1] = d[i+2] = level < 90 ? gray : Math.min(255, gray*245/level);
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}
// Finds the tilt that makes text rows line up best.
function tilt(source) {
  const k = Math.min(1, 900/Math.max(source.width, source.height));
  const small = makeCanvas(source.width*k, source.height*k), ctx = small.getContext("2d", {willReadFrequently:true});
  ctx.drawImage(source, 0, 0, small.width, small.height);
  const {data} = ctx.getImageData(0, 0, small.width, small.height), points = [];
  // Ink is darker than what surrounds it. Dark borders and shadows are not text.
  const W = small.width, H = small.height, sums = new Float64Array((W+1)*(H+1)), r = 9;
  for (let y=0;y<H;y++) for (let x=0, row=0;x<W;x++) { row += data[(y*W+x)*4]; sums[(y+1)*(W+1)+x+1] = sums[y*(W+1)+x+1]+row; }
  for (let y=r;y<H-r;y++) for (let x=r;x<W-r;x++) {
    const mean = (sums[(y+r)*(W+1)+x+r]-sums[(y-r)*(W+1)+x+r]-sums[(y+r)*(W+1)+x-r]+sums[(y-r)*(W+1)+x-r])/(4*r*r);
    if (mean > 120 && data[(y*W+x)*4] < mean-38) points.push(x, y);
  }
  if (points.length < 200) return {angle:0, sideways:false};
  const step = Math.max(2, 2*Math.floor(points.length/120000));
  function score(degrees, swap) {
    const a = degrees*Math.PI/180, c = Math.cos(a), s = Math.sin(a), size = small.width+small.height;
    const rows = new Float32Array(size*2);
    for (let i=0;i<points.length;i+=step) {
      const x = swap ? points[i+1] : points[i], y = swap ? small.width-points[i] : points[i+1];
      rows[Math.round(y*c-x*s)+size]++;
    }
    let sum = 0;
    for (let i=1;i<rows.length;i++) sum += (rows[i]-rows[i-1])**2;
    return sum;
  }
  function best(swap) {
    let top = {angle:0, value:score(0, swap)*1.02};
    for (let a=-12;a<=12;a+=1) { const value = score(a, swap); if (value > top.value) top = {angle:a, value}; }
    const center = top.angle;
    for (let a=center-1;a<=center+1;a+=.2) { const value = score(a, swap); if (value > top.value) top = {angle:a, value}; }
    return top;
  }
  const upright = best(false), side = best(true);
  const sideways = side.value > upright.value*1.35;
  return {angle:(sideways ? side : upright).angle*Math.PI/180, sideways};
}
const arabicShare = text => (text.match(/[\u0620-\u064a]/g) || []).length/Math.max(1,(text.match(/\p{L}/gu) || []).length);
const letters = text => (text.match(/[\p{L}\p{N}]/gu) || []).length;
function quality(lines) {
  let sum = 0, n = 0;
  for (const line of lines) for (const word of line.words) { const c = letters(word.text); sum += word.confidence*c; n += c; }
  return {confidence:n ? sum/n : 0, letters:n, total:sum};
}
const overlap = (a, b) => {
  const w = Math.min(a.x1,b.x1)-Math.max(a.x0,b.x0), h = Math.min(a.y1,b.y1)-Math.max(a.y0,b.y0);
  return w > 0 && h > 0 ? w*h/Math.min((a.x1-a.x0)*(a.y1-a.y0), (b.x1-b.x0)*(b.y1-b.y0)) : 0;
};
// The Arabic data is weaker at 0-9, so numbers in Arabic lines get a second reading.
async function checkNumbers(canvas, lines, latin) {
  const number = /^[(]?[$]?\d[\d.,:/%\-]*[)]?$/, others = latin.flatMap(line => line.words);
  let crops = 0;
  for (const line of lines) for (const word of line.words) {
    if (!number.test(word.text.trim()) || word.confidence > 95) continue;
    const {x0,y0,x1,y1} = word.bbox, readings = others.filter(o => number.test(o.text.trim()) && overlap(o.bbox,word.bbox) > .7);
    if (crops++ < 16) {
      const pad = Math.round((y1-y0)*.35), crop = makeCanvas(x1-x0+pad*2,y1-y0+pad*2), ctx = crop.getContext("2d");
      ctx.fillStyle = "white"; ctx.fillRect(0,0,crop.width,crop.height);
      ctx.drawImage(canvas,x0,y0,x1-x0,y1-y0,pad,pad,x1-x0,y1-y0);
      const own = (await read(crop,"eng","8")).flatMap(l => l.words);
      if (own.length === 1 && number.test(own[0].text.trim())) readings.push(own[0]);
      crop.width = crop.height = 0;
    }
    const best = readings.sort((a,b) => b.confidence-a.confidence)[0];
    if (!best) { word.confidence = Math.min(word.confidence,60); continue; }
    const agree = readings.every(r => r.text.trim() === best.text.trim());
    if (best.text.trim() === word.text.trim()) { if (agree) word.confidence = Math.max(word.confidence,best.confidence); }
    // Two readings that disagree are flagged, so the person checks the number.
    else if (best.confidence > word.confidence) { word.text = best.text.trim(); word.confidence = agree && best.confidence > 88 ? best.confidence : 60; }
    else word.confidence = Math.min(word.confidence,60);
  }
}
// Arabic reads best at different sharpness on different pages. Read it twice, keep the
// better version of each line and mark words the two readings disagree on.
async function readArabic(canvas) {
  const k = .8, small = makeCanvas(canvas.width*k, canvas.height*k), ctx = small.getContext("2d", {willReadFrequently:true});
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, 0, 0, small.width, small.height);
  const grow = b => b && ({...b, x0:b.x0/k, x1:b.x1/k, y0:b.y0/k, y1:b.y1/k});
  const useful = line => letters(line.text), full = (await read(canvas, "ara")).filter(useful);
  const lower = (await read(small, "ara")).filter(useful).map(line => ({...line, bbox:grow(line.bbox), baseline:grow(line.baseline), words:line.words.map(w => ({...w, bbox:grow(w.bbox)}))}));
  small.width = small.height = 0;
  const result = [], used = new Set();
  for (const line of full) {
    const rivals = lower.filter(other => !used.has(other) && overlap(line.bbox, other.bbox) > .5);
    rivals.forEach(r => used.add(r));
    if (!rivals.length) { result.push(line); continue; }
    const own = quality([line]), other = quality(rivals);
    const better = other.total/Math.max(own.letters, other.letters) > own.total/Math.max(own.letters, other.letters);
    const chosen = better ? rivals : [line], rest = (better ? [line] : rivals).flatMap(l => l.words);
    for (const word of chosen.flatMap(l => l.words)) {
      const twin = rest.filter(w => overlap(w.bbox, word.bbox) > .5);
      if (letters(word.text) && word.confidence < 90 && !twin.some(w => w.text === word.text)) word.confidence = Math.min(word.confidence, 60);
    }
    result.push(...chosen);
  }
  result.push(...lower.filter(line => !used.has(line) && !result.some(r => overlap(r.bbox, line.bbox) > .3)));
  return result;
}
async function readBoth(canvas, progress) {
  report = p => progress(p*.5);
  const latin = await read(canvas, "eng");
  const first = quality(latin);
  const weak = latin.filter(line => line.confidence < 72);
  if (first.confidence > 86 && weak.length <= latin.length*.06) return latin;
  report = p => progress(.5+p*.5);
  // Read again with the Arabic data. Each line keeps the reading that fits it better.
  const arabic = await readArabic(canvas);
  const result = [];
  const used = new Set();
  for (const line of arabic) {
    const rivals = latin.filter(other => overlap(line.bbox, other.bbox) > .5);
    const rival = quality(rivals), own = quality([line]);
    if (arabicShare(line.text) > .5 ? own.confidence > 30 && (own.confidence+15 > rival.confidence || rival.letters < own.letters*.5) : !rivals.length && own.confidence > 60) {
      result.push(line);
      rivals.forEach(r => used.add(r));
    }
  }
  await checkNumbers(canvas, result, latin);
  for (const line of latin) if (!used.has(line) && !result.some(r => overlap(r.bbox, line.bbox) > .5)) result.push(line);
  return result;
}

// The reader sometimes skips a whole line. Look for ink outside every line it
// returned and read each leftover strip on its own.
async function readMissed(page, lines, deadline) {
  const cell = 4, W = Math.floor(page.width/cell), H = Math.floor(page.height/cell);
  const {data} = page.getContext("2d",{willReadFrequently:true}).getImageData(0,0,page.width,page.height);
  const ink = new Uint8Array(W*H);
  for (let y=0;y<H;y++) for (let x=0;x<W;x++) {
    let dark = 0;
    for (let dy=0;dy<cell;dy+=2) for (let dx=0;dx<cell;dx++) if (data[((y*cell+dy)*page.width+x*cell+dx)*4] < 120) dark++;
    if (dark > 1) ink[y*W+x] = 1;
  }
  const heights = lines.map(l => l.bbox.y1-l.bbox.y0).sort((a,b) => a-b);
  const usual = heights[heights.length>>1] || 45;
  for (const {bbox:b} of lines) for (let y=Math.max(0,Math.floor(b.y0/cell)-2);y<Math.min(H,b.y1/cell+2);y++) for (let x=Math.max(0,Math.floor(b.x0/cell)-3);x<Math.min(W,b.x1/cell+3);x++) ink[y*W+x] = 0;
  const reach = Math.max(3, Math.round(usual*.7/cell)), joined = new Uint8Array(W*H);
  for (let y=0;y<H;y++) for (let x=0, near=-1e9;x<W;x++) { if (ink[y*W+x]) { if (x-near <= reach) joined.fill(1,y*W+near,y*W+x); joined[y*W+x] = 1; near = x; } }
  const strips = [], stack = [];
  for (let i=0;i<joined.length;i++) {
    if (joined[i] !== 1) continue;
    let x0=W, x1=0, y0=H, y1=0, n=0;
    stack.push(i); joined[i] = 2;
    while (stack.length) {
      const at = stack.pop(), x = at%W, y = (at/W)|0;
      x0=Math.min(x0,x); x1=Math.max(x1,x); y0=Math.min(y0,y); y1=Math.max(y1,y); n+=ink[at];
      for (let dy=-2;dy<=2;dy++) for (let dx=-1;dx<=1;dx++) {
        const nx=x+dx, ny=y+dy, next=ny*W+nx;
        if (nx>=0 && nx<W && ny>=0 && ny<H && joined[next] === 1) { joined[next] = 2; stack.push(next); }
      }
    }
    const w=(x1-x0+1)*cell, h=(y1-y0+1)*cell, fill=n*cell*cell/(w*h);
    if (h > usual*.45 && h < usual*2.6 && w > h*.9 && fill > .06 && fill < .7) strips.push({x0:x0*cell,x1:(x1+1)*cell,y0:y0*cell,y1:(y1+1)*cell});
  }
  strips.sort((a,b) => (b.x1-b.x0)-(a.x1-a.x0));
  const extra = [];
  for (const strip of strips.slice(0,24)) {
    if (performance.now() > deadline) break;
    const pad = 14, w = strip.x1-strip.x0+pad*2, h = strip.y1-strip.y0+pad*2, crop = makeCanvas(w,h), ctx = crop.getContext("2d");
    ctx.fillStyle = "white"; ctx.fillRect(0,0,w,h);
    ctx.drawImage(page,strip.x0-pad,strip.y0-pad,w,h,0,0,w,h);
    let best = null;
    for (const lang of ["eng","ara"]) {
      if (lang === "ara" && quality(best?.lines || []).confidence > 85) break;
      const own = await read(crop,lang,"7"), q = quality(own);
      if (q.letters > 1 && q.confidence > (best?.q.confidence ?? 62)) best = {lines:own,q};
    }
    crop.width = crop.height = 0;
    const dx = strip.x0-pad, dy = strip.y0-pad;
    for (const line of best?.lines || []) {
      const move = b => ({x0:b.x0+dx,x1:b.x1+dx,y0:b.y0+dy,y1:b.y1+dy});
      extra.push({...line, bbox:move(line.bbox), baseline:line.baseline && move(line.baseline), words:line.words.map(word => ({...word,bbox:move(word.bbox)}))});
    }
  }
  return extra;
}

// The part of the page with the most ink edges, about a fifth of its area.
function busiest(page) {
  const w = Math.min(page.width,Math.max(900,Math.round(page.width*.5))), h = Math.min(page.height,Math.max(700,Math.round(page.height*.4)));
  const small = makeCanvas(page.width/16,page.height/16), ctx = small.getContext("2d",{willReadFrequently:true});
  ctx.drawImage(page,0,0,small.width,small.height);
  const {data,width:W,height:H} = ctx.getImageData(0,0,small.width,small.height);
  let best = {n:-1,x:0,y:0};
  for (let i=0;i<=4;i++) for (let j=0;j<=4;j++) {
    const x0 = (page.width-w)*i/4, y0 = (page.height-h)*j/4;
    let n = 0;
    for (let y=Math.floor(y0/16);y<Math.min(H,(y0+h)/16);y++) for (let x=Math.floor(x0/16)+1;x<Math.min(W,(x0+w)/16);x++) if (Math.abs(data[(y*W+x)*4]-data[(y*W+x-1)*4]) > 24) n++;
    if (n > best.n) best = {n,x:Math.round(x0),y:Math.round(y0)};
  }
  small.width = small.height = 0;
  const part = makeCanvas(w,h);
  part.getContext("2d",{willReadFrequently:true}).drawImage(page,best.x,best.y,w,h,0,0,w,h);
  return part;
}

const FACES = ["Helvetica","Helvetica-Bold","Times-Roman","Times-Bold","Times-Italic","Helvetica-Oblique","Courier"];
const probe = document.createElement("canvas");
// Compares the scanned line with the same words set in each typeface.
function matchStyle(pixels, w, h, text, baseline) {
  let low = 255, high = 0;
  const gray = new Float32Array(w*h);
  for (let i=0;i<gray.length;i++) { gray[i] = (pixels[i*4]*77+pixels[i*4+1]*150+pixels[i*4+2]*29)/256; low = Math.min(low,gray[i]); high = Math.max(high,gray[i]); }
  const sorted = Float32Array.from(gray).sort();
  const middle = sorted[gray.length>>1], dark = middle-low >= high-middle;
  const range = Math.max(20, dark ? middle-low : high-middle);
  let mean = 0;
  for (let i=0;i<gray.length;i++) { gray[i] = Math.max(0, Math.min(1, (dark ? middle-gray[i] : gray[i]-middle)/range)); mean += gray[i]; }
  mean /= gray.length;
  // Text colour is the average of the strongest ink pixels.
  const color = [0,0,0];
  let n = 0;
  for (let i=0;i<gray.length;i++) if (gray[i] > .72) { for (let c=0;c<3;c++) color[c] += pixels[i*4+c]; n++; }
  const hex = "#"+color.map(c => Math.round(n ? c/n : 0).toString(16).padStart(2,"0")).join("");
  if (isArabic(text)) return {face:mean > .27 ? "Helvetica-Bold" : "Helvetica", color:hex, size:null};
  probe.width = w; probe.height = h;
  const ctx = probe.getContext("2d", {willReadFrequently:true});
  let best = {score:-1, face:"Helvetica", size:h*.8};
  const options = [];
  for (const face of FACES) {
    ctx.font = cssFont(face, 100);
    const m = ctx.measureText(text), ink = m.actualBoundingBoxLeft+m.actualBoundingBoxRight;
    if (!ink) continue;
    const size = w/ink*100, tall = (m.actualBoundingBoxAscent+m.actualBoundingBoxDescent)*size/100;
    ctx.clearRect(0,0,w,h);
    ctx.font = cssFont(face, size);
    ctx.fillText(text, m.actualBoundingBoxLeft*size/100, baseline);
    const other = ctx.getImageData(0,0,w,h).data;
    let sum = 0, om = 0;
    for (let i=0;i<gray.length;i++) om += other[i*4+3]/255;
    om /= gray.length;
    let a = 0, b = 0;
    for (let i=0;i<gray.length;i++) { const p = gray[i]-mean, q = other[i*4+3]/255-om; sum += p*q; a += p*p; b += q*q; }
    const score = sum/Math.sqrt(a*b+1e-6)-Math.abs(Math.log(tall/h))*.25;
    options.push({score, face, size, ink:mean/(om || 1)});
    if (score > best.score) best = {score, face, size};
  }
  return {face:best.face, color:hex, size:best.size, options};
}

// Returns lines in page coordinates. scale = canvas pixels per page point.
export async function readCanvas(canvas, scale, progress = () => {}) {
  const clean = cleaned(canvas);
  const lean = tilt(clean);
  let angle = lean.angle, page, lines;
  const straighten = extra => {
    angle = lean.angle+extra;
    if (lean.sideways !== (Math.abs(extra) === Math.PI/2)) angle = extra;
    const quarter = Math.abs(Math.round(extra/(Math.PI/2)))%2;
    return Math.abs(angle) < .003 ? clean : turned(clean, -angle, quarter ? clean.height : clean.width, quarter ? clean.width : clean.height);
  };
  const options = lean.sideways ? [Math.PI/2, -Math.PI/2, 0] : [0, Math.PI, Math.PI/2];
  let kept;
  const full = async option => {
    page = straighten(option);
    lines = await readBoth(page, progress);
    const q = quality(lines);
    if (!kept || q.total > kept.q.total) kept = {q, lines, page, angle};
    return q;
  };
  const first = await full(options[0]);
  if (!(first.confidence > 68 && first.letters > 4)) {
    // Try the other ways up on the busiest part of the page only, which is much faster.
    const sample = async option => {
      const turnedPage = straighten(option), part = busiest(turnedPage), q = quality(await readBoth(part, () => {}));
      part.width = part.height = 0;
      if (turnedPage !== clean) turnedPage.width = turnedPage.height = 0;
      return {option, q};
    };
    const base = (await sample(options[0])).q, tries = [];
    for (const option of options.slice(1)) {
      tries.push(await sample(option));
      if (tries.at(-1).q.confidence > 74 && tries.at(-1).q.letters > 20) break;
    }
    const top = tries.sort((a,b) => b.q.total-a.q.total)[0];
    if (top.q.total > base.total*1.25 && top.q.confidence > base.confidence+4) await full(top.option);
  }
  ({lines, page, angle} = kept);
  if (kept.q.letters < 12) {
    const loose = await read(page, "eng", "11");
    if (quality(loose).total > kept.q.total) lines = loose;
  }
  // Handwriting and pictures give weak readings. Searching them for more lines only adds noise.
  if (kept.q.confidence > 62 || kept.q.letters < 12) lines = [...lines, ...await readMissed(page, lines, performance.now()+6000)];
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const toPage = (x, y) => {
    const dx = x-page.width/2, dy = y-page.height/2;
    return [(canvas.width/2+dx*cos-dy*sin)/scale, (canvas.height/2+dx*sin+dy*cos)/scale];
  };
  // Colours come from the untouched picture, turned the same way.
  const color = page === clean ? canvas : turned(canvas, -angle, page.width, page.height);
  const pixels = color.getContext("2d", {willReadFrequently:true});
  const found = [];
  for (const line of lines) {
    const words = line.words.filter(w => w.confidence > 25 && /[^\s|_~`'".,\-–—=:;*•°]/.test(w.text) || (w.confidence > 70 && w.text.trim()));
    if (!words.length || !letters(words.map(w => w.text).join(""))) continue;
    const height = line.bbox.y1-line.bbox.y0;
    if (height < 5 || height > page.height*.35) continue;
    // Far apart words belong to different table cells.
    const order = [...words].sort((a,b) => a.bbox.x0-b.bbox.x0), cells = [[order[0]]];
    for (const word of order.slice(1)) {
      const last = cells.at(-1).at(-1);
      if (word.bbox.x0-last.bbox.x1 > height*1.8) cells.push([word]);
      else cells.at(-1).push(word);
    }
    for (const cell of cells) {
      const logical = words.filter(w => cell.includes(w));
      const text = logical.map(w => w.text).join(" ");
      if (!letters(text)) continue;
      const x0 = Math.min(...cell.map(w => w.bbox.x0)), x1 = Math.max(...cell.map(w => w.bbox.x1));
      const y0 = Math.min(...cell.map(w => w.bbox.y0)), y1 = Math.max(...cell.map(w => w.bbox.y1));
      const b = line.baseline;
      const slope = b && b.x1 > b.x0 ? (b.y1-b.y0)/(b.x1-b.x0) : 0;
      let baseline = b && b.x1 > b.x0 ? b.y0+slope*((x0+x1)/2-b.x0) : y1-(y1-y0)*.2;
      if (!(baseline > y0+(y1-y0)*.45 && baseline <= y1+3)) baseline = y1-(/[gjpqy,;()]/.test(text) ? (y1-y0)*.2 : 0);
      const confidence = logical.reduce((sum,w) => sum+w.confidence, 0)/logical.length;
      if (confidence < 38) continue;
      const w = x1-x0, h = y1-y0;
      const style = matchStyle(pixels.getImageData(x0,y0,w,h).data, w, h, text, baseline-y0);
      const size = (style.size || h*.82)/scale;
      const [x,y] = toPage(x0, baseline);
      found.push({
        ocr:true, text, x, y, angle, size, width:w/scale, spacing:0, color:style.color, face:style.face, options:style.options, confidence,
        doubt:logical.filter(v => v.confidence < 65).map(v => v.text),
        rtl:isRTL(text), top:(y0-baseline)/scale, bottom:(y1-baseline)/scale,
        words:logical.map(v => ({text:v.text, a0:(v.bbox.x0-x0)/scale, a1:(v.bbox.x1-x0)/scale}))
      });
    }
  }
  // Bold and regular look alike in a blurry scan. How dark each line is, compared with
  // the other lines on the page, settles it.
  const inks = found.filter(l => l.options?.length && l.text.length > 8).map(l => l.options.reduce((a,b) => b.score > a.score ? b : a).ink).sort((a,b) => a-b);
  const usual = inks[inks.length>>1];
  for (const line of found) {
    if (usual && line.options?.length) {
      const value = o => o.score-.6*Math.abs(Math.log(o.ink/usual)), top = line.options.reduce((a,b) => value(b) > value(a) ? b : a);
      line.face = top.face; line.size = top.size/scale;
    }
    delete line.options;
  }
  for (const item of new Set([clean, page, kept.page, color])) if (item !== canvas) item.width = item.height = 0;
  return found;
}
