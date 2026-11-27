import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import sharp from 'sharp'
import { WindowsBackgroundInput, type BackgroundInputPort } from '../src/background-input.ts'
import { projectTargetBounds, suggestedTargets } from '../src/accessibility-targets.ts'
import { frameSchema, receiptSchema } from '../src/native-contract.ts'
import { NativeRuntime, type DriverPort, type IdentityPort } from '../src/native-runtime.ts'

const sample = JSON.parse(readFileSync(new URL('./fixtures/uia-bbox-jitter-rc2.json', import.meta.url), 'utf8'))
const bounds = { x:128, y:128, width:1359, height:859 }
const raw = { width:1357, height:857 }
const jpeg = { width:1280, height:808 }
const pid = 42, hwnd = 1n
type Rect = { x:number; y:number; width:number; height:number }

// Fit the fixture to the observed JPEG, with a small inset below ceil/floor boundaries.
function physical(rect: Rect): Rect {
  return {
    x:129 + (rect.x - .1) * raw.width / jpeg.width,
    y:129 + (rect.y - .1) * raw.height / jpeg.height,
    width:(rect.width + .2) * raw.width / jpeg.width,
    height:(rect.height + .2) * raw.height / jpeg.height,
  }
}
async function fixture() {
  const image = await sharp({create:{...raw,channels:3,background:'#778899'}}).png().toBuffer()
  let expected = physical(sample.image), unstable = false, reads = 0, deliveries = 0, sdkCalls = 0
  const driver: DriverPort = {
    listWindows: async () => ({windows:[{windowId:hwnd,pid,title:'VMware fixture',appName:'Fixture',bounds,isOnScreen:true}]}),
    getWindowState: async () => ({pid,windowId:hwnd,screenshotFrameValid:true,windowBounds:bounds,
      images:[{mimeType:'image/png',dataBase64:image.toString('base64')}]}),
    getDesktopState: async () => { throw Error('No desktop fallback') },
    callTool: async () => { sdkCalls++; throw Error('No SDK fallback for a caption') },
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({birth:'trusted-fixture',image:'fixture.exe'}),
    window: () => ({...bounds,foreground:String(hwnd)}),
    windowShellInfo: () => ({shellDesktop:false,className:'Fixture'}),
    rawTopLevelCount: () => null,
    acquireLease: () => () => {},
    movePointer() { throw Error('No foreground pointer movement') },
  }
  const port = {
    withPerMonitorV2: <T>(work:()=>T) => work(),
    sessionOf: () => 2,
    window: (candidate:bigint) => candidate===hwnd?{pid,thread:1,root:hwnd,bounds:[128,128,1487,987]}:undefined,
    hitTest: (_candidate:bigint, point:{x:number;y:number}) => point.x>=expected.x && point.x<expected.x+expected.width &&
      point.y>=expected.y && point.y<expected.y+expected.height?8:9,
    send(candidate:bigint,message:number,wParam:bigint) {
      assert.equal(candidate,hwnd)
      assert.equal(message,0x0112)
      assert.equal(wParam,0xf020n)
      deliveries++
      return 'delivered'
    },
  } as BackgroundInputPort
  const input = new WindowsBackgroundInput(port)
  input.captionButtons = () => {
    reads++
    expected = physical(unstable && reads!==1 ? sample.uiaOnly : sample.image)
    return {minimize:expected}
  }
  const runtime = new NativeRuntime(
    {frameAgeMs:60000,maxDimension:1280,imageBytes:100000}, identity, () => driver,
    undefined, true, input, async () => ({complete:true,passwordRegions:[],targets:[{
      name:sample.target.name,controlType:sample.target.controlType,enabled:true,captionButton:'minimize',bounds:physical(sample.image),
    }]}),
  )
  await runtime.enable()
  const [window] = await runtime.listWindows()
  await runtime.select(window.id,false)
  return {
    runtime,
    beginFrame(value:boolean) { unstable=value;reads=0 },
    deliveries:() => deliveries,
    sdkCalls:() => sdkCalls,
  }
}

