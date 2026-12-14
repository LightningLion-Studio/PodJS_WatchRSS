import type { Article } from "../ui/service.ts";
import { parseContent } from "./content.ts";
import type { ContentBlock } from "./content.ts";
import { contentRows, rowAtOffset, type ContentLayout, type ReaderRow } from "./content-layout.ts";

export interface SpeechSegment {
  text: string;
  sourceOffsets: number[];
  isTitle: boolean;
  contentBlockIndex?: number;
  importedChunkIndex?: number;
}
export interface SpeechAnchor {
  contentBlockIndex?: number; contentCharOffset?: number;
  importedChunkIndex?: number; importedCharOffset?: number;
}

/** Convert the normalized layout coordinate back to the block's raw UTF-16 text. */
function sourceCharOffset(row: ReaderRow, blocks: readonly ContentBlock[], inRow = 0): number {
  if (row.sourceStart !== undefined) return row.sourceStart + inRow;
  let base = 0;
  for (let index = 0; index < row.blockIndex; index++) { const block = blocks[index]!; if (block.type === "text") base += block.text.replace(/\r\n?/g, "\n").length + 1; }
  const block = blocks[row.blockIndex]!;
  let raw = 0, normalized = 0;
  if (block.type === "text") while (raw < block.text.length && normalized < row.character - base + inRow) { if (block.text[raw] === "\r" && block.text[raw + 1] === "\n") raw++; raw++; normalized++; }
  return raw;
}

export function pressedSpeechCharOffset(text: string, offset: number): number {
  let index = Math.max(0, Math.min(text.length, Math.trunc(offset) || 0));
  while (index < text.length && whitespace.test(text[index]!)) index++;
  return index;
}

export function boundarySpeechCharOffset(text: string, offset: number): number {
  const start = Math.max(0, Math.min(text.length, Math.trunc(offset) || 0));
  for (let index = start; index < text.length; index++) if ("，,。.;；！!？?".includes(text[index]!)) return pressedSpeechCharOffset(text, index + 1);
  return start;
}

/** Native fallback for long presses outside a text layout: next boundary in visible text. */
export function visibleSpeechAnchor(layout: ContentLayout, blocks: readonly ContentBlock[], offset: number, headerHeight: number): SpeechAnchor | undefined {
  const rows=contentRows(layout),y=offset-headerHeight;
  let row:ReaderRow|undefined;
  for(let i=rowAtOffset(rows,y);i<rows.length;i++){
    const candidate=rows.at(i)!;
    if(candidate.kind==="text"&&candidate.top+candidate.height>y){row=candidate;break;}
  }
  if (!row) return undefined;
  const block = blocks[row.blockIndex]!;
  if (block.type !== "text") return undefined;
  return { contentBlockIndex: row.blockIndex, contentCharOffset: boundarySpeechCharOffset(block.text, sourceCharOffset(row, blocks)) };
}

/** Coordinates are relative to the reader viewport, including its horizontal padding.
 * Uses the same measured advances, tracking and scale as the drawn row. */
export function pressedSpeechAnchor(layout: ContentLayout, blocks: readonly ContentBlock[], x: number, y: number, offset: number, headerHeight: number, width: number, measure: (text: string, slot: number) => number, padding = 14, carets?: ReadonlyMap<ReaderRow,readonly number[]>): SpeechAnchor | undefined {
  const contentY = y + offset - headerHeight;
  if (contentY < 0) return undefined;
  const rows=contentRows(layout),row=rows.at(rowAtOffset(rows,contentY));
  if (!row || row.kind !== "text" || contentY >= row.top + row.height || contentY < row.top + row.gap) return visibleSpeechAnchor(layout, blocks, offset, headerHeight);
  const block = blocks[row.blockIndex]!;
  if (block.type !== "text") return undefined;
  const nativeCarets=carets?.get(row);
  if(nativeCarets?.length===row.text.length+1){
    const touch=x-padding;let closest=0,distance=Infinity,index=0;
    for(const character of row.text){const next=Math.abs(touch-nativeCarets[index]!);if(next<distance){distance=next;closest=index;}index+=character.length;}
    if(Math.abs(touch-nativeCarets[row.text.length]!)<distance)closest=row.text.length;
    return {contentBlockIndex:row.blockIndex,contentCharOffset:pressedSpeechCharOffset(block.text,sourceCharOffset(row,blocks,closest))};
  }
  const advance = (text: string) => measure(text, row.fontSlot) * row.scale + Math.max(0, Array.from(text).length - 1) * (row.tracking ?? 0);
  const left = padding + (row.textAlign === 1 ? (width - 2 * padding - advance(row.text)) / 2 : 0);
  const touch = x - left;
  let previous = 0, position = 0, chosen = row.text.length;
  // Code-point boundaries prevent producing half of a surrogate pair.
  for (const character of row.text) {
    const next = position + character.length, edge = advance(row.text.slice(0, next));
    if (touch < (previous + edge) / 2) { chosen = position; break; }
    previous = edge; position = next;
  }
  return { contentBlockIndex: row.blockIndex, contentCharOffset: pressedSpeechCharOffset(block.text, sourceCharOffset(row, blocks, chosen)) };
}
const endings = new Set("。！？!?;；.:：");
// Kotlin Char.isWhitespace also includes Unicode space separators and U+001C–001F.
const whitespaceRanges = "\u0009-\u000d\u001c-\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000";
const whitespace = new RegExp("[" + whitespaceRanges + "]");

