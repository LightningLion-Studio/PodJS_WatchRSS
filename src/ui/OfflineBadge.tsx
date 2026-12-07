import {Image, View} from '@pocketjs/framework/components';
import {StrokeArc} from '@podjs/framework/stroke-arc';
import {createEffect, createSignal, onCleanup, Show} from 'solid-js';
import {observeOfflineTarget, requestOfflineDownload, type OfflineBadgeState, type OfflineTarget} from '../reader/offline-download';

export const OFFLINE_BADGE_SPACE = 40;

export function OfflineBadge(props: {kind: OfflineTarget['kind']; id?: string; center?: boolean}) {
  const [state, setState] = createSignal<OfflineBadgeState>();
  createEffect(() => {
    const id = props.id;
    setState(undefined);
    if (id) onCleanup(observeOfflineTarget({kind: props.kind, id}, setState));
  });
  return <Show when={state()}>{badge => {
    const progress = () => { const value = badge(); return value.kind === 'downloading' ? value.progress : undefined; };
    const press = () => {
      const id = props.id;
      if (id && badge().kind === 'cloud') requestOfflineDownload({kind: props.kind, id});
    };
    // PocketJS dispatches onPress to the nearest handler only. Keep a handler
    // during downloads so tapping the ring does not open the parent card.
    return <View class={props.center ? 'absolute right-[4] top-[0] bottom-[0] w-[36] items-center justify-center' : 'absolute right-[4] top-[0] w-[36] h-[42] items-center justify-center'}
      onPress={press} focusable accessibilityRole="button"
      accessibilityLabel={progress() === undefined ? '下载到本机' : `离线下载 ${Math.floor((progress() ?? 0)*100)}%`}>
      <View class="w-[27] h-[27] rounded-full bg-[#23272a] items-center justify-center">
        <Show when={progress() !== undefined}>
          <StrokeArc cx={13.5} cy={13.5} radius={11.5} strokeWidth={1.75} start={0} sweep={360} color={0x565e64ff}/>
          <StrokeArc cx={13.5} cy={13.5} radius={11.5} strokeWidth={1.75} start={0} sweep={Math.max(12,(progress() ?? 0)*360)} color={0xff6026ff}/>
        </Show>
        <Image class="w-[16] h-[16]" accessibilityHidden src={progress() === undefined ? '../assets/icons/cloud.svg' : '../assets/icons/offline-download.svg'}/>
      </View>
    </View>;
  }}</Show>;
}
