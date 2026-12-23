// Detached driver for one media workflow (subtitle chain, burn, cover).
// Runs the steps sequentially, appends stdout/stderr to the plan log and keeps
// the on-disk job status current, so the host event loop is never blocked.

import { spawn } from 'node:child_process'
import fs from 'node:fs'

const planPath = process.argv[2]
if (!planPath) process.exit(2)
const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'))

function read() {
  try {
    return JSON.parse(fs.readFileSync(plan.statusFile, 'utf8'))
  } catch {
    return {}
  }
}

function write(patch) {
  const next = { ...read(), ...patch }
  fs.writeFileSync(plan.statusFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
}

function append(text) {
  try {
    fs.appendFileSync(plan.log, String(text))
  } catch {
    // a missing log must not stop the workflow
  }
}

function runStep(index) {
  const step = plan.steps[index]
  return new Promise((resolve) => {
    let settled = false
    const finish = (outcome) => {
      if (settled) return
      settled = true
      resolve(outcome)
    }
    append(`\n=== step ${index + 1}/${plan.steps.length}: ${step.script} ===\n`)
    let child
    try {
      child = spawn(plan.python, [step.script, ...step.args], {
        env: { ...process.env, ...plan.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish({ code: -1, error: error instanceof Error ? error.message : String(error) })
      return
    }
    append(`$ ${plan.python} ${step.script} ${step.args.join(' ')}\n`)
    child.stdout?.on('data', (chunk) => append(chunk))
    child.stderr?.on('data', (chunk) => append(chunk))
    child.once('error', (error) => finish({ code: -1, error: error.message }))
    child.once('exit', (code, signal) => finish({ code: code === null ? -1 : code, signal }))
    write({
      status: 'running',
      pid: child.pid,
      step: index,
      steps: plan.steps.length,
      output: step.output,
      log: plan.log,
    })
  })
}

for (let index = 0; index < plan.steps.length; index += 1) {
  const result = await runStep(index)
  if (result.code !== 0) {
    const detail = read()
    write({
      status: 'error',
      pid: undefined,
      finishedAt: Date.now(),
      output: plan.steps[index]?.output ?? detail.output,
      error: result.error ?? (result.signal
        ? `step ${index + 1} stopped by ${result.signal}`
        : `step ${index + 1} exited with code ${result.code}`),
    })
    process.exit(1)
  }
  write({ step: index + 1, pid: undefined })
}

write({
  status: 'done',
  pid: undefined,
  step: plan.steps.length,
  finishedAt: Date.now(),
  output: plan.steps[plan.steps.length - 1]?.output,
})
process.exit(0)