function normalize(text: string, base: number): { text: string; sourceOffsets: number[] } {
  const words: string[] = [], sourceOffsets: number[] = [];
  const runs = new RegExp("[^" + whitespaceRanges + "]+", "g");
  let match: RegExpExecArray | null, end = 0;
  while ((match = runs.exec(text))) {
    // The collapsed space maps to the first raw whitespace code unit.
    if (words.length) sourceOffsets.push(base + end);
    words.push(match[0]);
    end = runs.lastIndex;
    for (let i = match.index; i < end; i++) sourceOffsets.push(base + i);
  }
  return { text: words.join(" "), sourceOffsets };
}

/** Native controller's 240-unit sentence grouping, retaining UTF-16 source coordinates. */
export function speechSegmentSlices(text: string, base = 0, limit = 240): SpeechSegment[] {
  if (!Number.isInteger(limit) || limit < 2) throw new Error("Speech segment limit must be an integer of at least two");
  const result: SpeechSegment[] = [];
  // Sentence punctuation is never whitespace. Splitting the raw text first
  // lets us discard each temporary offset table as soon as its sentence ends.
  const add = (from: number, to: number) => {
    if (to <= from) return;
    const sentence = normalize(text.slice(from, to), base + from);
    for (let start = 0; start < sentence.text.length;) {
      let next = Math.min(start + limit, sentence.text.length);
      // Preserve an emoji at the native hard-split boundary.
      if (next < sentence.text.length && /[\ud800-\udbff]/.test(sentence.text[next - 1]!)) next--;
      const value = sentence.text.slice(start, next);
      const offsets = start === 0 && next === sentence.text.length
        ? sentence.sourceOffsets : sentence.sourceOffsets.slice(start, next);
      const previous = result.at(-1);
      if (previous && previous.text.length + 1 + value.length <= limit) {
        previous.text += " " + value;
        previous.sourceOffsets.push(previous.sourceOffsets.at(-1)!);
        for (const offset of offsets) previous.sourceOffsets.push(offset);
      } else result.push({text:value, sourceOffsets:offsets, isTitle:false});
      start = next;
    }
  };
  const boundaries = /[。！？!?;；.:：]/g;
  let start = 0;
  while (boundaries.exec(text)) { add(start, boundaries.lastIndex); start = boundaries.lastIndex; }
  add(start, text.length);
  return result;
}

/** Skip media while preserving the exact block index used by the reader's scroll anchors. */
export function articleSpeechSegments(article: Article, anchor?: SpeechAnchor): SpeechSegment[] {
  const result: SpeechSegment[] = [];
  if (!anchor) {
    const title = normalize(article.title, 0);
    if (title.text) {
      if (!endings.has(title.text.at(-1)!)) { title.text += "。"; title.sourceOffsets.push(title.sourceOffsets.at(-1)! + 1); }
      result.push({ ...title, isTitle: true });
    }
  }
  const blocks = article.contentBlocks ?? parseContent(article.rawContent ?? article.content);
  blocks.forEach((block, index) => {
    if (block.type !== "text" || (anchor?.contentBlockIndex !== undefined && index < anchor.contentBlockIndex)) return;
    const offset = anchor?.contentBlockIndex === index ? Math.max(0, Math.min(block.text.length, Math.trunc(anchor.contentCharOffset ?? 0) || 0)) : 0;
    for (const segment of speechSegmentSlices(block.text.slice(offset), offset)) result.push({ ...segment, contentBlockIndex: index });
  });
  return result;
}

export function speechSourceOffset(segment: SpeechSegment, textOffset: number): number {
  const offset = Math.max(0, Math.min(segment.text.length, Math.trunc(textOffset) || 0));
  return segment.sourceOffsets[offset] ?? ((segment.sourceOffsets.at(-1) ?? -1) + 1);
}
