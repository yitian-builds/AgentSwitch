export async function notifyDesktopCi(title: string, body: string) {
  const { Notification } = await import('electron')
  if (Notification.isSupported()) new Notification({ title, body }).show()
}
