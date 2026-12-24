import { checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

// Standalone probes need the same projection and prompt services as Harness,
// but must never open the user's session storage.
class ProbeSessionData extends SessionDataService {
  async createData(header) {
    const log = checkSessionLog(header.id, header, [], undefined, 'snapshot')
    return new ArraySessionData(log, this)
  }

  async open() {
    throw new Error('The probe host only creates new sessions')
  }
}

export async function mountToolHost(ctx) {
  await ctx.plugin(ProbeSessionData)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  await ctx.plugin(NativeToolRegistry)
}
