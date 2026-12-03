import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));
const sizeCache = new Map();

function escAttr(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function unescAttr(s) {
  return String(s ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseExifOrientation(buf, start, end) {
  if (start + 14 > end) return 1;
  if (buf.toString("ascii", start, start + 6) !== "Exif\0\0") return 1;
  const tiff = start + 6;
  const order = buf.toString("ascii", tiff, tiff + 2);
  if (order !== "II" && order !== "MM") return 1;
  const le = order === "II";
  const r16 = (off) => (off + 2 <= end ? (le ? buf.readUInt16LE(off) : buf.readUInt16BE(off)) : 0);
  const r32 = (off) => (off + 4 <= end ? (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off)) : 0);
  const ifd = tiff + r32(tiff + 4);
  if (ifd + 2 > end) return 1;
  const count = r16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) break;
    if (r16(entry) === 0x0112) {
      return r16(entry + 8) || 1;
    }
  }
  return 1;
}

function parseJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  let orientation = 1;
  let width = 0;
  let height = 0;
  while (i < buf.length) {
    while (i < buf.length && buf[i] !== 0xff) i++;
    while (i < buf.length && buf[i] === 0xff) i++;
    if (i >= buf.length) break;
    const marker = buf[i++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 2 > buf.length) break;
    const len = buf.readUInt16BE(i);
    if (len < 2 || i + len > buf.length) break;
    if (marker === 0xe1) {
      const o = parseExifOrientation(buf, i + 2, i + len);
      if (o >= 1 && o <= 8) orientation = o;
    } else if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (i + 7 <= buf.length) {
        height = buf.readUInt16BE(i + 3);
        width = buf.readUInt16BE(i + 5);
        break;
      }
    }
    i += len;
  }
  if (!width || !height) return null;
  if (orientation >= 5 && orientation <= 8) {
    return { width: height, height: width };
  }
  return { width, height };
}

function parseWebp(buf) {
  if (buf.length < 30) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") return null;
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8X" && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width, height };
  }
  if (chunk === "VP8L" && buf.length >= 25) {
    const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
    const width = 1 + (b0 | ((b1 & 0x3f) << 8));
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    return { width, height };
  }
  if (chunk === "VP8 " && buf.length >= 30) {
    if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return { width, height };
    }
  }
  return null;
}

function parseImageBuffer(buf) {
  if (!buf || buf.length < 10) return null;
  // PNG
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf.toString("ascii", 0, 4) === "GIF8") {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // WebP
  if (buf.toString("ascii", 0, 4) === "RIFF") {
    return parseWebp(buf);
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    return parseJpeg(buf);
  }
  return null;
}

/**
 * Reads pixel dimensions for a local /images/... path (cached in memory).
 */
export function imageSize(urlPath) {
  if (!urlPath || typeof urlPath !== "string" || !urlPath.startsWith("/images/")) return null;
  if (sizeCache.has(urlPath)) return sizeCache.get(urlPath);
  const rel = urlPath.replace(/^\/+/, "");
  const full = path.resolve(SRC_DIR, rel);
  if (!full.startsWith(SRC_DIR + path.sep) || !existsSync(full)) {
    sizeCache.set(urlPath, null);
    return null;
  }
  let res = null;
  try {
    const parsed = parseImageBuffer(readFileSync(full));
    if (parsed && parsed.width > 0 && parsed.height > 0) {
      res = { width: parsed.width, height: parsed.height, ratio: parsed.width / parsed.height };
    }
  } catch {
    res = null;
  }
  sizeCache.set(urlPath, res);
  return res;
}

function canZoom(src, dims) {
  if (/festival-poster/i.test(src || "")) return false;
  if (dims && dims.width <= 450 && dims.height <= 450) return false;
  return true;
}

function shapeOf(dims) {
  if (!dims) return "wide";
  if (dims.width < 700) return "small";
  if (dims.width >= 900 && dims.ratio >= 1.25) return "wide";
  if (dims.ratio < 1.08) return "portrait";
  return "square";
}

