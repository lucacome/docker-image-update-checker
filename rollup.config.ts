// See: https://rollupjs.org/introduction/

import commonjs from '@rollup/plugin-commonjs'
import nodeResolve from '@rollup/plugin-node-resolve'
import typescript from '@rollup/plugin-typescript'
import json from '@rollup/plugin-json'
import {defineConfig} from 'rollup'

export default defineConfig({
  input: 'src/index.ts',
  output: {
    esModule: true,
    file: 'dist/index.js',
    format: 'es',
    sourcemap: true,
  },
  plugins: [typescript(), nodeResolve({preferBuiltins: true}), commonjs(), json()],
  // Silence known-harmless warnings from dependencies (zod's comment annotations,
  // @actions/* CJS helpers, internal dependency cycles). Everything else still prints.
  onwarn(warning, defaultHandler) {
    const fromDependency = (warning.id ?? '').includes('node_modules') || warning.message.includes('node_modules')
    const ignorable =
      fromDependency &&
      (warning.code === 'CIRCULAR_DEPENDENCY' || warning.code === 'THIS_IS_UNDEFINED' || warning.code === 'INVALID_ANNOTATION')
    if (!ignorable) {
      defaultHandler(warning)
    }
  },
})
