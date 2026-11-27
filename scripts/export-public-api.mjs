import {writeFile,readFile} from 'node:fs/promises'
import {Context} from '@deepseek-ai/cordis'
import {SystemPrompt} from '@deepseek-ai/dsh-system-prompt'
import {ToolRuntime} from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ComputerUseRegistry from '@deepseek-ai/dsh-computer-use'
import * as plugin from '../lib/index.js'
import { z } from 'zod'
import { tsImport } from 'tsx/esm/api'

const { clipboardResultSchema, frameSchema, pipDisplaySchema, receiptSchema, restoreWindowResultSchema, runtimeStateSchema, windowControlResultSchema, windowSchema } =
  await tsImport('../src/native-contract.ts', import.meta.url)
const { visualOptionsSchema } = await tsImport('../src/visual-targets.ts', import.meta.url)
const { redactionModeSchema } = await tsImport('../src/redaction.ts', import.meta.url)
const { pluginBuildSchema } = await tsImport('../src/build-identity.ts', import.meta.url)
const { openPreviewResultSchema, previewStatusSchema } = await tsImport('../src/preview-status.ts', import.meta.url)
const { childSessionHistorySchema } = await tsImport('../src/session-history.ts', import.meta.url)
const { childWindowRoutingSchema } = await tsImport('../src/window-family.ts', import.meta.url)

