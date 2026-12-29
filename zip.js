// Reads and writes the zip container used by Word, Excel, PowerPoint and downloads.
const text = new TextDecoder(), bytes = new TextEncoder();
const table = Uint32Array.from({length:256},(_,n) => { for (let k=0;k<8;k++) n = n&1 ? 0xedb88320^(n>>>1) : n>>>1; return n>>>0; });
const crc = data => { let c = ~0; for (const b of data) c = table[(c^b)&255]^(c>>>8); return ~c>>>0; };

export async function unzip(blob) {
  const data = new Uint8Array(await blob.arrayBuffer()), view = new DataView(data.buffer), files = new Map();
  let end = data.length-22;
  while (end >= 0 && view.getUint32(end,true) !== 0x06054b50) end--;
  if (end < 0) throw Error("This file could not be read. It may be damaged or use an older format.");
  let at = view.getUint32(end+16,true), left = 400*1024*1024;
  for (let n=view.getUint16(end+10,true);n>0;n--) {
    const method = view.getUint16(at+10,true), packed = view.getUint32(at+20,true), size = view.getUint32(at+24,true);
    const nameLength = view.getUint16(at+28,true), head = view.getUint32(at+42,true);
    const name = text.decode(data.subarray(at+46,at+46+nameLength)).replace(/\\/g,"/");
    at += 46+nameLength+view.getUint16(at+30,true)+view.getUint16(at+32,true);
    if (name.endsWith("/")) continue;
    files.set(name,() => {
      if ((left -= size) < 0) throw Error("This file is too large to open here.");
      const start = head+30+view.getUint16(head+26,true)+view.getUint16(head+28,true), part = data.subarray(start,start+packed);
      return method ? window.pako.inflateRaw(part) : part;
    });
  }
  return {
    names:[...files.keys()], has:name => files.has(name),
    bytes:name => files.get(name)?.(),
    text:name => files.has(name) ? text.decode(files.get(name)()) : "",
    xml:name => files.has(name) ? new DOMParser().parseFromString(text.decode(files.get(name)()),"application/xml") : null
  };
}
export function zip(list, type="application/zip") {
  const parts = [], index = [];
  let offset = 0;
  for (const {name,data:source} of list) {
    const data = typeof source === "string" ? bytes.encode(source) : source, label = bytes.encode(name);
    const packed = window.pako.deflateRaw(data), sum = crc(data);
    const head = new DataView(new ArrayBuffer(30)), entry = new DataView(new ArrayBuffer(46));
    head.setUint32(0,0x04034b50,true); entry.setUint32(0,0x02014b50,true); entry.setUint16(4,20,true);
    // The date is fixed, so a shared file does not say when it was made.
    for (const [v,o] of [[head,4],[entry,6]]) {
      v.setUint16(o,20,true); v.setUint16(o+2,0x800,true); v.setUint16(o+4,8,true); v.setUint16(o+8,0x21,true);
      v.setUint32(o+10,sum,true); v.setUint32(o+14,packed.length,true); v.setUint32(o+18,data.length,true); v.setUint16(o+22,label.length,true);
    }
    entry.setUint32(42,offset,true);
    parts.push(head.buffer,label,packed); index.push(entry.buffer,label);
    offset += 30+label.length+packed.length;
  }
  const size = index.reduce((n,p) => n+p.byteLength,0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0,0x06054b50,true); end.setUint16(8,list.length,true); end.setUint16(10,list.length,true);
  end.setUint32(12,size,true); end.setUint32(16,offset,true);
  return new Blob([...parts,...index,end.buffer],{type});
}
// The Word reader expects this small part of the JSZip interface.
export const JSZip = {async loadAsync(input) {
  const pack = await unzip(input instanceof Blob ? input : new Blob([input])), files = {};
  for (const name of pack.names) files[name] = {name, dir:false, async async(kind) {
    const data = pack.bytes(name);
    if (kind === "string" || kind === "text") return text.decode(data);
    if (kind === "blob") return new Blob([data]);
    if (kind === "base64") { let s = ""; for (let i=0;i<data.length;i+=8192) s += String.fromCharCode(...data.subarray(i,i+8192)); return btoa(s); }
    return kind === "arraybuffer" ? data.slice().buffer : data;
  }};
  return {files, file:name => files[name] || null};
}};
