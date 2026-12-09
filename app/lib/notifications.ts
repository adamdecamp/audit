/**
 * Operator notifications: services call notify, and the Notification Center (components/NotificationCenter.tsx)
 * shows them. Kept free of React so services that notify can run outside the browser, as tests do.
 */
export type NotificationKind = 'info' | 'success' | 'warning' | 'error';
export type AppNotification = {
  id: string;
  kind: NotificationKind;
  title: string;
  message: string;
  createdAt: string;
};
export type NotificationListener = (notification: AppNotification) => void;
const listeners = new Set<NotificationListener>();

export function notify(message: string, kind: NotificationKind = 'info', title?: string) {
  const clean = String(message).replaceAll('\u0000', '').trim();
  if (!clean) return;
  const defaults: Record<NotificationKind, string> = {
      info: 'Information',
      success: 'Completed',
      warning: 'Review Needed',
      error: 'Action Failed'
    },
    notification: AppNotification = {
      id: crypto.randomUUID(),
      kind,
      title: title ?? defaults[kind],
      message: clean,
      createdAt: new Date().toISOString()
    };
  listeners.forEach(listener => listener(notification));
}

/** Calls listener for each notification until the returned function is called. */
export function subscribeToNotifications(listener: NotificationListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
