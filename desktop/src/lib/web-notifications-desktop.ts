/**
 * Desktop-scoped replacement for `@web/lib/desktopNotifications`.
 * New-mail alerts are already raised by the native notification center, so browser notifications stay
 * off here: otherwise the same mail would alert twice wherever the webview supports `Notification`.
 */
type Upstream = typeof import('@web/lib/desktopNotifications');

export const desktopKey: Upstream['desktopKey'] = (userId) => `damail.desktopNotifications:${userId}`;
export const desktopPermission: Upstream['desktopPermission'] = () => 'unsupported';
export const trackForeground: Upstream['trackForeground'] = () => undefined;
export const notifyInbox: Upstream['notifyInbox'] = async () => {};
