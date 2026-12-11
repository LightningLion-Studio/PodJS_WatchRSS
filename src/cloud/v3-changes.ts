// A later row or the final foreground check can fail after durable writes.
// Keep the original failure even if the cleanup window has also expired.
export async function withV3Changes(store:{businessCommits?:number},run:()=>Promise<void>,notify?:()=>unknown) {
 const before=store.businessCommits;
 try { await run(); }
 catch(error) {
  if(store.businessCommits!==before)try { await notify?.(); } catch {}
  throw error;
 }
 await notify?.();
}
