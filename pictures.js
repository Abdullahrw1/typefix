import { t } from "./i18n.js";
import { cropImage,lineIndex,isolatedLogo } from "./engine.js";
const $=id=>document.getElementById(id);
const id=()=>"image-"+crypto.randomUUID();
const key="typefix.logos.v1";
const clamp=(n,low,high)=>Math.max(low,Math.min(high,n));

function fit(item, width, height) {
  const scale=Math.min(1,width/item.w,height/item.h);
  const w=item.w*scale, h=item.h*scale;
  return {...item,w,h,x:clamp(item.x,0,width-w),y:clamp(item.y,0,height-h)};
}

function position(el,item,info){
  el.style.left=item.x/info.w*100+"%";
  el.style.top=item.y/info.h*100+"%";
  el.style.width=item.w/info.w*100+"%";
  el.style.height=item.h/info.h*100+"%";
}

function duplicate(item,page) {
  const next={...item,id:id(),native:false};
  if(item.native) Object.assign(next,{sourcePage:page,sourceKey:item.key});
  return next;
}

async function loadImage(file){
  const url=URL.createObjectURL(file);
  const canvas=document.createElement("canvas");
  try{
    const img=new Image();
    img.src=url;
    await img.decode();
    const scale=Math.min(1,2400/Math.max(img.naturalWidth,img.naturalHeight));
    canvas.width=Math.max(1,Math.round(img.naturalWidth*scale));
    canvas.height=Math.max(1,Math.round(img.naturalHeight*scale));
    canvas.getContext("2d").drawImage(img,0,0,canvas.width,canvas.height);
    return canvas.toDataURL("image/png");
  }finally{URL.revokeObjectURL(url);canvas.width=canvas.height=0;}
}

