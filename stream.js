// Reads PDF drawing commands and keeps exact byte offsets, so an edit can replace
// one text command and leave every other byte alone.
const SPACE = /[\s\0]/;
const END = /[\s\0()<>\[\]{}%/]/;

function skipString(raw, i) {
  let depth = 1;
  while (depth && i < raw.length) {
    const c = raw[i++];
    if (c === "\\") i++;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
  }
  return i;
}
// Returns the offset after one value. Arrays and dictionaries may nest.
function skipValue(raw, i) {
  const c = raw[i];
  if (c === "(") return skipString(raw, i+1);
  if (c === "<" && raw[i+1] !== "<") {
    const end = raw.indexOf(">", i);
    return end < 0 ? raw.length : end+1;
  }
  if (c === "[" || c === "<") {
    const close = c === "[" ? "]" : ">>";
    i += close.length;
    while (i < raw.length) {
      if (SPACE.test(raw[i])) i++;
      else if (raw.startsWith(close, i)) return i+close.length;
      else if (raw[i] === "%") while (i < raw.length && !/[\r\n]/.test(raw[i])) i++;
      else i = Math.max(i+1, skipValue(raw, i));
    }
    return i;
  }
  i++;
  while (i < raw.length && !END.test(raw[i])) i++;
  return i;
}
function skipInlineImage(raw, i) {
  const data = /[\s\0]ID[\s\0]/g;
  data.lastIndex = i;
  if (!data.exec(raw)) return raw.length;
  let at = data.lastIndex;
  while ((at = raw.indexOf("EI", at)) >= 0) {
    if (SPACE.test(raw[at-1]) && (at+2 >= raw.length || SPACE.test(raw[at+2])) &&
        /^[\s\x20-\x7e]*$/.test(raw.slice(at+2, at+14))) return at+2;
    at += 2;
  }
  return raw.length;
}
// Calls visit(operator, operands, start, end). Operands are [start, end] pairs.
export function walk(raw, visit) {
  let i = 0, args = [];
  while (i < raw.length) {
    const c = raw[i];
    if (SPACE.test(c)) { i++; continue; }
    if (c === "%") { while (i < raw.length && !/[\r\n]/.test(raw[i])) i++; continue; }
    const start = i;
    i = skipValue(raw, i);
    if ("(<[/".includes(c) || /[\d+.\-]/.test(c)) { args.push([start,i]); continue; }
    if ("])>{}".includes(c)) continue;
    const op = raw.slice(start, i);
    if (op === "true" || op === "false" || op === "null") { args.push([start,i]); continue; }
    if (op === "BI") i = skipInlineImage(raw, i);
    visit(op, args, args.length ? args[0][0] : start, i);
    args = [];
  }
}
// Number of character bytes in the strings of a text command.
function stringBytes(raw) {
  let count = 0, i = 0;
  while (i < raw.length) {
    if (raw[i] === "(") {
      const end = skipString(raw, i+1)-1;
      let k = i+1;
      while (k < end) {
        if (raw[k] === "\\") {
          const octal = /^[0-7]{1,3}/.exec(raw.slice(k+1, k+4));
          if (octal) { k += 1+octal[0].length; count++; }
          else if (raw[k+1] === "\r" && raw[k+2] === "\n") k += 3;
          else if (/[\r\n]/.test(raw[k+1])) k += 2;
          else { k += 2; count++; }
        } else {
          if (raw[k] === "\r" && raw[k+1] === "\n") k++;
          k++; count++;
        }
      }
      i = end+1;
    } else if (raw[i] === "<") {
      const end = raw.indexOf(">", i);
      count += Math.ceil(raw.slice(i+1, end).replace(/[^\da-f]/gi, "").length/2);
      i = end+1;
    } else i++;
  }
  return count;
}
export function scan(raw) {
  const shows = [], calls = [], hidden = [], saved = [];
  let key;
  walk(raw, (op, args, start, end) => {
    const last = args.at(-1);
    const text = pair => raw.slice(...pair);
    if (op === "q") saved.push(key);
    else if (op === "Q") key = saved.length ? saved.pop() : key;
    else if (op === "Tf" && args.length > 1) key = text(args.at(-2));
    else if (op === "Do" && last) calls.push({name:text(last).slice(1), start:last[0], end});
    else if (op === "BDC" && last && /\/(ActualText|Alt|E)\b/.test(text(last))) hidden.push({start:last[0], end:last[1], text:text(last)});
    else if (["Tj","TJ","'",'"'].includes(op) && last) {
      let before = "";
      if (op === "'") before = "T* ";
      if (op === '"' && args.length > 2) before = text(args.at(-3))+" Tw "+text(args.at(-2))+" Tc T* ";
      shows.push({start, end, key, before, bytes:stringBytes(text(last))});
    }
  });
  return {shows, calls, hidden};
}
// Drops /ActualText and /Alt, which would keep the replaced words readable.
export function withoutHiddenText(dict) {
  for (const key of ["/ActualText", "/Alt", "/E"]) {
    const found = new RegExp(key+"(?![A-Za-z])").exec(dict);
    if (!found) continue;
    let value = found.index+key.length;
    while (SPACE.test(dict[value])) value++;
    dict = dict.slice(0, found.index)+" "+dict.slice(skipValue(dict, value));
  }
  return dict;
}
