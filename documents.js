import { t } from "./i18n.js";
import {lineIndex,thumbnail,compress,request,finish} from "./engine.js";
import {pictureCanvas,toPDF,Locked} from "./convert.js";
import {anonymous} from "./privacy.js";
const {PDFDocument,degrees}=window.PDFLib;
const $=id=>document.getElementById(id);
const bytes=b=>b.size>=1048576?(b.size/1048576).toFixed(2)+" MB":Math.ceil(b.size/1024)+" KB";
async function output(doc) {
  return finish(doc,{anonymous:anonymous()});
}
export async function sampleLetter(){
  const doc=await PDFDocument.load(await (await fetch("./sample.pdf")).arrayBuffer());
  const mark=document.createElement("canvas");
  mark.width=mark.height=240;
  const ctx=mark.getContext("2d");
  ctx.fillStyle="#214ed5";ctx.beginPath();ctx.arc(120,120,116,0,Math.PI*2);ctx.fill();
  ctx.fillStyle="white";ctx.font="bold 180px Georgia";ctx.fillText("F",59,180);
  const logo=await doc.embedPng(mark.toDataURL());
  doc.getPage(0).drawImage(logo,{x:490,y:618,width:48,height:48});
  return output(doc);
}
export async function photoPDF(files){
  if(!files.length)throw Error(t("Choose a photo."));
  const doc=await PDFDocument.create();
  for(const file of files){
    const photo=await pictureCanvas(file,2400), canvas=document.createElement("canvas");
    canvas.width=photo.width;canvas.height=photo.height;
    const ctx=canvas.getContext("2d");
    ctx.fillStyle="white";ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(photo,0,0);
    const pic=await doc.embedJpg(canvas.toDataURL("image/jpeg",.94));
    const [width,height]=canvas.width>canvas.height?[842,595]:[595,842];
    const box=pic.scaleToFit(width-36,height-36);
    doc.addPage([width,height]).drawImage(pic,{...box,x:(width-box.width)/2,y:(height-box.height)/2});
    canvas.width=canvas.height=photo.width=photo.height=0;
  }
  return output(doc);
}
function button(label,action,title){
  const el=document.createElement("button");
  el.textContent=label;
  if(title){el.title=title;el.setAttribute("aria-label",title);}
  el.onclick=action;
  return el;
}