export function setupPictures({state,run,applyChanges,choose,tell,commit}){
  const layer=$("layer");
  let active=null,cropping=false;
  let library=[];
  try {library=JSON.parse(localStorage.getItem(key)||"[]").filter(src=>typeof src==="string" && src.startsWith("data:image/png;base64,"));}catch{}
  function setLibrary(next){
    try{
      localStorage.setItem(key,JSON.stringify(next));
      library=next;
      showLibrary();
      return true;
    }catch{tell(t("No room in browser storage. Try a smaller logo."));return false;}
  }
  function showLibrary(){
    const container=$("library");
    container.replaceChildren();
    if (!library.length)return;
    const caption=document.createElement("p");
    caption.textContent=t("Saved in this browser");
    container.append(caption);
    library.forEach((src,i)=>{
      const tile=document.createElement("div");
      const button=document.createElement("button");
      const img=new Image();
      img.src=src;img.alt=t("Use saved logo "+(i+1),"استخدم الشعار المحفوظ رقم "+(i+1));
      button.append(img);button.onclick=()=>place(src);
      const remove=document.createElement("button");
      remove.textContent="×";
      remove.setAttribute("aria-label",t("Forget logo "+(i+1),"احذف الشعار رقم "+(i+1)));
      remove.onclick=()=>{if(confirm(t("Remove this saved logo from this browser?")))setLibrary(library.filter(value=>value!==src));};
      tile.append(button,remove);container.append(tile);
    });
  }
  showLibrary();

  function items(){
    const {page,edits,info}=state();
    const edited=edits.filter(e=>e.kind==="image" && e.page===page);
    return [...info.images.filter(obj=>!edited.some(e=>obj.id===e.id)),...edited].filter(e=>!e.hidden);
  }
  function fields(obj){
    for(const [input,k] of Object.entries({left:"x",top:"y",width:"w",height:"h"}))
      $(input).value=Number(obj[k].toFixed(2));
  }
  function select(value){
    active=value;cropping=false;render();
  }
  function clear(){
    active=null;cropping=false;
  }
  function render(){
    const {tool,info}=state();
    layer.hidden=tool!=="image";
    layer.replaceChildren();
    if(layer.hidden)return;
    showLibrary();
    layer.classList.toggle("cropMode",cropping);
    $("crop").textContent=cropping?t("Cancel crop"):t("Copy area");
    $("logoHelp").textContent=cropping?t("Drag over the logo to create a copy. The selection includes its background."):
      t("Tap an outlined image to move or copy it. For a printed logo, use Copy area.");
    const available=items();
    const selected=available.find(item=>item.id===active);
    $("placement").hidden=!selected || cropping;
    $("library").hidden=!!selected || cropping;
    if(cropping)return;
    if(selected)fields(selected);
    for(const item of available){
      const btn=document.createElement("button");
      btn.className="picture"+(item.id===active?" selected":"");
      btn.setAttribute("aria-label",item.native?t("Embedded image"):t("Placed image"));
      position(btn,item,info);
      if(item.id===active){
        const handle=document.createElement("span");
        handle.className="handle";btn.append(handle);
      }
      btn.onpointerdown=e=>gesture(e,item,btn);
      btn.onclick=e=>{if(!e.detail)select(item.id);};
      layer.append(btn);
    }
  }
  async function put(item,additions=[]){
    const {page,edits,info}=state();
    const clean=edits.filter(e=>e.id!==item.id || e.page!==page);
    const next=fit({...item,page},info.w,info.h);
    active=next.hidden?null:next.id;
    cropping=false;
    await applyChanges([...clean,next,...additions]);
  }
  function place(src,signature=false){
    return run(async()=>{
      const img=new Image(); img.src=src;await img.decode();
      const {info}=state();
      const scale=Math.min(info.w*.23/img.naturalWidth,info.h*.14/img.naturalHeight);
      const w=img.naturalWidth*scale,h=img.naturalHeight*scale;
      const desk=$("desk"), paper=$("paper");
      const top=desk.scrollTop*info.h/paper.offsetHeight;
      const bottom=Math.min(info.h,top+desk.clientHeight*info.h/paper.offsetHeight);
      const obstacles=[...items(),...info.lines.map(line=>({
        x:line.x,y:line.y-line.size,w:line.width,h:line.size*1.25
      }))];
      const margin=info.w*.06;
      let x=margin,y=Math.max(top,margin);
      const columns=[info.w-w-margin,margin,(info.w-w)/2];
      const limit=Math.max(top,bottom-h-margin);
      outer: for(let i=0;i<=12;i++){
        const trial=signature?limit-i*(limit-top)/13:top+margin+i*(limit-top)/13;
        for(const left of columns){
          if(obstacles.some(b=>left+w+4>b.x && left<b.x+b.w+4 && trial+h+4>b.y && trial<b.y+b.h+4))continue;
          x=left;y=trial;break outer;
        }
      }
      await put({id:id(),kind:"image",src,w,h,x,y});
    });
  }
  async function upload(file){
    if(!file)return;
    if(!["image/png","image/jpeg","image/webp"].includes(file.type))return tell(t("Choose a PNG, JPEG or WebP logo."));
    try{await place(await loadImage(file));}catch{tell(t("Could not read that picture."));}
  }
  $("uploadLogo").onclick=()=>$("logoFile").click();
  $("logoFile").onchange=()=>{upload($("logoFile").files[0]);$("logoFile").value="";};
  document.addEventListener("paste",event=>{
    if(!state().file || document.querySelector("dialog[open]"))return;
    const file=event.clipboardData?.files[0];
    if(file?.type.startsWith("image/") && commit()){
      event.preventDefault();choose("image");upload(file);
    }
  });
  function gesture(event,item,el){
    if(!event.isPrimary || event.button!==0)return;
    event.preventDefault();
    const {info}=state();
    const rect=layer.getBoundingClientRect();
    const resize=event.target.classList.contains("handle");
    const factor=info.w/rect.width;
    const originX=event.clientX,originY=event.clientY;
    el.setPointerCapture(event.pointerId);
    active=item.id;
    el.classList.add("selected");
    $("placement").hidden=false;
    let change=item;
    el.onpointermove=e=>{
      const dx=(e.clientX-originX)*factor,dy=(e.clientY-originY)*factor;
      if(Math.abs(dx)+Math.abs(dy)<1)return;
      change={...item};
      if(resize){
        const ratio=clamp(1+(dx*item.w+dy*item.h)/(item.w**2+item.h**2),.05,
          Math.min((info.w-item.x)/item.w,(info.h-item.y)/item.h));
        change.w*=ratio;change.h*=ratio;
      }else{
        change.x+=dx;change.y+=dy;
        if(Math.abs(change.x+item.w/2-info.w/2)<3*factor)change.x=(info.w-item.w)/2;
      }
      change=fit(change,info.w,info.h);
      position(el,change,info);fields(change);
      el.style.backgroundImage='url("'+$("image").src+'")';
      el.style.backgroundSize=info.w/item.w*100+"% "+info.h/item.h*100+"%";
      el.style.backgroundPosition=item.x/Math.max(.01,info.w-item.w)*100+"% "+item.y/Math.max(.01,info.h-item.h)*100+"%";
    };
    el.onpointerup=()=>{
      el.onpointermove=null;
      if(change===item)render();
      else run(()=>put(change)).finally(render);
    };
    el.onpointercancel=render;
  }
  $("crop").onclick=()=>{cropping=!cropping;active=null;render();};
  layer.onpointerdown=event=>{
    if(!cropping || !event.isPrimary || event.button!==0)return;
    event.preventDefault();
    const {file,page,edits,info}=state();
    const rect=layer.getBoundingClientRect(), factor=info.w/rect.width;
    const ox=(event.clientX-rect.left)*factor,oy=(event.clientY-rect.top)*factor;
    const outline=document.createElement("div");
    outline.className="cropBox";
    layer.append(outline);
    layer.setPointerCapture(event.pointerId);
    let box;
    layer.onpointermove=e=>{
      const x=clamp((e.clientX-rect.left)*factor,0,info.w);
      const y=clamp((e.clientY-rect.top)*factor,0,info.h);
      box={x:Math.min(ox,x),y:Math.min(oy,y),w:Math.abs(x-ox),h:Math.abs(y-oy)};
      position(outline,box,info);
    };
    const end=()=>{layer.onpointermove=layer.onpointerup=layer.onpointercancel=null;outline.remove();};
    layer.onpointercancel=end;
    layer.onpointerup=()=>{
      end();
      if(!box || Math.min(box.w,box.h)<3)return tell(t("Drag a larger box around the logo."));
      run(async()=>{
        const src=await cropImage(file,page,edits,box);
        await put({...box,id:id(),kind:"image",src,x:box.x+12,y:box.y+box.h+10});
        tell(t("Copy placed. Drag it or tap Save logo to reuse it."));
      });
    };
  };

  function action(fn){
    return ()=>run(async()=>{
      const item=items().find(i=>i.id===active);
      if(item)await fn(item,state());
    });
  }
  for(const [input,k] of Object.entries({left:"x",top:"y",width:"w",height:"h"})){
    $(input).onchange=action(item=>{
      const value=$(input).valueAsNumber;
      if(!Number.isFinite(value) || (["w","h"].includes(k)&&value<=0))return fields(item);
      const next={...item,[k]:value};
      if(k==="w")next.h=value*item.h/item.w;
      if(k==="h")next.w=value*item.w/item.h;
      return put(next);
    });
  }
  $("closeObject").onclick=()=>select(null);
  $("finishImage").onclick=()=>choose("edit");
  $("centerImage").onclick=action((item,{info})=>put({...item,x:(info.w-item.w)/2}));
  $("copyImage").onclick=action((item,{page})=>put({...duplicate(item,page),x:item.x+16,y:item.y+16}));
  $("deleteImage").onclick=action((item,{edits,page})=>item.native?
    put({...item,hidden:true}):applyChanges(edits.filter(e=>e.id!==item.id || e.page!==page)));
  $("keep").onclick=action(async(item,{file,page})=>{
    const src=item.src || await isolatedLogo(file,item.sourcePage??page,item.sourceKey||item.key);
    if(setLibrary([src,...library.filter(v=>v!==src)])){
      select(null);tell(t("Logo saved in this browser."));
    }
  });
  $("repeat").onclick=action(async(item,{file,info,page,edits})=>{
    if(info.count<2)return tell(t("This document has one page."));
    if(!confirm(t("Place a copy on the other "+(info.count-1)+" pages at the same position?", "هل تريد نسخ الصورة إلى الصفحات الأخرى في الموضع نفسه؟")))return;
    const next=[...edits];
    for(let i=0;i<info.count;i++){
      if(i===page)continue;
      const {width,height}=await lineIndex(file,i);
      next.push(fit({...duplicate(item,page),page:i},width,height));
    }
    await applyChanges(next);
    tell(t("Placed on all pages. Undo removes the copies."));
  });

  const pad=$("pad"), ctx=pad.getContext("2d");
  let ink=false;
  $("sign").onclick=()=>{
    if(!commit())return;
    $("clearPad").click();
    $("signature").showModal();
  };
  $("clearPad").onclick=()=>{ctx.clearRect(0,0,pad.width,pad.height);ink=false;};
  pad.onpointerdown=e=>{
    if(!e.isPrimary)return;
    pad.setPointerCapture(e.pointerId);
    const bounds=pad.getBoundingClientRect();
    ctx.lineCap=ctx.lineJoin="round";ctx.lineWidth=7;ctx.strokeStyle="#132644";
    ctx.beginPath();
    const draw=event=>{
      ctx.lineTo((event.clientX-bounds.left)*pad.width/bounds.width,(event.clientY-bounds.top)*pad.height/bounds.height);
      ctx.stroke();
    };
    draw(e);
    pad.onpointermove=event=>{draw(event);ink=true;};
    pad.onpointerup=pad.onpointercancel=()=>{pad.onpointermove=null;};
  };
  $("placeSign").onclick=()=>{
    if(!ink)return;
    $("signature").close();
    choose("image");
    const data=ctx.getImageData(0,0,pad.width,pad.height).data;
    let left=pad.width,top=pad.height,right=0,bottom=0;
    for(let i=3;i<data.length;i+=4){
      if(!data[i])continue;
      const pixel=(i-3)/4,x=pixel%pad.width,y=Math.floor(pixel/pad.width);
      left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
    }
    if(right<left)return;
    const trimmed=document.createElement("canvas");
    trimmed.width=right-left+9;trimmed.height=bottom-top+9;
    trimmed.getContext("2d").drawImage(pad,4-left,4-top);
    place(trimmed.toDataURL("image/png"),true);
    ctx.clearRect(0,0,pad.width,pad.height);
  };
  return {render,clear,select,upload};
}
