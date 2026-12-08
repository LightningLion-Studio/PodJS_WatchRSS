import {Image, View} from '@pocketjs/framework/components';
import {createEffect, createSignal, onCleanup, Show} from 'solid-js';
import {observeOfflineTarget, requestOfflineDownload, type OfflineBadgeState, type OfflineTarget} from '../reader/offline-download';

export const OFFLINE_BADGE_SPACE = 40;

const ringStyle = {insetL: 2, insetT: 2, width: 24, height: 24, arcStart: 0, arcWidth: 2};

export function OfflineBadge(props: {kind: OfflineTarget['kind']; id?: string; center?: boolean; scrolling?: boolean}) {
  const [state, setState] = createSignal<OfflineBadgeState>();
  createEffect(() => {
    const id = props.id;
    if (!id) {
      setState(undefined);
      return;
    }
    onCleanup(observeOfflineTarget({kind: props.kind, id}, setState, {deferQuery: props.scrolling}));
  });
  return <Show when={state()}>{badge => {
    const progress = () => { const value = badge(); return value.kind === 'downloading' ? value.percent : undefined; };
    const press = () => {
      const id = props.id;
      if (id && badge().kind === 'cloud') requestOfflineDownload({kind: props.kind, id});
    };
    // PocketJS dispatches onPress to the nearest handler only. Keep a handler
    // during downloads so tapping the ring does not open the parent card.
    return <View class={props.center ? 'absolute right-[4] top-[0] bottom-[0] w-[36] items-center justify-center' : 'absolute right-[4] top-[0] w-[36] h-[42] items-center justify-center'}
      onPress={press} focusable accessibilityRole="button"
      accessibilityLabel={progress() === undefined ? '下载到本机' : `离线下载 ${progress()}%`}>
      <View class="w-[28] h-[28] rounded-full bg-[#23272a]">
        <Show when={progress() !== undefined}>
          <View accessibilityHidden class="absolute" style={{...ringStyle, arcSweep: 360, bgColor: '#565e64'}}/>
          <View accessibilityHidden class="absolute" style={{...ringStyle, arcSweep: Math.max(12,(progress() ?? 0)*3.6), bgColor: '#ff6026'}}/>
        </Show>
        <Image class="absolute left-[6] top-[6] w-[16] h-[16]" accessibilityHidden src={progress() === undefined ? '../assets/icons/offline-cloud.svg' : '../assets/icons/offline-download.svg'}/>
      </View>
    </View>;
  }}</Show>;
}