test('10-frame replay marks the rc.2 observed jitter, refuses both old coordinate boxes and still hit-tests named minimize', async t => {
  const f = await fixture()
  t.after(() => f.runtime.pause(true))
  for (let index=0;index<10;index++) {
    const unstable = index===4 || index===8 || index===9
    f.beginFrame(unstable)
    const frame = frameSchema.parse(await f.runtime.capture())
    const target = frame.accessibility?.suggestedTargets?.find(target => target.basis==='uia-bounds')
    assert.ok(target && target.basis==='uia-bounds')
    assert.deepEqual(target.bbox,sample.image)
    assert.equal(target.stable,!unstable)
    if (unstable) assert.deepEqual(target.bboxEvidence,{first:sample.image,second:sample.uiaOnly,deltaPx:37})
    const operation = {operationId:randomUUID(),frameId:frame.id,epoch:frame.epoch}
    const priorDeliveries = f.deliveries()
    if (index===9) {
      const named = receiptSchema.parse(await f.runtime.execute({...operation,action:{type:'click',x:0,y:0,target:{name:sample.target.name,controlType:'Button'}}}))
      assert.equal(named.outcome,'delivered')
      assert.deepEqual(named.delivery,{kind:'WM_SYSCOMMAND',command:'SC_MINIMIZE'})
      assert.equal(named.hitTest?.class,'HTMINBUTTON')
      assert.equal(f.deliveries(),priorDeliveries+1)
    } else {
      const rect = index===8 ? sample.uiaOnly : sample.image
      const click={type:'click',x:rect.x+rect.width/2,y:rect.y+rect.height/2}
      const result=receiptSchema.parse(await f.runtime.execute({...operation,action:click}))
      if (unstable) {
        assert.equal(result.outcome,'refused')
        assert.equal(result.nextTool,'desktop_click_target')
        assert.deepEqual(result.evidence?.at(-1)?.bboxEvidence,target.bboxEvidence)
        assert.equal(f.deliveries(),priorDeliveries)
        // VD-01: Pre-dispatch refusal keeps the frame reusable for corrected input, while repeating
        // the same unstable coordinate click is still refused with zero deliveries.
        const repeatedRefusal = receiptSchema.parse(await f.runtime.execute({...operation,operationId:randomUUID(),action:click}))
        assert.equal(repeatedRefusal.outcome,'refused')
        assert.equal(f.deliveries(),priorDeliveries)
      } else {
        assert.equal(result.outcome,'delivered')
        assert.equal(result.hitTest?.class,'HTMINBUTTON')
        assert.equal(f.deliveries(),priorDeliveries+1)
      }
    }
  }
  assert.equal(f.sdkCalls(),0)
})

test('projectTargetBounds rejects degenerate dimensions and suggestedTargets excludes uncaptured controls', () => {
  const ok = { x: 10, y: 10, width: 100, height: 40 }
  assert.equal(projectTargetBounds(ok, { x: 0, y: 0, width: 2, height: 200 }, { width: 200, height: 200 }, { x: 0, y: 0, width: 200, height: 200 }, { width: 200, height: 200 }), undefined)
  assert.equal(projectTargetBounds(ok, { x: 0, y: 0, width: 202, height: 202 }, { width: 0, height: 200 }, { x: 0, y: 0, width: 200, height: 200 }, { width: 200, height: 200 }), undefined)
  assert.equal(projectTargetBounds(ok, { x: 0, y: 0, width: 202, height: 202 }, { width: 200, height: 200 }, { x: 0, y: 0, width: 0, height: 200 }, { width: 200, height: 200 }), undefined)
  assert.equal(projectTargetBounds(ok, { x: 0, y: 0, width: 202, height: 202 }, { width: 200, height: 200 }, { x: 0, y: 0, width: 200, height: 200 }, { width: 0, height: 200 }), undefined)

  const targets = suggestedTargets([
    { name: 'CapturedBtn', controlType: 'Button', enabled: true, bounds: { x: 20, y: 20, width: 80, height: 30 } },
    { name: 'PopupBtn', controlType: 'Button', enabled: true, bounds: { x: 30, y: 60, width: 80, height: 30 }, uncaptured: true, sourceHwnd: '999' },
  ], { x: 0, y: 0, width: 402, height: 302 }, { width: 400, height: 300 }, { x: 0, y: 0, width: 400, height: 300 }, { width: 400, height: 300 })
  assert.equal(targets.length, 1)
  assert.equal(targets[0].name, 'CapturedBtn')
})

