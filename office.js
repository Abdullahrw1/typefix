// Reads Excel and PowerPoint files, and writes Word and Excel files.
import {unzip, zip} from "./zip.js";
export const escape = value => String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g,"").replace(/[&<>"]/g,ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"})[ch]);
const all = (node,name) => node ? [...node.getElementsByTagNameNS("*",name)] : [];
const one = (node,name) => all(node,name)[0];
const child = (node,name) => node && [...node.children].find(c => c.localName === name);
const resolve = (from,target) => {
  if (target.startsWith("/")) return target.slice(1);
  const parts = from.split("/").slice(0,-1);
  for (const p of target.split("/")) p === ".." ? parts.pop() : p !== "." && parts.push(p);
  return parts.join("/");
};
function links(pack,file) {
  const at = file.lastIndexOf("/"), map = {};
  for (const r of all(pack.xml(file.slice(0,at+1)+"_rels/"+file.slice(at+1)+".rels"),"Relationship"))
    if (r.getAttribute("TargetMode") !== "External") map[r.getAttribute("Id")] = {path:resolve(file,r.getAttribute("Target")), type:r.getAttribute("Type")};
  return map;
}

function showNumber(value,format) {
  const f = format.split(";")[0].replace(/"([^"]*)"/g,"$1").replace(/\\(.)/g,"$1").replace(/_./g,"").replace(/\*./g,"").replace(/\[\$([^\]-]*)[^\]]*\]/g,"$1");
  const plain = f.replace(/\[[^\]]*\]/g,"");
  if (/[ymdhs]/i.test(plain.replace(/General/i,"")) && !/[#0]/.test(plain)) {
    const date = new Date(Math.round((value-25569)*86400000)), pad = n => String(n).padStart(2,"0");
    const day = /[ymd]/i.test(plain), clock = /h/i.test(plain), h = date.getUTCHours();
    const time = /am\/pm|a\/p/i.test(plain) ? (h%12 || 12)+":"+pad(date.getUTCMinutes())+(h < 12 ? " AM" : " PM") : pad(h)+":"+pad(date.getUTCMinutes());
    const order = /^[^md]*d/i.test(plain) ? [date.getUTCDate(),date.getUTCMonth()+1,date.getUTCFullYear()].join("/") :
      /^[^md]*y/i.test(plain) ? date.toISOString().slice(0,10) : [date.getUTCMonth()+1,date.getUTCDate(),date.getUTCFullYear()].join("/");
    return [day && order, clock && time].filter(Boolean).join(" ") || String(value);
  }
  const digits = /[#0][#0,]*(\.([0#]+))?/.exec(plain);
  if (!digits || /General|@/i.test(plain)) return String(Number(value.toPrecision(11)));
  const percent = plain.includes("%"), places = digits[2]?.length || 0;
  const body = Math.abs(percent ? value*100 : value).toLocaleString("en-US",{minimumFractionDigits:places,maximumFractionDigits:places,useGrouping:digits[0].includes(",")});
  return (value < 0 ? "-" : "")+plain.slice(0,digits.index).replace(/[()]/g,"")+body+plain.slice(digits.index+digits[0].length).replace(/[()]/g,"");
}
export async function workbookHTML(blob) {
  const pack = await unzip(blob), book = pack.xml("xl/workbook.xml");
  if (!book) throw Error("This Excel file could not be read. Save it as .xlsx and try again.");
  const shared = all(pack.xml("xl/sharedStrings.xml"),"si").map(si => all(si,"t").filter(t => t.parentNode.localName !== "rPh").map(t => t.textContent).join(""));
  const styles = pack.xml("xl/styles.xml"), custom = {};
  for (const f of all(styles,"numFmt")) custom[f.getAttribute("numFmtId")] = f.getAttribute("formatCode");
  const usual = {1:"0",2:"0.00",3:"#,##0",4:"#,##0.00",9:"0%",10:"0.00%",14:"m/d/yyyy",15:"d-mmm-yy",16:"d-mmm",17:"mmm-yy",18:"h:mm AM/PM",19:"h:mm AM/PM",20:"hh:mm",21:"hh:mm",22:"m/d/yyyy hh:mm",37:"#,##0",38:"#,##0",39:"#,##0.00",40:"#,##0.00",44:"$#,##0.00"};
  const fonts = [...(child(styles?.documentElement,"fonts")?.children || [])], fills = [...(child(styles?.documentElement,"fills")?.children || [])];
  const rgb = node => { const v = node?.getAttribute("rgb"); return v ? "#"+v.slice(-6) : ""; };
  const looks = [...(child(styles?.documentElement,"cellXfs")?.children || [])].map(x => {
    const font = fonts[x.getAttribute("fontId")], fill = fills[x.getAttribute("fillId")], id = x.getAttribute("numFmtId"), side = child(x,"alignment")?.getAttribute("horizontal");
    const color = rgb(child(font,"color")), back = one(fill,"patternFill")?.getAttribute("patternType") === "solid" ? rgb(one(fill,"fgColor")) : "";
    return {format:custom[id] || usual[id] || "General", css:(child(font,"b") ? "font-weight:bold;" : "")+(child(font,"i") ? "font-style:italic;" : "")+(color ? "color:"+color+";" : "")+(back ? "background:"+back+";" : "")+(["left","right","center"].includes(side) ? "text-align:"+side+";" : "")};
  });
  const map = links(pack,"xl/workbook.xml"), column = ref => [...ref.replace(/\d/g,"")].reduce((n,ch) => n*26+ch.charCodeAt(0)-64,0)-1;
  const result = [];
  for (const sheet of all(book,"sheet")) {
    if (/hidden/i.test(sheet.getAttribute("state") || "")) continue;
    const link = map[sheet.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships","id")], xml = link && pack.xml(link.path);
    if (!xml || !/worksheet/.test(link.type)) continue;
    const spans = new Map(), hidden = new Set();
    for (const m of all(xml,"mergeCell")) {
      const [a,b] = m.getAttribute("ref").split(":"), r0 = +a.replace(/\D/g,""), r1 = +b.replace(/\D/g,""), c0 = column(a), c1 = column(b);
      spans.set(r0+","+c0,{r:r1-r0+1,c:c1-c0+1});
      if ((r1-r0)*(c1-c0) < 5000) for (let r=r0;r<=r1;r++) for (let c=c0;c<=c1;c++) if (r !== r0 || c !== c0) hidden.add(r+","+c);
    }
    let last = 0, wide = 0, html = "";
    const rows = [];
    for (const row of all(xml,"row").slice(0,20000)) {
      const cells = [];
      for (const c of all(row,"c")) {
        const kind = c.getAttribute("t"), raw = child(c,"v")?.textContent ?? "", look = looks[c.getAttribute("s") || 0];
        const value = kind === "s" ? shared[raw] ?? "" : kind === "inlineStr" ? all(c,"t").map(t => t.textContent).join("") : kind === "b" ? (raw === "1" ? "TRUE" : "FALSE") :
          kind === "str" || kind === "e" || raw === "" ? raw : showNumber(Number(raw),look?.format || "General");
        const at = c.getAttribute("r") ? column(c.getAttribute("r")) : cells.length;
        cells[at] = {value, css:look?.css || "", number:!kind || kind === "n"};
        if (value !== "") wide = Math.max(wide,at+1);
      }
      rows.push([+row.getAttribute("r") || last+1,cells]);
      last = rows.at(-1)[0];
    }
    while (rows.length && !rows.at(-1)[1].some(c => c?.value)) rows.pop();
    let previous = rows[0]?.[0]-1 || 0;
    for (const [number,cells] of rows) {
      if (number-previous > 1) html += "<tr><td>&nbsp;</td></tr>".repeat(Math.min(3,number-previous-1));
      previous = number;
      html += "<tr>";
      for (let i=0;i<wide;i++) {
        if (hidden.has(number+","+i)) continue;
        const c = cells[i], span = spans.get(number+","+i);
        html += "<td"+(span ? ` rowspan="${span.r}" colspan="${span.c}"` : "")+` style="${c?.number ? "text-align:right;" : ""}${c?.css || ""}">${escape(c?.value ?? "")}</td>`;
      }
      html += "</tr>";
    }
    if (html) result.push({name:sheet.getAttribute("name"),columns:wide,html:"<table class=sheet>"+html+"</table>"});
  }
  if (!result.length) throw Error("This Excel file has no visible cells.");
  return result;
}

export async function slidesHTML(blob) {
  const pack = await unzip(blob), deck = pack.xml("ppt/presentation.xml");
  if (!deck) throw Error("This PowerPoint file could not be read. Save it as .pptx and try again.");
  const size = one(deck,"sldSz"), px = v => Number(v || 0)/9525, width = px(size.getAttribute("cx")), height = px(size.getAttribute("cy"));
  const map = links(pack,"ppt/presentation.xml"), slides = [];
  for (const id of all(deck,"sldId")) {
    const file = map[id.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships","id")]?.path;
    if (!file) continue;
    const layoutFile = Object.values(links(pack,file)).find(l => l.type.endsWith("/slideLayout"))?.path;
    const masterFile = layoutFile && Object.values(links(pack,layoutFile)).find(l => l.type.endsWith("/slideMaster"))?.path;
    const themeFile = masterFile && Object.values(links(pack,masterFile)).find(l => l.type.endsWith("/theme"))?.path;
    const theme = {}, scheme = one(themeFile && pack.xml(themeFile),"clrScheme");
    for (const c of scheme?.children || []) theme[c.localName] = c.firstElementChild?.getAttribute("lastClr") || c.firstElementChild?.getAttribute("val");
    Object.assign(theme,{tx1:theme.dk1,bg1:theme.lt1,tx2:theme.dk2,bg2:theme.lt2});
    const color = (node,none="") => {
      const fill = node && (node.localName === "solidFill" ? node : child(node,"solidFill"));
      const c = fill?.firstElementChild;
      if (!c) return none;
      const hex = c.localName === "srgbClr" ? c.getAttribute("val") : theme[c.getAttribute("val")] || c.getAttribute("lastClr");
      if (!hex || !/^[\da-f]{6}$/i.test(hex)) return none;
      let v = [0,2,4].map(i => parseInt(hex.slice(i,i+2),16));
      const mod = child(c,"lumMod"), off = child(c,"lumOff");
      if (mod) v = v.map(x => x*mod.getAttribute("val")/1e5);
      if (off) v = v.map(x => x+255*off.getAttribute("val")/1e5);
      return "rgb("+v.map(x => Math.max(0,Math.min(255,Math.round(x)))).join(",")+")";
    };
    const sources = [masterFile,layoutFile,file].filter(Boolean).map(f => ({f,xml:pack.xml(f),rel:links(pack,f)}));
    const holder = sp => one(child(sp,"nvSpPr"),"ph");
    const findHolder = ph => {
      const type = ph.getAttribute("type") || "body", idx = ph.getAttribute("idx");
      return sources.slice(0,-1).reverse().map(s => all(s.xml,"sp").find(sp => { const p = holder(sp); return p && (idx && p.getAttribute("idx") === idx || (p.getAttribute("type") || "body") === type || (type === "ctrTitle" && p.getAttribute("type") === "title") || (type === "subTitle" && (p.getAttribute("type") || "body") === "body")); })).filter(Boolean);
    };
    const back = sources.slice().reverse().map(s => color(one(one(s.xml,"bg"),"bgPr"))).find(Boolean) || "white";
    let html = "";
    const media = async (source,node) => {
      const link = source.rel[node?.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships","embed")];
      if (!link || !pack.has(link.path) || /\.(emf|wmf)$/i.test(link.path)) return "";
      const kind = {png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",gif:"image/gif",svg:"image/svg+xml",webp:"image/webp",bmp:"image/bmp"}[link.path.split(".").at(-1).toLowerCase()];
      return kind ? URL.createObjectURL(new Blob([pack.bytes(link.path)],{type:kind})) : "";
    };
    async function shapes(tree,source,map,isSlide) {
      for (const sp of tree?.children || []) {
        if (sp.localName === "grpSp") {
          const x = one(child(sp,"grpSpPr"),"xfrm");
          let next = map;
          if (x) {
            const o = child(x,"off"), e = child(x,"ext"), co = child(x,"chOff") || o, ce = child(x,"chExt") || e;
            const sx = e.getAttribute("cx")/(ce.getAttribute("cx") || 1) || 1, sy = e.getAttribute("cy")/(ce.getAttribute("cy") || 1) || 1;
            next = {x:map.x+(px(o.getAttribute("x"))-px(co.getAttribute("x"))*sx)*map.sx, y:map.y+(px(o.getAttribute("y"))-px(co.getAttribute("y"))*sy)*map.sy, sx:map.sx*sx, sy:map.sy*sy};
          }
          await shapes(sp,source,next,isSlide);
          continue;
        }
        if (!["sp","pic","graphicFrame","cxnSp"].includes(sp.localName)) continue;
        const ph = holder(sp);
        if (ph && !isSlide) continue;
        const parents = ph ? findHolder(ph) : [], own = child(sp,"spPr");
        const place = [sp,...parents].map(s => child(s,"xfrm") || child(child(s,"spPr"),"xfrm")).find(Boolean);
        if (!place) continue;
        const off = child(place,"off"), ext = child(place,"ext"), turn = Number(place.getAttribute("rot") || 0)/60000;
        const box = `left:${map.x+px(off.getAttribute("x"))*map.sx}px;top:${map.y+px(off.getAttribute("y"))*map.sy}px;width:${px(ext.getAttribute("cx"))*map.sx}px;height:${px(ext.getAttribute("cy"))*map.sy}px;`;
        const line = child(own,"ln"), edge = color(line), fill = color(own);
        let inside = "", css = fill ? "background:"+fill+";" : "";
        if (edge) css += `border:${Math.max(1,px(line.getAttribute("w") || 9525))}px solid ${edge};`;
        const picture = await media(source,one(sp.localName === "pic" ? sp : own,"blip"));
        if (picture) inside += `<img src="${picture}" style="position:absolute;inset:0;width:100%;height:100%">`;
        const table = one(sp,"tbl");
        if (table) {
          const cols = all(one(table,"tblGrid"),"gridCol").map(c => px(c.getAttribute("w")));
          inside += `<table class=grid style="width:100%">${all(table,"tr").map(tr => "<tr>"+[...tr.children].filter(c => c.localName === "tc").map((tc,i) => `<td style="width:${cols[i]}px;${color(child(tc,"tcPr")) ? "background:"+color(child(tc,"tcPr")) : ""}">${paragraphs(child(tc,"txBody"),[],18)}</td>`).join("")+"</tr>").join("")}</table>`;
        }
        const body = child(sp,"txBody");
        if (body) {
          const bodies = [body,...parents.map(p => child(p,"txBody"))], anchor = bodies.map(b => child(b,"bodyPr")?.getAttribute("anchor")).find(Boolean);
          const type = ph?.getAttribute("type") || "", base = /title/i.test(type) ? 44 : ph ? 28 : 18;
          const masterStyle = ph && one(sources[0].xml,/title/i.test(type) ? "titleStyle" : "bodyStyle");
          inside += `<div style="position:absolute;inset:0;padding:5px 10px;display:flex;flex-direction:column;justify-content:${{ctr:"center",b:"flex-end"}[anchor] || "flex-start"}">${paragraphs(body,[...parents.map(p => child(child(p,"txBody"),"lstStyle")),masterStyle],base)}</div>`;
        }
        html += `<div style="position:absolute;box-sizing:border-box;${box}${css}${turn ? `transform:rotate(${turn}deg);` : ""}">${inside}</div>`;
      }
    }
    function paragraphs(body,styles,base) {
      const lists = [child(body,"lstStyle"),...styles].filter(Boolean), shrink = Number(one(child(body,"bodyPr"),"normAutofit")?.getAttribute("fontScale") || 1e5)/1e5;
      return [...(body?.children || [])].filter(p => p.localName === "p").map(p => {
        const pPr = child(p,"pPr"), level = Number(pPr?.getAttribute("lvl") || 0)+1, levels = lists.map(l => child(l,"lvl"+level+"pPr")).filter(Boolean);
        const pick = name => [pPr,...levels].map(n => n?.getAttribute(name)).find(Boolean), defaults = levels.map(l => child(l,"defRPr")).filter(Boolean);
        const bullet = [pPr,...levels].filter(Boolean).map(n => child(n,"buNone") ? "" : child(n,"buChar")?.getAttribute("char") ?? (child(n,"buAutoNum") ? "•" : null)).find(v => v !== null) || "";
        const runs = [...p.children].map(r => {
          if (r.localName === "br") return "<br>";
          if (r.localName !== "r" && r.localName !== "fld") return "";
          const looks = [child(r,"rPr"),...defaults].filter(Boolean), get = name => looks.map(n => n.getAttribute(name)).find(v => v !== null);
          const tint = looks.map(n => color(n)).find(Boolean) || color({localName:"solidFill",firstElementChild:{localName:"schemeClr",children:[],getAttribute:() => "tx1"}});
          return `<span style="font-size:${Number(get("sz") || base*100)/100*shrink*4/3}px;${get("b") === "1" ? "font-weight:bold;" : ""}${get("i") === "1" ? "font-style:italic;" : ""}${tint ? "color:"+tint+";" : ""}font-family:${escape(looks.map(n => child(n,"latin")?.getAttribute("typeface")).find(f => f && !f.startsWith("+")) || "Arial").replace(/&quot;|'/g,"")},Arial,sans-serif">${escape(child(r,"t")?.textContent || "")}</span>`;
        }).join("");
        return `<p ${pick("rtl") === "1" ? "dir=rtl" : ""} style="margin:0 0 .2em;padding-inline-start:${px(pick("marL"))}px;text-align:${{ctr:"center",r:"right",just:"justify"}[pick("algn")] || "start"}">${bullet && runs ? `<span style="font-size:${base*4/3*.8}px">${/[\ue000-\uf8ff]/.test(bullet) ? "•" : escape(bullet)} </span>` : ""}${runs || "&nbsp;"}</p>`;
      }).join("");
    }
    for (const source of sources) await shapes(one(source.xml,"spTree"),source,{x:0,y:0,sx:1,sy:1},source.f === file);
    slides.push(`<section class=slide style="width:${width}px;height:${height}px;background:${back}">${html}</section>`);
  }
  if (!slides.length) throw Error("This PowerPoint file has no slides.");
  return {width,height,slides};
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const relations = list => HEAD+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+list.map(([id,type,target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`).join("")+"</Relationships>";
const contentTypes = list => HEAD+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>'+list.map(([part,type]) => `<Override PartName="${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join("")+"</Types>";
const FONT = {Helvetica:"Arial",Times:"Times New Roman",Courier:"Courier New"};

// pages: [{width, height, margin, blocks:[{kind:"text"|"table"|"picture", ...}]}]
export function writeWord(pages) {
  const media = [], twip = v => Math.round(v*20);
  const run = r => `<w:r><w:rPr><w:rFonts w:ascii="${FONT[r.face.split("-")[0]]}" w:hAnsi="${FONT[r.face.split("-")[0]]}" w:cs="Arial"/>${/Bold/.test(r.face) ? "<w:b/><w:bCs/>" : ""}${/Italic|Oblique/.test(r.face) ? "<w:i/><w:iCs/>" : ""}<w:color w:val="${r.color.slice(1)}"/><w:sz w:val="${Math.max(2,Math.round(r.size*2))}"/><w:szCs w:val="${Math.max(2,Math.round(r.size*2))}"/>${r.rtl ? "<w:rtl/>" : ""}</w:rPr><w:t xml:space="preserve">${escape(r.text)}</w:t></w:r>`;
  const paragraph = (runs,p={}) => `<w:p><w:pPr>${p.rtl ? "<w:bidi/>" : ""}<w:spacing w:before="${twip(Math.min(60,Math.max(0,p.before || 0)))}" w:after="0" w:line="240" w:lineRule="auto"/>${p.indent > 3 ? `<w:ind w:start="${twip(p.indent)}"/>` : ""}${p.center ? '<w:jc w:val="center"/>' : ""}</w:pPr>${runs.map(run).join("")}</w:p>`;
  const picture = b => {
    const n = media.push(b.data), cx = Math.round(b.width*12700), cy = Math.round(b.height*12700);
    return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${n}" name="Picture ${n}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${n}" name="Picture ${n}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="img${n}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  };
  const table = b => `<w:tbl><w:tblPr>${b.rtl ? "<w:bidiVisual/>" : ""}<w:tblW w:w="0" w:type="auto"/><w:tblBorders>${["top","left","bottom","right","insideH","insideV"].map(s => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`).join("")}</w:tblBorders></w:tblPr><w:tblGrid>${b.columns.map(w => `<w:gridCol w:w="${twip(w)}"/>`).join("")}</w:tblGrid>${b.rows.map(row => "<w:tr>"+row.map((cell,i) => `<w:tc><w:tcPr><w:tcW w:w="${twip(b.columns[i])}" w:type="dxa"/></w:tcPr>${paragraph(cell || [],{rtl:cell?.[0]?.rtl})}</w:tc>`).join("")+"</w:tr>").join("")}</w:tbl>${paragraph([])}`;
  const section = p => `<w:sectPr><w:pgSz w:w="${twip(p.width)}" w:h="${twip(p.height)}"${p.width > p.height ? ' w:orient="landscape"' : ""}/><w:pgMar w:top="${twip(p.top)}" w:right="${twip(p.margin)}" w:bottom="${twip(24)}" w:left="${twip(p.margin)}" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`;
  const body = pages.map((p,i) => p.blocks.map(b => b.kind === "table" ? table(b) : b.kind === "picture" ? picture(b) : paragraph(b.runs,b)).join("")+(i < pages.length-1 ? `<w:p><w:pPr>${section(p)}</w:pPr></w:p>` : (p.blocks.length ? "" : "<w:p/>")+section(p))).join("");
  return zip([
    {name:"[Content_Types].xml",data:contentTypes([["/word/document.xml","wordprocessingml.document.main"]])},
    {name:"_rels/.rels",data:relations([["rId1","officeDocument","word/document.xml"]])},
    {name:"word/document.xml",data:HEAD+`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${body}</w:body></w:document>`},
    {name:"word/_rels/document.xml.rels",data:relations(media.map((_,i) => ["img"+(i+1),"image","media/picture"+(i+1)+".png"]))},
    ...media.map((data,i) => ({name:"word/media/picture"+(i+1)+".png",data}))
  ],"application/vnd.openxmlformats-officedocument.wordprocessingml.document");
}

// sheets: [{name, rows:[[text, ...], ...]}]. Amounts become real numbers.
export function writeExcel(sheets) {
  const letter = n => (n >= 26 ? letter(Math.floor(n/26)-1) : "")+String.fromCharCode(65+n%26);
  const cell = (value,ref) => {
    const text = (value || "").trim(), plain = text.replace(/[٠-٩]/g,d => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
    const m = /^(\()?(-)?(\$)?\s?(-)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(%)?(\))?$/.exec(plain);
    if (!text) return "";
    // Phone numbers, IDs and codes with a leading zero stay as text.
    if (!m || !!m[1] !== !!m[8] || (/^0\d/.test(m[5])) || m[5].replace(/,/g,"").length > 11)
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escape(text)}</t></is></c>`;
    const number = Number(m[5].replace(/,/g,"")+(m[6] || ""))*(m[1] || m[2] || m[4] ? -1 : 1)/(m[7] ? 100 : 1);
    const style = m[7] ? (m[6] ? 5 : 4) : m[3] ? 3 : m[5].includes(",") ? (m[6] ? 2 : 1) : m[6]?.length === 3 ? 6 : 0;
    return `<c r="${ref}" s="${style}"><v>${Number(number.toPrecision(14))}</v></c>`;
  };
  const used = new Set();
  const names = sheets.map((s,i) => { let n = s.name.replace(/[\[\]:*?\/\\]/g," ").slice(0,31) || "Sheet "+(i+1); while (used.has(n)) n = n.slice(0,27)+" "+(i+1); used.add(n); return n; });
  return zip([
    {name:"[Content_Types].xml",data:contentTypes([["/xl/workbook.xml","spreadsheetml.sheet.main"],["/xl/styles.xml","spreadsheetml.styles"],...sheets.map((_,i) => ["/xl/worksheets/sheet"+(i+1)+".xml","spreadsheetml.worksheet"])])},
    {name:"_rels/.rels",data:relations([["rId1","officeDocument","xl/workbook.xml"]])},
    {name:"xl/workbook.xml",data:HEAD+`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n,i) => `<sheet name="${escape(n)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join("")}</sheets></workbook>`},
    {name:"xl/_rels/workbook.xml.rels",data:relations([...sheets.map((_,i) => ["rId"+(i+1),"worksheet","worksheets/sheet"+(i+1)+".xml"]),["rId"+(sheets.length+1),"styles","styles.xml"]])},
    {name:"xl/styles.xml",data:HEAD+`<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/></numFmts><fonts count="1"><font><sz val="11"/><name val="Arial"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="7">${[0,3,4,164,9,10,2].map(id => `<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join("")}</cellXfs></styleSheet>`},
    ...sheets.map((s,i) => {
      const widths = [];
      for (const row of s.rows) if (row.length > 1) row.forEach((v,c) => widths[c] = Math.min(60,Math.max(widths[c] || 9,(v || "").length+2)));
      return {name:"xl/worksheets/sheet"+(i+1)+".xml",data:HEAD+`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${widths.length ? "<cols>"+Array.from(widths,(w,c) => `<col min="${c+1}" max="${c+1}" width="${w || 9}" customWidth="1"/>`).join("")+"</cols>" : ""}<sheetData>${s.rows.map((row,r) => `<row r="${r+1}">${row.map((v,c) => cell(v,letter(c)+(r+1))).join("")}</row>`).join("")}</sheetData></worksheet>`};
    })
  ],"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}