function isPano(dims) {
  return Boolean(dims && dims.width >= 1000 && dims.ratio >= 1.6);
}

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

/**
 * Splits rendered HTML into top-level block strings while preserving nesting.
 */
function splitBlocks(html) {
  const s = String(html || "");
  const blocks = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) break;
    if (s[i] !== "<") {
      const next = s.indexOf("<", i);
      const end = next === -1 ? n : next;
      const chunk = s.slice(i, end).trim();
      if (chunk) blocks.push(chunk);
      i = end;
      continue;
    }
    if (s.startsWith("<!--", i)) {
      const end = s.indexOf("-->", i + 4);
      const stop = end === -1 ? n : end + 3;
      blocks.push(s.slice(i, stop));
      i = stop;
      continue;
    }
    const openMatch = s.slice(i).match(/^<([a-zA-Z][a-zA-Z0-9:-]*)\b[^>]*>/);
    if (!openMatch) {
      blocks.push(s.slice(i));
      break;
    }
    const tag = openMatch[1].toLowerCase();
    const selfClosing = openMatch[0].endsWith("/>") || VOID_TAGS.has(tag);
    if (selfClosing) {
      blocks.push(openMatch[0]);
      i += openMatch[0].length;
      continue;
    }
    let pos = i + openMatch[0].length;
    let depth = 1;
    const tagRe = new RegExp(`<(\\/)?${tag}\\b[^>]*>`, "gi");
    tagRe.lastIndex = pos;
    let m;
    while ((m = tagRe.exec(s)) !== null) {
      if (m[1]) depth--;
      else if (!m[0].endsWith("/>")) depth++;
      if (depth === 0) {
        pos = tagRe.lastIndex;
        break;
      }
    }
    if (depth > 0) pos = n;
    blocks.push(s.slice(i, pos));
    i = pos;
  }
  return blocks;
}

function getAttr(attrs, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = attrs.match(re);
  return m ? unescAttr(m[1] ?? m[2] ?? m[3] ?? "") : "";
}

function makeImgObj(src, alt, captionHtml) {
  const dims = imageSize(src);
  return {
    type: "image",
    src,
    alt: alt || "",
    captionHtml: (captionHtml || "").trim(),
    dims,
    shape: shapeOf(dims),
    zoom: canZoom(src, dims),
  };
}

function tokenizeBlocks(blocks) {
  const tokens = [];
  const imgParaRe = /^<p>\s*<img\b([^>]*)>\s*(?:<br\s*\/?>\s*)?(?:<em>([\s\S]*?)<\/em>)?\s*<\/p>$/i;
  const emOnlyRe = /^<p>\s*<em>([\s\S]*)<\/em>\s*<\/p>$/i;

  for (const b of blocks) {
    const im = b.match(imgParaRe);
    if (im) {
      const cap = im[2] && !/<\/em>/i.test(im[2]) ? im[2] : "";
      if (!im[2] || cap) {
        const src = getAttr(im[1], "src");
        const alt = getAttr(im[1], "alt");
        if (src) {
          tokens.push(makeImgObj(src, alt, cap));
          continue;
        }
      }
    }
    const em = b.match(emOnlyRe);
    if (em && !/<\/em>/i.test(em[1]) && tokens.length > 0) {
      const prev = tokens[tokens.length - 1];
      if (prev.type === "image" && !prev.captionHtml) {
        prev.captionHtml = em[1].trim();
        continue;
      }
    }
    tokens.push({ type: "html", html: b });
  }
  return tokens;
}

function countWords(html) {
  const text = String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.split(" ").length : 0;
}

