/**
 * Native stub: browser push is web-only (see webPush.web.ts). Native devices
 * get Expo push via pushNotificationService.expo.ts.
 */
export type PushPermission = 'default' | 'granted' | 'denied' | 'unsupported';

export async function webPushSupported(): Promise<boolean> {
  return false;
}
export async function getPushPermission(): Promise<PushPermission> {
  return 'unsupported';
}
export async function registerWebPushToken(_uid: string): Promise<boolean> {
  return false;
}
export async function enableWebPush(_uid: string): Promise<boolean> {
  return false;
}
export async function unregisterWebPush(_uid: string): Promise<void> {}
