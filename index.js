import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-keep-awake-windows'
export const inject = ['tools']

const PACKAGE_ROOT = fileURLToPath(new URL('./', import.meta.url))
const BUNDLED_WORKER = join(PACKAGE_ROOT, 'runtime', 'KeepAwake.ps1')
const DEFAULT_DATA_DIR = join(
  process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
  'DshKeepAwake',
)

function integer(value, fallback, minimum, maximum) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(maximum, Math.max(minimum, Math.round(number)))
}

function normalizeConfig(raw = {}) {
  return {
    autoStart: raw.autoStart !== false,
    pollSeconds: integer(raw.pollSeconds, 5, 1, 300),
    idleThresholdSeconds: integer(raw.idleThresholdSeconds, 240, 1, 3600),
    minActionIntervalSeconds: integer(raw.minActionIntervalSeconds, 30, 1, 3600),
    onlyWhenOnAc: raw.onlyWhenOnAc !== false,
    logEnabled: raw.logEnabled !== false,
    logMaxBytes: integer(raw.logMaxBytes, 1048576, 65536, 104857600),
    dataDir:
      typeof raw.dataDir === 'string' && raw.dataDir.trim() !== ''
        ? raw.dataDir.trim()
        : DEFAULT_DATA_DIR,
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

const STATUS_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    control: { type: 'string' },
    state: { type: 'string' },
    workerRunning: { type: 'boolean' },
  },
  required: ['ok', 'action', 'control', 'state', 'workerRunning'],
}

