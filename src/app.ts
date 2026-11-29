import { setTimeout as sleep } from 'node:timers/promises'
import { buildServer } from './api/server.ts'
import type { Context } from './context.ts'
import { migrate } from './db.ts'
import { dispatchTick } from './dispatcher.ts'
import { setupStatus } from './status.ts'
import { sweepTick } from './sweeper.ts'
import { watcherTick } from './watcher.ts'

export const ROLES = ['api', 'watcher', 'dispatcher', 'sweeper', 'migrate', 'check', 'all'] as const
export type Role = (typeof ROLES)[number]

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value)
}

/** Runs `fn` until aborted, `intervalMs` apart; a failed pass is logged and retried. */
export async function loop(
  ctx: Context,
  name: string,
  intervalMs: number,
  signal: AbortSignal,
  fn: () => Promise<unknown>,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await fn()
    } catch (err) {
      ctx.log.error({ err, loop: name }, 'pass failed')
    }
    await sleep(intervalMs, undefined, { signal }).catch(() => {})
  }
}

/** Runs one role (or all of them) until `signal` aborts, then shuts down cleanly. */
export async function run(role: Role, ctx: Context, signal: AbortSignal): Promise<void> {
  const { config, log } = ctx
  if (role === 'check') return check(ctx)
  if (role === 'migrate' || role === 'all') {
    const applied = await migrate(ctx.sql)
    log.info({ applied }, 'migrations up to date')
    if (role === 'migrate') return
  }

  const runs = (r: Role) => role === r || role === 'all'
  const tasks: Promise<void>[] = []

  const server = runs('api') ? buildServer(ctx) : undefined
  if (server) await server.listen({ host: '0.0.0.0', port: config.port })

  if (runs('watcher')) {
    for (const chain of config.chains) {
      // The late-payment pass rides on an ordinary pass, so the two never race over one address.
      let lateDue = 0
      tasks.push(
        loop(ctx, `watcher:${chain.key}`, chain.pollMs, signal, async () => {
          const late = Date.now() >= lateDue
          await watcherTick(ctx, chain, { late })
          if (late) lateDue = Date.now() + config.latePassMs
        }),
      )
    }
  }
  if (runs('dispatcher')) {
    tasks.push(
      loop(ctx, 'dispatcher', 1000, signal, async () => {
        // Drain the queue before sleeping again.
        while ((await dispatchTick(ctx)) > 0 && !signal.aborted);
      }),
    )
  }
  if (runs('sweeper')) {
    for (const chain of config.chains) {
      tasks.push(loop(ctx, `sweeper:${chain.key}`, config.sweepIntervalMs, signal, () => sweepTick(ctx, chain)))
    }
  }

  if (!signal.aborted) {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  }
  await server?.close()
  await Promise.all(tasks)
}

/**
 * Reports what is set up on each chain and what is left to do, and fails if
 * anything must be fixed first. Run once after installing, and any time later.
 */
async function check(ctx: Context): Promise<void> {
  const { log } = ctx
  const status = await setupStatus(ctx)
  log.info(
    { destination: status.destination, factory: status.factory },
    status.destination
      ? `payments are swept to ${status.destination}: make sure that is your wallet`
      : `payments are swept by the factory at ${status.factory}`,
  )
  for (const problem of status.problems) log.error({}, problem)
  for (const chain of status.chains) {
    const { problems, warnings, ...facts } = chain
    log.info(facts, chain.chain)
    for (const problem of problems) log.error({ chain: chain.chain }, problem)
    for (const warning of warnings) log.warn({ chain: chain.chain }, warning)
  }
  if (!status.ok) throw new Error('setup check found problems; see above')
  log.info({}, 'setup check passed')
}