export function setupDocuments({state,run,tell,commit,applyChanges,exportPDF,download,openFile,navigate,choose,selectLine,askPassword}){
  $("photos").onclick=()=>$("photoFiles").click();
  $("photoFiles").onchange=async()=>{
    const files=Array.from($("photoFiles").files);
    $("photoFiles").value="";
    try{if(files.length)await openFile(await photoPDF(files),"Photos.pdf");}
    catch(error){tell(error.message);}
  };
  let matches=[];
  function clearMatches(){
    matches=[];$("matches").replaceChildren();$("replaceAll").hidden=true;
    $("summary").textContent=t("Search editable lines across the document.");
  }
  $("search").onclick=()=>{
    if(!commit())return;
    clearMatches();
    $("finder").showModal();
  };
  $("searchForm").oninput=clearMatches;
  $("searchForm").onsubmit=event=>{
    event.preventDefault();
    const literal=$("query").value.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
    if(!literal)return;
    const pattern=new RegExp(literal,$("case").checked?"g":"gi");
    const replacement=$("replacement").value;
    run(async()=>{
      clearMatches();
      $("summary").textContent=t("Reading pages…");
      const {file,edits,info}=state();
      for(let i=0;i<info.count;i++){
        const {rows}=await lineIndex(file,i,{read:info.count<=20,progress:p=>$("summary").textContent=t("Reading pages… ")+Math.round((i+Math.min(1,p))/info.count*100)+"%"});
        const current=edits.filter(e=>e.page===i && !e.kind && !e.check);
        const all=rows.map(row=>({row,edit:current.find(e=>e.id===row.id)||{
          id:row.id,page:i,text:row.text,size:row.size,face:"auto",color:row.color,track:0,dx:0,dy:0
        }}));
        for(const edit of current) if(edit.id.startsWith("new-"))all.push({edit});
        for(const {row,edit} of all){
          if(!edit.text.match(pattern))continue;
          const text=edit.text.replace(pattern,()=>replacement);
          const box=document.createElement("input");
          box.type="checkbox";box.checked=true;
          box.setAttribute("aria-label",t("Select match on page "+(i+1),"حدّد النتيجة في الصفحة "+(i+1)));
          const item=document.createElement("div");
          const label=button(t("p. ","ص. ")+(i+1)+"   "+edit.text,async()=>{
            $("finder").close();
            if(await navigate(i)){
              choose("edit");selectLine(row,current.find(e=>e.id===edit.id));
              document.querySelector(".target.active")?.scrollIntoView({block:"center"});
            }
          });
          const after=document.createElement("small");
          after.textContent=text||t("Remove this line");
          label.append(after);item.append(box,label);$("matches").append(item);
          matches.push({box,edit:{...edit,text}});
        }
      }
      $("summary").textContent=matches.length?t(matches.length+" matching lines. Tap a line to inspect it, or check replacements below.", "عدد السطور المطابقة "+matches.length+". اضغط على سطر لمراجعته أو حدّد ما تريد استبداله."):t("No matches in editable lines.")+(info.count>20 ? " "+t("Scanned pages in long files are searched after you read them.") : "");
      $("replaceAll").hidden=!matches.length;
    });
  };
  $("replaceAll").onclick=()=>run(async()=>{
    const changes=matches.filter(m=>m.box.checked).map(m=>m.edit);
    if(!changes.length)return;
    const {edits,file}=state();
    const next=edits.filter(e=>!changes.some(c=>c.page===e.page && c.id===e.id));
    next.push(...changes.filter(e=>e.text || !e.id.startsWith("new-")));
    const pages=new Set(changes.map(c=>c.page));
    let fallback=0,wider=0;
    for(const page of pages){
      const preview=await request(file,{edits:next,page,scale:.5});
      for(const c of preview.changes){
        if(!changes.some(e=>e.page===page && e.id===c.id))continue;
        if(c.label.startsWith("Substitute"))fallback++;
        const source=preview.lines.find(r=>r.id===c.id);
        if(source && c.width>source.width+1)wider++;
      }
    }
    if(!confirm(t("Update "+changes.length+" lines? "+wider+" will be wider. "+fallback+" will use a substitute font.", "هل تريد تحديث السطور المحددة ("+changes.length+")؟ سيزداد عرض "+wider+" منها، وسيُستخدم خط بديل في "+fallback+".")))return;
    await applyChanges(next,changes[0].page);
    $("finder").close();choose("edit");
    tell(t("Replaced "+changes.length+" lines. Undo reverses this batch.", "اكتمل استبدال النص في السطور المحددة ("+changes.length+"). يمكنك التراجع عن التغييرات دفعة واحدة."));
  });

  let pages=[],documents=[],renderId=0;
  async function source(blob,label) {
    const doc=await PDFDocument.load(await blob.arrayBuffer(),{updateMetadata:false});
    const index=documents.push({blob,doc})-1;
    for(let i=0;i<doc.getPageCount();i++)
      pages.push({index,i,label:label+" "+(i+1),turn:0,checked:false});
  }
  function move(i,by){
    if(i+by<0 || i+by>=pages.length)return;
    const [page]=pages.splice(i,1);
    pages.splice(i+by,0,page);
    drawCards();
  }
  async function drawCards(){
    const token=++renderId;
    $("cards").replaceChildren();
    const jobs=[];
    pages.forEach((entry,i)=>{
      const card=document.createElement("div");
      const desc=document.createElement("label");
      const check=document.createElement("input");
      check.type="checkbox";check.checked=entry.checked;
      check.onchange=()=>{entry.checked=check.checked;updateSelection();};
      const img=new Image();img.alt="";
      img.style.transform="rotate("+entry.turn+"deg)";
      if(entry.thumb)img.src=entry.thumb;
      else jobs.push({entry,img});
      desc.append(check,img,document.createTextNode(entry.label));
      const up=button("↑",()=>move(i,-1),t("Move page "+(i+1)+" up", "انقل الصفحة "+(i+1)+" لأعلى"));
      const down=button("↓",()=>move(i,1),t("Move page "+(i+1)+" down", "انقل الصفحة "+(i+1)+" لأسفل"));
      const rotate=button("↻",()=>{entry.turn=(entry.turn+90)%360;drawCards();},t("Rotate page "+(i+1), "أدر الصفحة "+(i+1)));
      const remove=button("×",()=>{pages.splice(i,1);drawCards();},t("Remove page "+(i+1), "احذف الصفحة "+(i+1)));
      up.disabled=i===0;down.disabled=i===pages.length-1;remove.disabled=pages.length===1;
      card.append(desc,up,down,rotate,remove);
      $("cards").append(card);
    });
    updateSelection();
    for(const {entry,img} of jobs){
      if(renderId!==token)return;
      try {entry.thumb=await thumbnail(documents[entry.index].blob,entry.i);img.src=entry.thumb;}
      catch{img.alt=t("Page");}
    }
  }
  function updateSelection(){
    const count=pages.filter(p=>p.checked).length;
    $("extract").disabled=!count;
    $("extract").textContent=count?t("Save selected ("+count+")", "احفظ المحدد ("+count+")"):t("Save selected");
  }
  $("organize").onclick=()=>{
    if(!commit())return;
    run(async()=>{
      documents=[];pages=[];
      await source(await exportPDF(),t("Page"));
      $("pagesDialog").showModal();drawCards();
    });
  };
  $("pagesDialog").onclose=()=>{renderId++;pages=[];documents=[];$("cards").replaceChildren();};
  $("append").onclick=()=>$("extraFiles").click();
  $("extraFiles").onchange=()=>{
    const files=Array.from($("extraFiles").files);
    $("extraFiles").value="";
    run(async()=>{
      const oldLength=pages.length,oldDocs=documents.length;
      try{
        for(const item of files) {
          let blob,password;
          while(!blob){
            try{blob=await toPDF(item,password);}
            catch(error){
              if(!(error instanceof Locked))throw error;
              password=await askPassword(item.name,error.message);
              if(password===null)throw error;
            }
          }
          await source(blob,item.name);
        }
        drawCards();
      }catch{
        pages.length=oldLength;documents.length=oldDocs;
        throw Error(t("Could not add these files. Check that each one opens and is unlocked."));
      }
    });
  };
  $("blank").onclick=()=>run(async()=>{
    const doc=await PDFDocument.create();
    doc.addPage([595,842]);
    await source(await output(doc),t("Blank"));drawCards();
  });
  async function assemble(list){
    const doc=await PDFDocument.create();
    const copies=new Map();
    for(const index of new Set(list.map(p=>p.index))){
      const entries=list.filter(p=>p.index===index);
      const group=await doc.copyPages(documents[index].doc,entries.map(p=>p.i));
      entries.forEach((entry,i)=>copies.set(entry,group[i]));
    }
    for(const entry of list){
      const page=copies.get(entry);
      page.setRotation(degrees((page.getRotation().angle+entry.turn)%360));
      doc.addPage(page);
    }
    const blob=await output(doc);
    if(blob.size>40*1024*1024)throw Error(t("Over 40 MB. Try fewer pages in this copy."));
    return blob;
  }
  $("extract").onclick=()=>run(async()=>download(await assemble(pages.filter(p=>p.checked)),"selected"));
  $("applyPages").onclick=()=>run(async()=>{
    const {page}=state();
    const next=Math.max(0,pages.findIndex(p=>p.index===0 && p.i===page));
    await applyChanges([],next,await assemble(pages));
    $("pagesDialog").close();choose("edit");
    tell(t("Pages updated. Undo restores your previous layout."));
  });
  let small=null;
  function resetSize(){
    small=null;$("sizes").textContent="";$("downloadSmall").disabled=true;
  }
  $("compress").onclick=()=>{if(commit()){resetSize();$("sizeDialog").showModal();}};
  $("quality").onchange=resetSize;
  $("sizeDialog").onclose=resetSize;
  $("measure").onclick=()=>run(async()=>{
    resetSize();
    $("sizes").textContent=t("Checking images…");
    const original=await exportPDF();
    const {blob}=await compress(original,Number($("quality").value));
    if(blob.size>=original.size){
      $("sizes").textContent=t("Already compact at "+bytes(original)+". No smaller copy at this quality.", "حجم الملف "+bytes(original)+". يتعذّر ضغطه أكثر بهذه الجودة.");return;
    }
    small=blob;
    $("sizes").textContent=t(bytes(original)+" → "+bytes(blob)+" ("+Math.round(100*(1-blob.size/original.size))+"% smaller)", "الحجم بعد الضغط "+bytes(blob)+". نسبة التخفيض "+Math.round(100*(1-blob.size/original.size))+"٪.");
    $("downloadSmall").disabled=false;
  });
  $("downloadSmall").onclick=()=>{if(small)download(small,"smaller");};
}