function renderStatus(_args, value) {
  const lines = [
    `KeepAwake control: ${value.control}; worker state: ${value.state}.`,
  ]
  if (value.workerRunning) {
    if (value.updatedAt) {
      const power = value.onAc === null || value.state === 'PowerUnknown'
        ? 'unknown'
        : value.onAc ? 'AC' : 'battery'
      const locked = value.locked === null ? 'unknown' : value.locked ? 'yes' : 'no'
      const idle = value.idleSeconds === null ? 'unknown' : `${value.idleSeconds}s`
      const nudges = value.nudgeCount === null ? 'unknown' : value.nudgeCount
      lines.push(
        `Worker PID ${value.workerPid}; power: ${power}; locked: ${locked}; `
        + `idle: ${idle}; activity nudges: ${nudges}.`,
      )
      lines.push(`Last status update: ${value.updatedAt}.`)
    } else {
      lines.push(`Worker PID ${value.workerPid}; waiting for the worker's first status report.`)
    }
  } else if (value.control === 'restarting') {
    lines.push('The worker exited and DSH will retry automatically in a few seconds.')
  } else if (value.paused) {
    lines.push('The worker is paused. Use keep_awake action=resume to start it.')
  } else {
    lines.push('The worker is not running.')
  }
  if (value.lastNudgeAt) lines.push(`Last activity nudge: ${value.lastNudgeAt}.`)
  if (value.configurationWarning) lines.push(`Configuration warning: ${value.configurationWarning}`)
  if (value.lastError) {
    lines.push(`Last error: ${value.lastError}`)
    lines.push(`Log: ${value.logPath}`)
  }
  lines.push(`Data directory: ${value.dataDir}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const dataDir = config.dataDir
  const runtimeScript = join(dataDir, 'KeepAwake.ps1')
  const configPath = join(dataDir, 'config.json')
  const statusPath = join(dataDir, 'status.json')
  const logPath = join(dataDir, 'keep-awake.log')
  const stopFlag = join(dataDir, 'stop.flag')

  let child = null
  let disposed = false
  let manuallyPaused = !config.autoStart
  let restartTimer = null
  let restartDelay = 3000
  let restarts = 0
  let lastError = null
  let lastExit = null
  let conflict = false
  const configurationWarning = config.idleThresholdSeconds >= 600
    ? 'idleThresholdSeconds is 600 or more; the Windows screen-lock policy may fire before the first activity nudge.'
    : null

  function log(level, message) {
    try {
      const logger = ctx.logger
      if (logger && typeof logger[level] === 'function') logger[level](message)
    } catch {
      // Logging must not break the worker lifecycle.
    }
  }

  function ensureRuntimeFiles() {
    mkdirSync(dataDir, { recursive: true })
    const source = readFileSync(BUNDLED_WORKER, 'utf8')
    let installedScript = null
    try {
      installedScript = readFileSync(runtimeScript, 'utf8')
    } catch {
      // The first activation installs the worker beside its data files.
    }
    if (installedScript !== source) writeFileSync(runtimeScript, source, 'utf8')

    const workerConfig = {
      PollSeconds: config.pollSeconds,
      IdleThresholdSeconds: config.idleThresholdSeconds,
      MinActionIntervalSeconds: config.minActionIntervalSeconds,
      OnlyWhenOnAc: config.onlyWhenOnAc,
      LogEnabled: config.logEnabled,
      LogMaxBytes: config.logMaxBytes,
    }
    const serialized = `${JSON.stringify(workerConfig, null, 2)}\n`
    let installedConfig = null
    try {
      installedConfig = readFileSync(configPath, 'utf8')
    } catch {
      // Written below on first activation.
    }
    if (installedConfig !== serialized) writeFileSync(configPath, serialized, 'utf8')
  }

  function readWorkerStatus() {
    try {
      const status = JSON.parse(readFileSync(statusPath, 'utf8'))
      if (child && status && status.pid === child.pid) return status
    } catch {
      // The worker has not written its first heartbeat yet.
    }
    return null
  }

  function snapshot(action) {
    const workerRunning = Boolean(child && child.exitCode === null && !child.killed)
    const workerStatus = workerRunning ? readWorkerStatus() : null
    const restarting = Boolean(restartTimer)
    const control = workerRunning ? 'running' : restarting ? 'restarting' : manuallyPaused ? 'paused' : 'stopped'
    const ok = action === 'resume' ? workerRunning : action === 'pause' ? !workerRunning : true
    return {
      ok,
      action,
      control,
      state: workerStatus?.status ?? (workerRunning ? 'Starting' : restarting ? 'Restarting' : manuallyPaused ? 'Paused' : 'Stopped'),
      workerRunning,
      workerPid: workerRunning ? child.pid : null,
      autoStart: config.autoStart,
      paused: manuallyPaused,
      onAc: workerStatus?.onAc ?? null,
      locked: workerStatus?.locked ?? null,
      idleSeconds: typeof workerStatus?.idleSeconds === 'number' ? workerStatus.idleSeconds : null,
      nudgeCount: typeof workerStatus?.nudgeCount === 'number' ? workerStatus.nudgeCount : null,
      lastNudgeAt: workerStatus?.lastNudgeAt || null,
      lastError: lastError || workerStatus?.lastError || null,
      conflict,
      configurationWarning,
      restarts,
      dataDir,
      logPath,
      updatedAt: workerStatus?.updatedAt ?? null,
      lastExit,
    }
  }

  function scheduleRestart() {
    if (disposed || manuallyPaused || restartTimer) return
    const delay = restartDelay
    restartDelay = Math.min(30000, restartDelay * 2)
    restartTimer = setTimeout(() => {
      restartTimer = null
      if (!disposed && !manuallyPaused) {
        restarts += 1
        startWorker()
      }
    }, delay)
    if (typeof restartTimer.unref === 'function') restartTimer.unref()
  }

  function startWorker() {
    if (disposed || manuallyPaused || child) return
    if (process.platform !== 'win32') {
      lastError = 'KeepAwake is supported only on Windows.'
      return
    }
    try {
      ensureRuntimeFiles()
      const powershell = join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      )
      if (!existsSync(powershell)) throw new Error(`Windows PowerShell not found: ${powershell}`)
      if (existsSync(stopFlag)) rmSync(stopFlag, { force: true })

      const spawned = spawn(
        powershell,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-ExecutionPolicy',
          'RemoteSigned',
          '-File',
          runtimeScript,
          '-ConfigPath',
          configPath,
          '-ParentPid',
          String(process.pid),
        ],
        {
          cwd: dataDir,
          windowsHide: true,
          stdio: 'ignore',
        },
      )
      child = spawned
      lastError = null
      lastExit = null
      conflict = false
      log('info', `dsh-keep-awake: started worker pid=${spawned.pid}`)

      spawned.once('error', (error) => {
        if (child !== spawned) return
        child = null
        lastError = `Failed to start worker: ${errorMessage(error)}`
        log('warn', `dsh-keep-awake: ${lastError}`)
        scheduleRestart()
      })
      spawned.once('exit', (code, signal) => {
        if (child !== spawned) return
        child = null
        try { rmSync(statusPath, { force: true }) } catch {}
        lastExit = { code, signal, at: new Date().toISOString() }
        if (disposed || manuallyPaused) return
        if (code === 0) {
          conflict = true
          lastError =
            'Another KeepAwake worker is already running, possibly the old KeepAwake-User scheduled task. '
            + 'That worker is not managed by DSH and can keep running after DSH closes. '
            + 'Remove the old task, then call keep_awake with action=resume.'
          log('warn', `dsh-keep-awake: ${lastError}`)
          return
        }
        lastError = `Worker exited unexpectedly (code ${code}, signal ${signal ?? 'none'}).`
        log('warn', `dsh-keep-awake: ${lastError}`)
        scheduleRestart()
      })
    } catch (error) {
      lastError = `Failed to start worker: ${errorMessage(error)}`
      log('warn', `dsh-keep-awake: ${lastError}`)
      scheduleRestart()
    }
  }

  function stopWorker() {
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    const current = child
    child = null
    try { rmSync(statusPath, { force: true }) } catch {}
    if (current && current.exitCode === null && !current.killed) {
      try {
        current.kill()
      } catch {
        // The process may already have exited.
      }
    }
  }

  function pause() {
    manuallyPaused = true
    stopWorker()
    return snapshot('pause')
  }

  async function resume() {
    manuallyPaused = false
    lastError = null
    conflict = false
    restartDelay = 3000
    startWorker()
    const deadline = Date.now() + 3000
    while (child && !readWorkerStatus() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return snapshot('resume')
  }

  const tool = {
    name: 'keep_awake',
    host: 'independent',
    description:
      'Inspect or control the DSH keep-awake worker on this Windows host. While running on AC power '
      + 'and an unlocked desktop, it resets the idle timer before the Windows screen-lock policy fires. '
      + 'Use action=status to read worker state, pause to stop it until resume or a plugin reload '
      + 'with autoStart enabled, or resume to start it. It never unlocks a locked session. By default it runs only on AC power, '
      + 'and the worker stops when DSH exits or the plugin is disabled.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'pause', 'resume'],
          description: 'Status is read-only. Pause stops the worker; resume starts it again.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: STATUS_OUTPUT_SCHEMA,
      render: renderStatus,
    },
    timeoutMs: 10000,
    isConcurrencySafe: () => false,
    presentCall: (args) => ({
      card: 'generic',
      title: 'KeepAwake control',
      kind: 'other',
      rawInput: args,
    }),
    async execute(args) {
      const action = args && typeof args === 'object' ? args.action : undefined
      if (action === 'pause') return pause()
      if (action === 'resume') return await resume()
      if (action === 'status') return snapshot('status')
      throw new Error(`Unknown keep_awake action: ${String(action)}`)
    },
  }

  ctx.effect(() => ctx.tools.register(tool))
  ctx.effect(() => () => {
    disposed = true
    stopWorker()
  })

  if (config.autoStart) startWorker()
}
