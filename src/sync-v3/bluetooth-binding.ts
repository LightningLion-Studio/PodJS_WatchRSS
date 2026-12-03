import type {LibrarySessionOptions} from '../sync/session';
import {receiveWrb3, type BlockCache} from './bluetooth';
import type {Context} from './crypto';

type Receiver = NonNullable<LibrarySessionOptions['wrb3']>;
let receiver: Receiver | undefined;

export function bindWrb3(open: () => Promise<{context: Context; deviceId: string; cache: BlockCache} | undefined>) {
  const registered: Receiver = async () => {
    const session = await open();
    if (!session || receiver !== registered) return undefined;
    return async (stream, progress, strictControl) => {
      if (receiver !== registered) throw Error('client_bt_auth_failed');
      await receiveWrb3(stream, session.context, session.deviceId, session.cache, progress, strictControl);
    };
  };
  receiver = registered;
  return () => { if (receiver === registered) receiver = undefined; };
}
export const openWrb3: Receiver = async () => receiver?.();
