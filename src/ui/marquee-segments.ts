/** Windows that advance one character at a time until the last character is visible.
 * Two pointers keep measurement linear: a window's end never moves backwards. */
export function marqueeSegments(text:string,viewport:number,measure:(value:string)=>number):{text:string;width:number}[]{
  if(measure(text)<=viewport)return [];
  const characters=Array.from(text),segments:{text:string;width:number}[]=[];
  let end=0;
  for(let start=0;start<characters.length;start++){
    end=Math.max(end,start+1);
    while(end<characters.length&&measure(characters.slice(start,end+1).join(''))<=viewport)end++;
    const value=characters.slice(start,end).join('');
    segments.push({text:value,width:Math.min(viewport,measure(value))});
    if(end>=characters.length)break;
  }
  return segments;
}
