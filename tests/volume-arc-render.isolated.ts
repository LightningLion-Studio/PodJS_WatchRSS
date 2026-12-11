import {expect, mock, test} from 'bun:test';
import {createRoot, createSignal} from 'solid-js';

let uploads = 0;
type Box = {style: {insetT:number; height:number}};
let clip:Box | undefined, image:Box | undefined;
mock.module('@pocketjs/framework/platform', () => ({platform:{pixelRatio:2}}));
mock.module('@pocketjs/framework/host', () => ({getOps: () => ({
  uploadTextureSampled: () => ++uploads, setImage() {}, freeTexture() {},
})}));
mock.module('@pocketjs/framework/components', () => ({
  View: (props:any) => {
    if (props.style?.insetL === 176) clip = props;
    return props.children;
  },
  Text: (props:any) => props.children,
  Image: (props:any) => {
    if (props.src === '../assets/icons/volume-level.svg') image = props;
    props.ref?.({id:1});
  },
}));
const {VolumeArcCapsule} = await import('../src/ui/VolumeArcCapsule.tsx');

test('round volume sweep never uploads a dynamic texture during playback', () => {
 const [percent, setPercent] = createSignal(0);
 const dispose = createRoot(stop => {
   VolumeArcCapsule({width:233,height:233,get percent(){return percent();}});
   return stop;
 });
 try {
   let height = 0;
   for (let i=1; i<=16; i++) {
     setPercent(Math.round(i*100/16));
     expect(clip!.style.height).toBeGreaterThan(height);
     expect(clip!.style.insetT + image!.style.insetT).toBeCloseTo(20);
     height = clip!.style.height;
   }
   for (let i=15; i>=0; i--) setPercent(Math.round(i*100/16));
   expect(uploads).toBe(0);
 } finally { dispose(); }
});
