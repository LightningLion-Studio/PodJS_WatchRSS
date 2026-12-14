import {measuredLines} from '../reader/measured-text.ts';
import {tryAtlasLines} from '@podjs/framework/text-lines';
import type {Article} from './service.ts';

type Measure = (size: number) => (text: string) => number;

export interface FeedCardGeometry {
  padding: number;
  rightPadding: number;
  firstIndent: number;
  title: string[];
  summary: string;
  height: number;
  top: number;
}

export const RESUME_CARD_HORIZONTAL_PADDING = 14;

export function formatResumeChapterTitle(
  title: string,
  cardWidth: number,
  measure: (text: string) => number,
  horizontalPadding = RESUME_CARD_HORIZONTAL_PADDING,
): string {
  const normalized = title.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const available = Math.max(1, cardWidth - 2 * horizontalPadding);
  return measuredLines(normalized, available, measure, 1)[0] ?? '';
}

// Width probes repeat across prefixes, read/unread transitions and cards.
// Keep only short strings from one screen and one font revision.
function probeWidths(measure: (text:string)=>number) {
  const widths=new Map<string,number>();
  return {
    measure(text:string) {
      if(text.length>64)return measure(text);
      const known=widths.get(text);
      if(known!==undefined)return known;
      const width=measure(text);
      if(widths.size>=128)widths.delete(widths.keys().next().value!);
      widths.set(text,width);
      return width;
    },
    clear:()=>widths.clear(),
  };
}

interface CardLayout {
  width:number;
  fontRevision:number;
  image:boolean;
  badgeSpace:number;
  title:string;
  excerpt:string;
  summaryLines:number;
  geometry:FeedCardGeometry;
}

export function createFeedCardLayouts(measure: Measure, atlasSlot?: (size:number)=>number) {
  const cache=new Map<string,CardLayout>();
  const titleWidth=measure(14);
  const titles=probeWidths(titleWidth),summaries=probeWidths(measure(9));
  let lastWidth:number|undefined,lastFont:number|undefined;
  const resetWidths=()=>{titles.clear();summaries.clear();};
  return {
    unreadIndent: () => 7 + titleWidth(' '),
    get(article: Article, width: number, fontRevision: number, unreadIndent: number, badgeSpace = 0): FeedCardGeometry {
      const image=!!article.imageUrl,firstIndent=article.read?0:unreadIndent;
      const excerpt=article.excerpt||'暂无摘要';
      const last=cache.get(article.id);
      const same=last&&last.width===width&&last.fontRevision===fontRevision&&last.image===image&&last.badgeSpace===badgeSpace;
      const sameTitle=same&&last.title===article.title&&last.geometry.firstIndent===firstIndent;
      const sameSummary=same&&last.excerpt===excerpt;
      if(sameTitle&&sameSummary)return last.geometry;
      if(width!==lastWidth||fontRevision!==lastFont){
        resetWidths();lastWidth=width;lastFont=fontRevision;
      }
      const padding=image?8:9,available=width-2*padding-badgeSpace;
      const title=sameTitle?last.geometry.title:
        (atlasSlot && tryAtlasLines(article.title,available,atlasSlot(14),2,firstIndent)) ??
        measuredLines(article.title,available,titles.measure,2,firstIndent);
      // The unread dot changes the title indent only.
      const lines=sameSummary?undefined:
        (atlasSlot && tryAtlasLines(excerpt,available,atlasSlot(9),2)) ??
        measuredLines(excerpt,available,summaries.measure,2);
      const summary=lines?lines.join('\n'):last!.geometry.summary;
      const summaryLines=lines?lines.length:last!.summaryLines;
      const textHeight=title.length*18+2+summaryLines*9.9;
      const height=image?Math.max(100,textHeight+2*padding):textHeight+2*padding;
      const geometry={padding,rightPadding:padding+badgeSpace,firstIndent,title,summary,height,top:image?height-padding-textHeight:padding};
      cache.set(article.id,{width,fontRevision,image,badgeSpace,title:article.title,excerpt,summaryLines,geometry});
      return geometry;
    },
    retain(keys:Pick<ReadonlySet<string>,'has'>){
      for(const key of cache.keys())if(!keys.has(key))cache.delete(key);
      if(!cache.size)resetWidths();
    },
    clear(){cache.clear();resetWidths();},
  };
}
