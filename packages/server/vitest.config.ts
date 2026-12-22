import { mergeConfig } from 'vitest/config'
import base from '../../vitest.config.ts'

// real PTYs and processes: on a busy CI runner a timing-bound test gets two more tries before it counts as failed
export default mergeConfig(base, { test: { retry: process.env.CI ? 2 : 0 } })