function renderFigure(img, className) {
  const attrs = [];
  if (img.dims) {
    attrs.push(`style="--img-w:${img.dims.width}px"`);
    if (img.shape === "small") attrs.push('data-small="true"');
    if (img.dims.ratio < 0.8) attrs.push('data-tall="true"');
  }
  const dimAttrs = img.dims ? ` width="${img.dims.width}" height="${img.dims.height}"` : "";
  const imgTag = `<img src="${escAttr(img.src)}" alt="${escAttr(img.alt)}"${dimAttrs}>`;
  const inner = img.zoom
    ? `<button type="button" class="photo-zoom" aria-label="View larger photo">${imgTag}<span class="photo-zoom-pill" aria-hidden="true">Enlarge</span></button>`
    : imgTag;
  const cap = img.captionHtml ? `<figcaption>${img.captionHtml}</figcaption>` : "";
  const attrStr = attrs.length ? " " + attrs.join(" ") : "";
  return `<figure class="${escAttr(className)}"${attrStr}>${inner}${cap}</figure>`;
}

/**
 * Computes automatic responsive article layout (desktop smart placement + phone vertical stack).
 */
export function layoutArticle(html, { cover = "", coverAlt = "", coverCaption = "" } = {}) {
  const wordCount = countWords(html);
  const tokens = tokenizeBlocks(splitBlocks(html));

  let lead = null;
  if (tokens.length > 0 && tokens[0].type === "image") {
    lead = tokens.shift();
    if (cover && lead.src === cover) {
      if (!lead.captionHtml && coverCaption) lead.captionHtml = coverCaption;
      if (!lead.alt && coverAlt) lead.alt = coverAlt;
    }
  } else if (cover && !String(html || "").includes(cover)) {
    lead = makeImgObj(cover, coverAlt || "", coverCaption || "");
  } else if (wordCount > 0 && wordCount <= 65) {
    const imgIdxs = [];
    tokens.forEach((t, idx) => { if (t.type === "image") imgIdxs.push(idx); });
    if (imgIdxs.length === 1) {
      lead = tokens.splice(imgIdxs[0], 1)[0];
    }
  }

  const remainingImages = tokens.filter((t) => t.type === "image").length;
  let mode;
  if (!lead) {
    mode = remainingImages > 0 ? "standard" : "text-only";
  } else if (wordCount > 0 && wordCount <= 65 && remainingImages === 0) {
    mode = "split";
  } else if (lead.shape === "wide") {
    mode = "wide";
  } else {
    mode = "float";
  }

  let leadHtml = "";
  if (lead) {
    if (mode === "wide") {
      leadHtml = renderFigure(lead, "article-hero" + (isPano(lead.dims) ? " is-pano" : ""));
    } else if (mode === "split") {
      leadHtml = renderFigure(lead, "article-split-media");
    } else if (mode === "float") {
      leadHtml = renderFigure(
        lead,
        "story-fig is-lead is-float" + (lead.shape === "square" ? " is-square" : "")
      );
    }
  }

  // Precompute trailing word counts after each token index
  const wordsAfter = new Array(tokens.length).fill(0);
  let running = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    wordsAfter[i] = running;
    if (tokens[i].type === "html") running += countWords(tokens[i].html);
  }

  const bodyParts = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === "html") {
      bodyParts.push(tok.html);
      continue;
    }
    // Consecutive run of 2+ images becomes a side-by-side gallery row
    if (i + 1 < tokens.length && tokens[i + 1].type === "image") {
      const run = [tok];
      while (i + 1 < tokens.length && tokens[i + 1].type === "image") {
        run.push(tokens[++i]);
      }
      const cols = run.length >= 3 ? 3 : 2;
      bodyParts.push(
        `<div class="story-gallery count-${cols}">${run.map((img) => renderFigure(img, "story-fig")).join("")}</div>`
      );
      continue;
    }
    // Single inline image
    const hasFollowingText = wordsAfter[i] >= 35;
    if (tok.shape === "wide") {
      bodyParts.push(renderFigure(tok, "story-fig is-wide" + (isPano(tok.dims) ? " is-pano" : "")));
    } else if (hasFollowingText) {
      bodyParts.push(renderFigure(tok, "story-fig is-float" + (tok.shape === "square" ? " is-square" : "")));
    } else {
      bodyParts.push(renderFigure(tok, "story-fig is-center"));
    }
  }

  return {
    mode,
    leadHtml,
    bodyHtml: bodyParts.join("\n"),
  };
}
