import {createMemo,createRenderEffect,untrack} from "solid-js";
import { Text, View } from "@pocketjs/framework/components";
import { getOps } from "@pocketjs/framework/host";
import {createTextEnvironment,type TextEnvironment} from "@podjs/framework/text-environment";
import { SystemTextLine,type SystemTextCache } from "@podjs/framework/text";
import type { ContentStyle } from "../reader/content.ts";
import { readerTextClass, type ReaderRow } from "../reader/content-layout.ts";
import type { ReaderFontResolver } from "../reader/font-assets.ts";
import { DEFAULT_READER_TEXT, resolvedReaderStyle, type ReaderPreset } from "../reader/preset.ts";
import { requiresReaderSystemText, readerTextLineOptions } from "../reader/system-text.ts";

type TextRow = ReaderRow & { kind: "text" };

export type ReaderTextEnvironment=Pick<TextEnvironment,"pixelScale"|"rasterSupported"|"fontMetrics">&{revision?:number};
export const createReaderTextEnvironment=createTextEnvironment;

function sameTextOptions(a: ReturnType<typeof readerTextLineOptions> | undefined, b: ReturnType<typeof readerTextLineOptions> | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.text === b.text && a.widthPx === b.widthPx && a.heightPx === b.heightPx &&
    a.baselinePx === b.baselinePx && a.fontSizePx === b.fontSizePx && a.fontWeight === b.fontWeight &&
    a.italic === b.italic && a.underline === b.underline && a.strikethrough === b.strikethrough &&
    a.letterSpacingEm === b.letterSpacingEm && a.colorArgb === b.colorArgb && a.align === b.align &&
    a.textMotion === b.textMotion && a.fontRevision === b.fontRevision && a.fontPath === b.fontPath &&
    a.fontAsset === b.fontAsset && a.fontFaceIndex === b.fontFaceIndex &&
    a.variationSettings === b.variationSettings && a.paragraph === b.paragraph;
}

/** The shared reader text primitive used by article, full-preview and selector rows. */
export function ReaderTextRow(props: {
  row: TextRow;
  /** Position the line directly inside a window row. */
  top?: number;
  cache?:SystemTextCache;
  environment?: ReaderTextEnvironment;
  style: ContentStyle;
  fontSize: number;
  width: number;
  preset?: ReaderPreset;
  fonts?: ReaderFontResolver;
  profile?: "compose" | "preview";
  textAlign?: number;
  rasterHeightExtraPx?: number;
  onCarets?: (positions: readonly number[] | undefined,row:TextRow) => void;
}) {
  const row = createMemo(() => props.textAlign === undefined ? props.row : ({ ...props.row, textAlign: props.textAlign }));
  const environment = createMemo<ReaderTextEnvironment>(() => props.environment ?? createReaderTextEnvironment());
  const pixelScale = () => environment().pixelScale;
  const style = createMemo(() => props.preset
    ? (props.style === "body" ? props.preset.body : resolvedReaderStyle(props.preset, props.style))
    : { ...DEFAULT_READER_TEXT, fontSizeSp: props.fontSize });
  const fallback = (visible?:()=>boolean) => {
    // A texture hit can recycle the line while the fallback is invisible.
    // Keep only its last label and scalar style, never the old paragraph.
    // When a request misses or fails, read all current properties together.
    const snapshot = () => {
      const line = props.row;
      return {text: line.text, style: {
        insetT: line.textOffsetY ?? 0,
        width: props.width / line.scale,
        fontSlot: line.fontSlot,
        scale: line.scale,
        originX: -.5,
        originY: -.5,
        lineHeight: line.lineHeight / line.scale,
        textColor: line.color,
        tracking: (line.tracking ?? 0) / line.scale,
        textAlign: props.textAlign ?? line.textAlign ?? 0,
      }};
    };
    const shown = createMemo<ReturnType<typeof snapshot>>(previous =>
      visible && !visible() && previous ? previous : snapshot());
    return <Text {...(visible?{accessibilityHidden:true}:{})} class={readerTextClass(shown().style.fontSlot)}
      style={visible?{...shown().style,opacity:visible()?1:0}:shown().style}>{shown().text}</Text>;
  };
  const raster = createMemo(() => requiresReaderSystemText(props.row.text, props.preset, props.style) && environment().rasterSupported);
  const options = createMemo(() => raster() ? readerTextLineOptions(row(), props.style, props.fontSize, props.width, pixelScale(), props.preset, environment().fontMetrics(props.row.fontSlot), props.fonts, props.profile,props.rasterHeightExtraPx??0,environment().revision) : undefined, undefined, { equals: sameTextOptions });
  const textWidth = () => Math.min(props.width, getOps().measureText(props.row.text, props.row.fontSlot) * props.row.scale);
  const left = () => (props.textAlign ?? props.row.textAlign) === 1 ? (props.width - textWidth()) / 2 : 0;
  const baseline = () => props.row.nativeBaseline ?? props.row.lineHeight * .8;
  const hasTop = createMemo(() => props.top !== undefined);
  const renderFallback = (visible: () => boolean) => fallback(visible);
  let caretOwner: TextRow | undefined;
  let lastCarets: readonly number[] | undefined;
  const handleCarets = createMemo(() => {
    options();
    const callback = props.onCarets;
    if (!callback) return undefined;
    const owner = untrack(() => props.row);
    return (positions: readonly number[] | undefined) => {
      if (positions === undefined) {
        if (caretOwner === owner) { caretOwner = undefined; lastCarets = undefined; }
        callback(undefined, owner);
        return;
      }
      caretOwner = owner;
      lastCarets = positions;
      callback(positions, owner);
    };
  });
  createRenderEffect(() => {
    const current = props.row, callback = props.onCarets;
    if (callback && lastCarets && caretOwner && caretOwner !== current) {
      const previous = caretOwner;
      caretOwner = current;
      callback(undefined, previous);
      callback(lastCarets, current);
    }
  });
  return <>
    {raster()
      ? <SystemTextLine
          pixelScale={pixelScale()}
          cache={props.cache}
          {...(hasTop()?{get top(){return props.top;},renderFallback}:{})}
          options={options()!}
          onCarets={handleCarets()}
          fallback={fallback()}
        />
      : props.top===undefined?fallback():<View class="absolute left-[0] right-[0]" style={{insetT:props.top,height:props.row.lineHeight}}>{fallback()}</View>}
    {!raster() && style().underline && <View class="absolute" style={{ insetL: left(), insetT: (props.top??0) + baseline() + 2, width: textWidth(), height: 1, bgColor: props.row.color }}/>}
    {!raster() && style().strikethrough && <View class="absolute" style={{ insetL: left(), insetT: (props.top??0) + baseline() - style().fontSizeSp * .3, width: textWidth(), height: 1, bgColor: props.row.color }}/>}
  </>;
}