test('NativeRuntime removes uncaptured owned-popup controls from suggestedTargets, targetAliases, and frame.tree', async t => {
  const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#334455' } }).png().toBuffer()
  const rect = { x: 100, y: 100, width: 402, height: 302, foreground: '1' }
  let sdkCalls = 0
  const driver: DriverPort = {
    listWindows: async () => ({ windows: [{ windowId: 1n, pid: 42, title: 'Main', appName: 'Fixture', bounds: rect, isOnScreen: true }] }),
    getWindowState: async () => ({
      pid: 42, windowId: 1n, screenshotFrameValid: true, windowBounds: rect,
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
      treeMarkdown: '[id=10] Button "MainBtn"\n[id=11] Button "PopupBtn"',
      elements: [
        { elementIndex: 10n, elementToken: '10', role: 'Button', depth: 1, label: 'MainBtn', frame: { x: 20, y: 20, w: 80, h: 30 } },
        { elementIndex: 11n, elementToken: '11', role: 'Button', depth: 1, label: 'PopupBtn', frame: { x: 200, y: 200, w: 80, h: 30 } },
      ],
    }),
    getDesktopState: async () => { throw new Error('unused') },
    callTool: async () => { sdkCalls++; return { isError: false, text: 'ok', rawJson: '{}', images: [] } },
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b1', image: 'fixture.exe' }),
    window: () => rect,
    windowShellInfo: () => ({ shellDesktop: false, className: 'Fixture' }),
    rawTopLevelCount: () => 1,
    acquireLease: () => () => {},
    movePointer() {},
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 400, imageBytes: 100000 },
    identity, () => driver, undefined, true, undefined,
    async () => ({
      complete: true,
      passwordRegions: [],
      ownedPopupTargets: 1,
      targets: [
        { name: 'MainBtn', controlType: 'Button', enabled: true, bounds: { x: 120, y: 120, width: 80, height: 30 } },
      ],
      uncapturedTargets: [
        { name: 'PopupBtn', controlType: 'Button', enabled: true, bounds: { x: 300, y: 300, width: 80, height: 30 }, sourceHwnd: '999', uncaptured: true },
      ],
    }),
  )
  t.after(() => runtime.pause(true))
  await runtime.enable()
  const [w] = await runtime.listWindows()
  await runtime.select(w.id, false)

  const frame = frameSchema.parse(await runtime.capture())
  assert.equal(frame.accessibility?.suggestedTargets?.some(tgt => tgt.name === 'PopupBtn'), false)
  assert.equal(frame.tree.includes('PopupBtn'), false)
  assert.equal(frame.tree.includes('MainBtn'), true)
  assert.match(frame.accessibility?.guidance ?? '', /附属弹窗控件/)

  const refusedByAlias = await runtime.execute({
    operationId: randomUUID(), frameId: frame.id, epoch: frame.epoch,
    action: { type: 'click', x: 0, y: 0, target: { id: '11' } },
  })
  assert.equal(refusedByAlias.outcome, 'refused')
  assert.equal(refusedByAlias.frameReusable, true)
  assert.equal(sdkCalls, 0)
})

