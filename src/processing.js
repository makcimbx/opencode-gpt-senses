// One FIFO per plugin, with one slot per child (including probes).
export function pool() {
  let active = 0
  const queue = new Set()
  return async (job, run) => {
    job.check()
    if (active >= 2) {
      job.waiting++
      try {
        await new Promise((resolve, reject) => {
          const enter = () => {
            job.signal.removeEventListener("abort", cancel)
            queue.delete(enter)
            resolve()
          }
          const cancel = () => {
            queue.delete(enter)
            reject(job.signal.reason)
          }
          queue.add(enter)
          job.signal.addEventListener("abort", cancel, { once: true })
        })
      } finally {
        job.waiting--
      }
    } else active++
    try {
      job.check()
      return await run()
    } finally {
      const next = queue.values().next().value
      if (next) next()
      else active--
    }
  }
}

export async function processing(cancel, work) {
  const controller = new AbortController()
  const signal = cancel ? AbortSignal.any([cancel, controller.signal]) : controller.signal
  const deadline = Date.now() + 20000
  const expire = () => controller.abort(Error(job.waiting
    ? "Media queue busy. Try again later."
    : "Media processing exceeded 20 seconds. Shorten the interval or reduce size."))
  const job = {
    deadline, signal, waiting: 0,
    abort: error => controller.abort(error),
    check() {
      if (Date.now() >= deadline) expire()
      signal.throwIfAborted()
    },
  }
  const timeout = setTimeout(expire, 20000)
  try {
    job.check()
    const value = await work(job)
    job.check()
    return value
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