const filePath = z.string().max(32768)
const paths = { filePath, filePathDisplay: filePath }
const frame = frameSchema.omit({data:true}).extend({
  filePathDisplay: filePath.optional(),
})
const imageHash = z.string().regex(/^[0-9a-f]{64}$/)
const imageDelivery = {
  imageMode: z.enum(['attachment','unavailable','uia-only','unchanged']),
  attachmentError: z.record(z.string(), z.unknown()).optional(),
  nextTool: z.string().optional(),
  nextToolArgs: z.strictObject({file_path:filePath}).optional(),
}
const action = receiptSchema.omit({ after:true })
const resetCommon = runtimeStateSchema.extend({
  backend: z.literal('windows-child-session'),
  operationId: z.uuid(),
  status: z.literal('stopped'),
})
const taskStatus = z.looseObject({
  ...runtimeStateSchema.shape,
  backend:z.enum(['windows-attended','windows-child-session']), isolated:z.boolean(),
  connectionId:z.uuid().optional(), parentSessionId:z.int().positive().optional(),
  childSessionId:z.int().positive().optional(), pipDisplay:pipDisplaySchema.optional(),
  childInputPermission:z.enum(['ask','session-grant','blocked']), task:z.looseObject({}).nullable(),
  preview:previewStatusSchema, childSessionHistory:childSessionHistorySchema,
})
const openApplication = z.strictObject({
  plugin:pluginBuildSchema.optional(),
  operationId:z.uuid(), stage:z.string(), path:z.string(), message:z.string(), connectionId:z.uuid().optional(),
  status:z.enum(['ready','needs_review','app_error','instance_conflict','timed_out','unknown']), preview:previewStatusSchema,
  previewAutoRestored:z.boolean().optional(), previewRestoreReason:z.string().optional(), previewRestoreHint:z.string().optional(),
  childSessionId:z.int().nonnegative().optional(), epoch:z.int().optional(), pid:z.int().positive().optional(),
  window:windowSchema.optional(), reused:z.boolean().optional(), paused:z.boolean().optional(), pipDisplay:pipDisplaySchema.optional(),
  filePath:filePath.optional(), filePathDisplay:filePath.optional(), scale:frameSchema.shape.scale, nextTool:z.string().optional(),
  nextToolArgs:z.strictObject({}).optional(),
})
const waitResult = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('window'),
    matched: z.boolean(),
    elapsedMs: z.int().nonnegative(),
    polls: z.int().positive(),
    window: windowSchema.optional(),
    windowsCount: z.int().nonnegative(),
  }),
  z.strictObject({
    mode: z.literal('idle'),
    stable: z.boolean(),
    changed: z.boolean(),
    elapsedMs: z.int().nonnegative(),
    polls: z.int().positive(),
    window: windowSchema.nullable(),
  }),
])
const records = {
  Diagnostics: z.strictObject({
    plugin:pluginBuildSchema.optional(), diagnosticChannel:z.looseObject({}), platform:z.looseObject({}),
    desktop:z.looseObject({}), pipProfile:z.looseObject({}), childStartPermission:z.enum(['ask','session-grant','blocked']),
    preview:previewStatusSchema, childSessionHistory:childSessionHistorySchema,
    nextTool:z.string().nullable(), guidance:z.string(), completionPolicy:z.string(),
  }),
  OpenChildSession: z.strictObject({
    state:runtimeStateSchema.extend({
      backend:z.literal('windows-child-session'), isolated:z.literal(true), status:z.enum(['observing','enabled']),
      connectionId:z.uuid().optional(), parentSessionId:z.int().positive(), childSessionId:z.int().positive(),
      pipDisplay:pipDisplaySchema.optional(),
    }),
    windows:z.array(windowSchema), preview:previewStatusSchema,
    previewAutoRestored:z.boolean().optional(), previewRestoreReason:z.string().optional(), previewRestoreHint:z.string().optional(),
    nextTool:z.enum(['desktop_open_application','desktop_open_preview']).optional(), nextToolArgs:z.strictObject({}).optional(), guidance:z.string().optional(),
  }),
  OpenPreview: openPreviewResultSchema,
  WindowControl: windowControlResultSchema,
  Clipboard: clipboardResultSchema,
  Wait: waitResult,
  ChildSessionReset: z.discriminatedUnion('state', [
    resetCommon.extend({state:z.literal('idle'),releasedPids:z.tuple([])}),
    resetCommon.extend({state:z.literal('released'),releasedPids:z.array(z.int().positive()).min(1)}),
  ]),
  RestoreWindow: restoreWindowResultSchema,
  OpenApplication: openApplication,
  TaskStatus: z.discriminatedUnion('status', [
    taskStatus,
    taskStatus.extend({
      status:z.literal('session-lost'), lastConnectionId:z.uuid(), lastChildSessionId:z.int().positive(),
      lostAt:z.iso.datetime(), hint:z.string(), nextTool:z.literal('desktop_open_child_session'),
    }),
  ]),
  Screenshot: z.union([
    frame.omit({filePath:true,filePathDisplay:true}).extend({imageMode:z.literal('uia-only'),screenshotSha256:imageHash,
      note:z.literal('省流模式不含自绘控件候选；点击卡片等区域请改用 mode=image')}),
    frame.extend({...imageDelivery,imageMode:z.enum(['attachment','unavailable','unchanged']),screenshotSha256:imageHash}),
  ]),
  Action: z.union([
    action.extend({ after:frame.omit({filePath:true,filePathDisplay:true}).nullable() }),
    frame.extend(action.shape).extend({...imageDelivery,frameId:z.uuid()}),
  ]),
  DiagnosticsExport: z.strictObject({
    ...paths, sha256:z.string().regex(/^[0-9a-f]{64}$/), frames:z.int().nonnegative(), logWriteFailures:z.int().nonnegative(),
  }),
}
const responseSchemas = {
  $schema:'http://json-schema.org/draft-07/schema#',
  title:'Desktop tool success payloads',
  description:'Definitions for decoded tool results. Text content and structuredContent carry these records.',
  definitions:Object.fromEntries(Object.entries(records).map(([name, schema])=>{
    const {$schema, ...definition}=z.toJSONSchema(schema,{target:'draft-7',io:'output'})
    return [name, definition]
  })),
}
const configSchema = z.toJSONSchema(z.looseObject({
  visualCandidates: visualOptionsSchema.optional(),
  allowLaunchArgs: z.boolean().default(false).optional(),
  launchAllowedRoots: z.array(z.string()).max(32).optional(),
  redactionMode: redactionModeSchema.default('mask').optional(),
  childWindowRouting: childWindowRoutingSchema.default('family').optional(),
  includeDeprecatedTools: z.boolean().default(true).optional(),
}).meta({ title: 'Desktop plugin configuration' }), { target: 'draft-7', io: 'input' })

async function writeOrCheck(filename, data) {
  const content=JSON.stringify(data,null,2)+'\n'
  const path=new URL(`../docs/${filename}`,import.meta.url)
  if(process.argv.includes('--check')){
    if(await readFile(path,'utf8')!==content)throw new Error(`Public schema changed; regenerate docs/${filename}`)
  }else await writeFile(path,content)
}
const ctx=new Context()
try{
  await ctx.plugin(SystemPrompt,{})
  await ctx.plugin(ToolRuntime,{})
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(ComputerUseRegistry)
  await ctx.plugin(plugin,{})
  const schemas=ctx.tools.schemas().filter(tool=>tool.name.startsWith('desktop_')).sort((a,b)=>a.name.localeCompare(b.name))
  await writeOrCheck('PUBLIC-API.schema.json',schemas)
  await writeOrCheck('PUBLIC-API.responses.schema.json',responseSchemas)
  await writeOrCheck('PUBLIC-API.config.schema.json',configSchema)
  console.log(`Verified ${schemas.length} desktop tool schemas, ${Object.keys(records).length} response records and visual configuration`)
}finally{await ctx.fiber.dispose()}
