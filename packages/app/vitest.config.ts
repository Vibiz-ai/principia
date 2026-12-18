import { mergeConfig } from 'vitest/config'
import base from '../../vitest.config.ts'

/** Only the pure modules (src/lib) are unit-tested in Node; screens and native modules are typechecked. */
export default mergeConfig(base, {})
