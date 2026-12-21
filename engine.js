import { getDocument, GlobalWorkerOptions, OPS, Util } from "./pdf.min.mjs";
GlobalWorkerOptions.workerSrc = new URL("./pdf.worker.min.mjs", import.meta.url).href;
const {PDFDocument, PDFName, PDFArray, PDFRawStream, decodePDFRawStream, rgb} = window.PDFLib;
const asset = dir => new URL(dir, import.meta.url).href;
const renderDoc = bytes => getDocument({
  data: bytes.slice(), fontExtraProperties:true, isEvalSupported:false,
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

// Keep byte offsets for text operators. Ignore strings, names, dictionaries and comments
// when identifying operators. Unsupported streams stay available for blank filling.
function operands(stream, onToken) {
  const shows = [], fonts = [];
  let i = 0, last, before, arrayStart, key, dict = 0;
  while (i < stream.length) {
    const start = i, c = stream[i++];
    if (/[\s\0]/.test(c)) continue;
    if (c === "%") {
      while (i < stream.length && !/[\r\n]/.test(stream[i])) i++;
      continue;
    }
    if (c === "(") {
      let depth = 1;
      while (depth && i < stream.length) {
        const ch = stream[i++];
        if (ch === "\\") i++;
        else if (ch === "(") depth++;
        else if (ch === ")") depth--;
      }
    } else if (c === "<" && stream[i] === "<") {
      i++; dict++; continue;
    } else if (c === ">" && stream[i] === ">") {
      i++; dict--; continue;
    } else if (c === "<") {
      i = stream.indexOf(">",i)+1;
      if (!i) return [];
    } else if (c === "[") { arrayStart = start; continue; }
    else if (c !== "]") {
      while (i < stream.length && !/[\s\0()<>\[\]{}%/]/.test(stream[i])) i++;
    }
    if (dict || (arrayStart !== undefined && c !== "]")) continue;
    const token = stream.slice(start,i);
    if (token === "BI") { onToken?.("stop"); return []; }
    if (!onToken && (token === '"' || token === "'")) return [];
    onToken?.(token, last, i);
    if (token === "q") fonts.push(key);
    if (token === "Q") key = fonts.pop();
    if (token === "Tf") key = before?.token;
    if (token === "Tj" || token === "TJ") {
      if (!last || !["(","<","["].includes(stream[last.start])) return [];
      shows.push({start:last.start,end:i,key});
    }
    before = last;
    last = {start:arrayStart ?? start,token};
    arrayStart = undefined;
  }
  return shows;
}

function content(page) {
  const value = page.node.Contents();
  const streams = value instanceof PDFArray ? Array.from({length:value.size()},(_,i)=>value.lookup(i)) : [value];
  return streams.map(stream => stream instanceof PDFRawStream ?
    binary(decodePDFRawStream(stream).decode()) : "").join("\n");
}

function readPage(pdfPage, page, ops) {
  const viewport = pdfPage.getViewport({scale:1});
  const raw = content(page);
  const slots = operands(raw);
  const rows = [], stack = [], tables = new Map();
  let slot = 0, nested = 0;
  let s = {ctm:viewport.transform, tm:identity, x:0,y:0,lx:0,ly:0, rise:0, lead:0,
    scale:1, spacing:0, word:0, color:"#000000", mode:0};
  function move(x,y) {
    s.x = s.lx += x;
    s.y = s.ly += y;
  }
  function show(glyphs) {
    const segment = slots[slot++];
    if (!segment || !s.font) return;
    const font = s.font;
    const matrix = Util.transform(s.ctm,s.tm);
    const [a,b,c,d] = matrix;
    const size = -d*s.size, unit = a*s.scale*s.size;
    const [start,y] = transformPoint(matrix,s.x,s.y+s.rise);
    const spec = segment.key?.startsWith("/") ? page.node.Resources()?.lookup(name("Font"))?.lookup(name(segment.key.slice(1))) : null;
    const multibyte = spec?.get(name("Subtype"))?.toString()==="/Type0";
    const codeLength = multibyte ? 4 : 2;
    const valid = spec && (!multibyte || spec.get(name("Encoding"))?.toString() === "/Identity-H");
    if (!tables.has(font)) {
      const map = new Map();
      const chars = font.toUnicode?._map || [];
      for (const code of Object.keys(chars)) {
        const char = chars[code];
        const width = font.widths?.[code];
        if (char?.length === 1 && width > 0 && +code > 0 && +code < (multibyte ? 65536 : 256))
          map.set(char,{code:+code,width});
      }
      tables.set(font,map);
    }
    const table = tables.get(font), chars = [];
    const initial = s.x;
    for (const glyph of glyphs) {
      if (typeof glyph === "number") {
        s.x -= glyph*s.size*s.scale/1000;
        continue;
      }
      const char = glyph.unicode;
      const step = (glyph.width*s.size/1000 + s.spacing + (glyph.isSpace?s.word:0))*s.scale;
      const x = start + (s.x-initial)*a;
      if (char?.length===1) table.set(char,{code:glyph.originalCharCode,width:glyph.width});
      chars.push({char,x,step:a*step});
      s.x += step;
    }
    const advance = (s.x-initial)*a;
    if (!chars.length || font.vertical || font.isType3Font || Math.abs(b)+Math.abs(c)>.001 ||
        size<=0 || unit<=0 || ![0,2].includes(s.mode) || chars.some(g=>g.char?.length!==1 || /[\x00-\x1f\ufffd]/.test(g.char))) return;
    const x = chars[0].x, end = chars.at(-1).x + chars.at(-1).step;
    const run = {...segment, base:s.size, font, unit, advance, offset:x-start,table,codeLength,valid,
      rise:s.rise,vertical:-d,word:s.word*a*s.scale};
    const spacing = s.spacing*a*s.scale;
    let row = rows.at(-1);
    const gap = row ? x-row.end : Infinity;
    if (!row || row.runs[0].font!==font || Math.abs(row.size-size)>.01 || row.color!==s.color ||
        Math.abs(row.y-y)>.3 || gap < -.12*size || gap>.7*size || Math.abs(row.runs[0].unit-unit)>.01) {
      row = {id:String(segment.start), x,y,size,spacing, color:s.color, end, runs:[], chars:[],
        name:(font.name||"PDF font").replace(/^[A-Z]{6}\+/,"")};
      rows.push(row);
    }
    row.runs.push(run);
    for (const glyph of chars) {
      const prev = row.chars.at(-1);
      if (prev && glyph.x-prev.x-prev.step > size*.16 && prev.char!==" " && glyph.char!==" ")
        row.chars.push({char:" ",x:prev.x+prev.step,step:0});
      row.chars.push(glyph);
    }
    row.end = end;
  }
  ops.fnArray.forEach((op,i)=>{
    const args = ops.argsArray[i] || [];
    if (op === OPS.paintFormXObjectBegin) {nested++;return;}
    if (op === OPS.paintFormXObjectEnd) {nested--;return;}
    if (nested) return;
    switch(op) {
      case OPS.save: stack.push({...s}); break;
      case OPS.restore: s = stack.pop() || s; break;
      case OPS.transform: s.ctm = Util.transform(s.ctm,args);break;
      case OPS.beginText: s.tm=identity; s.x=s.y=s.lx=s.ly=0;break;
      case OPS.setTextMatrix: s.tm=args.length===1?args[0]:args; s.x=s.y=s.lx=s.ly=0;break;
      case OPS.setFont: s.font=pdfPage.commonObjs.get(args[0]); s.size=args[1];break;
      case OPS.setTextRise: s.rise=args[0];break;
      case OPS.setTextRenderingMode: s.mode=args[0];break;
      case OPS.setCharSpacing: s.spacing=args[0];break;
      case OPS.setWordSpacing: s.word=args[0];break;
      case OPS.setHScale: s.scale=args[0]/100;break;
      case OPS.setLeading: s.lead=-args[0];break;
      case OPS.setLeadingMoveText: s.lead=args[1];move(...args);break;
      case OPS.moveText: move(...args);break;
      case OPS.nextLine: move(0,s.lead);break;
      case OPS.setFillRGBColor: s.color=args[0];break;
      case OPS.showText: show(args[0]);break;
    }
  });
  if (slot!==slots.length) return {rows:[],raw};
  for (const row of rows) {
    row.text=row.chars.map(g=>g.char).join("");
    row.width=row.end-row.x;
  }
  return {raw,rows:rows.filter(r=>r.width>0 && r.text.trim() && r.text.length<=4000)};
}

function transformPoint([a,b,c,d,e,f],x,y) { return [a*x+c*y+e,b*x+d*y+f]; }

function rewrite(row,edit) {
  const run = row.runs[0], ratio=edit.size/row.size;
  const chunks=[], scale=run.unit*ratio;
  let width=0, buffer="";
  function shift(distance) {
    if (Math.abs(distance)<.00001) return;
    if (buffer) chunks.push("<"+buffer+">");
    buffer="";
    chunks.push(num(-1000*distance/scale));
  }
  shift(run.offset+edit.dx);
  let prefix=0, suffix=0;
  while(prefix<edit.text.length && edit.text[prefix]===row.text[prefix]) prefix++;
  while(suffix<edit.text.length-prefix && suffix<row.text.length-prefix &&
    edit.text.at(-1-suffix)===row.text.at(-1-suffix)) suffix++;
  for(let i=0;i<edit.text.length;i++){
    const ch=edit.text[i], {code,width:glyphWidth}=run.table.get(ch);
    buffer+=code.toString(16).padStart(run.codeLength,"0");
    const step=glyphWidth*scale/1000+row.spacing+(code===32 && run.codeLength===2 ? run.word : 0);
    let next=step;
    const k=i<prefix-1?i:i>=edit.text.length-suffix?i+row.text.length-edit.text.length:-1;
    if(k>=0 && row.chars[k+1]) next=(row.chars[k+1].x-row.chars[k].x)*ratio;
    if(i+1<edit.text.length) next+=edit.track;
    shift(next-step);
    width+=next;
  }
  shift(run.advance-run.offset-edit.dx-width);
  if(buffer)chunks.push("<"+buffer+">");
  let op="["+chunks.join(" ")+"] TJ";
  if(ratio!==1) op=run.key+" "+num(run.base*ratio)+" Tf "+op+" "+run.key+" "+num(run.base)+" Tf";
  if(edit.dy) op=num(run.rise-edit.dy/run.vertical)+" Ts "+op+" "+num(run.rise)+" Ts";
  return {op,width};
}

function typeface(row,edit) {
  if(edit.face!=="auto")return edit.face;
  const family=row?.name || "";
  const base=/Times|Georgia|Garamond|Cambria/i.test(family)?"Times":/Courier|Mono/i.test(family)?"Courier":"Helvetica";
  const bold=/bold|black|heavy/i.test(family), italic=/italic|oblique/i.test(family);
  const style=(bold?"Bold":"")+(italic?(base==="Times"?"Italic":"Oblique"):"");
  return base+(style?"-"+style:base==="Times"?"-Roman":"");
}

async function apply(doc,index,analysis,edits) {
  const {rows,raw,viewport}=analysis;
  const page=doc.getPage(index);
  const replacements=[], extra=[], changes=[];
  for(const edit of edits){
    if (edit.kind === "image") {
      const original = analysis.images.find(image=>image.id===edit.id);
      if (original) replacements.push({...original,op:" "});
      if (edit.native && !original) throw Error("The original image could not be matched.");
      if (!edit.hidden) extra.push(()=>drawImage(doc,page,viewport,edit,original));
      continue;
    }
    const row=rows.find(r=>r.id===edit.id);
    if(!row && !edit.id.startsWith("new-"))throw Error("This line has changed. Open the original and try again.");
    const x=(row?.x??edit.x)+edit.dx, y=(row?.y??edit.y)+edit.dy;
    const {size,text}=edit;
    const first=row?.runs[0];
    let width=0,label="Removed";
    if(row) for(const run of row.runs) replacements.push({...run,op:"["+num(-1000*run.advance/run.unit)+"] TJ"});
    if(text && first?.valid && edit.face==="auto" && row.color===edit.color &&
       [...text].every(ch=>first.table.has(ch))) {
      const result=rewrite(row,edit);
      replacements[replacements.length-row.runs.length].op=result.op;
      width=result.width;
      label="Original PDF font";
    } else if(text) {
      const [px,py]=viewport.convertToPdfPoint(x,y);
      const color=rgb(...[1,3,5].map(i=>parseInt(edit.color.slice(i,i+2),16)/255));
      const angle=viewport.rotation*Math.PI/180;
      const unit=viewport.scale*(viewport.userUnit || 1);
      const point=(a,b)=>({x:px+(a*Math.cos(angle)-b*Math.sin(angle))/unit,
        y:py+(a*Math.sin(angle)+b*Math.cos(angle))/unit});
      if(edit.check) {
        label="Checkmark";width=size;
        extra.push(()=>{
          const mid=point(.32*size,.06*size);
          page.drawLine({start:point(0,.38*size),end:mid,color,thickness:size*.12/unit});
          page.drawLine({start:mid,end:point(size,.9*size),color,thickness:size*.12/unit});
        });
      } else {
        const face=typeface(row,edit);
        label=(row && edit.face==="auto"?"Substitute: ":"")+face;
        const font=await doc.embedFont(face);
        try { width=font.widthOfTextAtSize(text,size)+Math.max(0,text.length-1)*edit.track; }
        catch {throw Error("This font lacks a character. Try a different spelling.");}
        extra.push(()=>{
          page.pushOperators(PDFLib.pushGraphicsState(),PDFLib.setCharacterSpacing(edit.track/unit));
          page.drawText(text,{font,x:px,y:py,size:size/unit,color,rotate:PDFLib.degrees(viewport.rotation)});
          page.pushOperators(PDFLib.popGraphicsState());
        });
      }
    }
    changes.push({id:edit.id,x,y,width,size,label});
  }
  if(replacements.length){
    const parts=[];
    let last=0;
    for(const item of replacements.sort((a,b)=>a.start-b.start)){
      if(item.start<last)throw Error("Overlapping changes. Undo the last edit.");
      parts.push(raw.slice(last,item.start), " "+item.op+" ");
      last=item.end;
    }
    parts.push(raw.slice(last));
    const bytes=Uint8Array.from(parts.join(""),ch=>ch.charCodeAt(0));
    page.node.set(name("Contents"),doc.context.register(doc.context.flateStream(bytes)));
  }
  for(const draw of extra) await draw();
  return changes;
}

// pdf.js hands a font to the page only after the browser has loaded it.
// Safari (iPhone) loads fonts slower than Chrome, so wait for every font the
// page uses before reading its lines; otherwise the page looks like a scan.
function fontsReady(pdfPage,ops){
  const ids=new Set();
  ops.fnArray.forEach((op,i)=>{ if(op===OPS.setFont) ids.add(ops.argsArray[i][0]); });
  const wait=id=>new Promise(done=>{
    if(pdfPage.commonObjs.has(id)) return done();
    pdfPage.commonObjs.get(id,()=>done());
  });
  const limit=new Promise(done=>setTimeout(done,15000));
  return Promise.race([Promise.all([...ids].map(wait)),limit]);
}

const cache=new WeakMap();
async function open(blob){
  const data=new Uint8Array(await blob.arrayBuffer());
  const reader=await renderDoc(data);
  const source=await PDFDocument.load(data,{updateMetadata:false});
  return {data,reader,source,pages:new Map()};
}
async function analyze(file,index) {
  if(!file.pages.has(index)){
    const pdfPage=await file.reader.getPage(index+1);
    const viewport=pdfPage.getViewport({scale:1});
    let info;
    const ops=await pdfPage.getOperatorList();
    await fontsReady(pdfPage,ops);
    try { info=readPage(pdfPage,file.source.getPage(index),ops); }
    catch { info={rows:[],raw:""}; }
    const page = file.source.getPage(index);
    if (!info.raw) {
      try { info.raw = content(page); } catch { info.raw = ""; }
    }
    const images = imageLocations(page, viewport, info.raw);
    file.pages.set(index,{...info,viewport,images});
  }
  return file.pages.get(index);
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
export async function request(blob,params) {
  if(!cache.has(blob))cache.set(blob,open(blob));
  let file;
  try { file=await cache.get(blob); }
  catch {throw Error("Choose a valid, unlocked PDF file.");}
  const index=params.page, list=params.edits||[];
  const edits=params.export?list:list.filter(e=>e.page===index);
  let bytes=file.data,changes=[];
  if(edits.length){
    const doc=await PDFDocument.load(file.data,{updateMetadata:false});
    for(const i of new Set(edits.map(e=>e.page))) {
      changes=await apply(doc,i,await analyze(file,i),edits.filter(e=>e.page===i));
    }
    bytes=await doc.save({updateFieldAppearances:false});
  }
  if(params.export)return new Blob([bytes],{type:"application/pdf"});
  const reader=edits.length?await renderDoc(bytes):file.reader;
  try {
    const {viewport,rows,images}=await analyze(file,index);
    const image=await raster(reader,index,params.scale);
    return {count:reader.numPages,w:viewport.width,h:viewport.height,lines:rows,changes,image,images};
  } finally { if(reader!==file.reader)await reader.destroy(); }
}

// Locate direct Image XObjects by their drawing command, not by resource name.
// Two placements of the same logo can then be moved independently.
function imageLocations(page, viewport, raw) {
  const objects = page.node.Resources()?.lookup(name("XObject"));
  if (!objects) return [];
  let matrix = viewport.transform;
  const stack = [], numbers = [], images = [];
  operands(raw,(token, previous, end)=>{
    if (token === "stop") images.length = 0;
    if (token === "q") stack.push(matrix);
    if (token === "Q") matrix = stack.pop() || viewport.transform;
    if (token === "cm" && numbers.length === 6) matrix = Util.transform(matrix,numbers);
    if (token === "Do" && previous?.token.startsWith("/")) {
      const key = previous.token.slice(1);
      const object = objects.lookup(name(key));
      const [w,b,c,negativeHeight,x,bottom] = matrix;
      const h = -negativeHeight;
      if (object?.dict?.get(name("Subtype"))?.toString() === "/Image" &&
          !object.dict.get(name("ImageMask")) && Math.abs(b)+Math.abs(c)<.001 &&
          w>2 && h>2 && w*h < viewport.width*viewport.height*.93 &&
          x>=-.1 && bottom<=viewport.height+.1 && bottom>=h-.1 && x+w<=viewport.width+.1) {
        images.push({id:"original-"+previous.start, native:true,kind:"image",
          x,y:bottom-h,w,h,key,start:previous.start,end});
      }
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
      numbers.push(Number(token));
      if (numbers.length>6) numbers.shift();
    } else numbers.length=0;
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

export async function lineIndex(blob,index) {
  const file = await cache.get(blob);
  const {rows,viewport}=await analyze(file,index);
  return {rows,width:viewport.width,height:viewport.height};
}

export async function cropImage(blob,index,edits,box) {
  const edited = await request(blob,{page:index,edits:edits.filter(e=>e.page===index),export:true});
  const reader = await renderDoc(new Uint8Array(await edited.arrayBuffer()));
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
  if(!cache.has(blob))cache.set(blob,open(blob));
  const file=await cache.get(blob);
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
  const result=new Blob([await doc.save({updateFieldAppearances:false})],{type:"application/pdf"});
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
  const reader=await renderDoc(await original.save({updateFieldAppearances:false}));
  const canvas=document.createElement("canvas");
  try {
    const single=await reader.getPage(reader.numPages);
    canvas.width=w;canvas.height=h;
    const canvasContext=canvas.getContext("2d",{alpha:true});
    await single.render({canvas,canvasContext,viewport:single.getViewport({scale:1}),background:"rgba(0,0,0,0)"}).promise;
    return canvas.toDataURL("image/png");
  } finally {canvas.width=canvas.height=0;await reader.destroy();}
}
