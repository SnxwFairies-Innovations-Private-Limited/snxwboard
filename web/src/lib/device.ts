export const DEVICE_PATH = '/device';

export function isDevicePath(pathname: string): boolean {
  return pathname.replace(/\/+$/, '') === DEVICE_PATH;
}