test('filterUncapturedControls preserves captured "Save As" when uncaptured has substring "Save" (Case A & Case B)', async t => {
  const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#334455' } }).png().toBuffer()
  const rect = { x: 100, y: 100, width: 402, height: 302, foreground: '1' }

  const runCase = async (
    treeMarkdown: string,
    captured: Array<{ name: string; controlType: string; enabled: boolean; bounds: Rect }>,
    uncaptured: Array<{ name: string; controlType: string; enabled: boolean; bounds: Rect; sourceHwnd: string; uncaptured: true }>,
  ) => {
    const driver: DriverPort = {
      listWindows: async () => ({ windows: [{ windowId: 1n, pid: 42, title: 'Main', appName: 'Fixture', bounds: rect, isOnScreen: true }] }),
      getWindowState: async () => ({
        pid: 42, windowId: 1n, screenshotFrameValid: true, windowBounds: rect,
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        treeMarkdown,
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async () => ({ isError: false, text: 'ok', rawJson: '{}', images: [] }),
      shutdown: async () => {},
    }
    const identity: IdentityPort = {
      assertInteractive() {},
      process: () => ({ birth: 'b1', image: 'fixture.exe' }),
      window: () => rect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'Fixture' }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    }
    const runtime = new NativeRuntime(
      { frameAgeMs: 60000, maxDimension: 400, imageBytes: 100000 },
      identity, () => driver, undefined, true, undefined,
      async () => ({
        complete: true,
        passwordRegions: [],
        ownedPopupTargets: uncaptured.length,
        targets: captured,
        uncapturedTargets: uncaptured,
      }),
    )
    t.after(() => runtime.pause(true))
    await runtime.enable()
    const [w] = await runtime.listWindows()
    await runtime.select(w.id, false)
    return frameSchema.parse(await runtime.capture())
  }

  // Case A: Substring collision — [id=15] Button "Save As" must remain when uncaptured has Button "Save"
  const frameA = await runCase(
    '[id=15] Button "Save As"\n[id=16] Button "弹窗计数"',
    [{ name: 'Save As', controlType: 'Button', enabled: true, bounds: { x: 120, y: 120, width: 80, height: 30 } }],
    [
      { name: 'Save', controlType: 'Button', enabled: true, bounds: { x: 300, y: 300, width: 80, height: 30 }, sourceHwnd: '999', uncaptured: true },
      { name: '弹窗计数', controlType: 'Button', enabled: true, bounds: { x: 300, y: 340, width: 80, height: 30 }, sourceHwnd: '999', uncaptured: true },
    ],
  )
  assert.equal(frameA.tree, '[id=15] Button "Save As"')
  assert.deepEqual(frameA.accessibility?.suggestedTargets?.map(x => x.name), ['Save As'])

  // Case B: Quota theft — [id=15] "Save As" must not steal quota from [id=17] "Save", while trailing uncaptured [id=18] "Save" is dropped
  const frameB = await runCase(
    '[id=15] Button "Save As"\n[id=17] Button "Save"\n[id=18] Button "Save"',
    [
      { name: 'Save As', controlType: 'Button', enabled: true, bounds: { x: 120, y: 120, width: 80, height: 30 } },
      { name: 'Save', controlType: 'Button', enabled: true, bounds: { x: 210, y: 120, width: 80, height: 30 } },
    ],
    [
      { name: 'Save', controlType: 'Button', enabled: true, bounds: { x: 300, y: 300, width: 80, height: 30 }, sourceHwnd: '999', uncaptured: true },
    ],
  )
  assert.equal(frameB.tree, '[id=15] Button "Save As"\n[id=17] Button "Save"')
  assert.deepEqual(frameB.accessibility?.suggestedTargets?.map(x => x.name), ['Save As', 'Save'])

  // Unquoted fallback safety: unquoted "Button Save As" must not match uncaptured "Save", while "Button Save" is dropped
  const frameUnquoted = await runCase(
    '[id=15] Button Save As\n[id=16] Button Save',
    [{ name: 'Save As', controlType: 'Button', enabled: true, bounds: { x: 120, y: 120, width: 80, height: 30 } }],
    [{ name: 'Save', controlType: 'Button', enabled: true, bounds: { x: 300, y: 300, width: 80, height: 30 }, sourceHwnd: '999', uncaptured: true }],
  )
  assert.equal(frameUnquoted.tree, '[id=15] Button Save As')
})
