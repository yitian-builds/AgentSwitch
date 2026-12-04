import { app } from 'electron'
import { migrateUserData } from './legacy'
import { registerFileScheme } from './fileProtocol'

const isolatedData = process.env.AGENTSWITCH_USER_DATA
if (!app.requestSingleInstanceLock(isolatedData ? { userData: isolatedData } : {})) {
  app.exit(0)
} else {
  registerFileScheme()
  // Modules such as usage.ts initialize from disk at import time.
  void migrateUserData().then(() => import('./index')).catch((error) => {
    console.error('[startup]', error)
    app.exit(1)
  })
}
